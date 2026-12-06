import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import { AmbiguousOutcomeError, resilientHttpClient } from "../../utilities/resilientHttpClient.ts";
import {
  assertPublicEgressHost,
  getApprovedProviderHosts,
  scrubGatewaySecrets,
  validateApprovedGatewayUrl,
  type ComplianceProviderType,
} from "../../utilities/pharmacyGatewaySecurity.ts";
import { CommandError } from "../CommandReceiptService.ts";
import {
  resolveNicAuthPublicKeyPem,
  validateGenuineEwbBundle,
  validateGenuineIrnBundle,
  type TransportMode,
} from "../../utilities/pharmacyCompliance.ts";

export interface IrpGatewayCredentials {
  providerType: ComplianceProviderType;
  environment: "sandbox" | "production";
  baseUrl: string;
  ewbBaseUrl?: string;
  irpPreference?: "auto" | "1" | "2";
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
  status?: string;
}

export interface EwbExtendValidityParams {
  ewbNo: string;
  vehicleNo?: string;
  fromPlace: string;
  fromState: number;
  remainingDistance: number;
  transDocNo?: string;
  transDocDate?: string;
  transMode: TransportMode;
  extnRsnCode: string;
  extnRemarks: string;
  transitType?: "R" | "W" | "O";
  consignmentStatus?: "M" | "T";
}

export interface ConnectionTestResult {
  ok: boolean;
  latencyMs: number;
  endpointTested: string;
  tokenExpiresAt?: string;
  publicKeySource?: string;
  message: string;
  operationsChecked: string[];
}

export type ProviderOperationKey =
  | "testConnection"
  | "generateIrn"
  | "getIrnByDoc"
  | "cancelIrn"
  | "generateEwbByIrn"
  | "getEwbByIrn"
  | "generateEwbStandalone"
  | "getEwbByDoc"
  | "getEwayBill"
  | "updateEwbPartB"
  | "extendEwbValidity"
  | "cancelEwb";

export interface ProviderCapabilityEntry {
  providerType: ComplianceProviderType;
  displayName: string;
  integrationRoute: "direct_irp" | "gsp_passthrough" | "gsp_saas_api" | "custom_rest_bridge";
  recommendedFor: string;
  authMechanism: string;
  encryptionScheme: string;
  staticIpRequiredByTenant: boolean;
  turnoverEligibility: string;
  pricingModel: string;
  credentialMapping: {
    clientIdLabel: string;
    clientSecretLabel: string;
    usernameLabel: string;
    passwordLabel: string;
    ewbBaseUrlSupported: boolean;
    irpPreferenceSupported: boolean;
  };
  approvedHosts: {
    sandbox: string[];
    production: string[];
  };
  operations: Record<
    ProviderOperationKey,
    { supported: boolean; status: "verified" | "conditional" | "unsupported"; note?: string }
  >;
  caveats: string[];
}

export interface ProviderHttpTrace {
  httpMethod?: string;
  endpointHost?: string;
  endpointPath?: string;
  httpStatus?: number;
  tokenRefreshed?: boolean;
}

const traceStore = new AsyncLocalStorage<ProviderHttpTrace>();

export async function runWithProviderTrace<T>(fn: () => Promise<T>): Promise<{ result?: T; error?: any; trace: ProviderHttpTrace }> {
  const trace: ProviderHttpTrace = {};
  try {
    const result = await traceStore.run(trace, fn);
    return { result, trace };
  } catch (error) {
    return { error, trace };
  }
}

function recordHttpTrace(patch: Partial<ProviderHttpTrace>) {
  const store = traceStore.getStore();
  if (!store) return;
  Object.assign(store, patch);
}

export interface IrpGspAdapter {
  testConnection?(creds: IrpGatewayCredentials): Promise<ConnectionTestResult>;
  generateIrn(creds: IrpGatewayCredentials, payload: Record<string, unknown>, idempotencyKey: string): Promise<IrnGenerateResponse>;
  getIrnByDoc(creds: IrpGatewayCredentials, doc: { docType: "INV" | "CRN" | "DBN"; docNo: string; docDateSlash: string }): Promise<IrnGenerateResponse | null>;
  cancelIrn(creds: IrpGatewayCredentials, params: { irn: string; cancelReasonCode: "1" | "2" | "3" | "4"; cancelRemarks: string }): Promise<{ irn: string; cancelDate: string }>;
  generateEwayBill(creds: IrpGatewayCredentials, payload: Record<string, unknown>, idempotencyKey: string): Promise<EwbGenerateResponse>;
  generateEwayBillByIrn?(
    creds: IrpGatewayCredentials,
    payload: Record<string, unknown>,
    idempotencyKey: string,
  ): Promise<EwbGenerateResponse>;
  getEwbByIrn?(creds: IrpGatewayCredentials, irn: string): Promise<EwbGenerateResponse | null>;
  getEwbByDoc?(
    creds: IrpGatewayCredentials,
    doc: { docType: "INV" | "BIL" | "CHL"; docNo: string; docDateSlash: string },
  ): Promise<EwbGenerateResponse | null>;
  getEwayBill?(creds: IrpGatewayCredentials, ewbNo: string): Promise<EwbGenerateResponse | null>;
  updateEwbPartB(
    creds: IrpGatewayCredentials,
    params: {
      ewbNo: string;
      vehicleNo?: string;
      transMode: TransportMode;
      transDocNo?: string;
      transDocDate?: string;
      fromPlace?: string;
      fromState?: number;
      reasonCode?: string;
      reasonRem?: string;
    },
  ): Promise<{ ewbNo: string; validUntil?: string; updatedDate: string }>;
  extendEwbValidity?(
    creds: IrpGatewayCredentials,
    params: EwbExtendValidityParams,
  ): Promise<{ ewbNo: string; validUntil: string; updatedDate: string }>;
  cancelEwayBill(creds: IrpGatewayCredentials, params: { ewbNo: string; cancelReasonCode: "1" | "2" | "3" | "4"; cancelRemarks: string }): Promise<{ ewbNo: string; cancelDate: string }>;
}

export class IrpUpstreamError extends Error {
  public readonly retryable: boolean;
  public readonly duplicateIrnConflict: boolean;
  public readonly duplicateEwbConflict: boolean;
  public readonly statusCode: number;
  public readonly authFailure: boolean;
  public readonly ambiguityDetected: boolean;
  public readonly errorCode?: string;

  constructor(
    message: string,
    opts: {
      retryable: boolean;
      duplicateIrnConflict?: boolean;
      duplicateEwbConflict?: boolean;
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
    this.duplicateEwbConflict = Boolean(opts.duplicateEwbConflict);
    this.statusCode = opts.statusCode ?? (opts.retryable ? 503 : 409);
    this.authFailure = Boolean(opts.authFailure);
    this.ambiguityDetected = Boolean(opts.ambiguityDetected);
    this.errorCode = opts.errorCode;
  }
}

async function prepareApprovedEndpoint(creds: IrpGatewayCredentials, overrideUrl?: string): Promise<string> {
  const target = overrideUrl?.trim() || creds.baseUrl;
  const base = validateApprovedGatewayUrl(target, creds.providerType, creds.environment);
  await assertPublicEgressHost(new URL(base).hostname);
  return base;
}

async function tracedRequest<T = any>(url: string, options: Parameters<typeof resilientHttpClient.request<T>>[1]) {
  const parsed = new URL(url);
  recordHttpTrace({
    httpMethod: (options.method || "GET").toUpperCase(),
    endpointHost: parsed.hostname,
    endpointPath: `${parsed.pathname}${parsed.search}`.slice(0, 200),
  });
  try {
    const res = await resilientHttpClient.request<T>(url, options);
    recordHttpTrace({ httpStatus: res.status });
    return res;
  } catch (err: any) {
    const status = Number(err?.status || err?.response?.status || err?.statusCode || (err instanceof AmbiguousOutcomeError ? 504 : 503));
    recordHttpTrace({ httpStatus: Number.isFinite(status) ? status : 503 });
    throw err;
  }
}

function buildGenericHeaders(creds: IrpGatewayCredentials, idempotencyKey?: string) {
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

function secretValuesFromCreds(creds: IrpGatewayCredentials, authToken?: string, extraSecret?: string): Array<string | undefined> {
  return [creds.clientSecret, creds.password, authToken, extraSecret];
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
  authToken?: string,
  extraSecret?: string,
): {
  msg: string;
  retryable: boolean;
  duplicate: boolean;
  duplicateEwb: boolean;
  status: number;
  authFailure: boolean;
  tokenExpired: boolean;
  ambiguityDetected: boolean;
  errorCode?: string;
} {
  if (err instanceof IrpUpstreamError) {
    return {
      msg: scrubGatewaySecrets(err.message, secretValuesFromCreds(creds, authToken, extraSecret)),
      retryable: err.retryable,
      duplicate: err.duplicateIrnConflict,
      duplicateEwb: err.duplicateEwbConflict,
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
  const firstCode = nicErrors[0]?.ErrorCode || (body?.errorCode ? String(body.errorCode) : body?.code ? String(body.code) : undefined);
  const rawMsg =
    nicErrors.map(e => (e.ErrorCode ? `[${e.ErrorCode}] ${e.ErrorMessage}` : e.ErrorMessage)).join("; ") ||
    String(body?.message || body?.ErrorMessage || err?.message || "GSP / IRP request failed");
  const safeMsg = scrubGatewaySecrets(rawMsg, secretValuesFromCreds(creds, authToken, extraSecret));
  const combined = `${firstCode || ""} ${safeMsg}`;
  const dup = /duplicate\s*irn|already\s*generated.*irn|\b2150\b/i.test(combined);
  const dupEwb = /\b(604|4002)\b/i.test(combined) || /duplicate\s*ewb|e-?way\s*bill\s*(is\s*)?already\s*generated/i.test(combined);
  const tokenExpired =
    /\b(GSP752|GSP102|1005)\b/i.test(combined) ||
    /token\s*expired|invalid\s*auth\s*token/i.test(safeMsg);
  const authFailure =
    status === 401 ||
    status === 403 ||
    /\b(1001|1002|1003|1006|1013|GSP101|GSP401)\b/i.test(combined) ||
    /invalid\s*(username|password|credentials|client|api\s*key)/i.test(safeMsg);
  const ambiguityDetected =
    err instanceof AmbiguousOutcomeError ||
    err?.name === "AmbiguousOutcomeError" ||
    err?.name === "AbortError" ||
    status === 408 ||
    status === 502 ||
    status === 503 ||
    status === 504;
  const retryable = !authFailure && !dup && !dupEwb && (status === 429 || ambiguityDetected || status >= 500);
  return {
    msg: safeMsg,
    retryable,
    duplicate: dup,
    duplicateEwb: dupEwb,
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
  if (
    opts?.treatNotFoundAsNull &&
    (/\b(2283|312|601|602|603|4013)\b/.test(joined) ||
      /no\s*(record|irn|ewb|e-?way\s*bill|data)\s*found/i.test(joined) ||
      nicErrors.length === 0)
  ) {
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
    duplicateEwbConflict: info.duplicateEwb,
    statusCode: opts?.isAuthEndpoint ? 401 : info.status,
    authFailure: opts?.isAuthEndpoint ? true : info.authFailure,
    errorCode: info.errorCode,
  });
}

function parseEwbPayload(raw: any): EwbGenerateResponse {
  const d = raw?.data ?? raw?.Data ?? raw;
  const valid = validateGenuineEwbBundle({
    ewbNo: d?.ewayBillNo ?? d?.EwbNo ?? d?.ewbNo ?? d?.ewbNumber,
    ewbDate: d?.ewayBillDate ?? d?.EwbDt ?? d?.ewbDate ?? new Date().toISOString(),
    validUntil: d?.validUpto ?? d?.EwbValidTill ?? d?.validUntil ?? d?.valid_upto,
  });
  return {
    ...valid,
    ...(d?.status ? { status: String(d.status) } : {}),
  };
}

function wrapUpstreamError(err: any, creds: IrpGatewayCredentials, authToken?: string, extraSecret?: string): IrpUpstreamError {
  const info = extractErrorDetails(err, creds, authToken, extraSecret);
  return new IrpUpstreamError(info.msg, {
    retryable: info.retryable,
    duplicateIrnConflict: info.duplicate,
    duplicateEwbConflict: info.duplicateEwb,
    statusCode: info.status,
    authFailure: info.authFailure,
    ambiguityDetected: info.ambiguityDetected,
    errorCode: info.errorCode,
  });
}

function parseIrnPayload(raw: any): IrnGenerateResponse {
  const d = raw?.data ?? raw?.Data ?? raw;
  const core = validateGenuineIrnBundle({
    irn: d?.Irn ?? d?.irn,
    ackNo: d?.AckNo ?? d?.ackNo,
    ackDt: d?.AckDt ?? d?.ackDt,
    signedQrCode: d?.SignedQRCode ?? d?.signedQrCode ?? d?.signed_qr_code,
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

function buildUpdatePartBBody(params: Parameters<IrpGspAdapter["updateEwbPartB"]>[1], clearTaxShape = false) {
  const modeMap: Record<TransportMode, string> = { road: "1", rail: "2", air: "3", ship: "4" };
  if (clearTaxShape) {
    return {
      ewbNumber: Number(params.ewbNo),
      ...(params.vehicleNo ? { vehicleNumber: params.vehicleNo } : {}),
      transportMode: modeMap[params.transMode],
      ...(params.transDocNo ? { transDocNo: params.transDocNo } : {}),
      ...(params.transDocDate ? { transDocDate: params.transDocDate } : {}),
      ...(params.fromPlace ? { fromPlace: params.fromPlace.slice(0, 50) } : {}),
      ...(params.fromState ? { fromState: params.fromState } : {}),
      reasonCode: params.reasonCode || "4",
      reasonRemark: (params.reasonRem || "Updated conveyance prior to dispatch").slice(0, 50),
    };
  }
  return {
    ewbNo: Number(params.ewbNo),
    ...(params.vehicleNo ? { vehicleNo: params.vehicleNo } : {}),
    transMode: modeMap[params.transMode],
    ...(params.transDocNo ? { transDocNo: params.transDocNo } : {}),
    ...(params.transDocDate ? { transDocDate: params.transDocDate } : {}),
    ...(params.fromPlace ? { fromPlace: params.fromPlace.slice(0, 50) } : {}),
    ...(params.fromState ? { fromState: params.fromState } : {}),
    reasonCode: params.reasonCode || "4",
    reasonRem: (params.reasonRem || "Updated conveyance prior to dispatch").slice(0, 50),
  };
}

function buildExtendEwbBody(params: EwbExtendValidityParams, clearTaxShape = false) {
  const modeMap: Record<TransportMode, string> = { road: "1", rail: "2", air: "3", ship: "4" };
  if (clearTaxShape) {
    return {
      ewbNumber: Number(params.ewbNo),
      ...(params.vehicleNo ? { vehicleNumber: params.vehicleNo } : {}),
      fromPlace: params.fromPlace.slice(0, 50),
      fromState: params.fromState,
      remainingDistance: params.remainingDistance,
      ...(params.transDocNo ? { transDocNo: params.transDocNo } : {}),
      ...(params.transDocDate ? { transDocDate: params.transDocDate } : {}),
      transportMode: modeMap[params.transMode],
      extnReasonCode: Number(params.extnRsnCode),
      extnRemarks: params.extnRemarks.slice(0, 50),
      ...(params.transitType ? { transitType: params.transitType } : {}),
      consignmentStatus: params.consignmentStatus || "M",
    };
  }
  return {
    ewbNo: Number(params.ewbNo),
    ...(params.vehicleNo ? { vehicleNo: params.vehicleNo } : {}),
    fromPlace: params.fromPlace.slice(0, 50),
    fromState: params.fromState,
    remainingDistance: params.remainingDistance,
    ...(params.transDocNo ? { transDocNo: params.transDocNo } : {}),
    ...(params.transDocDate ? { transDocDate: params.transDocDate } : {}),
    transMode: modeMap[params.transMode],
    extnRsnCode: Number(params.extnRsnCode),
    extnRemarks: params.extnRemarks.slice(0, 50),
    ...(params.transitType ? { transitType: params.transitType } : {}),
    consignmentStatus: params.consignmentStatus || "M",
  };
}

/** Custom REST / ASP Proxy Bridge adapter (for self-hosted or partner proxy implementing NIC paths). */
const genericHttpAdapter: IrpGspAdapter = {
  async testConnection(creds) {
    const start = Date.now();
    const base = await prepareApprovedEndpoint(creds);
    try {
      const params = new URLSearchParams({ doctype: "INV", docnum: "CONNPROBE", docdate: "01/01/2026" });
      const res = await tracedRequest<any>(`${base}/eicore/v1.03/Invoice/irnbydocdetails?${params}`, {
        provider: `gst-irp:${creds.providerType}`,
        method: "GET",
        headers: buildGenericHeaders(creds),
        timeoutMs: 8000,
        totalTimeoutMs: 9000,
        maxRetries: 0,
        rejectRedirects: true,
        isIdempotent: true,
      });
      if (res.data) {
        const checked = throwIfNicStatusZero(res.data, creds, { treatNotFoundAsNull: true });
        if (!checked.notFound) parseIrnPayload(res.data);
      }
      return {
        ok: true,
        latencyMs: Date.now() - start,
        endpointTested: `${base}/eicore/v1.03/Invoice/irnbydocdetails`,
        message: "Custom GSP REST bridge responded cleanly to read probe without mutating tax records.",
        operationsChecked: ["irn_lookup"],
      };
    } catch (err) {
      if ((err as { status?: number })?.status === 404) {
        return {
          ok: true,
          latencyMs: Date.now() - start,
          endpointTested: `${base}/eicore/v1.03/Invoice/irnbydocdetails`,
          message: "Custom GSP REST bridge authenticated read probe (404 not found expected on probe reference).",
          operationsChecked: ["irn_lookup"],
        };
      }
      if (err instanceof CommandError) throw err;
      throw wrapUpstreamError(err, creds);
    }
  },

  async generateIrn(creds, payload, idempotencyKey) {
    const base = await prepareApprovedEndpoint(creds);
    try {
      const res = await tracedRequest<any>(`${base}/eicore/v1.03/Invoice`, {
        provider: `gst-irp:${creds.providerType}`,
        method: "POST",
        headers: buildGenericHeaders(creds, idempotencyKey),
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
      throw wrapUpstreamError(err, creds);
    }
  },

  async getIrnByDoc(creds, doc) {
    const base = await prepareApprovedEndpoint(creds);
    const params = new URLSearchParams({ doctype: doc.docType, docnum: doc.docNo, docdate: doc.docDateSlash });
    try {
      const res = await tracedRequest<any>(`${base}/eicore/v1.03/Invoice/irnbydocdetails?${params}`, {
        provider: `gst-irp:${creds.providerType}`,
        method: "GET",
        headers: buildGenericHeaders(creds),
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
      throw wrapUpstreamError(err, creds);
    }
  },

  async cancelIrn(creds, params) {
    const base = await prepareApprovedEndpoint(creds);
    try {
      const res = await tracedRequest<any>(`${base}/eicore/v1.03/Invoice/Cancel`, {
        provider: `gst-irp:${creds.providerType}`,
        method: "POST",
        headers: buildGenericHeaders(creds),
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
      throw wrapUpstreamError(err, creds);
    }
  },

  async generateEwayBill(creds, payload, idempotencyKey) {
    const base = await prepareApprovedEndpoint(creds);
    try {
      const res = await tracedRequest<any>(`${base}/ewaybill/v1.03/genewaybill`, {
        provider: `gst-ewb:${creds.providerType}`,
        method: "POST",
        headers: buildGenericHeaders(creds, idempotencyKey),
        body: payload,
        timeoutMs: 12000,
        totalTimeoutMs: 13000,
        maxRetries: 0,
        rejectRedirects: true,
        idempotencyKey,
        isIdempotent: false,
      });
      throwIfNicStatusZero(res.data, creds);
      return parseEwbPayload(res.data);
    } catch (err) {
      if (err instanceof CommandError) throw err;
      throw wrapUpstreamError(err, creds);
    }
  },

  async generateEwayBillByIrn(creds, payload, idempotencyKey) {
    const base = await prepareApprovedEndpoint(creds);
    try {
      const res = await tracedRequest<any>(`${base}/eicore/v1.03/EWAYBILL`, {
        provider: `gst-ewb:${creds.providerType}`,
        method: "POST",
        headers: buildGenericHeaders(creds, idempotencyKey),
        body: payload,
        timeoutMs: 12000,
        totalTimeoutMs: 13000,
        maxRetries: 0,
        rejectRedirects: true,
        idempotencyKey,
        isIdempotent: false,
      });
      throwIfNicStatusZero(res.data, creds);
      return parseEwbPayload(res.data);
    } catch (err) {
      if (err instanceof CommandError) throw err;
      throw wrapUpstreamError(err, creds);
    }
  },

  async getEwbByIrn(creds, irn) {
    const base = await prepareApprovedEndpoint(creds);
    try {
      const res = await tracedRequest<any>(`${base}/eicore/v1.03/EWAYBILL/irn/${encodeURIComponent(irn)}`, {
        provider: `gst-ewb:${creds.providerType}`,
        method: "GET",
        headers: buildGenericHeaders(creds),
        timeoutMs: 10000,
        totalTimeoutMs: 18000,
        rejectRedirects: true,
        isIdempotent: true,
      });
      if (!res.data) return null;
      const checked = throwIfNicStatusZero(res.data, creds, { treatNotFoundAsNull: true });
      if (checked.notFound) return null;
      return parseEwbPayload(res.data);
    } catch (err) {
      if ((err as { status?: number })?.status === 404) return null;
      if (err instanceof CommandError) throw err;
      throw wrapUpstreamError(err, creds);
    }
  },

  async getEwbByDoc(creds, doc) {
    const base = await prepareApprovedEndpoint(creds);
    const params = new URLSearchParams({ docType: doc.docType, docNo: doc.docNo, docDate: doc.docDateSlash });
    try {
      const res = await tracedRequest<any>(`${base}/ewaybill/v1.03/GetEwayBillGeneratedByConsigner?${params}`, {
        provider: `gst-ewb:${creds.providerType}`,
        method: "GET",
        headers: buildGenericHeaders(creds),
        timeoutMs: 10000,
        totalTimeoutMs: 18000,
        rejectRedirects: true,
        isIdempotent: true,
      });
      if (!res.data) return null;
      const checked = throwIfNicStatusZero(res.data, creds, { treatNotFoundAsNull: true });
      if (checked.notFound) return null;
      return parseEwbPayload(res.data);
    } catch (err) {
      if ((err as { status?: number })?.status === 404) return null;
      if (err instanceof CommandError) throw err;
      throw wrapUpstreamError(err, creds);
    }
  },

  async getEwayBill(creds, ewbNo) {
    const base = await prepareApprovedEndpoint(creds);
    const params = new URLSearchParams({ ewbNo });
    try {
      const res = await tracedRequest<any>(`${base}/ewaybill/v1.03/getewaybill?${params}`, {
        provider: `gst-ewb:${creds.providerType}`,
        method: "GET",
        headers: buildGenericHeaders(creds),
        timeoutMs: 10000,
        totalTimeoutMs: 18000,
        rejectRedirects: true,
        isIdempotent: true,
      });
      if (!res.data) return null;
      const checked = throwIfNicStatusZero(res.data, creds, { treatNotFoundAsNull: true });
      if (checked.notFound) return null;
      return parseEwbPayload(res.data);
    } catch (err) {
      if ((err as { status?: number })?.status === 404) return null;
      if (err instanceof CommandError) throw err;
      throw wrapUpstreamError(err, creds);
    }
  },

  async updateEwbPartB(creds, params) {
    const base = await prepareApprovedEndpoint(creds);
    try {
      const res = await tracedRequest<any>(`${base}/ewaybill/v1.03/updatevehl`, {
        provider: `gst-ewb:${creds.providerType}`,
        method: "POST",
        headers: buildGenericHeaders(creds),
        body: buildUpdatePartBBody(params, false),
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
        validUntil: d?.validUpto ?? d?.ValidUpto ?? d?.validUntil,
        updatedDate: String(d?.vehUpdDate ?? d?.UpdatedDate ?? new Date().toISOString()),
      };
    } catch (err) {
      if (err instanceof CommandError) throw err;
      throw wrapUpstreamError(err, creds);
    }
  },

  async extendEwbValidity(creds, params) {
    const base = await prepareApprovedEndpoint(creds);
    try {
      const res = await tracedRequest<any>(`${base}/ewaybill/v1.03/extendvalidity`, {
        provider: `gst-ewb:${creds.providerType}`,
        method: "POST",
        headers: buildGenericHeaders(creds),
        body: buildExtendEwbBody(params, false),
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
        validUntil: String(d?.validUpto ?? d?.ValidUpto ?? d?.validUntil ?? ""),
        updatedDate: String(d?.updatedDate ?? d?.UpdatedDate ?? new Date().toISOString()),
      };
    } catch (err) {
      if (err instanceof CommandError) throw err;
      throw wrapUpstreamError(err, creds);
    }
  },

  async cancelEwayBill(creds, params) {
    const base = await prepareApprovedEndpoint(creds);
    try {
      const res = await tracedRequest<any>(`${base}/ewaybill/v1.03/cancel`, {
        provider: `gst-ewb:${creds.providerType}`,
        method: "POST",
        headers: buildGenericHeaders(creds),
        body: {
          ewbNo: Number(params.ewbNo),
          cancelRsnCode: Number(params.cancelReasonCode),
          cancelRmrk: params.cancelRemarks.slice(0, 50),
        },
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
      throw wrapUpstreamError(err, creds);
    }
  },
};

/** Clear / ClearTax Enterprise GSP Adapter aligned to official v2/v3/v1 endpoints. */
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
  async testConnection(creds) {
    const start = Date.now();
    const base = await prepareApprovedEndpoint(creds);
    const params = new URLSearchParams({ doctype: "INV", docnum: "CONNPROBE", docdate: "01/01/2026" });
    try {
      const res = await tracedRequest<any>(`${base}/einv-gsp/core/v1.03/Invoice/irnbydocdetails?${params}`, {
        provider: "gst-irp:cleartax_compatible",
        method: "GET",
        headers: cleartaxHeaders(creds),
        timeoutMs: 8000,
        totalTimeoutMs: 9000,
        maxRetries: 0,
        rejectRedirects: true,
        isIdempotent: true,
      });
      if (res.data) {
        const first = Array.isArray(res.data) ? res.data[0]?.govt_response : res.data?.govt_response ?? res.data;
        if (first?.Success === "N") {
          const nicErrors = extractNicErrorList(first);
          if (nicErrors.length > 0 && !nicErrors.some(e => e.ErrorCode === "2283")) {
            parseCleartaxRow(res.data);
          }
        }
      }
      return {
        ok: true,
        latencyMs: Date.now() - start,
        endpointTested: `${base}/einv-gsp/core/v1.03/Invoice/irnbydocdetails`,
        message: "ClearTax GSP token and GSTIN workspace verified cleanly.",
        operationsChecked: ["token_header", "irn_lookup"],
      };
    } catch (err) {
      if ((err as { status?: number })?.status === 404) {
        return {
          ok: true,
          latencyMs: Date.now() - start,
          endpointTested: `${base}/einv-gsp/core/v1.03/Invoice/irnbydocdetails`,
          message: "ClearTax GSP token and GSTIN workspace verified cleanly (404 not found on probe).",
          operationsChecked: ["token_header", "irn_lookup"],
        };
      }
      if (err instanceof CommandError) throw err;
      throw wrapUpstreamError(err, creds);
    }
  },

  async generateIrn(creds, payload, idempotencyKey) {
    const base = await prepareApprovedEndpoint(creds);
    try {
      const res = await tracedRequest<any>(`${base}/einv/v2/eInvoice/generate`, {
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
      throw wrapUpstreamError(err, creds);
    }
  },

  async getIrnByDoc(creds, doc) {
    const base = await prepareApprovedEndpoint(creds);
    const params = new URLSearchParams({
      doctype: doc.docType,
      docnum: doc.docNo,
      docdate: doc.docDateSlash,
    });
    try {
      const res = await tracedRequest<any>(`${base}/einv-gsp/core/v1.03/Invoice/irnbydocdetails?${params}`, {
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
      throw wrapUpstreamError(err, creds);
    }
  },

  async cancelIrn(creds, params) {
    const base = await prepareApprovedEndpoint(creds);
    try {
      const res = await tracedRequest<any>(`${base}/einv/v2/eInvoice/cancel`, {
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
      throw wrapUpstreamError(err, creds);
    }
  },

  async generateEwayBill(creds, payload, idempotencyKey) {
    const base = await prepareApprovedEndpoint(creds);
    try {
      const res = await tracedRequest<any>(`${base}/einv/v3/ewaybill/generate`, {
        provider: "gst-ewb:cleartax_compatible",
        method: "PUT",
        headers: cleartaxHeaders(creds, idempotencyKey),
        body: payload,
        timeoutMs: 12000,
        totalTimeoutMs: 13000,
        maxRetries: 0,
        rejectRedirects: true,
        idempotencyKey,
        isIdempotent: false,
      });
      return parseEwbPayload(parseCleartaxRow(res.data));
    } catch (err) {
      if (err instanceof CommandError) throw err;
      throw wrapUpstreamError(err, creds);
    }
  },

  async generateEwayBillByIrn(creds, payload, idempotencyKey) {
    const base = await prepareApprovedEndpoint(creds);
    try {
      const res = await tracedRequest<any>(`${base}/einv/v2/eInvoice/ewaybill`, {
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
      return parseEwbPayload(parseCleartaxRow(res.data));
    } catch (err) {
      if (err instanceof CommandError) throw err;
      throw wrapUpstreamError(err, creds);
    }
  },

  async getEwbByIrn(creds, irn) {
    const base = await prepareApprovedEndpoint(creds);
    const params = new URLSearchParams({ irn });
    try {
      const res = await tracedRequest<any>(`${base}/einv/v2/eInvoice/get?${params}`, {
        provider: "gst-ewb:cleartax_compatible",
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
        if (nicErrors.length === 0 || nicErrors.some(e => ["2283", "312", "4013"].includes(e.ErrorCode))) return null;
      }
      const d = parseCleartaxRow(res.data);
      if (!d?.EwbNo && !d?.ewayBillNo && !d?.ewbNo) return null;
      return parseEwbPayload(d);
    } catch (err) {
      if ((err as { status?: number })?.status === 404) return null;
      if (err instanceof CommandError) throw err;
      throw wrapUpstreamError(err, creds);
    }
  },

  async getEwbByDoc(creds, doc) {
    const base = await prepareApprovedEndpoint(creds);
    const params = new URLSearchParams({
      doctype: doc.docType,
      docnum: doc.docNo,
      docdate: doc.docDateSlash,
    });
    try {
      const res = await tracedRequest<any>(`${base}/einv-gsp/core/v1.03/ewaybill/GetEwayBillGeneratedByConsigner?${params}`, {
        provider: "gst-ewb:cleartax_compatible",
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
        if (nicErrors.length === 0 || nicErrors.some(e => ["2283", "312", "601", "4013"].includes(e.ErrorCode))) return null;
      }
      return parseEwbPayload(parseCleartaxRow(res.data));
    } catch (err) {
      if ((err as { status?: number })?.status === 404) return null;
      if (err instanceof CommandError) throw err;
      throw wrapUpstreamError(err, creds);
    }
  },

  async getEwayBill(creds, ewbNo) {
    const base = await prepareApprovedEndpoint(creds);
    const params = new URLSearchParams({ ewbNo });
    try {
      const res = await tracedRequest<any>(`${base}/einv-gsp/core/v1.03/ewaybill?${params}`, {
        provider: "gst-ewb:cleartax_compatible",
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
        if (nicErrors.length === 0 || nicErrors.some(e => ["312", "601", "4013"].includes(e.ErrorCode))) return null;
      }
      return parseEwbPayload(parseCleartaxRow(res.data));
    } catch (err) {
      if ((err as { status?: number })?.status === 404) return null;
      if (err instanceof CommandError) throw err;
      throw wrapUpstreamError(err, creds);
    }
  },

  async updateEwbPartB(creds, params) {
    const base = await prepareApprovedEndpoint(creds);
    try {
      const res = await tracedRequest<any>(`${base}/einv/v1/ewaybill/update?action=PARTB`, {
        provider: "gst-ewb:cleartax_compatible",
        method: "POST",
        headers: cleartaxHeaders(creds),
        body: buildUpdatePartBBody(params, true),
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
      throw wrapUpstreamError(err, creds);
    }
  },

  async extendEwbValidity(creds, params) {
    const base = await prepareApprovedEndpoint(creds);
    try {
      const res = await tracedRequest<any>(`${base}/einv/v1/ewaybill/update?action=EXTEND_VALIDITY`, {
        provider: "gst-ewb:cleartax_compatible",
        method: "POST",
        headers: cleartaxHeaders(creds),
        body: buildExtendEwbBody(params, true),
        timeoutMs: 10000,
        totalTimeoutMs: 11000,
        maxRetries: 0,
        rejectRedirects: true,
        isIdempotent: false,
      });
      const d = parseCleartaxRow(res.data);
      return {
        ewbNo: params.ewbNo,
        validUntil: String(d?.validUpto ?? d?.ValidUpto ?? d?.validUntil ?? ""),
        updatedDate: String(d?.updatedDate ?? d?.UpdatedDate ?? new Date().toISOString()),
      };
    } catch (err) {
      if (err instanceof CommandError) throw err;
      throw wrapUpstreamError(err, creds);
    }
  },

  async cancelEwayBill(creds, params) {
    const base = await prepareApprovedEndpoint(creds);
    try {
      const res = await tracedRequest<any>(`${base}/einv/v2/eInvoice/ewaybill/cancel`, {
        provider: "gst-ewb:cleartax_compatible",
        method: "POST",
        headers: cleartaxHeaders(creds),
        body: {
          ewbNumber: Number(params.ewbNo),
          cancelReasonCode: Number(params.cancelReasonCode),
          cancelRemark: params.cancelRemarks.slice(0, 50),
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
      throw wrapUpstreamError(err, creds);
    }
  },
};

/** Shared NIC-compatible encrypted Session Cache (supports NIC Direct IRP, NIC Standalone EWB, and TaxPro GSP). */
interface CachedNicSession {
  authToken: string;
  sek: Buffer;
  expiresAtMs: number;
  kind: "irp" | "ewb";
}

interface CachedBearerSession {
  platformToken: string;
  platformExpiresAtMs: number;
  taxpayerToken?: string;
  taxpayerExpiresAtMs?: number;
  ewbToken?: string;
  ewbExpiresAtMs?: number;
}

const nicSessionCache = new Map<string, CachedNicSession>();
const sandboxCoSessionCache = new Map<string, CachedBearerSession>();

export function clearNicSessionCacheForTesting() {
  if (process.env.NODE_ENV === "production") {
    throw new Error("Clearing NIC session cache for tests is not allowed in production");
  }
  nicSessionCache.clear();
  sandboxCoSessionCache.clear();
}

export function clearProviderSessionCachesForTesting() {
  clearNicSessionCacheForTesting();
}

export function invalidateGatewaySessionCache(creds: Pick<IrpGatewayCredentials, "providerType" | "environment" | "baseUrl" | "ewbBaseUrl" | "gstin" | "username" | "clientId">) {
  const irpPrefix = `${creds.providerType}|${creds.environment}|${creds.gstin}|${creds.username}|${creds.clientId}|`;
  for (const key of nicSessionCache.keys()) {
    if (key.startsWith(irpPrefix)) nicSessionCache.delete(key);
  }
  // Also match legacy key shape (`env|base|gstin|username|clientId|...`)
  for (const key of nicSessionCache.keys()) {
    if (key.includes(`|${creds.gstin}|${creds.username}|${creds.clientId}`)) nicSessionCache.delete(key);
  }
  for (const key of sandboxCoSessionCache.keys()) {
    if (key.includes(`|${creds.gstin}|${creds.username}|${creds.clientId}`)) sandboxCoSessionCache.delete(key);
  }
}

export function getGatewaySessionCacheStatus(
  creds: Pick<IrpGatewayCredentials, "providerType" | "environment" | "baseUrl" | "ewbBaseUrl" | "gstin" | "username" | "clientId" | "irpPreference">,
): { active: boolean; kind?: string; expiresAt?: string } {
  const now = Date.now();
  if (creds.providerType === "sandbox_co_in") {
    const key = `${creds.environment}|${creds.baseUrl}|${creds.gstin}|${creds.username}|${creds.clientId}`;
    const entry = sandboxCoSessionCache.get(key);
    if (entry && (entry.taxpayerExpiresAtMs || entry.platformExpiresAtMs) > now) {
      const exp = entry.taxpayerExpiresAtMs && entry.taxpayerExpiresAtMs > now ? entry.taxpayerExpiresAtMs : entry.platformExpiresAtMs;
      return { active: true, kind: entry.taxpayerToken ? "sandbox_jwt+taxpayer" : "sandbox_jwt", expiresAt: new Date(exp).toISOString() };
    }
    return { active: false };
  }
  const key = nicSessionKey(creds, creds.baseUrl, "irp");
  const existing = nicSessionCache.get(key);
  if (existing && existing.expiresAtMs > now) {
    return { active: true, kind: "nic_auth_sek", expiresAt: new Date(existing.expiresAtMs).toISOString() };
  }
  return { active: false };
}

function nicSessionKey(
  creds: Pick<IrpGatewayCredentials, "providerType" | "environment" | "gstin" | "username" | "clientId" | "irpPreference">,
  base: string,
  kind: "irp" | "ewb",
): string {
  return `${creds.providerType}|${creds.environment}|${creds.gstin}|${creds.username}|${creds.clientId}|${base}|${kind}|${creds.irpPreference || "auto"}`;
}

function parseNicTokenExpiryMs(rawExpiry: unknown): number {
  const maxSixHours = Date.now() + 355 * 60_000;
  if (typeof rawExpiry === "string" && rawExpiry.trim()) {
    const clean = rawExpiry.trim().replace(" ", "T");
    const parsed = Date.parse(clean.includes("+") || clean.endsWith("Z") ? clean : `${clean}+05:30`);
    if (Number.isFinite(parsed)) {
      return Math.min(maxSixHours, parsed - 5 * 60_000);
    }
  }
  return Date.now() + 5 * 3600_000;
}

/** NIC IRP v1.03 RSA-2048 AppKey + Password encryption + AES-256-ECB SEK helpers. */
export function encryptNicAppKeyWithPublicKey(appKey32Bytes: Buffer, publicKeyPem: string): string {
  return crypto
    .publicEncrypt({ key: publicKeyPem, padding: crypto.constants.RSA_PKCS1_PADDING }, appKey32Bytes)
    .toString("base64");
}

export function encryptNicPasswordWithPublicKey(plainPassword: string, publicKeyPem: string): string {
  return crypto
    .publicEncrypt({ key: publicKeyPem, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(plainPassword, "utf8"))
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

async function authenticateNicOrTaxProSession(
  creds: IrpGatewayCredentials,
  base: string,
  kind: "irp" | "ewb",
  forceRefresh: boolean,
): Promise<{ session: CachedNicSession; publicKeySource: string }> {
  const key = nicSessionKey(creds, base, kind);
  if (!forceRefresh) {
    const existing = nicSessionCache.get(key);
    if (existing && existing.expiresAtMs > Date.now()) {
      return { session: existing, publicKeySource: resolveNicAuthPublicKeyPem(creds.environment).source };
    }
  } else {
    nicSessionCache.delete(key);
  }

  recordHttpTrace({ tokenRefreshed: true });
  const keyInfo = resolveNicAuthPublicKeyPem(creds.environment);
  const appKey = crypto.randomBytes(32);
  const encAppKey = encryptNicAppKeyWithPublicKey(appKey, keyInfo.pem);
  const encPassword = encryptNicPasswordWithPublicKey(creds.password, keyInfo.pem);
  const isTaxPro = creds.providerType === "taxpro_gsp";

  const headers: Record<string, string> = isTaxPro
    ? {
        "Content-Type": "application/json",
        aspid: creds.clientId,
        password: creds.clientSecret,
        gstin: creds.gstin,
        ...(creds.irpPreference && creds.irpPreference !== "auto" ? { irp: creds.irpPreference } : {}),
      }
    : {
        "Content-Type": "application/json",
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
      };

  const endpoint =
    kind === "ewb" && creds.providerType === "nic_irp_v1"
      ? `${base}/ewaybillapi/v1.03/auth`
      : `${base}/eivital/v1.04/auth`;

  const body =
    kind === "ewb" && creds.providerType === "nic_irp_v1"
      ? {
          action: "ACCESSTOKEN",
          username: creds.username,
          password: encPassword,
          app_key: encAppKey,
        }
      : {
          Data: {
            UserName: creds.username,
            Password: encPassword,
            AppKey: encAppKey,
            ForceRefreshAccessToken: forceRefresh,
          },
        };

  let authRes: { data: any };
  try {
    authRes = await tracedRequest<any>(endpoint, {
      provider: `gst-${kind}:${creds.providerType}`,
      method: "POST",
      headers,
      body,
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
  const encryptedSek = authRes.data?.Data?.Sek ?? authRes.data?.sek;
  const authToken = String(authRes.data?.Data?.AuthToken ?? authRes.data?.authtoken ?? "").trim();
  if (!encryptedSek || !authToken) {
    throw new IrpUpstreamError("NIC/GSP authentication succeeded without AuthToken or Sek", {
      retryable: false,
      authFailure: true,
      statusCode: 401,
    });
  }
  const sek = decryptNicSekWithAppKey(String(encryptedSek), appKey);
  const session: CachedNicSession = {
    authToken,
    sek,
    kind,
    expiresAtMs: parseNicTokenExpiryMs(authRes.data?.Data?.TokenExpiry),
  };
  nicSessionCache.set(key, session);
  return { session, publicKeySource: keyInfo.source };
}

function buildNicCoreHeaders(creds: IrpGatewayCredentials, session: CachedNicSession, idempotencyKey?: string) {
  if (creds.providerType === "taxpro_gsp") {
    return {
      "Content-Type": "application/json",
      aspid: creds.clientId,
      password: creds.clientSecret,
      gstin: creds.gstin,
      user_name: creds.username,
      AuthToken: session.authToken,
      ...(creds.irpPreference && creds.irpPreference !== "auto" ? { irp: creds.irpPreference } : {}),
      txn: idempotencyKey || crypto.randomUUID(),
    };
  }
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

function unwrapNicEncryptedData<T = any>(
  resData: any,
  session: CachedNicSession,
  creds: IrpGatewayCredentials,
  opts?: { treatNotFoundAsNull?: boolean },
): T | null {
  const checked = throwIfNicStatusZero(resData, creds, {
    treatNotFoundAsNull: opts?.treatNotFoundAsNull,
    authToken: session.authToken,
  });
  if (checked.notFound) return null;
  const enc = resData?.Data ?? resData?.data;
  if (typeof enc === "string" && enc.trim()) {
    return decryptNicPayloadWithSek<T>(enc, session.sek);
  }
  return (resData?.Data ?? resData?.data ?? resData) as T;
}

async function runWithNicSession<T>(
  creds: IrpGatewayCredentials,
  kind: "irp" | "ewb",
  targetBaseOverride: string | undefined,
  fn: (base: string, session: CachedNicSession) => Promise<T>,
): Promise<T> {
  const base = await prepareApprovedEndpoint(creds, targetBaseOverride);
  let { session } = await authenticateNicOrTaxProSession(creds, base, kind, false);
  try {
    return await fn(base, session);
  } catch (err: any) {
    if (err instanceof CommandError) throw err;
    const info = extractErrorDetails(err, creds, session.authToken);
    if (err?.tokenExpired || info.tokenExpired || info.status === 401) {
      ({ session } = await authenticateNicOrTaxProSession(creds, base, kind, true));
      try {
        return await fn(base, session);
      } catch (retryErr: any) {
        if (retryErr instanceof CommandError) throw retryErr;
        const retryInfo = extractErrorDetails(retryErr, creds, session.authToken);
        throw new IrpUpstreamError(retryInfo.msg, {
          retryable: retryInfo.retryable,
          duplicateIrnConflict: retryInfo.duplicate,
          duplicateEwbConflict: retryInfo.duplicateEwb,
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
      duplicateEwbConflict: info.duplicateEwb,
      statusCode: info.status,
      authFailure: info.authFailure,
      ambiguityDetected: info.ambiguityDetected,
      errorCode: info.errorCode,
    });
  }
}

function createNicCompatibleAdapter(mode: "nic_irp_v1" | "taxpro_gsp"): IrpGspAdapter {
  const requireStandaloneEwbBase = (creds: IrpGatewayCredentials): string | undefined => {
    if (mode === "taxpro_gsp") return creds.ewbBaseUrl?.trim() || creds.baseUrl;
    if (creds.ewbBaseUrl?.trim()) return creds.ewbBaseUrl.trim();
    const host = new URL(creds.baseUrl).hostname.toLowerCase();
    if (host.includes("ewaybill")) return creds.baseUrl;
    throw new IrpUpstreamError(
      "NIC direct standalone E-Way Bill calls require configuring E-Way Bill Host URL (e.g. ewaybill2.nic.in for sandbox or ewaybillgst.gov.in for production) in Gateway Settings.",
      { retryable: false, statusCode: 409 },
    );
  };

  return {
    async testConnection(creds) {
      const start = Date.now();
      const base = await prepareApprovedEndpoint(creds);
      const { session, publicKeySource } = await authenticateNicOrTaxProSession(creds, base, "irp", true);
      return {
        ok: true,
        latencyMs: Date.now() - start,
        endpointTested: `${base}/eivital/v1.04/auth`,
        tokenExpiresAt: new Date(session.expiresAtMs).toISOString(),
        publicKeySource,
        message:
          mode === "taxpro_gsp"
            ? "TaxPro GSP /eivital/v1.04/auth session handshake & SEK decryption succeeded."
            : "NIC IRP /eivital/v1.04/auth RSA+SEK handshake succeeded.",
        operationsChecked: ["auth_rsa_sek"],
      };
    },

    async generateIrn(creds, payload, idempotencyKey) {
      return runWithNicSession(creds, "irp", undefined, async (base, session) => {
        const encData = encryptNicPayloadWithSek(payload, session.sek);
        const res = await tracedRequest<any>(`${base}/eicore/v1.03/Invoice`, {
          provider: `gst-irp:${creds.providerType}`,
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
        return await runWithNicSession(creds, "irp", undefined, async (base, session) => {
          const params = new URLSearchParams({ doctype: doc.docType, docnum: doc.docNo, docdate: doc.docDateSlash });
          const res = await tracedRequest<any>(`${base}/eicore/v1.03/Invoice/irnbydocdetails?${params}`, {
            provider: `gst-irp:${creds.providerType}`,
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
      return runWithNicSession(creds, "irp", undefined, async (base, session) => {
        const encData = encryptNicPayloadWithSek(
          { Irn: params.irn, CnlRsn: params.cancelReasonCode, CnlRem: params.cancelRemarks },
          session.sek,
        );
        const res = await tracedRequest<any>(`${base}/eicore/v1.03/Invoice/Cancel`, {
          provider: `gst-irp:${creds.providerType}`,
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
      const ewbBase = requireStandaloneEwbBase(creds);
      return runWithNicSession(creds, "ewb", ewbBase, async (base, session) => {
        const encData = encryptNicPayloadWithSek(payload, session.sek);
        const res = await tracedRequest<any>(`${base}/ewaybillapi/v1.03/ewayapi/genewaybill`, {
          provider: `gst-ewb:${creds.providerType}`,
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
        return parseEwbPayload(d);
      });
    },

    async generateEwayBillByIrn(creds, payload, idempotencyKey) {
      return runWithNicSession(creds, "irp", undefined, async (base, session) => {
        const encData = encryptNicPayloadWithSek(payload, session.sek);
        const res = await tracedRequest<any>(`${base}/eicore/v1.03/EWAYBILL`, {
          provider: `gst-ewb:${creds.providerType}`,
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
        return parseEwbPayload(d);
      });
    },

    async getEwbByIrn(creds, irn) {
      try {
        return await runWithNicSession(creds, "irp", undefined, async (base, session) => {
          const res = await tracedRequest<any>(`${base}/eicore/v1.03/EWAYBILL/irn/${encodeURIComponent(irn)}`, {
            provider: `gst-ewb:${creds.providerType}`,
            method: "GET",
            headers: buildNicCoreHeaders(creds, session),
            timeoutMs: 10000,
            totalTimeoutMs: 18000,
            rejectRedirects: true,
            isIdempotent: true,
          });
          const decrypted = unwrapNicEncryptedData<any>(res.data, session, creds, { treatNotFoundAsNull: true });
          if (!decrypted) return null;
          return parseEwbPayload(decrypted);
        });
      } catch (err: any) {
        if (err?.statusCode === 404 || err?.status === 404) return null;
        throw err;
      }
    },

    async getEwbByDoc(creds, doc) {
      const ewbBase = requireStandaloneEwbBase(creds);
      try {
        return await runWithNicSession(creds, "ewb", ewbBase, async (base, session) => {
          const params = new URLSearchParams({ docType: doc.docType, docNo: doc.docNo, docDate: doc.docDateSlash });
          const res = await tracedRequest<any>(`${base}/ewaybillapi/v1.03/ewayapi/GetEwayBillGeneratedByConsigner?${params}`, {
            provider: `gst-ewb:${creds.providerType}`,
            method: "GET",
            headers: buildNicCoreHeaders(creds, session),
            timeoutMs: 10000,
            totalTimeoutMs: 18000,
            rejectRedirects: true,
            isIdempotent: true,
          });
          const decrypted = unwrapNicEncryptedData<any>(res.data, session, creds, { treatNotFoundAsNull: true });
          if (!decrypted) return null;
          return parseEwbPayload(decrypted);
        });
      } catch (err: any) {
        if (err?.statusCode === 404 || err?.status === 404) return null;
        throw err;
      }
    },

    async getEwayBill(creds, ewbNo) {
      const ewbBase = requireStandaloneEwbBase(creds);
      try {
        return await runWithNicSession(creds, "ewb", ewbBase, async (base, session) => {
          const params = new URLSearchParams({ ewbNo });
          const res = await tracedRequest<any>(`${base}/ewaybillapi/v1.03/ewayapi/getewaybill?${params}`, {
            provider: `gst-ewb:${creds.providerType}`,
            method: "GET",
            headers: buildNicCoreHeaders(creds, session),
            timeoutMs: 10000,
            totalTimeoutMs: 18000,
            rejectRedirects: true,
            isIdempotent: true,
          });
          const decrypted = unwrapNicEncryptedData<any>(res.data, session, creds, { treatNotFoundAsNull: true });
          if (!decrypted) return null;
          return parseEwbPayload(decrypted);
        });
      } catch (err: any) {
        if (err?.statusCode === 404 || err?.status === 404) return null;
        throw err;
      }
    },

    async updateEwbPartB(creds, params) {
      return runWithNicSession(creds, "irp", undefined, async (base, session) => {
        const encData = encryptNicPayloadWithSek(buildUpdatePartBBody(params, false), session.sek);
        const res = await tracedRequest<any>(`${base}/eiewb/v1.03/ewaybill/updatePartB`, {
          provider: `gst-ewb:${creds.providerType}`,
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

    async extendEwbValidity(creds, params) {
      return runWithNicSession(creds, "irp", undefined, async (base, session) => {
        const encData = encryptNicPayloadWithSek(buildExtendEwbBody(params, false), session.sek);
        const res = await tracedRequest<any>(`${base}/eiewb/v1.03/ewaybill/extendvalidity`, {
          provider: `gst-ewb:${creds.providerType}`,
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
          validUntil: String(d?.validUpto ?? d?.ValidUpto ?? d?.validUntil ?? ""),
          updatedDate: String(d?.updatedDate ?? d?.UpdatedDate ?? new Date().toISOString()),
        };
      });
    },

    async cancelEwayBill(creds, params) {
      return runWithNicSession(creds, "irp", undefined, async (base, session) => {
        const encData = encryptNicPayloadWithSek(
          { ewbNo: Number(params.ewbNo), cancelRsnCode: Number(params.cancelReasonCode), cancelRmrk: params.cancelRemarks.slice(0, 50) },
          session.sek,
        );
        const res = await tracedRequest<any>(`${base}/eiewb/v1.03/ewaybill/cancel`, {
          provider: `gst-ewb:${creds.providerType}`,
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
}

const nicIrpV1Adapter = createNicCompatibleAdapter("nic_irp_v1");
const taxproGspAdapter = createNicCompatibleAdapter("taxpro_gsp");

/** Sandbox.co.in (Quicko) Two-Step JWT + Taxpayer Portal Auth Adapter. */
async function authenticateSandboxCoSession(
  creds: IrpGatewayCredentials,
  base: string,
  scopeKind: "e_invoice" | "e_way_bill",
  forceRefresh: boolean,
): Promise<CachedBearerSession> {
  const key = `${creds.environment}|${base}|${creds.gstin}|${creds.username}|${creds.clientId}`;
  const now = Date.now();
  let entry = sandboxCoSessionCache.get(key);

  if (forceRefresh) {
    entry = undefined;
    sandboxCoSessionCache.delete(key);
  }

  if (!entry || entry.platformExpiresAtMs <= now) {
    recordHttpTrace({ tokenRefreshed: true });
    const platRes = await tracedRequest<any>(`${base}/authenticate`, {
      provider: "gst-irp:sandbox_co_in",
      method: "POST",
      headers: {
        accept: "application/json",
        "x-api-key": creds.clientId,
        "x-api-secret": creds.clientSecret,
        "x-api-version": "1.0.0",
      },
      timeoutMs: 10000,
      totalTimeoutMs: 11000,
      maxRetries: 0,
      rejectRedirects: true,
      isIdempotent: false,
    });
    const platformToken = String(platRes.data?.access_token ?? platRes.data?.data?.access_token ?? "").trim();
    if (!platformToken) {
      throw new IrpUpstreamError("Sandbox.co.in /authenticate response missing access_token", {
        retryable: false,
        authFailure: true,
        statusCode: 401,
      });
    }
    entry = {
      platformToken,
      platformExpiresAtMs: now + 23 * 3600_000,
    };
    sandboxCoSessionCache.set(key, entry);
  }

  const needsTaxpayer =
    scopeKind === "e_invoice"
      ? !entry.taxpayerToken || (entry.taxpayerExpiresAtMs || 0) <= now
      : !entry.ewbToken || (entry.ewbExpiresAtMs || 0) <= now;

  if (needsTaxpayer) {
    recordHttpTrace({ tokenRefreshed: true });
    const authUrl =
      scopeKind === "e_invoice"
        ? `${base}/gst/compliance/e-invoice/tax-payer/authenticate`
        : `${base}/gst/compliance/e-way-bill/tax-payer/authenticate`;
    const sourceHeader = creds.irpPreference === "2" ? "secondary" : "primary";
    const tpRes = await tracedRequest<any>(authUrl, {
      provider: `gst-${scopeKind === "e_invoice" ? "irp" : "ewb"}:sandbox_co_in`,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        authorization: entry.platformToken,
        "x-api-key": creds.clientId,
        "x-api-version": "1.0.0",
        "x-source": sourceHeader,
      },
      body: {
        username: creds.username,
        password: creds.password,
        gstin: creds.gstin,
      },
      timeoutMs: 10000,
      totalTimeoutMs: 11000,
      maxRetries: 0,
      rejectRedirects: true,
      isIdempotent: false,
    });
    const sessionToken = String(tpRes.data?.data?.auth_token ?? tpRes.data?.auth_token ?? entry.platformToken).trim();
    if (scopeKind === "e_invoice") {
      entry.taxpayerToken = sessionToken;
      entry.taxpayerExpiresAtMs = now + 5 * 3600_000;
    } else {
      entry.ewbToken = sessionToken;
      entry.ewbExpiresAtMs = now + 5 * 3600_000;
    }
    sandboxCoSessionCache.set(key, entry);
  }

  return entry;
}

function sandboxCoHeaders(creds: IrpGatewayCredentials, session: CachedBearerSession, idempotencyKey?: string) {
  return {
    "Content-Type": "application/json",
    authorization: session.platformToken,
    "x-api-key": creds.clientId,
    "x-api-version": "1.0.0",
    "x-source": creds.irpPreference === "2" ? "secondary" : "primary",
    ...(idempotencyKey ? { "X-Request-ID": idempotencyKey } : {}),
  };
}

async function runWithSandboxCoSession<T>(
  creds: IrpGatewayCredentials,
  scopeKind: "e_invoice" | "e_way_bill",
  fn: (base: string, session: CachedBearerSession) => Promise<T>,
): Promise<T> {
  const base = await prepareApprovedEndpoint(creds);
  let session = await authenticateSandboxCoSession(creds, base, scopeKind, false);
  try {
    return await fn(base, session);
  } catch (err: any) {
    if (err instanceof CommandError) throw err;
    const info = extractErrorDetails(err, creds, session.platformToken, session.taxpayerToken);
    if (info.status === 401 || info.tokenExpired) {
      session = await authenticateSandboxCoSession(creds, base, scopeKind, true);
      try {
        return await fn(base, session);
      } catch (retryErr: any) {
        if (retryErr instanceof CommandError) throw retryErr;
        throw wrapUpstreamError(retryErr, creds, session.platformToken, session.taxpayerToken);
      }
    }
    throw wrapUpstreamError(err, creds, session.platformToken, session.taxpayerToken);
  }
}

const sandboxCoInAdapter: IrpGspAdapter = {
  async testConnection(creds) {
    const start = Date.now();
    const base = await prepareApprovedEndpoint(creds);
    const session = await authenticateSandboxCoSession(creds, base, "e_invoice", true);
    return {
      ok: true,
      latencyMs: Date.now() - start,
      endpointTested: `${base}/gst/compliance/e-invoice/tax-payer/authenticate`,
      tokenExpiresAt: new Date(session.taxpayerExpiresAtMs || session.platformExpiresAtMs).toISOString(),
      message: "Sandbox.co.in 2-step JWT + taxpayer GST e-Invoice authentication succeeded.",
      operationsChecked: ["platform_jwt", "taxpayer_einvoice_auth"],
    };
  },

  async generateIrn(creds, payload, idempotencyKey) {
    return runWithSandboxCoSession(creds, "e_invoice", async (base, session) => {
      const res = await tracedRequest<any>(`${base}/gst/compliance/e-invoice/tax-payer/invoice`, {
        provider: "gst-irp:sandbox_co_in",
        method: "POST",
        headers: sandboxCoHeaders(creds, session, idempotencyKey),
        body: payload,
        timeoutMs: 12000,
        totalTimeoutMs: 13000,
        maxRetries: 0,
        rejectRedirects: true,
        idempotencyKey,
        isIdempotent: false,
      });
      throwIfNicStatusZero(res.data, creds, { authToken: session.platformToken });
      return parseIrnPayload(res.data?.data ?? res.data);
    });
  },

  async getIrnByDoc(creds, doc) {
    try {
      return await runWithSandboxCoSession(creds, "e_invoice", async (base, session) => {
        const params = new URLSearchParams({ doctype: doc.docType, docnum: doc.docNo, docdate: doc.docDateSlash });
        const res = await tracedRequest<any>(`${base}/gst/compliance/e-invoice/tax-payer/invoice/by-doc?${params}`, {
          provider: "gst-irp:sandbox_co_in",
          method: "GET",
          headers: sandboxCoHeaders(creds, session),
          timeoutMs: 10000,
          totalTimeoutMs: 18000,
          rejectRedirects: true,
          isIdempotent: true,
        });
        if (!res.data) return null;
        const checked = throwIfNicStatusZero(res.data, creds, { treatNotFoundAsNull: true, authToken: session.platformToken });
        if (checked.notFound) return null;
        return parseIrnPayload(res.data?.data ?? res.data);
      });
    } catch (err: any) {
      if (err?.statusCode === 404 || err?.status === 404) return null;
      throw err;
    }
  },

  async cancelIrn(creds, params) {
    return runWithSandboxCoSession(creds, "e_invoice", async (base, session) => {
      const res = await tracedRequest<any>(`${base}/gst/compliance/e-invoice/tax-payer/invoice/cancel`, {
        provider: "gst-irp:sandbox_co_in",
        method: "POST",
        headers: sandboxCoHeaders(creds, session),
        body: { irn: params.irn, cnl_rsn: params.cancelReasonCode, cnl_rem: params.cancelRemarks },
        timeoutMs: 10000,
        totalTimeoutMs: 11000,
        maxRetries: 0,
        rejectRedirects: true,
        isIdempotent: false,
      });
      throwIfNicStatusZero(res.data, creds, { authToken: session.platformToken });
      const d = res.data?.data ?? res.data;
      return { irn: String(d?.Irn || d?.irn || params.irn), cancelDate: String(d?.CancelDate || d?.cancel_date || new Date().toISOString()) };
    });
  },

  async generateEwayBill(creds, payload, idempotencyKey) {
    return runWithSandboxCoSession(creds, "e_way_bill", async (base, session) => {
      const res = await tracedRequest<any>(`${base}/gst/compliance/e-way-bill/tax-payer/generate`, {
        provider: "gst-ewb:sandbox_co_in",
        method: "POST",
        headers: sandboxCoHeaders(creds, session, idempotencyKey),
        body: payload,
        timeoutMs: 12000,
        totalTimeoutMs: 13000,
        maxRetries: 0,
        rejectRedirects: true,
        idempotencyKey,
        isIdempotent: false,
      });
      throwIfNicStatusZero(res.data, creds, { authToken: session.platformToken });
      return parseEwbPayload(res.data?.data ?? res.data);
    });
  },

  async generateEwayBillByIrn(creds, payload, idempotencyKey) {
    return runWithSandboxCoSession(creds, "e_invoice", async (base, session) => {
      const irn = encodeURIComponent(String(payload?.Irn || payload?.irn || ""));
      const res = await tracedRequest<any>(`${base}/gst/compliance/e-invoice/tax-payer/invoice/${irn}/e-way-bill`, {
        provider: "gst-ewb:sandbox_co_in",
        method: "POST",
        headers: sandboxCoHeaders(creds, session, idempotencyKey),
        body: payload,
        timeoutMs: 12000,
        totalTimeoutMs: 13000,
        maxRetries: 0,
        rejectRedirects: true,
        idempotencyKey,
        isIdempotent: false,
      });
      throwIfNicStatusZero(res.data, creds, { authToken: session.platformToken });
      return parseEwbPayload(res.data?.data ?? res.data);
    });
  },

  async getEwbByIrn(creds, irn) {
    try {
      return await runWithSandboxCoSession(creds, "e_invoice", async (base, session) => {
        const res = await tracedRequest<any>(`${base}/gst/compliance/e-invoice/tax-payer/invoice/${encodeURIComponent(irn)}/e-way-bill`, {
          provider: "gst-ewb:sandbox_co_in",
          method: "GET",
          headers: sandboxCoHeaders(creds, session),
          timeoutMs: 10000,
          totalTimeoutMs: 18000,
          rejectRedirects: true,
          isIdempotent: true,
        });
        if (!res.data) return null;
        const checked = throwIfNicStatusZero(res.data, creds, { treatNotFoundAsNull: true, authToken: session.platformToken });
        if (checked.notFound) return null;
        return parseEwbPayload(res.data?.data ?? res.data);
      });
    } catch (err: any) {
      if (err?.statusCode === 404 || err?.status === 404) return null;
      throw err;
    }
  },

  async getEwbByDoc(creds, doc) {
    try {
      return await runWithSandboxCoSession(creds, "e_way_bill", async (base, session) => {
        const params = new URLSearchParams({ docType: doc.docType, docNo: doc.docNo, docDate: doc.docDateSlash });
        const res = await tracedRequest<any>(`${base}/gst/compliance/e-way-bill/tax-payer/by-doc?${params}`, {
          provider: "gst-ewb:sandbox_co_in",
          method: "GET",
          headers: sandboxCoHeaders(creds, session),
          timeoutMs: 10000,
          totalTimeoutMs: 18000,
          rejectRedirects: true,
          isIdempotent: true,
        });
        if (!res.data) return null;
        const checked = throwIfNicStatusZero(res.data, creds, { treatNotFoundAsNull: true, authToken: session.platformToken });
        if (checked.notFound) return null;
        return parseEwbPayload(res.data?.data ?? res.data);
      });
    } catch (err: any) {
      if (err?.statusCode === 404 || err?.status === 404) return null;
      throw err;
    }
  },

  async getEwayBill(creds, ewbNo) {
    try {
      return await runWithSandboxCoSession(creds, "e_way_bill", async (base, session) => {
        const res = await tracedRequest<any>(`${base}/gst/compliance/e-way-bill/tax-payer/${encodeURIComponent(ewbNo)}`, {
          provider: "gst-ewb:sandbox_co_in",
          method: "GET",
          headers: sandboxCoHeaders(creds, session),
          timeoutMs: 10000,
          totalTimeoutMs: 18000,
          rejectRedirects: true,
          isIdempotent: true,
        });
        if (!res.data) return null;
        const checked = throwIfNicStatusZero(res.data, creds, { treatNotFoundAsNull: true, authToken: session.platformToken });
        if (checked.notFound) return null;
        return parseEwbPayload(res.data?.data ?? res.data);
      });
    } catch (err: any) {
      if (err?.statusCode === 404 || err?.status === 404) return null;
      throw err;
    }
  },

  async updateEwbPartB(creds, params) {
    return runWithSandboxCoSession(creds, "e_way_bill", async (base, session) => {
      const res = await tracedRequest<any>(`${base}/gst/compliance/e-way-bill/tax-payer/${encodeURIComponent(params.ewbNo)}/vehicle`, {
        provider: "gst-ewb:sandbox_co_in",
        method: "POST",
        headers: sandboxCoHeaders(creds, session),
        body: buildUpdatePartBBody(params, false),
        timeoutMs: 10000,
        totalTimeoutMs: 11000,
        maxRetries: 0,
        rejectRedirects: true,
        isIdempotent: false,
      });
      throwIfNicStatusZero(res.data, creds, { authToken: session.platformToken });
      const d = res.data?.data ?? res.data;
      return {
        ewbNo: params.ewbNo,
        validUntil: d?.validUpto ?? d?.ValidUpto ?? d?.validUntil,
        updatedDate: String(d?.vehUpdDate ?? d?.UpdatedDate ?? new Date().toISOString()),
      };
    });
  },

  async extendEwbValidity(creds, params) {
    return runWithSandboxCoSession(creds, "e_way_bill", async (base, session) => {
      const res = await tracedRequest<any>(`${base}/gst/compliance/e-way-bill/tax-payer/${encodeURIComponent(params.ewbNo)}/extend`, {
        provider: "gst-ewb:sandbox_co_in",
        method: "POST",
        headers: sandboxCoHeaders(creds, session),
        body: buildExtendEwbBody(params, false),
        timeoutMs: 10000,
        totalTimeoutMs: 11000,
        maxRetries: 0,
        rejectRedirects: true,
        isIdempotent: false,
      });
      throwIfNicStatusZero(res.data, creds, { authToken: session.platformToken });
      const d = res.data?.data ?? res.data;
      return {
        ewbNo: params.ewbNo,
        validUntil: String(d?.validUpto ?? d?.ValidUpto ?? d?.validUntil ?? ""),
        updatedDate: String(d?.updatedDate ?? d?.UpdatedDate ?? new Date().toISOString()),
      };
    });
  },

  async cancelEwayBill(creds, params) {
    return runWithSandboxCoSession(creds, "e_way_bill", async (base, session) => {
      const res = await tracedRequest<any>(`${base}/gst/compliance/e-way-bill/tax-payer/${encodeURIComponent(params.ewbNo)}/cancel`, {
        provider: "gst-ewb:sandbox_co_in",
        method: "POST",
        headers: sandboxCoHeaders(creds, session),
        body: {
          ewbNo: Number(params.ewbNo),
          cancelRsnCode: Number(params.cancelReasonCode),
          cancelRmrk: params.cancelRemarks.slice(0, 50),
        },
        timeoutMs: 10000,
        totalTimeoutMs: 11000,
        maxRetries: 0,
        rejectRedirects: true,
        isIdempotent: false,
      });
      throwIfNicStatusZero(res.data, creds, { authToken: session.platformToken });
      const d = res.data?.data ?? res.data;
      return { ewbNo: params.ewbNo, cancelDate: String(d?.cancelDate ?? d?.CancelDate ?? new Date().toISOString()) };
    });
  },
};

const CAPABILITY_MATRIX: ProviderCapabilityEntry[] = [
  {
    providerType: "taxpro_gsp",
    displayName: "TaxPro GSP (Chartered Info)",
    integrationRoute: "gsp_passthrough",
    recommendedFor: "Best value Through-GSP route for pharmacies below Rs 100 Cr AATO needing NIC v1.03 IRP + standalone EWB",
    authMechanism: "NIC /eivital/v1.04/auth with TaxPro ASP headers (aspid, password, gstin) + IRP-1/IRP-2 selector",
    encryptionScheme: "RSA-2048 Password & AppKey + AES-256-ECB SEK",
    staticIpRequiredByTenant: false,
    turnoverEligibility: "Any GST-registered Regular taxpayer (no Rs 100 Cr floor)",
    pricingModel: "Rs 0 ASP sandbox (crm.gstefiling.co.in); production prepaid API volume packs via Chartered Info",
    credentialMapping: {
      clientIdLabel: "TaxPro ASP ID (aspid)",
      clientSecretLabel: "TaxPro ASP Password",
      usernameLabel: "GST Portal API Username (Through GSP)",
      passwordLabel: "GST Portal API Password",
      ewbBaseUrlSupported: true,
      irpPreferenceSupported: true,
    },
    approvedHosts: {
      sandbox: getApprovedProviderHosts("taxpro_gsp", "sandbox"),
      production: getApprovedProviderHosts("taxpro_gsp", "production"),
    },
    operations: {
      testConnection: { supported: true, status: "verified", note: "Tests /eivital/v1.04/auth handshake & SEK decryption" },
      generateIrn: { supported: true, status: "verified" },
      getIrnByDoc: { supported: true, status: "verified" },
      cancelIrn: { supported: true, status: "verified" },
      generateEwbByIrn: { supported: true, status: "verified" },
      getEwbByIrn: { supported: true, status: "verified" },
      generateEwbStandalone: { supported: true, status: "conditional", note: "Requires Through-GSP API user active on NIC EWB portal too" },
      getEwbByDoc: { supported: true, status: "conditional", note: "Requires Through-GSP API user active on NIC EWB portal" },
      getEwayBill: { supported: true, status: "conditional", note: "Requires Through-GSP API user active on NIC EWB portal" },
      updateEwbPartB: { supported: true, status: "verified" },
      extendEwbValidity: { supported: true, status: "verified" },
      cancelEwb: { supported: true, status: "verified" },
    },
    caveats: [
      "Taxpayer must create an API User selecting 'Chartered Information Systems' on both einvoice1.gst.gov.in and ewaybillgst.gov.in.",
      "Requires environment-matched NIC_IRP_SANDBOX_PUBLIC_KEY_PEM / NIC_IRP_PRODUCTION_PUBLIC_KEY_PEM in backend env.",
    ],
  },
  {
    providerType: "sandbox_co_in",
    displayName: "Sandbox.co.in (Quicko GST Stack)",
    integrationRoute: "gsp_saas_api",
    recommendedFor: "Fastest self-serve launch & sandbox testing (instant developer signup, zero static IP whitelisting)",
    authMechanism: "2-step REST JWT: POST /authenticate (x-api-key/secret) + taxpayer GST portal /authenticate",
    encryptionScheme: "TLS + JWT Bearer (provider handles NIC RSA/SEK encryption)",
    staticIpRequiredByTenant: false,
    turnoverEligibility: "Any GST-registered Regular taxpayer (no Rs 100 Cr floor)",
    pricingModel: "Rs 0 14-day developer sandbox; tiered SaaS subscription + API credit wallet in production",
    credentialMapping: {
      clientIdLabel: "Sandbox API Key (x-api-key)",
      clientSecretLabel: "Sandbox API Secret (x-api-secret)",
      usernameLabel: "Taxpayer Portal API Username (Through GSP)",
      passwordLabel: "Taxpayer Portal API Password",
      ewbBaseUrlSupported: false,
      irpPreferenceSupported: true,
    },
    approvedHosts: {
      sandbox: getApprovedProviderHosts("sandbox_co_in", "sandbox"),
      production: getApprovedProviderHosts("sandbox_co_in", "production"),
    },
    operations: {
      testConnection: { supported: true, status: "verified", note: "Verifies JWT /authenticate + taxpayer e-Invoice portal handshake" },
      generateIrn: { supported: true, status: "verified" },
      getIrnByDoc: { supported: true, status: "conditional", note: "Verify exact by-doc endpoint availability on active Sandbox workspace plan" },
      cancelIrn: { supported: true, status: "verified" },
      generateEwbByIrn: { supported: true, status: "verified" },
      getEwbByIrn: { supported: true, status: "conditional", note: "Requires active GST Compliance EWB module entitlement" },
      generateEwbStandalone: { supported: true, status: "conditional", note: "Requires E-Way Bill API module & taxpayer EWB portal credentials" },
      getEwbByDoc: { supported: true, status: "conditional" },
      getEwayBill: { supported: true, status: "conditional" },
      updateEwbPartB: { supported: true, status: "conditional" },
      extendEwbValidity: { supported: true, status: "conditional" },
      cancelEwb: { supported: true, status: "conditional" },
    },
    caveats: [
      "Standalone EWB and lookup endpoints marked conditional must be verified against your active Quicko GST Compliance subscription tier during sandbox qualification.",
    ],
  },
  {
    providerType: "cleartax_compatible",
    displayName: "Clear / ClearTax GSP v2",
    integrationRoute: "gsp_saas_api",
    recommendedFor: "Enterprise wholesale chains already holding a ClearTax / Defmacro GSP contract",
    authMechanism: "X-Cleartax-Auth-Token + gstin header per Clear v2 e-Invoice/EWB APIs",
    encryptionScheme: "TLS + Workspace Token (Clear manages NIC SEK)",
    staticIpRequiredByTenant: false,
    turnoverEligibility: "Any GST-registered Regular taxpayer on Clear contract",
    pricingModel: "Rs 0 Clear sandbox via enterprise onboarding; custom annual volume contract in production",
    credentialMapping: {
      clientIdLabel: "Clear Owner / Workspace Ref",
      clientSecretLabel: "X-Cleartax-Auth-Token",
      usernameLabel: "Portal Mapping Username (for audit ref)",
      passwordLabel: "GSTIN Sync Ref",
      ewbBaseUrlSupported: false,
      irpPreferenceSupported: false,
    },
    approvedHosts: {
      sandbox: getApprovedProviderHosts("cleartax_compatible", "sandbox"),
      production: getApprovedProviderHosts("cleartax_compatible", "production"),
    },
    operations: {
      testConnection: { supported: true, status: "verified", note: "Non-mutating GSP lookup probe verifying X-Cleartax-Auth-Token and gstin" },
      generateIrn: { supported: true, status: "verified", note: "PUT /einv/v2/eInvoice/generate" },
      getIrnByDoc: { supported: true, status: "conditional", note: "GET /einv-gsp/core/v1.03/Invoice/irnbydocdetails requires GSP Core enablement" },
      cancelIrn: { supported: true, status: "verified", note: "PUT /einv/v2/eInvoice/cancel" },
      generateEwbByIrn: { supported: true, status: "verified", note: "POST /einv/v2/eInvoice/ewaybill" },
      getEwbByIrn: { supported: true, status: "conditional", note: "GET /einv/v2/eInvoice/get?irn=..." },
      generateEwbStandalone: { supported: true, status: "verified", note: "PUT /einv/v3/ewaybill/generate" },
      getEwbByDoc: { supported: true, status: "conditional", note: "Uses Clear GSP EWB passthrough when enabled on account" },
      getEwayBill: { supported: true, status: "conditional" },
      updateEwbPartB: { supported: true, status: "verified", note: "POST /einv/v1/ewaybill/update?action=PARTB" },
      extendEwbValidity: { supported: true, status: "verified", note: "POST /einv/v1/ewaybill/update?action=EXTEND_VALIDITY" },
      cancelEwb: { supported: true, status: "verified", note: "POST /einv/v2/eInvoice/ewaybill/cancel" },
    },
    caveats: [
      "GSTIN must first be onboarded inside your ClearTax workspace mapped to NIC API user ('Defmacro Software').",
    ],
  },
  {
    providerType: "nic_irp_v1",
    displayName: "NIC Direct IRP v1.03 (Govt Direct)",
    integrationRoute: "direct_irp",
    recommendedFor: "Large enterprise chains >= Rs 100 Cr AATO with dedicated Indian static IPs (Rs 0 govt API fee)",
    authMechanism: "NIC /eivital/v1.04/auth (IRP) and /ewaybillapi/v1.03/auth (EWB) with client_id & client_secret",
    encryptionScheme: "RSA-2048 Password & AppKey + AES-256-ECB SEK",
    staticIpRequiredByTenant: true,
    turnoverEligibility: "Restricted by NIC/GSTN policy to AATO >= Rs 100 Cr (Direct API portal option hidden below threshold)",
    pricingModel: "Rs 0 NIC API fee (requires static Indian public IPv4 NAT infrastructure + NIC Test Summary Report)",
    credentialMapping: {
      clientIdLabel: "NIC Direct Client ID (client_id)",
      clientSecretLabel: "NIC Direct Client Secret (client_secret)",
      usernameLabel: "NIC Portal API Username",
      passwordLabel: "NIC Portal API Password",
      ewbBaseUrlSupported: true,
      irpPreferenceSupported: false,
    },
    approvedHosts: {
      sandbox: getApprovedProviderHosts("nic_irp_v1", "sandbox"),
      production: getApprovedProviderHosts("nic_irp_v1", "production"),
    },
    operations: {
      testConnection: { supported: true, status: "verified", note: "Verifies /eivital/v1.04/auth RSA+SEK session handshake" },
      generateIrn: { supported: true, status: "verified" },
      getIrnByDoc: { supported: true, status: "verified" },
      cancelIrn: { supported: true, status: "verified" },
      generateEwbByIrn: { supported: true, status: "verified" },
      getEwbByIrn: { supported: true, status: "verified" },
      generateEwbStandalone: { supported: true, status: "conditional", note: "Requires E-Way Bill Host URL (ewaybill2.nic.in / ewaybillgst.gov.in) configured" },
      getEwbByDoc: { supported: true, status: "conditional", note: "Requires standalone E-Way Bill Host URL configured" },
      getEwayBill: { supported: true, status: "conditional", note: "Requires standalone E-Way Bill Host URL configured" },
      updateEwbPartB: { supported: true, status: "verified", note: "Supported on IRP host via /eiewb/v1.03/ewaybill/updatePartB" },
      extendEwbValidity: { supported: true, status: "verified", note: "Supported on IRP host via /eiewb/v1.03/ewaybill/extendvalidity" },
      cancelEwb: { supported: true, status: "verified", note: "Supported on IRP host via /eiewb/v1.03/ewaybill/cancel" },
    },
    caveats: [
      "Direct API registration requires AATO >= Rs 100 Cr, sandbox Test Summary Report approval, and max 4 whitelisted Indian static IPv4 addresses.",
      "Standalone EWB endpoints for Delivery Challans and Purchase Returns require separate EWB portal API registration and E-Way Bill Host URL.",
    ],
  },
  {
    providerType: "generic_gsp_rest",
    displayName: "Custom ASP / Proxy REST Bridge",
    integrationRoute: "custom_rest_bridge",
    recommendedFor: "Custom internal ASP middleware proxy implementing Ekavyu REST bridge headers (not direct TaxPro/NIC)",
    authMechanism: "Custom HTTP bridge headers (X-GSTIN, X-Client-Id, X-Client-Secret, X-Username, X-Password)",
    encryptionScheme: "TLS proxy bridge (internal middleware terminates NIC SEK/auth)",
    staticIpRequiredByTenant: false,
    turnoverEligibility: "Depends on upstream GSP connected behind your custom proxy",
    pricingModel: "Depends on upstream ASP middleware proxy configuration",
    credentialMapping: {
      clientIdLabel: "Proxy Client ID",
      clientSecretLabel: "Proxy Client Secret / Token",
      usernameLabel: "Upstream API Username",
      passwordLabel: "Upstream API Password",
      ewbBaseUrlSupported: false,
      irpPreferenceSupported: false,
    },
    approvedHosts: {
      sandbox: getApprovedProviderHosts("generic_gsp_rest", "sandbox"),
      production: getApprovedProviderHosts("generic_gsp_rest", "production"),
    },
    operations: {
      testConnection: { supported: true, status: "conditional", note: "Only succeeds if your custom proxy implements GET /eicore/v1.03/Invoice/irnbydocdetails" },
      generateIrn: { supported: true, status: "conditional", note: "Custom bridge contract; use TaxPro GSP, Sandbox.co.in, ClearTax, or NIC Direct for native providers" },
      getIrnByDoc: { supported: true, status: "conditional" },
      cancelIrn: { supported: true, status: "conditional" },
      generateEwbByIrn: { supported: true, status: "conditional" },
      getEwbByIrn: { supported: true, status: "conditional" },
      generateEwbStandalone: { supported: true, status: "conditional" },
      getEwbByDoc: { supported: true, status: "conditional" },
      getEwayBill: { supported: true, status: "conditional" },
      updateEwbPartB: { supported: true, status: "conditional" },
      extendEwbValidity: { supported: true, status: "conditional" },
      cancelEwb: { supported: true, status: "conditional" },
    },
    caveats: [
      "Do NOT point this adapter directly at TaxPro, NIC, or ClearTax without your own proxy translating X-GSTIN headers — choose the matching native adapter instead.",
      "Custom bridge hosts must be explicitly added to PHARMACY_IRP_ALLOWED_SANDBOX_HOSTS / PHARMACY_IRP_ALLOWED_PRODUCTION_HOSTS.",
    ],
  },
];

export function getProviderCapabilityMatrix(): ProviderCapabilityEntry[] {
  return CAPABILITY_MATRIX.map(entry => ({
    ...entry,
    approvedHosts: {
      sandbox: getApprovedProviderHosts(entry.providerType, "sandbox"),
      production: getApprovedProviderHosts(entry.providerType, "production"),
    },
  }));
}

export function getProviderCapabilities(providerType: ComplianceProviderType): ProviderCapabilityEntry {
  const found = getProviderCapabilityMatrix().find(item => item.providerType === providerType);
  return found || getProviderCapabilityMatrix().find(item => item.providerType === "generic_gsp_rest")!;
}

let overrideAdapter: IrpGspAdapter | null = null;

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
  if (providerType === "taxpro_gsp") return taxproGspAdapter;
  if (providerType === "sandbox_co_in") return sandboxCoInAdapter;
  if (providerType === "cleartax_compatible") return cleartaxAdapter;
  return genericHttpAdapter;
}
