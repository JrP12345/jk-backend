import { createHash, createVerify } from "node:crypto";
import { CommandError } from "../services/CommandReceiptService.ts";
import { indiaFinancialYear } from "./indiaFinancialYear.ts";
import { locationDateKey } from "./locationTime.ts";
import { normalizeGstr1Uqc } from "./pharmacyGstr1.ts";

/** CGST Rule 138 base consignment value threshold (Rs 50,000 = 5,000,000 paise). */
export const EWB_DEFAULT_THRESHOLD_PAISE = 5_000_000;
export const EINVOICE_30_DAY_LIMIT_DAYS = 30;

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
  documentKind: "tax_invoice" | "bill_of_supply" | "invoice_cum_bill_of_supply" | "ordinary_bill" | "delivery_challan" | "credit_note" | "debit_note";
  invoiceType?: string;
  buyerGstRegistration?: string;
  buyerGstin?: string;
  isInterstate: boolean;
  movementReason?: string;
  isCommercialNote?: boolean;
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

  const eWayBillEnabled = Boolean(cfg.eWayBillEnabled);
  const eWayBillMode: "none" | "irp_integrated" | "gsp_api" | "manual_portal" = cfg.eWayBillMode || "none";
  const thresholdPaise = params.isInterstate
    ? (cfg.eWayInterstateThresholdPaise ?? EWB_DEFAULT_THRESHOLD_PAISE)
    : (cfg.eWayIntrastateThresholdPaise ?? EWB_DEFAULT_THRESHOLD_PAISE);
  const enforceEwbBeforeDispatch = cfg.enforceEwbBeforeDispatch ?? true;

  const ewbValuePaise = ewayConsignmentValuePaise(params.lines, params.roundOffPaise || 0);
  const interstateJobWork = params.documentKind === "delivery_challan" && params.movementReason === "job_work" && params.isInterstate;

  const eWayBillApplicable =
    eWayBillEnabled &&
    params.documentKind !== "credit_note" &&
    params.documentKind !== "debit_note" &&
    (interstateJobWork || ewbValuePaise > thresholdPaise);

  const eWayBillReason = interstateJobWork
    ? "Rule 138(3): Inter-state movement for job work requires an E-Way Bill regardless of consignment value."
    : eWayBillApplicable
      ? `Rule 138: Non-exempt consignment value (${paiseToInrNumber(ewbValuePaise)} INR) exceeds configured ${params.isInterstate ? "inter-state" : "intra-state"} threshold (${paiseToInrNumber(thresholdPaise)} INR).`
      : undefined;

  return {
    eInvoiceMode,
    turnoverTier,
    enforceIrnBeforeDispatch,
    eInvoiceApplicable,
    eInvoiceReportingWindowDays: turnoverTier === "10cr_and_above" ? EINVOICE_30_DAY_LIMIT_DAYS : null,
    eWayBillEnabled,
    eWayBillMode,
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

/** Build official NIC GST E-Way Bill JSON Schema for Invoice / Bill of Supply / Delivery Challan. */
export function buildNicEwbJson(params: {
  userGstin: string;
  docType: "INV" | "BIL" | "CHL";
  subSupplyType: "1" | "4" | "5" | "8" | "10"; // 1=Supply, 4=Job Work, 5=For Own Use, 8=Others, 10=Line Sales / Approval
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
  const ship = params.buyer.shipTo;
  const actToStateCode = Number(ship?.stateCode || (params.buyer.pos !== params.buyer.stateCode ? params.buyer.pos : params.buyer.stateCode));
  const transactionType = params.transactionType ?? (ship || params.buyer.pos !== params.buyer.stateCode ? 2 : 1);
  return {
    supplyType: "O",
    subSupplyType: params.subSupplyType,
    docType: params.docType,
    docNo: params.docNo,
    docDate: formatSlashDate(params.docDate, tz),
    fromGstin: params.seller.gstin,
    fromTrdName: params.seller.legalName.slice(0, 100),
    fromAddr1: params.seller.address.slice(0, 100),
    fromPlace: (params.seller.city || params.seller.address).slice(0, 50),
    fromPincode: Number(params.seller.pincode),
    actFromStateCode: Number(params.seller.stateCode),
    fromStateCode: Number(params.seller.stateCode),
    toGstin: params.buyer.gstin || "URP",
    toTrdName: params.buyer.legalName.slice(0, 100),
    toAddr1: (ship?.address || params.buyer.address).slice(0, 100),
    toPlace: (ship?.city || ship?.address || params.buyer.city || params.buyer.address).slice(0, 50),
    toPincode: Number(ship?.pincode || params.buyer.pincode),
    actToStateCode,
    toStateCode: Number(params.buyer.stateCode),
    transactionType,
    ...(ship ? { shipToGSTIN: ship.gstin || "URP", shipToTradeName: ship.legalName.slice(0, 100) } : {}),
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
