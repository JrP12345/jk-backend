import { createHash, createVerify } from "node:crypto";
import { CommandError } from "../services/CommandReceiptService.ts";
import { indiaFinancialYear } from "./indiaFinancialYear.ts";
import { locationDateKey } from "./locationTime.ts";
import { normalizeGstr1Uqc } from "./pharmacyGstr1.ts";

/** CGST Rule 138 base consignment value threshold (Rs 50,000 = 5,000,000 paise). */
export const EWB_DEFAULT_THRESHOLD_PAISE = 5_000_000;
export const EWB_STATE_1L_THRESHOLD_PAISE = 10_000_000;
export const EWB_180_DAY_LIMIT_DAYS = 180;
export const EWB_PARTA_HOLD_DAYS = 15;
export const EWB_CANCEL_WINDOW_HOURS = 24;
export const EWB_EXTENSION_WINDOW_HOURS = 8;
export const EWB_MAX_VALIDITY_DAYS = 360;
export const EINVOICE_30_DAY_LIMIT_DAYS = 30;

const EWB_1L_INTRASTATE_STATES = new Set(["07", "10", "19", "27", "33"]);

export function defaultIntrastateEwbThresholdPaise(stateCode?: string | null): number {
  const clean = String(stateCode || "").trim();
  return EWB_1L_INTRASTATE_STATES.has(clean) ? EWB_STATE_1L_THRESHOLD_PAISE : EWB_DEFAULT_THRESHOLD_PAISE;
}

export const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
export const TRANSPORTER_ID_REGEX = /^([0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]|88[0-9]{2}[A-Z0-9]{11})$/;
export const STATE_CODE_REGEX = /^(0[1-9]|[12][0-9]|3[0-8]|97)$/;
export const PIN_CODE_REGEX = /^[1-9][0-9]{5}$/;
export const INDIAN_VEHICLE_REGEX = /^[A-Z]{2}[0-9]{1,2}[A-Z]{0,3}[0-9]{4}$/;
export const IRN_HEX_REGEX = /^[a-f0-9]{64}$/i;
export const EWB_NO_REGEX = /^[0-9]{12}$/;

export const IRN_CANCEL_REASON_CODES: Record<string, string> = {
  "1": "Duplicate",
  "2": "Data entry mistake",
  "3": "Order cancelled",
  "4": "Others",
};

export const EWB_CANCEL_REASON_CODES: Record<string, string> = {
  "1": "Duplicate",
  "2": "Order Cancelled",
  "3": "Data Entry Mistake",
  "4": "Others",
};

export const EWB_PARTB_REASON_CODES: Record<string, string> = {
  "1": "Due to Break Down",
  "2": "Due to Transshipment",
  "3": "Others",
  "4": "First Time",
  "5": "Natural Calamities",
};

export const EWB_EXTEND_REASON_CODES: Record<string, string> = {
  "1": "Natural Calamity",
  "2": "Law and Order Situation",
  "3": "Transshipment",
  "4": "Accident",
  "5": "Others",
};

export const TRANSPORT_MODES = ["road", "rail", "air", "ship"] as const;
export type TransportMode = (typeof TRANSPORT_MODES)[number];

export const DISPATCH_STATUSES = ["not_dispatched", "packed", "dispatched", "in_transit", "delivered"] as const;
export type DispatchStatus = (typeof DISPATCH_STATUSES)[number];

const TRANSPORT_MODE_NIC: Record<TransportMode, string> = {
  road: "1",
  rail: "2",
  air: "3",
  ship: "4",
};

export function normalizeVehicleNumber(raw?: string | null): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  const clean = raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!INDIAN_VEHICLE_REGEX.test(clean)) {
    throw new CommandError(400, "Vehicle number must match Indian registration format (e.g. GJ01AB1234)");
  }
  return clean;
}

export function normalizeTransporterId(raw?: string | null): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  const clean = raw.trim().toUpperCase();
  if (!TRANSPORTER_ID_REGEX.test(clean)) {
    throw new CommandError(400, "Transporter ID must be a valid 15-character GSTIN or 15-character GST TRANSIN");
  }
  return clean;
}

export function normalizePinCode(raw?: string | null): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  const clean = raw.trim();
  if (!PIN_CODE_REGEX.test(clean)) {
    throw new CommandError(400, "Postal PIN code must be a valid 6-digit Indian PIN");
  }
  return clean;
}

export function paiseToInrNumber(paise: number | bigint): number {
  const val = typeof paise === "bigint" ? paise : BigInt(Math.round(paise));
  const abs = val < 0n ? -val : val;
  return Number(`${val < 0n ? "-" : ""}${abs / 100n}.${String(abs % 100n).padStart(2, "0")}`);
}

export function formatSlashDate(date: Date | string, timezone = "Asia/Kolkata"): string {
  const d = date instanceof Date ? date : new Date(date);
  if (!Number.isFinite(d.getTime())) throw new CommandError(409, "Invalid document date");
  const key = locationDateKey(d, timezone); // YYYY-MM-DD
  return `${key.slice(8, 10)}/${key.slice(5, 7)}/${key.slice(0, 4)}`;
}

export function documentAgeCalendarDays(issuedAt: Date | string, now = new Date(), timezone = "Asia/Kolkata"): number {
  const issuedKey = locationDateKey(issuedAt instanceof Date ? issuedAt : new Date(issuedAt), timezone);
  const nowKey = locationDateKey(now, timezone);
  const a = Date.parse(`${issuedKey}T12:00:00Z`);
  const b = Date.parse(`${nowKey}T12:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.floor((b - a) / 86400000);
}

/** Parse NIC E-Way Bill timestamp ("DD/MM/YYYY HH:mm:ss", "DD/MM/YYYY hh:mm:ss AM/PM", or ISO) in IST. */
export function parseEwbTimestampMs(raw?: string | null): number | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const nicMatch = trimmed.match(/^(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?)?$/i);
  if (nicMatch) {
    const [, dd, mm, yyyy, hhRaw, minRaw, secRaw, ampm] = nicMatch;
    let hh = hhRaw !== undefined ? Number(hhRaw) : 23;
    const min = minRaw !== undefined ? Number(minRaw) : 59;
    const sec = secRaw !== undefined ? Number(secRaw) : 59;
    if (ampm) {
      const upper = ampm.toUpperCase();
      if (upper === "PM" && hh < 12) hh += 12;
      if (upper === "AM" && hh === 12) hh = 0;
    }
    const iso = `${yyyy}-${mm}-${dd}T${String(hh).padStart(2, "0")}:${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}+05:30`;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : null;
  }
  const isoMs = Date.parse(trimmed);
  return Number.isFinite(isoMs) ? isoMs : null;
}

export function formatEwbTimestampIst(ms: number): string {
  const dateKey = locationDateKey(new Date(ms), "Asia/Kolkata");
  const ist = new Date(ms + 330 * 60_000);
  const hh = String(ist.getUTCHours()).padStart(2, "0");
  const min = String(ist.getUTCMinutes()).padStart(2, "0");
  const ss = String(ist.getUTCSeconds()).padStart(2, "0");
  return `${dateKey.slice(8, 10)}/${dateKey.slice(5, 7)}/${dateKey.slice(0, 4)} ${hh}:${min}:${ss}`;
}

export function computeEstimatedEwbValidUntil(params: {
  generatedAt?: Date | string;
  distanceKm?: number;
  vehicleType?: "regular" | "over_dimensional";
}): string {
  const baseDate = params.generatedAt ? (params.generatedAt instanceof Date ? params.generatedAt : new Date(params.generatedAt)) : new Date();
  const safeBase = Number.isFinite(baseDate.getTime()) ? baseDate : new Date();
  const distanceKm = Math.max(0, Number(params.distanceKm || 0));
  const stepKm = params.vehicleType === "over_dimensional" ? 20 : 200;
  const days = Math.max(1, Math.ceil(Math.max(1, distanceKm) / stepKm));
  const startKey = locationDateKey(safeBase, "Asia/Kolkata");
  const startMidnightIstMs = Date.parse(`${startKey}T00:00:00+05:30`);
  const expiryMs = startMidnightIstMs + days * 86400_000 + (23 * 3600 + 59 * 60 + 59) * 1000;
  return formatEwbTimestampIst(expiryMs);
}

export function assertEwbExtensionWindow(params: {
  ewbDate?: string | null;
  validUntil?: string | null;
  now?: Date;
}) {
  const nowMs = (params.now ?? new Date()).getTime();
  const validUntilMs = parseEwbTimestampMs(params.validUntil);
  if (validUntilMs === null) {
    throw new CommandError(409, "E-Way Bill validity timestamp is missing; reconcile E-Way Bill details before extending validity.");
  }
  const windowMs = EWB_EXTENSION_WINDOW_HOURS * 3600_000;
  if (nowMs < validUntilMs - windowMs) {
    throw new CommandError(
      409,
      `Rule 138(10): E-Way Bill validity can only be extended within ${EWB_EXTENSION_WINDOW_HOURS} hours before expiry (current validUntil: ${params.validUntil}).`
    );
  }
  if (nowMs > validUntilMs + windowMs) {
    throw new CommandError(
      409,
      `Rule 138(10): E-Way Bill extension window closed ${EWB_EXTENSION_WINDOW_HOURS} hours after expiry (${params.validUntil}).`
    );
  }
  const ewbDateMs = parseEwbTimestampMs(params.ewbDate);
  if (ewbDateMs !== null && nowMs - ewbDateMs >= EWB_MAX_VALIDITY_DAYS * 86400_000) {
    throw new CommandError(
      409,
      `Rule 138: E-Way Bill has reached the maximum ${EWB_MAX_VALIDITY_DAYS}-day cumulative validity period.`
    );
  }
}

export function assertEwbCancelWindow(params: {
  ewbDate?: string | null;
  dispatchStatus?: string | null;
  now?: Date;
}) {
  if (params.dispatchStatus && ["dispatched", "in_transit", "delivered"].includes(params.dispatchStatus)) {
    throw new CommandError(
      409,
      "E-Way Bill cannot be cancelled after physical dispatch or during transit under CGST Rule 138(9)."
    );
  }
  const ewbDateMs = parseEwbTimestampMs(params.ewbDate);
  if (ewbDateMs !== null) {
    const nowMs = (params.now ?? new Date()).getTime();
    if (nowMs - ewbDateMs > EWB_CANCEL_WINDOW_HOURS * 3600_000) {
      throw new CommandError(
        409,
        `Rule 138(9): E-Way Bill cancellation is permitted only within ${EWB_CANCEL_WINDOW_HOURS} hours of generation (generated at ${params.ewbDate}).`
      );
    }
  }
}

const DEFAULT_NIC_IRP_PUBLIC_KEY_SPKI =
  "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEArxd93uLDs8HTPqcSPpxZ" +
  "rf0Dc29r3iPp0a8filjAyeX4RAH6lWm9qFt26CcE8ESYtmo1sVtswvs7VH4Bjg/F" +
  "DlRpd+MnAlXuxChij8/vjyAwE71ucMrmZhxM8rOSfPML8fniZ8trr3I4R2o4xWh6" +
  "no/xTUtZ02/yUEXbphw3DEuefzHEQnEF+quGji9pvGnPO6Krmnri9H4WPY0ysPQQ" +
  "Qd82bUZCk9XdhSZcW/am8wBulYokITRMVHlbRXqu1pOFmQMO5oSpyZU3pXbsx+Ox" +
  "IOc4EDX0WMa9aH4+snt18WAXVGwF2B4fmBk7AtmkFzrTmbpmyVqA3KO2IjzMZPw0" +
  "hQIDAQAB";

function spkiToPem(spkiOrPem: string): string {
  const trimmed = spkiOrPem.trim();
  if (trimmed.includes("BEGIN PUBLIC KEY")) return trimmed;
  const wrapped = trimmed.match(/.{1,64}/g)?.join("\n") || trimmed;
  return `-----BEGIN PUBLIC KEY-----\n${wrapped}\n-----END PUBLIC KEY-----`;
}

export const DEFAULT_NIC_IRP_PUBLIC_KEY_PEM = spkiToPem(DEFAULT_NIC_IRP_PUBLIC_KEY_SPKI);

let testIrpQrVerificationPublicKeys: string[] | null = null;

export function setIrpQrVerificationPublicKeysForTesting(keys: string[] | null) {
  if (process.env.NODE_ENV === "production" && keys !== null) {
    throw new Error("Testing IRP public key overrides are not permitted in production");
  }
  testIrpQrVerificationPublicKeys = keys ? keys.map(spkiToPem) : null;
}

export function getTrustedIrpVerificationPublicKeys(): string[] {
  return testIrpQrVerificationPublicKeys
    ? [...testIrpQrVerificationPublicKeys, DEFAULT_NIC_IRP_PUBLIC_KEY_PEM]
    : [DEFAULT_NIC_IRP_PUBLIC_KEY_PEM];
}

export function computeNicExpectedIrn(params: {
  sellerGstin: string;
  issuedAt: Date | string;
  docType: "INV" | "CRN" | "DBN";
  docNo: string;
  timezone?: string;
}): string {
  const tz = params.timezone || "Asia/Kolkata";
  const dateKey = locationDateKey(params.issuedAt instanceof Date ? params.issuedAt : new Date(params.issuedAt), tz);
  const fy = indiaFinancialYear(new Date(`${dateKey}T12:00:00Z`)).label;
  const canonical = `${String(params.sellerGstin || "").trim().toUpperCase()}${fy}${params.docType}${String(params.docNo || "").trim()}`;
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

function decodeBase64UrlJson(segment: string, label: string): any {
  try {
    const raw = Buffer.from(segment, "base64url").toString("utf8");
    return JSON.parse(raw);
  } catch {
    throw new CommandError(422, `Invalid ${label} JWS encoding`);
  }
}

function parseSlashDateNoonUtc(slashDate: string): Date | null {
  const match = /^([0-9]{2})\/([0-9]{2})\/([0-9]{4})$/.exec(slashDate.trim());
  if (!match) return null;
  const iso = `${match[3]}-${match[2]}-${match[1]}T12:00:00Z`;
  const parsed = new Date(iso);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

function parseNicJwsToken(
  token: string,
  label: string,
  requireSignature: boolean
): { header: any; payload: any; data: any; signatureVerified: boolean } {
  const parts = token.trim().split(".");
  if (parts.length !== 3 || parts.some(part => !part.length)) {
    throw new CommandError(422, `${label} must be a valid RS256 signed JWS token (header.payload.signature)`);
  }
  const [headerB64, payloadB64, signatureB64] = parts;
  const header = decodeBase64UrlJson(headerB64, `${label} header`);
  if (!header || typeof header !== "object" || header.alg !== "RS256") {
    throw new CommandError(422, `${label} must declare alg=RS256`);
  }

  let sigBytes: Buffer;
  try {
    sigBytes = Buffer.from(signatureB64, "base64url");
  } catch {
    throw new CommandError(422, `Invalid ${label} JWS signature encoding`);
  }
  if (!sigBytes.length) {
    throw new CommandError(422, `${label} signature is empty`);
  }

  const signingInput = `${headerB64}.${payloadB64}`;
  let signatureVerified = false;
  for (const pem of getTrustedIrpVerificationPublicKeys()) {
    try {
      const verifier = createVerify("RSA-SHA256");
      verifier.update(signingInput, "utf8");
      verifier.end();
      if (verifier.verify(pem, sigBytes)) {
        signatureVerified = true;
        break;
      }
    } catch {
      // Try next trusted IRP key.
    }
  }

  if (requireSignature && !signatureVerified) {
    throw new CommandError(
      422,
      `${label} cryptographic signature could not be verified against trusted NIC IRP public keys`
    );
  }

  const payload = decodeBase64UrlJson(payloadB64, `${label} payload`);
  if (!payload || typeof payload !== "object") {
    throw new CommandError(422, `${label} payload is invalid`);
  }
  let data: any = payload;
  if (typeof payload.data === "string") {
    try {
      data = JSON.parse(payload.data);
    } catch {
      throw new CommandError(422, `${label} embedded data payload is not valid JSON`);
    }
  } else if (payload.data && typeof payload.data === "object") {
    data = payload.data;
  }

  return { header, payload, data, signatureVerified };
}

/** Assert genuine IRP response fields; rejects synthetic or placeholder values. */
export function validateGenuineIrnBundle(raw: {
  irn?: unknown;
  ackNo?: unknown;
  ackDt?: unknown;
  signedQrCode?: unknown;
}) {
  const irn = typeof raw.irn === "string" ? raw.irn.trim().toLowerCase() : "";
  if (!IRN_HEX_REGEX.test(irn)) {
    throw new CommandError(400, "Authentic IRP IRN must be a valid 64-character hexadecimal SHA-256 identifier");
  }
  const ackNo = raw.ackNo !== undefined && raw.ackNo !== null ? String(raw.ackNo).trim() : "";
  if (!ackNo || !/^[a-zA-Z0-9-]{4,40}$/.test(ackNo)) {
    throw new CommandError(400, "Authentic IRP acknowledgement number (AckNo) is required");
  }
  const ackDt = typeof raw.ackDt === "string" ? raw.ackDt.trim() : "";
  if (!ackDt || ackDt.length < 8 || ackDt.length > 40 || !Number.isFinite(Date.parse(ackDt.replace(" ", "T")))) {
    throw new CommandError(400, "Authentic IRP acknowledgement timestamp (AckDt) is required");
  }
  const signedQrCode = typeof raw.signedQrCode === "string" ? raw.signedQrCode.trim() : "";
  if (signedQrCode.length < 20 || /^FAKE|^SYNTHETIC|^TEST-QR|^SIGNED-NIC-QR/i.test(signedQrCode)) {
    throw new CommandError(400, "Authentic government-signed QR payload (SignedQRCode) is required from NIC/IRP");
  }
  return { irn, ackNo, ackDt, signedQrCode };
}

export interface VerifyIrnEvidenceResult {
  irn: string;
  ackNo: string;
  ackDt: string;
  signedQrCode: string;
  signedInvoice?: string;
  verificationMethod: "nic_qr_signature" | "provider_reconciliation";
  qrClaims: {
    sellerGstin: string;
    buyerGstin: string;
    docType: string;
    docNo: string;
    docDt: string;
    totInvValPaise: number;
  };
}

/** Verify cryptographic IRN proof + bind GSTIN, FY, DocTyp, DocNo, DocDt, and TotInvVal to the target document. */
export function verifyAndBindIrnEvidence(params: {
  irn: unknown;
  ackNo: unknown;
  ackDt: unknown;
  signedQrCode: unknown;
  signedInvoice?: unknown;
  expected: {
    sellerGstin: string;
    buyerGstin: string;
    docType: "INV" | "CRN" | "DBN";
    docNo: string;
    issuedAt: Date | string;
    timezone?: string;
    totalValuePaise: number;
    invoiceType?: string;
  };
  verificationMode: "qr_signature" | "provider_api";
}): VerifyIrnEvidenceResult {
  const valid = validateGenuineIrnBundle({
    irn: params.irn,
    ackNo: params.ackNo,
    ackDt: params.ackDt,
    signedQrCode: params.signedQrCode,
  });

  const tz = params.expected.timezone || "Asia/Kolkata";
  const expectedSellerGstin = String(params.expected.sellerGstin || "").trim().toUpperCase();
  const expectedBuyerGstin = String(params.expected.buyerGstin || "").trim().toUpperCase();
  const expectedDocNo = String(params.expected.docNo || "").trim();
  const expectedDocDt = formatSlashDate(params.expected.issuedAt, tz);
  const expectedFy = indiaFinancialYear(
    new Date(`${locationDateKey(params.expected.issuedAt instanceof Date ? params.expected.issuedAt : new Date(params.expected.issuedAt), tz)}T12:00:00Z`)
  ).label;

  const expectedIrn = computeNicExpectedIrn({
    sellerGstin: expectedSellerGstin,
    issuedAt: params.expected.issuedAt,
    docType: params.expected.docType,
    docNo: expectedDocNo,
    timezone: tz,
  });
  if (valid.irn !== expectedIrn) {
    throw new CommandError(
      422,
      `IRN does not match canonical NIC SHA-256 digest for ${expectedSellerGstin}, FY ${expectedFy}, ${params.expected.docType} ${expectedDocNo}`
    );
  }

  const parsedQr = parseNicJwsToken(valid.signedQrCode, "SignedQRCode", params.verificationMode === "qr_signature");
  const qrData = parsedQr.data || {};
  const qrIrn = String(qrData.Irn || "").trim().toLowerCase();
  const qrSeller = String(qrData.SellerGstin || "").trim().toUpperCase();
  const qrBuyer = String(qrData.BuyerGstin || "").trim().toUpperCase();
  const qrDocTyp = String(qrData.DocTyp || "").trim().toUpperCase();
  const qrDocNo = String(qrData.DocNo || "").trim();
  const qrDocDt = String(qrData.DocDt || "").trim();
  const qrTotInvNum = Number(qrData.TotInvVal);

  if (qrIrn !== expectedIrn) {
    throw new CommandError(422, "SignedQRCode IRN claim does not match the submitted IRN");
  }
  if (qrSeller !== expectedSellerGstin) {
    throw new CommandError(422, `SignedQRCode SellerGstin (${qrSeller || "missing"}) does not match seller GSTIN ${expectedSellerGstin}`);
  }
  const allowExportUrp = params.expected.invoiceType === "EXPORT" && (!expectedBuyerGstin || expectedBuyerGstin === "URP") && qrBuyer === "URP";
  if (!allowExportUrp && qrBuyer !== expectedBuyerGstin) {
    throw new CommandError(422, `SignedQRCode BuyerGstin (${qrBuyer || "missing"}) does not match buyer GSTIN ${expectedBuyerGstin || "URP"}`);
  }
  if (qrDocTyp !== params.expected.docType) {
    throw new CommandError(422, `SignedQRCode DocTyp (${qrDocTyp || "missing"}) does not match expected ${params.expected.docType}`);
  }
  if (qrDocNo !== expectedDocNo) {
    throw new CommandError(422, `SignedQRCode DocNo (${qrDocNo || "missing"}) does not match document number ${expectedDocNo}`);
  }
  const qrDtParsed = parseSlashDateNoonUtc(qrDocDt);
  if (!qrDtParsed || qrDocDt !== expectedDocDt || indiaFinancialYear(qrDtParsed).label !== expectedFy) {
    throw new CommandError(
      422,
      `SignedQRCode DocDt (${qrDocDt || "missing"}) does not match document date ${expectedDocDt} in FY ${expectedFy}`
    );
  }
  if (!Number.isFinite(qrTotInvNum) || Math.abs(Math.round(qrTotInvNum * 100) - Math.round(params.expected.totalValuePaise)) > 1) {
    throw new CommandError(
      422,
      `SignedQRCode TotInvVal (${qrData.TotInvVal ?? "missing"}) does not match document total ${paiseToInrNumber(params.expected.totalValuePaise)}`
    );
  }

  let verifiedSignedInvoice: string | undefined;
  const rawSignedInv = typeof params.signedInvoice === "string" ? params.signedInvoice.trim() : "";
  if (rawSignedInv) {
    const parsedInv = parseNicJwsToken(rawSignedInv, "SignedInvoice", params.verificationMode === "qr_signature");
    const invData = parsedInv.data || {};
    const invIrn = String(invData.Irn || "").trim().toLowerCase();
    const invSeller = String(invData.SellerDtls?.Gstin || "").trim().toUpperCase();
    const invBuyer = String(invData.BuyerDtls?.Gstin || "").trim().toUpperCase();
    const invTyp = String(invData.DocDtls?.Typ || "").trim().toUpperCase();
    const invNo = String(invData.DocDtls?.No || "").trim();
    const invDt = String(invData.DocDtls?.Dt || "").trim();
    const invTotVal = Number(invData.ValDtls?.TotInvVal);
    if (
      invIrn !== expectedIrn ||
      invSeller !== expectedSellerGstin ||
      (!allowExportUrp && invBuyer !== expectedBuyerGstin) ||
      invTyp !== params.expected.docType ||
      invNo !== expectedDocNo ||
      invDt !== expectedDocDt ||
      !Number.isFinite(invTotVal) ||
      Math.abs(Math.round(invTotVal * 100) - Math.round(params.expected.totalValuePaise)) > 1
    ) {
      throw new CommandError(422, "SignedInvoice payload claims do not match the target document");
    }
    verifiedSignedInvoice = rawSignedInv;
  }

  return {
    irn: valid.irn,
    ackNo: valid.ackNo,
    ackDt: valid.ackDt,
    signedQrCode: valid.signedQrCode,
    signedInvoice: verifiedSignedInvoice,
    verificationMethod: parsedQr.signatureVerified ? "nic_qr_signature" : "provider_reconciliation",
    qrClaims: {
      sellerGstin: qrSeller,
      buyerGstin: qrBuyer,
      docType: qrDocTyp,
      docNo: qrDocNo,
      docDt: qrDocDt,
      totInvValPaise: Math.round(qrTotInvNum * 100),
    },
  };
}

export function validateGenuineEwbBundle(raw: {
  ewbNo?: unknown;
  ewbDate?: unknown;
  validUntil?: unknown;
}) {
  const ewbNo = raw.ewbNo !== undefined && raw.ewbNo !== null ? String(raw.ewbNo).trim() : "";
  if (!EWB_NO_REGEX.test(ewbNo)) {
    throw new CommandError(400, "E-Way Bill number must be a valid 12-digit NIC EWB number");
  }
  const ewbDate = typeof raw.ewbDate === "string" ? raw.ewbDate.trim() : "";
  if (!ewbDate || ewbDate.length < 8 || ewbDate.length > 40) {
    throw new CommandError(400, "E-Way Bill generation date/time is required");
  }
  const validUntil = typeof raw.validUntil === "string" && raw.validUntil.trim() ? raw.validUntil.trim() : undefined;
  return { ewbNo, ewbDate, ...(validUntil ? { validUntil } : {}) };
}

/** Calculate taxable + zero-rated consignment value excluding exempt, nil-rated, and non-GST lines (Rule 138 Explanation 2). */
export function ewayConsignmentValuePaise(lines: Array<{ gstRate?: number; taxTreatment?: string; grossAmountPaise?: number; totalAmountPaise?: number }>, roundOffPaise = 0): number {
  let taxableGross = 0n;
  for (const line of lines) {
    const t = line.taxTreatment;
    if (t === "exempt" || t === "nil_rated" || t === "non_gst" || (t !== "zero_rated" && (line.gstRate ?? 0) === 0)) continue;
    taxableGross += BigInt(line.grossAmountPaise ?? line.totalAmountPaise ?? 0);
  }
  if (taxableGross === 0n) return 0;
  return Math.max(0, Number(taxableGross + BigInt(roundOffPaise)));
}

export function evaluateCompliancePolicy(params: {
  sellerProfile: any;
  documentKind:
    | "tax_invoice"
    | "bill_of_supply"
    | "invoice_cum_bill_of_supply"
    | "ordinary_bill"
    | "delivery_challan"
    | "credit_note"
    | "debit_note"
    | "purchase_return";
  invoiceType?: string;
  buyerGstRegistration?: string;
  buyerGstin?: string;
  isInterstate: boolean;
  movementReason?: string;
  isCommercialNote?: boolean;
  physicalMovement?: boolean;
  lines: Array<{ gstRate?: number; taxTreatment?: string; grossAmountPaise?: number; totalAmountPaise?: number }>;
  roundOffPaise?: number;
}) {
  const cfg = params.sellerProfile?.complianceConfig || {};
  const eInvoiceMode: "blocked" | "manual_portal" | "gsp_api" =
    cfg.eInvoiceMode || (params.sellerProfile?.electronicReportingRequired ? "blocked" : "blocked");
  const turnoverTier: "under_5cr" | "5cr_to_10cr" | "10cr_and_above" = cfg.turnoverTier || "under_5cr";
  const enforceIrnBeforeDispatch = cfg.enforceIrnBeforeDispatch ?? true;

  const hasValidBuyerGstin = GSTIN_REGEX.test(String(params.buyerGstin || "").trim().toUpperCase());
  const isRegisteredOrCompositionBuyer =
    ["registered", "composition"].includes(String(params.buyerGstRegistration || "")) && hasValidBuyerGstin;
  const isTaxableDocument =
    params.documentKind !== "bill_of_supply" &&
    params.documentKind !== "ordinary_bill" &&
    params.documentKind !== "delivery_challan" &&
    params.documentKind !== "purchase_return" &&
    !params.isCommercialNote;
  const hasTaxableLine =
    params.lines.length === 0 ||
    params.lines.some(line => line.taxTreatment !== "exempt" && line.taxTreatment !== "nil_rated" && line.taxTreatment !== "non_gst");
  const eInvoiceMandatedByTurnover = Boolean(params.sellerProfile?.electronicReportingRequired) || turnoverTier !== "under_5cr";
  const eInvoiceApplicable =
    params.sellerProfile?.registration === "regular" &&
    eInvoiceMandatedByTurnover &&
    isTaxableDocument &&
    hasTaxableLine &&
    (isRegisteredOrCompositionBuyer || ["SEZ", "EXPORT", "DE"].includes(params.invoiceType || ""));

  const configuredEwbEnabled = Boolean(cfg.eWayBillEnabled);
  const configuredEwbMode: "none" | "irp_integrated" | "gsp_api" | "manual_portal" = cfg.eWayBillMode || "none";
  const thresholdPaise = params.isInterstate
    ? (cfg.eWayInterstateThresholdPaise ?? EWB_DEFAULT_THRESHOLD_PAISE)
    : (cfg.eWayIntrastateThresholdPaise ?? defaultIntrastateEwbThresholdPaise(params.sellerProfile?.stateCode));
  const enforceEwbBeforeDispatch = cfg.enforceEwbBeforeDispatch ?? true;

  const ewbValuePaise = ewayConsignmentValuePaise(params.lines, params.roundOffPaise || 0);
  const interstateJobWork =
    params.documentKind === "delivery_challan" && params.movementReason === "job_work" && params.isInterstate;
  const isRegisteredSupplier = params.sellerProfile?.registration !== "unregistered";
  const movementEligible =
    (params.documentKind !== "credit_note" && params.documentKind !== "debit_note") || Boolean(params.physicalMovement);

  // Statutory Rule 138 applicability is independent of whether portal API automation is enabled.
  const eWayBillApplicable =
    isRegisteredSupplier &&
    movementEligible &&
    (interstateJobWork || ewbValuePaise > thresholdPaise);

  const eWayBillApiEnabled =
    configuredEwbEnabled && (configuredEwbMode === "irp_integrated" || configuredEwbMode === "gsp_api");
  const eWayBillMode: "none" | "irp_integrated" | "gsp_api" | "manual_portal" = !eWayBillApplicable
    ? configuredEwbEnabled
      ? configuredEwbMode
      : "none"
    : !configuredEwbEnabled || configuredEwbMode === "none"
      ? "manual_portal"
      : configuredEwbMode;

  const eWayBillReason = interstateJobWork
    ? "Rule 138(3): Inter-state movement for job work requires an E-Way Bill regardless of consignment value."
    : eWayBillApplicable
      ? `Rule 138: Non-exempt consignment value (${paiseToInrNumber(ewbValuePaise)} INR) exceeds ${params.isInterstate ? "inter-state" : "intra-state"} threshold (${paiseToInrNumber(thresholdPaise)} INR)${!configuredEwbEnabled ? " — manual portal compliance applies while API integration is off" : ""}.`
      : undefined;

  return {
    eInvoiceMode,
    turnoverTier,
    enforceIrnBeforeDispatch,
    eInvoiceApplicable,
    eInvoiceReportingWindowDays: turnoverTier === "10cr_and_above" ? EINVOICE_30_DAY_LIMIT_DAYS : null,
    eWayBillEnabled: configuredEwbEnabled,
    eWayBillApiEnabled,
    eWayBillMode,
    configuredEwbMode,
    eWayBillApplicable,
    eWayBillThresholdPaise: thresholdPaise,
    ewbConsignmentValuePaise: ewbValuePaise,
    eWayBillReason,
    enforceEwbBeforeDispatch,
    requireDispatchComplianceOnIssue: Boolean(cfg.requireDispatchComplianceOnIssue),
  };
}

export function validateDispatchPartBCompleteness(dispatch: {
  transportMode?: string | null;
  vehicleNo?: string | null;
  transporterId?: string | null;
  consignmentRef?: string | null;
  consignmentDate?: string | null;
}): string[] {
  const errors: string[] = [];
  const mode = dispatch.transportMode;
  if (!mode || !(TRANSPORT_MODES as readonly string[]).includes(mode)) {
    errors.push("Select transport mode (Road, Rail, Air, or Ship) for E-Way Bill Part B / dispatch.");
    return errors;
  }
  if (mode === "road") {
    const cleanVeh = dispatch.vehicleNo ? dispatch.vehicleNo.toUpperCase().replace(/[^A-Z0-9]/g, "") : "";
    if (!cleanVeh || !INDIAN_VEHICLE_REGEX.test(cleanVeh)) {
      errors.push("Road dispatch requires a valid vehicle registration number (e.g. GJ01AB1234) for E-Way Bill Part B.");
    }
  } else {
    if (!dispatch.consignmentRef?.trim()) {
      errors.push(`${mode.toUpperCase()} dispatch requires transport document / RR / Airway Bill number.`);
    }
    if (!dispatch.consignmentDate?.trim()) {
      errors.push(`${mode.toUpperCase()} dispatch requires transport document date.`);
    }
  }
  return errors;
}

export function assertMandatoryRegistrationForCompliance(params: {
  sellerProfile: any;
  buyerSnapshot: { name?: string; address?: string; pincode?: string; city?: string; stateCode?: string; gstin?: string; gstRegistration?: string; shippingAddress?: string; shippingPinCode?: string; shippingCity?: string; shippingStateCode?: string };
  documentNumber: string;
  invoiceType?: string;
  requireEinvoiceFields: boolean;
  requireEwbPinFields: boolean;
}) {
  if (!params.documentNumber || params.documentNumber.length > 16 || /^[\/-]/.test(params.documentNumber)) {
    throw new CommandError(409, `Document number "${params.documentNumber}" exceeds the 16-character GST IRP / EWB format limit`);
  }
  if (params.requireEinvoiceFields) {
    const sellerGstin = String(params.sellerProfile?.gstin || "").trim().toUpperCase();
    const buyerGstin = String(params.buyerSnapshot?.gstin || "").trim().toUpperCase();
    const isExport = params.invoiceType === "EXPORT";
    if (!GSTIN_REGEX.test(sellerGstin) || (!isExport && !GSTIN_REGEX.test(buyerGstin))) {
      throw new CommandError(409, "Mandatory GST e-Invoicing requires valid 15-character seller and buyer GSTINs");
    }
    if (!STATE_CODE_REGEX.test(String(params.sellerProfile?.stateCode || "")) || (!isExport && !STATE_CODE_REGEX.test(String(params.buyerSnapshot?.stateCode || "")))) {
      throw new CommandError(409, "Valid 2-digit seller and buyer state codes are required for NIC e-Invoice");
    }
    if (!PIN_CODE_REGEX.test(String(params.sellerProfile?.pincode || ""))) {
      throw new CommandError(409, "Configure seller 6-digit PIN code in Pharmacy Tax Settings before issuing e-Invoices");
    }
    if (!isExport && !PIN_CODE_REGEX.test(String(params.buyerSnapshot?.pincode || ""))) {
      throw new CommandError(409, "Buyer 6-digit billing PIN code is required for NIC e-Invoice");
    }
  }
  if (params.requireEwbPinFields) {
    if (!PIN_CODE_REGEX.test(String(params.sellerProfile?.pincode || ""))) {
      throw new CommandError(409, "Configure seller 6-digit PIN code in Tax Settings for E-Way Bill dispatch");
    }
    const shipPin = params.buyerSnapshot.shippingPinCode || params.buyerSnapshot.pincode || "";
    if (!PIN_CODE_REGEX.test(shipPin)) {
      throw new CommandError(409, "Shipping or buyer 6-digit PIN code is required when E-Way Bill applies");
    }
  }
}

/** Build official NIC GST e-Invoice JSON Schema v1.1/v1.03 for Invoice (INV), Credit Note (CRN), or Debit Note (DBN). */
export function buildNicEinvoiceJson(params: {
  docType: "INV" | "CRN" | "DBN";
  docNo: string;
  issuedAt: Date | string;
  timezone?: string;
  invoiceType?: string;
  reverseCharge?: boolean;
  seller: {
    gstin: string;
    legalName: string;
    address: string;
    city?: string;
    pincode: string;
    stateCode: string;
  };
  buyer: {
    gstin: string;
    legalName: string;
    pos: string;
    address: string;
    city?: string;
    pincode: string;
    stateCode: string;
  };
  shipTo?: {
    gstin?: string;
    legalName: string;
    address: string;
    city?: string;
    pincode: string;
    stateCode: string;
  };
  lines: Array<{
    slNo: number;
    description: string;
    hsnCode: string;
    quantity: number;
    freeQuantity?: number;
    unitCode: string;
    unitRatePaise: number;
    totAmtPaise: number;
    discountPaise: number;
    assAmtPaise: number;
    gstRate: number;
    igstPaise: number;
    cgstPaise: number;
    sgstPaise: number;
    totItemValPaise: number;
    batchName?: string;
    expiryDate?: Date | string;
  }>;
  totals: {
    assValPaise: number;
    cgstValPaise: number;
    sgstValPaise: number;
    igstValPaise: number;
    discountPaise: number;
    roundOffPaise: number;
    totInvValPaise: number;
  };
  ewbDetails?: {
    transporterId?: string;
    transporterName?: string;
    transMode?: TransportMode;
    distanceKm?: number;
    transDocNo?: string;
    transDocDate?: string;
    vehicleNo?: string;
    vehicleType?: "regular" | "over_dimensional";
  };
  precedingDocs?: Array<{
    invNo: string;
    invDt: Date | string;
    otherRef?: string;
  }>;
}) {
  const tz = params.timezone || "Asia/Kolkata";
  const supTyp =
    params.invoiceType === "SEZ"
      ? (params.totals.igstValPaise + params.totals.cgstValPaise > 0 ? "SEZWP" : "SEZWOP")
      : params.invoiceType === "EXPORT"
        ? (params.totals.igstValPaise > 0 ? "EXPWP" : "EXPWOP")
        : params.invoiceType === "DE"
          ? "DEXP"
          : "B2B";

  const buyerGstin = params.invoiceType === "EXPORT" && !params.buyer.gstin ? "URP" : params.buyer.gstin;
  const buyerPos = params.invoiceType === "EXPORT" && (!params.buyer.pos || params.buyer.pos === params.seller.stateCode) ? "96" : params.buyer.pos;
  const buyerState = params.invoiceType === "EXPORT" && !params.buyer.stateCode ? "96" : params.buyer.stateCode;
  const buyerPin = params.invoiceType === "EXPORT" && !PIN_CODE_REGEX.test(String(params.buyer.pincode || "")) ? 999999 : Number(params.buyer.pincode);
  const shipGstin =
    params.shipTo?.gstin && params.shipTo.gstin.trim().toUpperCase() !== buyerGstin.trim().toUpperCase()
      ? params.shipTo.gstin.trim().toUpperCase()
      : undefined;

  return {
    Version: "1.1",
    TranDtls: {
      TaxSch: "GST",
      SupTyp: supTyp,
      RegRev: params.reverseCharge ? "Y" : "N",
    },
    DocDtls: {
      Typ: params.docType,
      No: params.docNo,
      Dt: formatSlashDate(params.issuedAt, tz),
    },
    SellerDtls: {
      Gstin: params.seller.gstin,
      LglNm: params.seller.legalName.slice(0, 100),
      Addr1: params.seller.address.slice(0, 100),
      Loc: (params.seller.city || params.seller.address).slice(0, 50),
      Pin: Number(params.seller.pincode),
      Stcd: params.seller.stateCode,
    },
    BuyerDtls: {
      Gstin: buyerGstin,
      LglNm: params.buyer.legalName.slice(0, 100),
      Pos: buyerPos,
      Addr1: params.buyer.address.slice(0, 100),
      Loc: (params.buyer.city || params.buyer.address).slice(0, 50),
      Pin: buyerPin,
      Stcd: buyerState,
    },
    ...(params.shipTo
      ? {
          ShipDtls: {
            ...(shipGstin ? { Gstin: shipGstin } : {}),
            LglNm: params.shipTo.legalName.slice(0, 100),
            Addr1: params.shipTo.address.slice(0, 100),
            Loc: (params.shipTo.city || params.shipTo.address).slice(0, 50),
            Pin: Number(params.shipTo.pincode),
            Stcd: params.shipTo.stateCode,
          },
        }
      : {}),
    ItemList: params.lines.map(line => ({
      SlNo: String(line.slNo),
      PrdDesc: line.description.slice(0, 300),
      IsServc: "N",
      HsnCd: line.hsnCode,
      Qty: line.quantity,
      ...(line.freeQuantity ? { FreeQty: line.freeQuantity } : {}),
      Unit: normalizeGstr1Uqc(line.unitCode),
      UnitPrice: paiseToInrNumber(line.unitRatePaise),
      TotAmt: paiseToInrNumber(line.totAmtPaise),
      Discount: paiseToInrNumber(line.discountPaise),
      AssAmt: paiseToInrNumber(line.assAmtPaise),
      GstRt: line.gstRate,
      IgstAmt: paiseToInrNumber(line.igstPaise),
      CgstAmt: paiseToInrNumber(line.cgstPaise),
      SgstAmt: paiseToInrNumber(line.sgstPaise),
      CesAmt: 0,
      TotItemVal: paiseToInrNumber(line.totItemValPaise),
      ...(line.batchName
        ? {
            BchDtls: {
              Nm: line.batchName.slice(0, 20),
              ...(line.expiryDate ? { ExpDt: formatSlashDate(line.expiryDate, tz) } : {}),
            },
          }
        : {}),
    })),
    ValDtls: {
      AssVal: paiseToInrNumber(params.totals.assValPaise),
      CgstVal: paiseToInrNumber(params.totals.cgstValPaise),
      SgstVal: paiseToInrNumber(params.totals.sgstValPaise),
      IgstVal: paiseToInrNumber(params.totals.igstValPaise),
      Discount: paiseToInrNumber(params.totals.discountPaise),
      RndOffAmt: paiseToInrNumber(params.totals.roundOffPaise),
      TotInvVal: paiseToInrNumber(params.totals.totInvValPaise),
    },
      ...(params.ewbDetails && (params.ewbDetails.transporterId || params.ewbDetails.vehicleNo)
      ? {
          EwbDtls: {
            ...(params.ewbDetails.transporterId ? { TransId: params.ewbDetails.transporterId } : {}),
            ...(params.ewbDetails.transporterName ? { TransName: params.ewbDetails.transporterName } : {}),
            ...(params.ewbDetails.transMode ? { TransMode: TRANSPORT_MODE_NIC[params.ewbDetails.transMode] } : {}),
            Distance: params.ewbDetails.distanceKm ?? 0,
            ...(params.ewbDetails.transDocNo ? { TransDocNo: params.ewbDetails.transDocNo } : {}),
            ...(params.ewbDetails.transDocDate ? { TransDocDt: params.ewbDetails.transDocDate } : {}),
            ...(params.ewbDetails.vehicleNo ? { VehNo: params.ewbDetails.vehicleNo } : {}),
            ...(params.ewbDetails.vehicleType ? { VehType: params.ewbDetails.vehicleType === "over_dimensional" ? "O" : "R" } : {}),
          },
        }
      : {}),
    ...(params.precedingDocs && params.precedingDocs.length > 0
      ? {
          RefDtls: {
            PrecDocDtls: params.precedingDocs.map(doc => ({
              InvNo: doc.invNo.slice(0, 16),
              InvDt: formatSlashDate(doc.invDt, tz),
              ...(doc.otherRef ? { OthRefNo: doc.otherRef.slice(0, 20) } : {}),
            })),
          },
        }
      : {}),
  };
}

/** Build official NIC GST E-Way Bill JSON Schema for Invoice / Bill of Supply / Delivery Challan / Purchase Return. */
export function buildNicEwbJson(params: {
  userGstin: string;
  supplyType?: "O" | "I";
  docType: "INV" | "BIL" | "CHL";
  subSupplyType: "1" | "3" | "4" | "5" | "8" | "10" | "12"; // 1=Supply, 3=Purchase/Sales Return, 4=Job Work, 5=For Own Use, 8=Others, 10=Line Sales/Approval, 12=Exhibition
  subSupplyDesc?: string;
  docNo: string;
  docDate: Date | string;
  timezone?: string;
  transactionType?: 1 | 2 | 3 | 4;
  seller: {
    gstin: string;
    legalName: string;
    address: string;
    city?: string;
    pincode: string;
    stateCode: string;
    dispatchFrom?: {
      legalName?: string;
      address: string;
      city?: string;
      pincode: string;
      stateCode: string;
    };
  };
  buyer: {
    gstin?: string;
    legalName: string;
    address: string;
    city?: string;
    pincode: string;
    stateCode: string;
    pos: string;
    shipTo?: {
      gstin?: string;
      legalName: string;
      address: string;
      city?: string;
      pincode: string;
      stateCode: string;
    };
  };
  totals: {
    totalValuePaise: number;
    cgstPaise: number;
    sgstPaise: number;
    igstPaise: number;
    totInvValuePaise: number;
  };
  dispatch: {
    transporterId?: string;
    transporterName?: string;
    transportMode?: TransportMode;
    distanceKm?: number;
    consignmentRef?: string;
    consignmentDate?: string;
    vehicleNo?: string;
    vehicleType?: "regular" | "over_dimensional";
  };
  items: Array<{
    description: string;
    hsnCode: string;
    quantity: number;
    unitCode: string;
    taxablePaise: number;
    cgstRate: number;
    sgstRate: number;
    igstRate: number;
  }>;
}) {
  const tz = params.timezone || "Asia/Kolkata";
  const consignDateSlash = params.dispatch.consignmentDate
    ? `${params.dispatch.consignmentDate.slice(8, 10)}/${params.dispatch.consignmentDate.slice(5, 7)}/${params.dispatch.consignmentDate.slice(0, 4)}`
    : undefined;
  const disp = params.seller.dispatchFrom;
  const ship = params.buyer.shipTo;
  const actFromStateCode = Number(disp?.stateCode || params.seller.stateCode);
  const actToStateCode = Number(ship?.stateCode || (params.buyer.pos !== params.buyer.stateCode ? params.buyer.pos : params.buyer.stateCode));
  const hasSeparateDispatch = Boolean(disp && (disp.pincode !== params.seller.pincode || disp.stateCode !== params.seller.stateCode));
  const hasSeparateShipTo = Boolean(ship || params.buyer.pos !== params.buyer.stateCode);
  const computedTransactionType =
    hasSeparateDispatch && hasSeparateShipTo ? 4 : hasSeparateDispatch ? 3 : hasSeparateShipTo ? 2 : 1;
  const transactionType = params.transactionType ?? computedTransactionType;
  const buyerGstinClean = params.buyer.gstin?.trim().toUpperCase() || "URP";
  const shipGstinClean = ship?.gstin?.trim().toUpperCase() || "URP";
  const includeShipGstin = Boolean(ship) && shipGstinClean !== buyerGstinClean && shipGstinClean !== "URP";

  return {
    supplyType: params.supplyType || "O",
    subSupplyType: params.subSupplyType,
    ...(params.subSupplyType === "8" ? { subSupplyDesc: (params.subSupplyDesc || "Stock Transfer").slice(0, 20) } : {}),
    docType: params.docType,
    docNo: params.docNo,
    docDate: formatSlashDate(params.docDate, tz),
    fromGstin: params.seller.gstin,
    fromTrdName: (disp?.legalName || params.seller.legalName).slice(0, 100),
    fromAddr1: (disp?.address || params.seller.address).slice(0, 100),
    fromPlace: (disp?.city || disp?.address || params.seller.city || params.seller.address).slice(0, 50),
    fromPincode: Number(disp?.pincode || params.seller.pincode),
    actFromStateCode,
    fromStateCode: Number(params.seller.stateCode),
    toGstin: buyerGstinClean,
    toTrdName: params.buyer.legalName.slice(0, 100),
    toAddr1: (ship?.address || params.buyer.address).slice(0, 100),
    toPlace: (ship?.city || ship?.address || params.buyer.city || params.buyer.address).slice(0, 50),
    toPincode: Number(ship?.pincode || params.buyer.pincode),
    actToStateCode,
    toStateCode: Number(params.buyer.stateCode),
    transactionType,
    ...(ship ? { ...(includeShipGstin ? { shipToGSTIN: shipGstinClean } : {}), shipToTradeName: ship.legalName.slice(0, 100) } : {}),
    totalValue: paiseToInrNumber(params.totals.totalValuePaise),
    cgstValue: paiseToInrNumber(params.totals.cgstPaise),
    sgstValue: paiseToInrNumber(params.totals.sgstPaise),
    igstValue: paiseToInrNumber(params.totals.igstPaise),
    cessValue: 0,
    totInvValue: paiseToInrNumber(params.totals.totInvValuePaise),
    ...(params.dispatch.transporterId ? { transporterId: params.dispatch.transporterId } : {}),
    ...(params.dispatch.transporterName ? { transporterName: params.dispatch.transporterName } : {}),
    ...(params.dispatch.transportMode ? { transMode: TRANSPORT_MODE_NIC[params.dispatch.transportMode] } : {}),
    transDistance: String(params.dispatch.distanceKm ?? 0),
    ...(params.dispatch.consignmentRef ? { transDocNo: params.dispatch.consignmentRef } : {}),
    ...(consignDateSlash ? { transDocDate: consignDateSlash } : {}),
    ...(params.dispatch.vehicleNo ? { vehicleNo: params.dispatch.vehicleNo } : {}),
    ...(params.dispatch.vehicleType ? { vehicleType: params.dispatch.vehicleType === "over_dimensional" ? "O" : "R" } : {}),
    itemList: params.items.map(item => ({
      productName: item.description.slice(0, 100),
      hsnCode: Number(item.hsnCode),
      quantity: item.quantity,
      qtyUnit: normalizeGstr1Uqc(item.unitCode),
      taxableAmount: paiseToInrNumber(item.taxablePaise),
      cgstRate: item.cgstRate,
      sgstRate: item.sgstRate,
      igstRate: item.igstRate,
      cessRate: 0,
    })),
  };
}

/** Resolve NIC / IRP RSA Public Key separated cleanly between Sandbox and Production environments. */
export function resolveNicAuthPublicKeyPem(environment: "sandbox" | "production"): {
  pem: string;
  source: "env_sandbox" | "env_production" | "env_shared" | "embedded_fallback";
} {
  if (environment === "sandbox" && process.env.NIC_IRP_SANDBOX_PUBLIC_KEY_PEM?.trim()) {
    return { pem: spkiToPem(process.env.NIC_IRP_SANDBOX_PUBLIC_KEY_PEM), source: "env_sandbox" };
  }
  if (environment === "production" && process.env.NIC_IRP_PRODUCTION_PUBLIC_KEY_PEM?.trim()) {
    return { pem: spkiToPem(process.env.NIC_IRP_PRODUCTION_PUBLIC_KEY_PEM), source: "env_production" };
  }
  if (process.env.NIC_IRP_PUBLIC_KEY_PEM?.trim()) {
    return { pem: spkiToPem(process.env.NIC_IRP_PUBLIC_KEY_PEM), source: "env_shared" };
  }
  return { pem: DEFAULT_NIC_IRP_PUBLIC_KEY_PEM, source: "embedded_fallback" };
}

export interface ComplianceErrorRemediation {
  category: "auth" | "token" | "duplicate" | "schema_validation" | "dispatch_conveyance" | "rate_limit" | "timeout_uncertain" | "upstream" | "not_found";
  remediationHint: string;
  retryableByOperator: boolean;
  requiresReconcile: boolean;
}

/** Map official NIC e-Invoice / E-Way Bill & GSP error codes to actionable operator guidance. */
export function mapComplianceErrorRemediation(errorCode?: string, message?: string): ComplianceErrorRemediation {
  const code = String(errorCode || "").trim().toUpperCase();
  const msg = String(message || "");
  if (/\b(GSP752|GSP102|1005)\b/.test(code) || /token\s*expired|invalid\s*auth\s*token/i.test(msg)) {
    return {
      category: "token",
      remediationHint: "Session token expired. Ekavyu refreshes tokens automatically; if persistent, click Clear Session Cache and Test Connection.",
      retryableByOperator: true,
      requiresReconcile: false,
    };
  }
  if (/\b(1001|1002|1003|1006|1013|GSP101|GSP401)\b/.test(code) || /invalid\s*(username|password|credentials|client|encryption)/i.test(msg)) {
    return {
      category: "auth",
      remediationHint:
        code === "1013"
          ? "NIC rejected payload encryption. Verify the environment-specific NIC RSA Public Key (Sandbox vs Production) and re-save credentials."
          : "Verify API Client ID, Client Secret, portal API Username/Password (Through GSP user), and that GSTIN matches the selected Sandbox/Production mode.",
      retryableByOperator: false,
      requiresReconcile: false,
    };
  }
  if (/\b(2150|604|4002)\b/.test(code) || /duplicate\s*(irn|ewb)|already\s*generated/i.test(msg)) {
    return {
      category: "duplicate",
      remediationHint: "Document already exists on the government portal. Run Reconcile to pull the official IRN/EWB without minting a duplicate.",
      retryableByOperator: false,
      requiresReconcile: true,
    };
  }
  if (/\b(2283|312|601|602|603|4013)\b/.test(code) || /no\s*(record|irn|ewb|data)\s*found/i.test(msg)) {
    return {
      category: "not_found",
      remediationHint: "No active IRN or E-Way Bill was returned by the portal for this document number/date yet.",
      retryableByOperator: true,
      requiresReconcile: false,
    };
  }
  if (code === "2323" || /ship.*gstin.*buyer/i.test(msg)) {
    return {
      category: "schema_validation",
      remediationHint: "NIC Rule 2323: Ship-To GSTIN must be omitted when identical to Buyer GSTIN. Inspect dispatch shipping details.",
      retryableByOperator: false,
      requiresReconcile: false,
    };
  }
  if (/\b(3028|2176|2269|2275)\b/.test(code)) {
    return {
      category: "schema_validation",
      remediationHint: "NIC rejected party GSTIN, HSN code, or PIN/State mapping. Verify buyer GSTIN/registration status and 4/6-digit HSN master review.",
      retryableByOperator: false,
      requiresReconcile: false,
    };
  }
  if (/\b(702|707|709|721)\b/.test(code) || /pin|distance|vehicle|transporter/i.test(msg)) {
    return {
      category: "dispatch_conveyance",
      remediationHint: "Check 6-digit PIN codes, distance estimate (>0 or PIN-pair), Indian vehicle registration format, or 15-char Transporter GSTIN/TRANSIN.",
      retryableByOperator: false,
      requiresReconcile: false,
    };
  }
  if (code === "429" || /rate\s*limit|too\s*many|cooldown|spam/i.test(msg)) {
    return {
      category: "rate_limit",
      remediationHint: "Rate limit or spam protection triggered. Wait 30-60s, fix any invalid payloads before retrying, or verify GSP quota.",
      retryableByOperator: true,
      requiresReconcile: false,
    };
  }
  if (/timeout|uncertain|reconcil|502|503|504|abort|network/i.test(msg)) {
    return {
      category: "timeout_uncertain",
      remediationHint: "Portal response timed out or outcome is uncertain. Run Reconcile before submitting again to prevent duplicate IRN/EWB charges.",
      retryableByOperator: false,
      requiresReconcile: true,
    };
  }
  return {
    category: "upstream",
    remediationHint: "Inspect provider message and correlation ID. If portal connectivity is degraded, use the permitted Manual GST Portal JSON workflow.",
    retryableByOperator: true,
    requiresReconcile: false,
  };
}
