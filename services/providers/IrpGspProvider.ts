import crypto from "node:crypto";
import { AmbiguousOutcomeError, resilientHttpClient } from "../../utilities/resilientHttpClient.ts";
import {
  assertPublicEgressHost,
  scrubGatewaySecrets,
  validateApprovedGatewayUrl,
} from "../../utilities/pharmacyGatewaySecurity.ts";
import { CommandError } from "../CommandReceiptService.ts";
import {
  DEFAULT_NIC_IRP_PUBLIC_KEY_PEM,
  validateGenuineEwbBundle,
  validateGenuineIrnBundle,
  type TransportMode,
} from "../../utilities/pharmacyCompliance.ts";

export interface IrpGatewayCredentials {
  providerType: "generic_gsp_rest" | "nic_irp_v1" | "cleartax_compatible";
  environment: "sandbox" | "production";
  baseUrl: string;
  gstin: string;
  clientId: string;
  username: string;
  clientSecret: string;
  password: string;
}

export interface IrnGenerateResponse {
  irn: string;
  ackNo: string;
  ackDt: string;
  signedQrCode: string;
  signedInvoice?: string;
  ewbNo?: string;
  ewbDate?: string;
  validUntil?: string;
}

export interface EwbGenerateResponse {
  ewbNo: string;
  ewbDate: string;
  validUntil?: string;
}

export interface IrpGspAdapter {
  generateIrn(creds: IrpGatewayCredentials, payload: Record<string, unknown>, idempotencyKey: string): Promise<IrnGenerateResponse>;
  getIrnByDoc(creds: IrpGatewayCredentials, doc: { docType: "INV" | "CRN" | "DBN"; docNo: string; docDateSlash: string }): Promise<IrnGenerateResponse | null>;
  cancelIrn(creds: IrpGatewayCredentials, params: { irn: string; cancelReasonCode: "1" | "2" | "3" | "4"; cancelRemarks: string }): Promise<{ irn: string; cancelDate: string }>;
  generateEwayBill(creds: IrpGatewayCredentials, payload: Record<string, unknown>, idempotencyKey: string): Promise<EwbGenerateResponse>;
  updateEwbPartB(creds: IrpGatewayCredentials, params: { ewbNo: string; vehicleNo?: string; transMode: TransportMode; transDocNo?: string; transDocDate?: string; reasonCode?: string; reasonRem?: string }): Promise<{ ewbNo: string; validUntil?: string; updatedDate: string }>;
  cancelEwayBill(creds: IrpGatewayCredentials, params: { ewbNo: string; cancelReasonCode: "1" | "2" | "3" | "4"; cancelRemarks: string }): Promise<{ ewbNo: string; cancelDate: string }>;
}

export class IrpUpstreamError extends Error {
  public readonly retryable: boolean;
  public readonly duplicateIrnConflict: boolean;
  public readonly statusCode: number;
  public readonly authFailure: boolean;
  public readonly ambiguityDetected: boolean;
  public readonly errorCode?: string;

  constructor(
    message: string,
    opts: {
      retryable: boolean;
      duplicateIrnConflict?: boolean;
      statusCode?: number;
      authFailure?: boolean;
      ambiguityDetected?: boolean;
      errorCode?: string;
    }
  ) {
    super(message);
    this.name = "IrpUpstreamError";
    this.retryable = opts.retryable;
    this.duplicateIrnConflict = Boolean(opts.duplicateIrnConflict);
    this.statusCode = opts.statusCode ?? (opts.retryable ? 503 : 409);
    this.authFailure = Boolean(opts.authFailure);
    this.ambiguityDetected = Boolean(opts.ambiguityDetected);
    this.errorCode = opts.errorCode;
  }
}

async function prepareApprovedEndpoint(creds: IrpGatewayCredentials): Promise<string> {
  const base = validateApprovedGatewayUrl(creds.baseUrl, creds.providerType, creds.environment);
  await assertPublicEgressHost(new URL(base).hostname);
  return base;
}

function buildAuthHeaders(creds: IrpGatewayCredentials, idempotencyKey?: string) {
  return {
    "Content-Type": "application/json",
    "X-GSTIN": creds.gstin,
    "X-Client-Id": creds.clientId,
    "X-Client-Secret": creds.clientSecret,
    "X-Username": creds.username,
    "X-Password": creds.password,
    ...(idempotencyKey ? { "X-Request-ID": idempotencyKey } : {}),
  };
}

function secretValuesFromCreds(creds: IrpGatewayCredentials, authToken?: string): Array<string | undefined> {
  return [creds.clientSecret, creds.password, authToken];
}

function extractNicErrorList(body: any): Array<{ ErrorCode: string; ErrorMessage: string }> {
  const raw = body?.ErrorDetails ?? body?.errorDetails ?? body?.errors;
  if (!Array.isArray(raw)) return [];
  return raw
    .map(item => ({
      ErrorCode: String(item?.ErrorCode ?? item?.errorCode ?? item?.code ?? "").trim(),
      ErrorMessage: String(item?.ErrorMessage ?? item?.errorMessage ?? item?.message ?? "").trim(),
    }))
    .filter(item => item.ErrorCode || item.ErrorMessage);
}

function extractErrorDetails(
  err: any,
  creds: IrpGatewayCredentials,
  authToken?: string
): {
  msg: string;
  retryable: boolean;
  duplicate: boolean;
  status: number;
  authFailure: boolean;
  tokenExpired: boolean;
  ambiguityDetected: boolean;
  errorCode?: string;
} {
  if (err instanceof IrpUpstreamError) {
    return {
      msg: scrubGatewaySecrets(err.message, secretValuesFromCreds(creds, authToken)),
      retryable: err.retryable,
      duplicate: err.duplicateIrnConflict,
      status: err.statusCode,
      authFailure: err.authFailure,
      tokenExpired: false,
      ambiguityDetected: err.ambiguityDetected,
      errorCode: err.errorCode,
    };
  }
  const status = Number(err?.status || err?.response?.status || (err instanceof AmbiguousOutcomeError ? 504 : 503));
  const body = err?.data || err?.response?.data || err?.originalError?.data;
  const nicErrors = extractNicErrorList(body);
  const firstCode = nicErrors[0]?.ErrorCode || (body?.errorCode ? String(body.errorCode) : undefined);
  const rawMsg =
    nicErrors.map(e => (e.ErrorCode ? `[${e.ErrorCode}] ${e.ErrorMessage}` : e.ErrorMessage)).join("; ") ||
    String(body?.message || body?.ErrorMessage || err?.message || "GSP / IRP request failed");
  const safeMsg = scrubGatewaySecrets(rawMsg, secretValuesFromCreds(creds, authToken));
  const dup = /duplicate\s*irn|already\s*generated|\b2150\b/i.test(`${firstCode || ""} ${safeMsg}`);
  const tokenExpired =
    /\b(GSP752|GSP102|1005)\b/i.test(`${firstCode || ""} ${safeMsg}`) ||
    /token\s*expired|invalid\s*auth\s*token/i.test(safeMsg);
  const authFailure =
    status === 401 ||
    status === 403 ||
    /\b(1001|1002|1003|GSP101|GSP401)\b/i.test(`${firstCode || ""} ${safeMsg}`) ||
    /invalid\s*(username|password|credentials|client)/i.test(safeMsg);
  const ambiguityDetected =
    err instanceof AmbiguousOutcomeError ||
    err?.name === "AmbiguousOutcomeError" ||
    err?.name === "AbortError" ||
    status === 408 ||
    status === 502 ||
    status === 503 ||
    status === 504;
  const retryable = !authFailure && !dup && (status === 429 || ambiguityDetected || status >= 500);
  return {
    msg: safeMsg,
    retryable,
    duplicate: dup,
    status: Number.isFinite(status) ? status : 503,
    authFailure,
    tokenExpired,
    ambiguityDetected,
    errorCode: firstCode,
  };
}

function throwIfNicStatusZero(
  resData: any,
  creds: IrpGatewayCredentials,
  opts?: { isAuthEndpoint?: boolean; treatNotFoundAsNull?: boolean; authToken?: string }
): { notFound?: boolean } {
  if (!resData || typeof resData !== "object") return {};
  const statusVal = resData.Status ?? resData.status;
  if (statusVal !== 0 && statusVal !== "0") return {};
  const nicErrors = extractNicErrorList(resData);
  const joined = nicErrors.map(e => `${e.ErrorCode}:${e.ErrorMessage}`).join(" ");
  if (opts?.treatNotFoundAsNull && (/\b2283\b/.test(joined) || /no\s*(record|irn|data)\s*found/i.test(joined) || nicErrors.length === 0)) {
    return { notFound: true };
  }
  const errObj = new Error(nicErrors.map(e => (e.ErrorCode ? `[${e.ErrorCode}] ${e.ErrorMessage}` : e.ErrorMessage)).join("; ") || "IRP returned failure status");
  (errObj as any).data = resData;
  (errObj as any).status = opts?.isAuthEndpoint ? 401 : 400;
  const info = extractErrorDetails(errObj, creds, opts?.authToken);
  if (info.tokenExpired) {
    const tokErr = new IrpUpstreamError(info.msg, { retryable: true, statusCode: 401, errorCode: info.errorCode });
    (tokErr as any).tokenExpired = true;
    throw tokErr;
  }
  throw new IrpUpstreamError(info.msg, {
    retryable: info.retryable,
    duplicateIrnConflict: info.duplicate,
    statusCode: opts?.isAuthEndpoint ? 401 : info.status,
    authFailure: opts?.isAuthEndpoint ? true : info.authFailure,
    errorCode: info.errorCode,
  });
}

function parseIrnPayload(raw: any): IrnGenerateResponse {
  const d = raw?.data ?? raw?.Data ?? raw;
  const core = validateGenuineIrnBundle({
    irn: d?.Irn ?? d?.irn,
    ackNo: d?.AckNo ?? d?.ackNo,
    ackDt: d?.AckDt ?? d?.ackDt,
    signedQrCode: d?.SignedQRCode ?? d?.signedQrCode,
  });
  const ewbNo = d?.EwbNo ?? d?.ewbNo;
  const ewb = ewbNo
    ? validateGenuineEwbBundle({
        ewbNo,
        ewbDate: d?.EwbDt ?? d?.ewbDate ?? core.ackDt,
        validUntil: d?.EwbValidTill ?? d?.validUntil,
      })
    : undefined;
  return {
    ...core,
    ...(typeof (d?.SignedInvoice ?? d?.signedInvoice) === "string" ? { signedInvoice: d.SignedInvoice ?? d.signedInvoice } : {}),
    ...(ewb ? { ewbNo: ewb.ewbNo, ewbDate: ewb.ewbDate, validUntil: ewb.validUntil } : {}),
  };
}

const genericHttpAdapter: IrpGspAdapter = {
  async generateIrn(creds, payload, idempotencyKey) {
    const base = await prepareApprovedEndpoint(creds);
    try {
      const res = await resilientHttpClient.request<any>(`${base}/eicore/v1.03/Invoice`, {
        provider: `gst-irp:${creds.providerType}`,
        method: "POST",
        headers: buildAuthHeaders(creds, idempotencyKey),
        body: payload,
        timeoutMs: 12000,
        totalTimeoutMs: 13000,
        maxRetries: 0,
        rejectRedirects: true,
        idempotencyKey,
        isIdempotent: false,
      });
      throwIfNicStatusZero(res.data, creds);
      return parseIrnPayload(res.data);
    } catch (err) {
      if (err instanceof CommandError) throw err;
      const info = extractErrorDetails(err, creds);
      throw new IrpUpstreamError(info.msg, {
        retryable: info.retryable,
        duplicateIrnConflict: info.duplicate,
        statusCode: info.status,
        authFailure: info.authFailure,
        ambiguityDetected: info.ambiguityDetected,
        errorCode: info.errorCode,
      });
    }
  },

  async getIrnByDoc(creds, doc) {
    const base = await prepareApprovedEndpoint(creds);
    const params = new URLSearchParams({ doctype: doc.docType, docnum: doc.docNo, docdate: doc.docDateSlash });
    try {
      const res = await resilientHttpClient.request<any>(`${base}/eicore/v1.03/Invoice/irnbydocdetails?${params}`, {
        provider: `gst-irp:${creds.providerType}`,
        method: "GET",
        headers: buildAuthHeaders(creds),
        timeoutMs: 10000,
        totalTimeoutMs: 18000,
        rejectRedirects: true,
        isIdempotent: true,
      });
      if (!res.data) return null;
      const checked = throwIfNicStatusZero(res.data, creds, { treatNotFoundAsNull: true });
      if (checked.notFound) return null;
      return parseIrnPayload(res.data);
    } catch (err) {
      if ((err as { status?: number })?.status === 404) return null;
      if (err instanceof CommandError) throw err;
      const info = extractErrorDetails(err, creds);
      throw new IrpUpstreamError(info.msg, {
        retryable: info.retryable,
        statusCode: info.status,
        authFailure: info.authFailure,
        ambiguityDetected: info.ambiguityDetected,
        errorCode: info.errorCode,
      });
    }
  },

  async cancelIrn(creds, params) {
    const base = await prepareApprovedEndpoint(creds);
    try {
      const res = await resilientHttpClient.request<any>(`${base}/eicore/v1.03/Invoice/Cancel`, {
        provider: `gst-irp:${creds.providerType}`,
        method: "POST",
        headers: buildAuthHeaders(creds),
        body: { Irn: params.irn, CnlRsn: params.cancelReasonCode, CnlRem: params.cancelRemarks },
        timeoutMs: 10000,
        totalTimeoutMs: 11000,
        maxRetries: 0,
        rejectRedirects: true,
        isIdempotent: false,
      });
      throwIfNicStatusZero(res.data, creds);
      const d = res.data?.data ?? res.data?.Data ?? res.data;
      return { irn: String(d?.Irn || params.irn), cancelDate: String(d?.CancelDate || new Date().toISOString()) };
    } catch (err) {
      if (err instanceof CommandError) throw err;
      const info = extractErrorDetails(err, creds);
      throw new IrpUpstreamError(info.msg, {
        retryable: info.retryable,
        statusCode: info.status,
        authFailure: info.authFailure,
        ambiguityDetected: info.ambiguityDetected,
        errorCode: info.errorCode,
      });
    }
  },

  async generateEwayBill(creds, payload, idempotencyKey) {
    const base = await prepareApprovedEndpoint(creds);
    try {
      const res = await resilientHttpClient.request<any>(`${base}/ewaybill/v1.03/genewaybill`, {
        provider: `gst-ewb:${creds.providerType}`,
        method: "POST",
        headers: buildAuthHeaders(creds, idempotencyKey),
        body: payload,
        timeoutMs: 12000,
        totalTimeoutMs: 13000,
        maxRetries: 0,
        rejectRedirects: true,
        idempotencyKey,
        isIdempotent: false,
      });
      throwIfNicStatusZero(res.data, creds);
      const d = res.data?.data ?? res.data?.Data ?? res.data;
      return validateGenuineEwbBundle({
        ewbNo: d?.ewayBillNo ?? d?.EwbNo ?? d?.ewbNo,
        ewbDate: d?.ewayBillDate ?? d?.EwbDt ?? d?.ewbDate ?? new Date().toISOString(),
        validUntil: d?.validUpto ?? d?.EwbValidTill ?? d?.validUntil,
      });
    } catch (err) {
      if (err instanceof CommandError) throw err;
      const info = extractErrorDetails(err, creds);
      throw new IrpUpstreamError(info.msg, {
        retryable: info.retryable,
        statusCode: info.status,
        authFailure: info.authFailure,
        ambiguityDetected: info.ambiguityDetected,
        errorCode: info.errorCode,
      });
    }
  },

  async updateEwbPartB(creds, params) {
    const base = await prepareApprovedEndpoint(creds);
    const modeMap: Record<TransportMode, string> = { road: "1", rail: "2", air: "3", ship: "4" };
    try {
      const res = await resilientHttpClient.request<any>(`${base}/ewaybill/v1.03/updatevehl`, {
        provider: `gst-ewb:${creds.providerType}`,
        method: "POST",
        headers: buildAuthHeaders(creds),
        body: {
          ewbNo: Number(params.ewbNo),
          ...(params.vehicleNo ? { vehicleNo: params.vehicleNo } : {}),
          transMode: modeMap[params.transMode],
          ...(params.transDocNo ? { transDocNo: params.transDocNo } : {}),
          ...(params.transDocDate ? { transDocDate: params.transDocDate } : {}),
          reasonCode: params.reasonCode || "4",
          reasonRem: params.reasonRem || "Updated conveyance prior to dispatch",
        },
        timeoutMs: 10000,
        totalTimeoutMs: 11000,
        maxRetries: 0,
        rejectRedirects: true,
        isIdempotent: false,
      });
      throwIfNicStatusZero(res.data, creds);
      const d = res.data?.data ?? res.data;
      return {
        ewbNo: params.ewbNo,
        validUntil: d?.validUpto ?? d?.validUntil,
        updatedDate: String(d?.vehUpdDate ?? new Date().toISOString()),
      };
    } catch (err) {
      if (err instanceof CommandError) throw err;
      const info = extractErrorDetails(err, creds);
      throw new IrpUpstreamError(info.msg, {
        retryable: info.retryable,
        statusCode: info.status,
        authFailure: info.authFailure,
        ambiguityDetected: info.ambiguityDetected,
        errorCode: info.errorCode,
      });
    }
  },

  async cancelEwayBill(creds, params) {
    const base = await prepareApprovedEndpoint(creds);
    try {
      const res = await resilientHttpClient.request<any>(`${base}/ewaybill/v1.03/cancel`, {
        provider: `gst-ewb:${creds.providerType}`,
        method: "POST",
        headers: buildAuthHeaders(creds),
        body: { ewbNo: Number(params.ewbNo), cancelRsnCode: Number(params.cancelReasonCode), cancelRmrk: params.cancelRemarks },
        timeoutMs: 10000,
        totalTimeoutMs: 11000,
        maxRetries: 0,
        rejectRedirects: true,
        isIdempotent: false,
      });
      throwIfNicStatusZero(res.data, creds);
      const d = res.data?.data ?? res.data;
      return { ewbNo: params.ewbNo, cancelDate: String(d?.cancelDate ?? new Date().toISOString()) };
    } catch (err) {
      if (err instanceof CommandError) throw err;
      const info = extractErrorDetails(err, creds);
      throw new IrpUpstreamError(info.msg, {
        retryable: info.retryable,
        statusCode: info.status,
        authFailure: info.authFailure,
        ambiguityDetected: info.ambiguityDetected,
        errorCode: info.errorCode,
      });
    }
  },
};

let overrideAdapter: IrpGspAdapter | null = null;

/** NIC IRP v1.03 RSA-2048 AppKey + AES-256 SEK cryptographic helpers. */
export function encryptNicAppKeyWithPublicKey(appKey32Bytes: Buffer, publicKeyPem: string): string {
  return crypto
    .publicEncrypt({ key: publicKeyPem, padding: crypto.constants.RSA_PKCS1_PADDING }, appKey32Bytes)
    .toString("base64");
}

export function decryptNicSekWithAppKey(encryptedSekBase64: string, appKey32Bytes: Buffer): Buffer {
  const decipher = crypto.createDecipheriv("aes-256-ecb", appKey32Bytes, null);
  return Buffer.concat([decipher.update(Buffer.from(encryptedSekBase64, "base64")), decipher.final()]);
}

export function encryptNicPayloadWithSek(payload: Record<string, unknown>, sek32Bytes: Buffer): string {
  const cipher = crypto.createCipheriv("aes-256-ecb", sek32Bytes, null);
  return Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]).toString("base64");
}

export function decryptNicPayloadWithSek<T = Record<string, unknown>>(encryptedDataBase64: string, sek32Bytes: Buffer): T {
  const decipher = crypto.createDecipheriv("aes-256-ecb", sek32Bytes, null);
  const plain = Buffer.concat([decipher.update(Buffer.from(encryptedDataBase64, "base64")), decipher.final()]).toString("utf8");
  return JSON.parse(plain) as T;
}

function cleartaxHeaders(creds: IrpGatewayCredentials, idempotencyKey?: string) {
  return {
    "Content-Type": "application/json",
    "X-Cleartax-Auth-Token": creds.clientSecret,
    gstin: creds.gstin,
    ...(idempotencyKey ? { "X-Request-ID": idempotencyKey } : {}),
  };
}

function parseCleartaxRow(raw: any) {
  const first = Array.isArray(raw) ? raw[0]?.govt_response : raw?.govt_response ?? raw;
  if (first?.Success === "N" || first?.ErrorDetails?.length) {
    const err = new Error(extractNicErrorList(first).map(e => `[${e.ErrorCode}] ${e.ErrorMessage}`).join("; ") || "ClearTax IRP request failed");
    (err as any).data = first;
    (err as any).status = 400;
    throw err;
  }
  return first;
}

const cleartaxAdapter: IrpGspAdapter = {
  async generateIrn(creds, payload, idempotencyKey) {
    const base = await prepareApprovedEndpoint(creds);
    try {
      const res = await resilientHttpClient.request<any>(`${base}/eInvoice/v2/eInvoice/generate`, {
        provider: "gst-irp:cleartax_compatible",
        method: "PUT",
        headers: cleartaxHeaders(creds, idempotencyKey),
        body: [{ transaction: payload }],
        timeoutMs: 12000,
        totalTimeoutMs: 13000,
        maxRetries: 0,
        rejectRedirects: true,
        idempotencyKey,
        isIdempotent: false,
      });
      return parseIrnPayload(parseCleartaxRow(res.data));
    } catch (err) {
      if (err instanceof CommandError) throw err;
      const info = extractErrorDetails(err, creds);
      throw new IrpUpstreamError(info.msg, {
        retryable: info.retryable,
        duplicateIrnConflict: info.duplicate,
        statusCode: info.status,
        authFailure: info.authFailure,
        ambiguityDetected: info.ambiguityDetected,
        errorCode: info.errorCode,
      });
    }
  },

  async getIrnByDoc(creds, doc) {
    const base = await prepareApprovedEndpoint(creds);
    const params = new URLSearchParams({
      documentType: doc.docType,
      documentNumber: doc.docNo,
      documentDate: doc.docDateSlash,
    });
    try {
      const res = await resilientHttpClient.request<any>(`${base}/eInvoice/v2/eInvoice/byDocDetails?${params}`, {
        provider: "gst-irp:cleartax_compatible",
        method: "GET",
        headers: cleartaxHeaders(creds),
        timeoutMs: 10000,
        totalTimeoutMs: 18000,
        rejectRedirects: true,
        isIdempotent: true,
      });
      if (!res.data) return null;
      const first = Array.isArray(res.data) ? res.data[0]?.govt_response : res.data?.govt_response ?? res.data;
      if (!first || first?.Success === "N") {
        const nicErrors = extractNicErrorList(first);
        if (nicErrors.length === 0 || nicErrors.some(e => e.ErrorCode === "2283")) return null;
      }
      return parseIrnPayload(parseCleartaxRow(res.data));
    } catch (err) {
      if ((err as { status?: number })?.status === 404) return null;
      if (err instanceof CommandError) throw err;
      const info = extractErrorDetails(err, creds);
      throw new IrpUpstreamError(info.msg, {
        retryable: info.retryable,
        statusCode: info.status,
        authFailure: info.authFailure,
        ambiguityDetected: info.ambiguityDetected,
        errorCode: info.errorCode,
      });
    }
  },

  async cancelIrn(creds, params) {
    const base = await prepareApprovedEndpoint(creds);
    try {
      const res = await resilientHttpClient.request<any>(`${base}/eInvoice/v2/eInvoice/cancel`, {
        provider: "gst-irp:cleartax_compatible",
        method: "PUT",
        headers: cleartaxHeaders(creds),
        body: [{ irn: params.irn, CnlRsn: params.cancelReasonCode, CnlRem: params.cancelRemarks }],
        timeoutMs: 10000,
        totalTimeoutMs: 11000,
        maxRetries: 0,
        rejectRedirects: true,
        isIdempotent: false,
      });
      const d = parseCleartaxRow(res.data);
      return { irn: String(d?.Irn || params.irn), cancelDate: String(d?.CancelDate || new Date().toISOString()) };
    } catch (err) {
      if (err instanceof CommandError) throw err;
      const info = extractErrorDetails(err, creds);
      throw new IrpUpstreamError(info.msg, {
        retryable: info.retryable,
        statusCode: info.status,
        authFailure: info.authFailure,
        ambiguityDetected: info.ambiguityDetected,
        errorCode: info.errorCode,
      });
    }
  },

  async generateEwayBill(creds, payload, idempotencyKey) {
    const base = await prepareApprovedEndpoint(creds);
    try {
      const res = await resilientHttpClient.request<any>(`${base}/eInvoice/v2/eInvoice/ewaybill`, {
        provider: "gst-ewb:cleartax_compatible",
        method: "POST",
        headers: cleartaxHeaders(creds, idempotencyKey),
        body: [payload],
        timeoutMs: 12000,
        totalTimeoutMs: 13000,
        maxRetries: 0,
        rejectRedirects: true,
        idempotencyKey,
        isIdempotent: false,
      });
      const d = parseCleartaxRow(res.data);
      return validateGenuineEwbBundle({
        ewbNo: d?.EwbNo ?? d?.ewayBillNo ?? d?.ewbNo,
        ewbDate: d?.EwbDt ?? d?.ewayBillDate ?? d?.ewbDate ?? new Date().toISOString(),
        validUntil: d?.EwbValidTill ?? d?.validUpto ?? d?.validUntil,
      });
    } catch (err) {
      if (err instanceof CommandError) throw err;
      const info = extractErrorDetails(err, creds);
      throw new IrpUpstreamError(info.msg, {
        retryable: info.retryable,
        statusCode: info.status,
        authFailure: info.authFailure,
        ambiguityDetected: info.ambiguityDetected,
        errorCode: info.errorCode,
      });
    }
  },

  async updateEwbPartB(creds, params) {
    const base = await prepareApprovedEndpoint(creds);
    const modeMap: Record<TransportMode, string> = { road: "1", rail: "2", air: "3", ship: "4" };
    try {
      const res = await resilientHttpClient.request<any>(`${base}/eWaybill/v2/eWaybill/updatePartB`, {
        provider: "gst-ewb:cleartax_compatible",
        method: "POST",
        headers: cleartaxHeaders(creds),
        body: {
          ewbNumber: Number(params.ewbNo),
          ...(params.vehicleNo ? { vehicleNumber: params.vehicleNo } : {}),
          transportMode: modeMap[params.transMode],
          ...(params.transDocNo ? { transDocNo: params.transDocNo } : {}),
          ...(params.transDocDate ? { transDocDate: params.transDocDate } : {}),
          reasonCode: params.reasonCode || "4",
          reasonRemark: params.reasonRem || "Updated conveyance prior to dispatch",
        },
        timeoutMs: 10000,
        totalTimeoutMs: 11000,
        maxRetries: 0,
        rejectRedirects: true,
        isIdempotent: false,
      });
      const d = parseCleartaxRow(res.data);
      return {
        ewbNo: params.ewbNo,
        validUntil: d?.validUpto ?? d?.ValidUpto ?? d?.validUntil,
        updatedDate: String(d?.vehUpdDate ?? d?.UpdatedDate ?? new Date().toISOString()),
      };
    } catch (err) {
      if (err instanceof CommandError) throw err;
      const info = extractErrorDetails(err, creds);
      throw new IrpUpstreamError(info.msg, {
        retryable: info.retryable,
        statusCode: info.status,
        authFailure: info.authFailure,
        ambiguityDetected: info.ambiguityDetected,
        errorCode: info.errorCode,
      });
    }
  },

  async cancelEwayBill(creds, params) {
    const base = await prepareApprovedEndpoint(creds);
    try {
      const res = await resilientHttpClient.request<any>(`${base}/eWaybill/v2/eWaybill/cancel`, {
        provider: "gst-ewb:cleartax_compatible",
        method: "POST",
        headers: cleartaxHeaders(creds),
        body: {
          ewbNumber: Number(params.ewbNo),
          cancelReasonCode: Number(params.cancelReasonCode),
          cancelRemark: params.cancelRemarks,
        },
        timeoutMs: 10000,
        totalTimeoutMs: 11000,
        maxRetries: 0,
        rejectRedirects: true,
        isIdempotent: false,
      });
      const d = parseCleartaxRow(res.data);
      return { ewbNo: params.ewbNo, cancelDate: String(d?.cancelDate ?? d?.CancelDate ?? new Date().toISOString()) };
    } catch (err) {
      if (err instanceof CommandError) throw err;
      const info = extractErrorDetails(err, creds);
      throw new IrpUpstreamError(info.msg, {
        retryable: info.retryable,
        statusCode: info.status,
        authFailure: info.authFailure,
        ambiguityDetected: info.ambiguityDetected,
        errorCode: info.errorCode,
      });
    }
  },
};

interface CachedNicSession {
  authToken: string;
  sek: Buffer;
  expiresAtMs: number;
}

const nicSessionCache = new Map<string, CachedNicSession>();

export function clearNicSessionCacheForTesting() {
  if (process.env.NODE_ENV === "production") {
    throw new Error("Clearing NIC session cache for tests is not allowed in production");
  }
  nicSessionCache.clear();
}

function nicSessionKey(creds: IrpGatewayCredentials, base: string): string {
  return `${creds.environment}|${base}|${creds.gstin}|${creds.username}|${creds.clientId}`;
}

function parseNicTokenExpiryMs(rawExpiry: unknown): number {
  if (typeof rawExpiry === "string" && rawExpiry.trim()) {
    const clean = rawExpiry.trim().replace(" ", "T");
    const parsed = Date.parse(clean.includes("+") || clean.endsWith("Z") ? clean : `${clean}+05:30`);
    if (Number.isFinite(parsed)) {
      return parsed - 5 * 60_000;
    }
  }
  return Date.now() + 5 * 3600_000;
}

async function authenticateNicSession(creds: IrpGatewayCredentials, base: string, forceRefresh: boolean): Promise<CachedNicSession> {
  const key = nicSessionKey(creds, base);
  if (!forceRefresh) {
    const existing = nicSessionCache.get(key);
    if (existing && existing.expiresAtMs > Date.now()) {
      return existing;
    }
  } else {
    nicSessionCache.delete(key);
  }

  const publicKeyPem = process.env.NIC_IRP_PUBLIC_KEY_PEM || DEFAULT_NIC_IRP_PUBLIC_KEY_PEM;
  const appKey = crypto.randomBytes(32);
  let authRes: { data: any };
  try {
    authRes = await resilientHttpClient.request<any>(`${base}/eivital/v1.04/auth`, {
      provider: "gst-irp:nic_irp_v1",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
      },
      body: {
        Data: {
          UserName: creds.username,
          Password: creds.password,
          AppKey: encryptNicAppKeyWithPublicKey(appKey, publicKeyPem),
          ForceRefreshAccessToken: forceRefresh,
        },
      },
      timeoutMs: 10000,
      totalTimeoutMs: 11000,
      maxRetries: 0,
      rejectRedirects: true,
      isIdempotent: false,
    });
  } catch (err) {
    if (err instanceof CommandError) throw err;
    const info = extractErrorDetails(err, creds);
    throw new IrpUpstreamError(info.msg, {
      retryable: info.retryable,
      statusCode: info.status === 503 ? 503 : 401,
      authFailure: info.authFailure || info.status === 401 || info.status === 403,
      ambiguityDetected: info.ambiguityDetected,
      errorCode: info.errorCode,
    });
  }

  throwIfNicStatusZero(authRes.data, creds, { isAuthEndpoint: true });
  const encryptedSek = authRes.data?.Data?.Sek;
  const authToken = String(authRes.data?.Data?.AuthToken || "").trim();
  if (!encryptedSek || !authToken) {
    throw new IrpUpstreamError("NIC IRP authentication succeeded without AuthToken or Sek", {
      retryable: false,
      authFailure: true,
      statusCode: 401,
    });
  }
  const sek = decryptNicSekWithAppKey(String(encryptedSek), appKey);
  const session: CachedNicSession = {
    authToken,
    sek,
    expiresAtMs: parseNicTokenExpiryMs(authRes.data?.Data?.TokenExpiry),
  };
  nicSessionCache.set(key, session);
  return session;
}

function buildNicCoreHeaders(creds: IrpGatewayCredentials, session: CachedNicSession, idempotencyKey?: string) {
  return {
    "Content-Type": "application/json",
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    gstin: creds.gstin,
    user_name: creds.username,
    AuthToken: session.authToken,
    ...(idempotencyKey ? { "X-Request-ID": idempotencyKey } : {}),
  };
}

function unwrapNicEncryptedData<T = any>(resData: any, session: CachedNicSession, creds: IrpGatewayCredentials, opts?: { treatNotFoundAsNull?: boolean }): T | null {
  const checked = throwIfNicStatusZero(resData, creds, { treatNotFoundAsNull: opts?.treatNotFoundAsNull, authToken: session.authToken });
  if (checked.notFound) return null;
  if (typeof resData?.Data === "string" && resData.Data.trim()) {
    return decryptNicPayloadWithSek<T>(resData.Data, session.sek);
  }
  return (resData?.Data ?? resData) as T;
}

async function runWithNicSession<T>(
  creds: IrpGatewayCredentials,
  fn: (base: string, session: CachedNicSession) => Promise<T>
): Promise<T> {
  const base = await prepareApprovedEndpoint(creds);
  let session = await authenticateNicSession(creds, base, false);
  try {
    return await fn(base, session);
  } catch (err: any) {
    if (err instanceof CommandError) throw err;
    const info = extractErrorDetails(err, creds, session.authToken);
    if (err?.tokenExpired || info.tokenExpired || info.status === 401) {
      session = await authenticateNicSession(creds, base, true);
      try {
        return await fn(base, session);
      } catch (retryErr: any) {
        if (retryErr instanceof CommandError) throw retryErr;
        const retryInfo = extractErrorDetails(retryErr, creds, session.authToken);
        throw new IrpUpstreamError(retryInfo.msg, {
          retryable: retryInfo.retryable,
          duplicateIrnConflict: retryInfo.duplicate,
          statusCode: retryInfo.status,
          authFailure: retryInfo.authFailure || retryInfo.status === 401,
          ambiguityDetected: retryInfo.ambiguityDetected,
          errorCode: retryInfo.errorCode,
        });
      }
    }
    throw new IrpUpstreamError(info.msg, {
      retryable: info.retryable,
      duplicateIrnConflict: info.duplicate,
      statusCode: info.status,
      authFailure: info.authFailure,
      ambiguityDetected: info.ambiguityDetected,
      errorCode: info.errorCode,
    });
  }
}

const nicIrpV1Adapter: IrpGspAdapter = {
  async generateIrn(creds, payload, idempotencyKey) {
    return runWithNicSession(creds, async (base, session) => {
      const encData = encryptNicPayloadWithSek(payload, session.sek);
      const res = await resilientHttpClient.request<any>(`${base}/eicore/v1.03/Invoice`, {
        provider: "gst-irp:nic_irp_v1",
        method: "POST",
        headers: buildNicCoreHeaders(creds, session, idempotencyKey),
        body: { Data: encData },
        timeoutMs: 12000,
        totalTimeoutMs: 13000,
        maxRetries: 0,
        rejectRedirects: true,
        idempotencyKey,
        isIdempotent: false,
      });
      const decrypted = unwrapNicEncryptedData(res.data, session, creds);
      return parseIrnPayload(decrypted);
    });
  },

  async getIrnByDoc(creds, doc) {
    try {
      return await runWithNicSession(creds, async (base, session) => {
        const params = new URLSearchParams({ doctype: doc.docType, docnum: doc.docNo, docdate: doc.docDateSlash });
        const res = await resilientHttpClient.request<any>(`${base}/eicore/v1.03/Invoice/irnbydocdetails?${params}`, {
          provider: "gst-irp:nic_irp_v1",
          method: "GET",
          headers: buildNicCoreHeaders(creds, session),
          timeoutMs: 10000,
          totalTimeoutMs: 18000,
          rejectRedirects: true,
          isIdempotent: true,
        });
        const decrypted = unwrapNicEncryptedData(res.data, session, creds, { treatNotFoundAsNull: true });
        if (!decrypted) return null;
        return parseIrnPayload(decrypted);
      });
    } catch (err: any) {
      if (err?.statusCode === 404 || err?.status === 404) return null;
      throw err;
    }
  },

  async cancelIrn(creds, params) {
    return runWithNicSession(creds, async (base, session) => {
      const encData = encryptNicPayloadWithSek(
        { Irn: params.irn, CnlRsn: params.cancelReasonCode, CnlRem: params.cancelRemarks },
        session.sek
      );
      const res = await resilientHttpClient.request<any>(`${base}/eicore/v1.03/Invoice/Cancel`, {
        provider: "gst-irp:nic_irp_v1",
        method: "POST",
        headers: buildNicCoreHeaders(creds, session),
        body: { Data: encData },
        timeoutMs: 10000,
        totalTimeoutMs: 11000,
        maxRetries: 0,
        rejectRedirects: true,
        isIdempotent: false,
      });
      const d = unwrapNicEncryptedData<any>(res.data, session, creds) || {};
      return { irn: String(d?.Irn || params.irn), cancelDate: String(d?.CancelDate || new Date().toISOString()) };
    });
  },

  async generateEwayBill(creds, payload, idempotencyKey) {
    return runWithNicSession(creds, async (base, session) => {
      const encData = encryptNicPayloadWithSek(payload, session.sek);
      const res = await resilientHttpClient.request<any>(`${base}/eicore/v1.03/EWAYBILL`, {
        provider: "gst-ewb:nic_irp_v1",
        method: "POST",
        headers: buildNicCoreHeaders(creds, session, idempotencyKey),
        body: { Data: encData },
        timeoutMs: 12000,
        totalTimeoutMs: 13000,
        maxRetries: 0,
        rejectRedirects: true,
        idempotencyKey,
        isIdempotent: false,
      });
      const d = unwrapNicEncryptedData<any>(res.data, session, creds) || {};
      return validateGenuineEwbBundle({
        ewbNo: d?.EwbNo ?? d?.ewayBillNo ?? d?.ewbNo,
        ewbDate: d?.EwbDt ?? d?.ewayBillDate ?? d?.ewbDate ?? new Date().toISOString(),
        validUntil: d?.EwbValidTill ?? d?.validUpto ?? d?.validUntil,
      });
    });
  },

  async updateEwbPartB(creds, params) {
    const modeMap: Record<TransportMode, string> = { road: "1", rail: "2", air: "3", ship: "4" };
    return runWithNicSession(creds, async (base, session) => {
      const encData = encryptNicPayloadWithSek(
        {
          ewbNo: Number(params.ewbNo),
          ...(params.vehicleNo ? { vehicleNo: params.vehicleNo } : {}),
          transMode: modeMap[params.transMode],
          ...(params.transDocNo ? { transDocNo: params.transDocNo } : {}),
          ...(params.transDocDate ? { transDocDate: params.transDocDate } : {}),
          reasonCode: params.reasonCode || "4",
          reasonRem: params.reasonRem || "Updated conveyance prior to dispatch",
        },
        session.sek
      );
      const res = await resilientHttpClient.request<any>(`${base}/eiewb/v1.03/ewaybill/updatePartB`, {
        provider: "gst-ewb:nic_irp_v1",
        method: "POST",
        headers: buildNicCoreHeaders(creds, session),
        body: { Data: encData },
        timeoutMs: 10000,
        totalTimeoutMs: 11000,
        maxRetries: 0,
        rejectRedirects: true,
        isIdempotent: false,
      });
      const d = unwrapNicEncryptedData<any>(res.data, session, creds) || {};
      return {
        ewbNo: params.ewbNo,
        validUntil: d?.validUpto ?? d?.ValidUpto ?? d?.validUntil,
        updatedDate: String(d?.vehUpdDate ?? d?.UpdatedDate ?? new Date().toISOString()),
      };
    });
  },

  async cancelEwayBill(creds, params) {
    return runWithNicSession(creds, async (base, session) => {
      const encData = encryptNicPayloadWithSek(
        { ewbNo: Number(params.ewbNo), cancelRsnCode: Number(params.cancelReasonCode), cancelRmrk: params.cancelRemarks },
        session.sek
      );
      const res = await resilientHttpClient.request<any>(`${base}/eiewb/v1.03/ewaybill/cancel`, {
        provider: "gst-ewb:nic_irp_v1",
        method: "POST",
        headers: buildNicCoreHeaders(creds, session),
        body: { Data: encData },
        timeoutMs: 10000,
        totalTimeoutMs: 11000,
        maxRetries: 0,
        rejectRedirects: true,
        isIdempotent: false,
      });
      const d = unwrapNicEncryptedData<any>(res.data, session, creds) || {};
      return { ewbNo: params.ewbNo, cancelDate: String(d?.cancelDate ?? d?.CancelDate ?? new Date().toISOString()) };
    });
  },
};

/** Test / local sandbox harness hook; never generates or fakes IRNs in production code. */
export function setIrpGspAdapterForTesting(adapter: IrpGspAdapter | null) {
  if (process.env.NODE_ENV === "production" && adapter !== null) {
    throw new Error("Testing IRP/GSP adapter overrides are not permitted in production");
  }
  overrideAdapter = adapter;
}

export function getIrpGspAdapter(providerType?: IrpGatewayCredentials["providerType"]): IrpGspAdapter {
  if (overrideAdapter) return overrideAdapter;
  if (providerType === "nic_irp_v1") return nicIrpV1Adapter;
  if (providerType === "cleartax_compatible") return cleartaxAdapter;
  return genericHttpAdapter;
}
