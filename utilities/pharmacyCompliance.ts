import { CommandError } from "../services/CommandReceiptService.ts";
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
  if (!ackDt || ackDt.length < 8 || ackDt.length > 40) {
    throw new CommandError(400, "Authentic IRP acknowledgement timestamp (AckDt) is required");
  }
  const signedQrCode = typeof raw.signedQrCode === "string" ? raw.signedQrCode.trim() : "";
  if (signedQrCode.length < 20 || /^FAKE|^SYNTHETIC|^TEST-QR/i.test(signedQrCode)) {
    throw new CommandError(400, "Authentic government-signed QR payload (SignedQRCode) is required from NIC/IRP");
  }
  return { irn, ackNo, ackDt, signedQrCode };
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

/** Calculate taxable + tax consignment value excluding standalone exempt lines (Rule 138 Explanation 2). */
export function ewayConsignmentValuePaise(lines: Array<{ gstRate?: number; taxTreatment?: string; grossAmountPaise?: number; totalAmountPaise?: number }>, roundOffPaise = 0): number {
  let taxableGross = 0n;
  for (const line of lines) {
    if (line.taxTreatment === "exempt" || (line.gstRate ?? 0) === 0) continue;
    taxableGross += BigInt(line.grossAmountPaise ?? line.totalAmountPaise ?? 0);
  }
  if (taxableGross === 0n) return 0;
  return Math.max(0, Number(taxableGross + BigInt(roundOffPaise)));
}

export function evaluateCompliancePolicy(params: {
  sellerProfile: any;
  documentKind: "tax_invoice" | "bill_of_supply" | "invoice_cum_bill_of_supply" | "delivery_challan" | "credit_note";
  invoiceType?: string;
  buyerGstRegistration?: string;
  buyerGstin?: string;
  isInterstate: boolean;
  movementReason?: string;
  lines: Array<{ gstRate?: number; taxTreatment?: string; grossAmountPaise?: number; totalAmountPaise?: number }>;
  roundOffPaise?: number;
}) {
  const cfg = params.sellerProfile?.complianceConfig || {};
  const eInvoiceMode: "blocked" | "manual_portal" | "gsp_api" =
    cfg.eInvoiceMode || (params.sellerProfile?.electronicReportingRequired ? "blocked" : "blocked");
  const turnoverTier: "under_5cr" | "5cr_to_10cr" | "10cr_and_above" = cfg.turnoverTier || "under_5cr";
  const enforceIrnBeforeDispatch = cfg.enforceIrnBeforeDispatch ?? true;

  const isRegisteredBuyer = params.buyerGstRegistration === "registered" && GSTIN_REGEX.test(String(params.buyerGstin || "").toUpperCase());
  const isTaxableDocument = params.documentKind !== "bill_of_supply" && params.documentKind !== "delivery_challan";
  const eInvoiceMandatedByTurnover = Boolean(params.sellerProfile?.electronicReportingRequired) || turnoverTier !== "under_5cr";
  const eInvoiceApplicable =
    params.sellerProfile?.registration === "regular" &&
    eInvoiceMandatedByTurnover &&
    isTaxableDocument &&
    (isRegisteredBuyer || ["SEZ", "EXPORT"].includes(params.invoiceType || ""));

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
  requireEinvoiceFields: boolean;
  requireEwbPinFields: boolean;
}) {
  if (!params.documentNumber || params.documentNumber.length > 16 || /^[\/-]/.test(params.documentNumber)) {
    throw new CommandError(409, `Document number "${params.documentNumber}" exceeds the 16-character GST IRP / EWB format limit`);
  }
  if (params.requireEinvoiceFields) {
    const sellerGstin = String(params.sellerProfile?.gstin || "").trim().toUpperCase();
    const buyerGstin = String(params.buyerSnapshot?.gstin || "").trim().toUpperCase();
    if (!GSTIN_REGEX.test(sellerGstin) || !GSTIN_REGEX.test(buyerGstin)) {
      throw new CommandError(409, "Mandatory GST e-Invoicing requires valid 15-character seller and buyer GSTINs");
    }
    if (!STATE_CODE_REGEX.test(String(params.sellerProfile?.stateCode || "")) || !STATE_CODE_REGEX.test(String(params.buyerSnapshot?.stateCode || ""))) {
      throw new CommandError(409, "Valid 2-digit seller and buyer state codes are required for NIC e-Invoice");
    }
    if (!PIN_CODE_REGEX.test(String(params.sellerProfile?.pincode || ""))) {
      throw new CommandError(409, "Configure seller 6-digit PIN code in Pharmacy Tax Settings before issuing e-Invoices");
    }
    if (!PIN_CODE_REGEX.test(String(params.buyerSnapshot?.pincode || ""))) {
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

/** Build official NIC GST e-Invoice JSON Schema v1.1/v1.03 for Invoice (INV) or Credit Note (CRN). */
export function buildNicEinvoiceJson(params: {
  docType: "INV" | "CRN";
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
}) {
  const tz = params.timezone || "Asia/Kolkata";
  const supTyp =
    params.invoiceType === "SEZ"
      ? (params.totals.igstValPaise + params.totals.cgstValPaise > 0 ? "SEZWP" : "SEZWOP")
      : params.invoiceType === "EXPORT"
        ? (params.totals.igstValPaise > 0 ? "EXPWP" : "EXPWOP")
        : "B2B";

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
      Gstin: params.buyer.gstin,
      LglNm: params.buyer.legalName.slice(0, 100),
      Pos: params.buyer.pos,
      Addr1: params.buyer.address.slice(0, 100),
      Loc: (params.buyer.city || params.buyer.address).slice(0, 50),
      Pin: Number(params.buyer.pincode),
      Stcd: params.buyer.stateCode,
    },
    ...(params.shipTo
      ? {
          ShipDtls: {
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
    toAddr1: params.buyer.address.slice(0, 100),
    toPlace: (params.buyer.city || params.buyer.address).slice(0, 50),
    toPincode: Number(params.buyer.pincode),
    actToStateCode: Number(params.buyer.pos),
    toStateCode: Number(params.buyer.stateCode),
    transactionType: params.buyer.pos !== params.buyer.stateCode ? 2 : 1,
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
