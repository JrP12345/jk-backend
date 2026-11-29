import crypto from "node:crypto";
import { resilientHttpClient } from "../../utilities/resilientHttpClient.ts";
import { CommandError } from "../CommandReceiptService.ts";
import { validateGenuineEwbBundle, validateGenuineIrnBundle, type TransportMode } from "../../utilities/pharmacyCompliance.ts";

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

  constructor(message: string, opts: { retryable: boolean; duplicateIrnConflict?: boolean; statusCode?: number }) {
    super(message);
    this.name = "IrpUpstreamError";
    this.retryable = opts.retryable;
    this.duplicateIrnConflict = Boolean(opts.duplicateIrnConflict);
    this.statusCode = opts.statusCode ?? (opts.retryable ? 503 : 409);
  }
}

function validateHttpsGatewayUrl(raw: string) {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new CommandError(400, "GSP / IRP endpoint URL is invalid");
  }
  if (parsed.protocol !== "https:") {
    throw new CommandError(400, "GSP / IRP endpoint URL must use HTTPS");
  }
  return parsed.toString().replace(/\/+$/, "");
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

function extractErrorDetails(err: any): { msg: string; retryable: boolean; duplicate: boolean; status: number } {
  const status = Number(err?.status || err?.response?.status || 503);
  const body = err?.data || err?.response?.data || err?.originalError?.data;
  const rawMsg = String(body?.message || body?.ErrorMessage || err?.message || "GSP / IRP request failed");
  const dup = /duplicate\s*irn|already\s*generated|2150/i.test(rawMsg);
  const retryable = status === 408 || status === 429 || status >= 500 || err?.name === "AmbiguousOutcomeError";
  return { msg: rawMsg, retryable, duplicate: dup, status: Number.isFinite(status) ? status : 503 };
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
    const base = validateHttpsGatewayUrl(creds.baseUrl);
    try {
      const res = await resilientHttpClient.request<any>(`${base}/eicore/v1.03/Invoice`, {
        provider: `gst-irp:${creds.providerType}`,
        method: "POST",
        headers: buildAuthHeaders(creds, idempotencyKey),
        body: payload,
        timeoutMs: 12000,
        idempotencyKey,
        isIdempotent: true,
      });
      return parseIrnPayload(res.data);
    } catch (err) {
      if (err instanceof CommandError) throw err;
      const info = extractErrorDetails(err);
      throw new IrpUpstreamError(info.msg, { retryable: info.retryable, duplicateIrnConflict: info.duplicate, statusCode: info.status });
    }
  },

  async getIrnByDoc(creds, doc) {
    const base = validateHttpsGatewayUrl(creds.baseUrl);
    const params = new URLSearchParams({ doctype: doc.docType, docnum: doc.docNo, docdate: doc.docDateSlash });
    try {
      const res = await resilientHttpClient.request<any>(`${base}/eicore/v1.03/Invoice/irnbydocdetails?${params}`, {
        provider: `gst-irp:${creds.providerType}`,
        method: "GET",
        headers: buildAuthHeaders(creds),
        timeoutMs: 10000,
        isIdempotent: true,
      });
      if (!res.data || res.data?.status === 0) return null;
      return parseIrnPayload(res.data);
    } catch (err) {
      if ((err as { status?: number })?.status === 404) return null;
      const info = extractErrorDetails(err);
      throw new IrpUpstreamError(info.msg, { retryable: info.retryable, statusCode: info.status });
    }
  },

  async cancelIrn(creds, params) {
    const base = validateHttpsGatewayUrl(creds.baseUrl);
    try {
      const res = await resilientHttpClient.request<any>(`${base}/eicore/v1.03/Invoice/Cancel`, {
        provider: `gst-irp:${creds.providerType}`,
        method: "POST",
        headers: buildAuthHeaders(creds),
        body: { Irn: params.irn, CnlRsn: params.cancelReasonCode, CnlRem: params.cancelRemarks },
        timeoutMs: 10000,
      });
      const d = res.data?.data ?? res.data?.Data ?? res.data;
      return { irn: String(d?.Irn || params.irn), cancelDate: String(d?.CancelDate || new Date().toISOString()) };
    } catch (err) {
      const info = extractErrorDetails(err);
      throw new IrpUpstreamError(info.msg, { retryable: info.retryable, statusCode: info.status });
    }
  },

  async generateEwayBill(creds, payload, idempotencyKey) {
    const base = validateHttpsGatewayUrl(creds.baseUrl);
    try {
      const res = await resilientHttpClient.request<any>(`${base}/ewaybill/v1.03/genewaybill`, {
        provider: `gst-ewb:${creds.providerType}`,
        method: "POST",
        headers: buildAuthHeaders(creds, idempotencyKey),
        body: payload,
        timeoutMs: 12000,
        idempotencyKey,
        isIdempotent: true,
      });
      const d = res.data?.data ?? res.data?.Data ?? res.data;
      return validateGenuineEwbBundle({
        ewbNo: d?.ewayBillNo ?? d?.EwbNo ?? d?.ewbNo,
        ewbDate: d?.ewayBillDate ?? d?.EwbDt ?? d?.ewbDate ?? new Date().toISOString(),
        validUntil: d?.validUpto ?? d?.EwbValidTill ?? d?.validUntil,
      });
    } catch (err) {
      if (err instanceof CommandError) throw err;
      const info = extractErrorDetails(err);
      throw new IrpUpstreamError(info.msg, { retryable: info.retryable, statusCode: info.status });
    }
  },

  async updateEwbPartB(creds, params) {
    const base = validateHttpsGatewayUrl(creds.baseUrl);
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
      });
      const d = res.data?.data ?? res.data;
      return {
        ewbNo: params.ewbNo,
        validUntil: d?.validUpto ?? d?.validUntil,
        updatedDate: String(d?.vehUpdDate ?? new Date().toISOString()),
      };
    } catch (err) {
      const info = extractErrorDetails(err);
      throw new IrpUpstreamError(info.msg, { retryable: info.retryable, statusCode: info.status });
    }
  },

  async cancelEwayBill(creds, params) {
    const base = validateHttpsGatewayUrl(creds.baseUrl);
    try {
      const res = await resilientHttpClient.request<any>(`${base}/ewaybill/v1.03/cancel`, {
        provider: `gst-ewb:${creds.providerType}`,
        method: "POST",
        headers: buildAuthHeaders(creds),
        body: { ewbNo: Number(params.ewbNo), cancelRsnCode: Number(params.cancelReasonCode), cancelRmrk: params.cancelRemarks },
        timeoutMs: 10000,
      });
      const d = res.data?.data ?? res.data;
      return { ewbNo: params.ewbNo, cancelDate: String(d?.cancelDate ?? new Date().toISOString()) };
    } catch (err) {
      const info = extractErrorDetails(err);
      throw new IrpUpstreamError(info.msg, { retryable: info.retryable, statusCode: info.status });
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

const cleartaxAdapter: IrpGspAdapter = {
  ...genericHttpAdapter,
  async generateIrn(creds, payload, idempotencyKey) {
    const base = validateHttpsGatewayUrl(creds.baseUrl);
    try {
      const res = await resilientHttpClient.request<any>(`${base}/eInvoice/v2/eInvoice/generate`, {
        provider: "gst-irp:cleartax_compatible",
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "X-Cleartax-Auth-Token": creds.clientSecret,
          gstin: creds.gstin,
          "X-Request-ID": idempotencyKey,
        },
        body: [{ transaction: payload }],
        timeoutMs: 12000,
        idempotencyKey,
        isIdempotent: true,
      });
      const first = Array.isArray(res.data) ? res.data[0]?.govt_response : res.data?.govt_response ?? res.data;
      return parseIrnPayload(first);
    } catch (err) {
      if (err instanceof CommandError) throw err;
      const info = extractErrorDetails(err);
      throw new IrpUpstreamError(info.msg, { retryable: info.retryable, duplicateIrnConflict: info.duplicate, statusCode: info.status });
    }
  },
};

const nicIrpV1Adapter: IrpGspAdapter = {
  ...genericHttpAdapter,
  async generateIrn(creds, payload, idempotencyKey) {
    const publicKeyPem = process.env.NIC_IRP_PUBLIC_KEY_PEM;
    if (!publicKeyPem) {
      throw new CommandError(503, "NIC IRP v1 requires NIC_IRP_PUBLIC_KEY_PEM for RSA-2048 AppKey/SEK encryption");
    }
    const base = validateHttpsGatewayUrl(creds.baseUrl);
    const appKey = crypto.randomBytes(32);
    const authRes = await resilientHttpClient.request<any>(`${base}/eivital/v1.04/auth`, {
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
          ForceRefreshAccessToken: false,
        },
      },
      timeoutMs: 10000,
    });
    const sek = decryptNicSekWithAppKey(authRes.data?.Data?.Sek, appKey);
    const encData = encryptNicPayloadWithSek(payload, sek);
    const res = await resilientHttpClient.request<any>(`${base}/eicore/v1.03/Invoice`, {
      provider: "gst-irp:nic_irp_v1",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        gstin: creds.gstin,
        user_name: creds.username,
        AuthToken: String(authRes.data?.Data?.AuthToken || ""),
        "X-Request-ID": idempotencyKey,
      },
      body: { Data: encData },
      timeoutMs: 12000,
      idempotencyKey,
      isIdempotent: true,
    });
    const decrypted = typeof res.data?.Data === "string" ? decryptNicPayloadWithSek(res.data.Data, sek) : res.data;
    return parseIrnPayload(decrypted);
  },
};

/** Test / local sandbox harness hook; never generates or fakes IRNs in production code. */
export function setIrpGspAdapterForTesting(adapter: IrpGspAdapter | null) {
  overrideAdapter = adapter;
}

export function getIrpGspAdapter(providerType?: IrpGatewayCredentials["providerType"]): IrpGspAdapter {
  if (overrideAdapter) return overrideAdapter;
  if (providerType === "nic_irp_v1") return nicIrpV1Adapter;
  if (providerType === "cleartax_compatible") return cleartaxAdapter;
  return genericHttpAdapter;
}
