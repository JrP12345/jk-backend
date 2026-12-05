import { CommandError } from "../services/CommandReceiptService.ts";
import { parseDispatchFields, type DispatchFieldsInput } from "../services/PharmacyDispatchService.ts";
import { normalizePinCode } from "../utilities/pharmacyCompliance.ts";
import { GSTIN_REGEX, GST_STATE_CODE_REGEX, MERGED_STATE_CODES } from "../utilities/pharmacyTax.ts";
import { DRUG_LICENCE_FORM_TYPES } from "../utilities/pharmacyWholesaleEligibility.ts";
import type { WholesaleSupplyNature } from "../utilities/pharmacyWholesaleGst.ts";
import { pharmacyCollectionInput } from "./pharmacyCollections.ts";
import { calendarDate, identifier, object, text, whole } from "./pharmacyPurchases.ts";

export const WHOLESALE_SUPPLY_NATURES: WholesaleSupplyNature[] = ["ordinary_delivery", "third_party_bill_to_ship_to", "counter_pickup"];

export interface ThirdPartyShipToInput {
  legalName: string;
  gstin?: string;
  address: string;
  city?: string;
  pincode?: string;
  stateCode: string;
  licenceNumber: string;
  licenceFormType: string;
  directionReference: string;
}

export const WHOLESALE_PRICE_BASES = ["ptr", "pts", "wholesale_default", "manual", "contract"] as const;
export type WholesalePriceBasis = (typeof WHOLESALE_PRICE_BASES)[number];
export const WHOLESALE_SCHEME_MODES = ["none", "manual", "preset", "configured"] as const;
export type WholesaleSchemeMode = (typeof WHOLESALE_SCHEME_MODES)[number];
export const WHOLESALE_SCHEME_PRESETS = [
  { label: "10+1", buyQuantity: 10, freeQuantity: 1 },
  { label: "10+2", buyQuantity: 10, freeQuantity: 2 },
  { label: "20+5", buyQuantity: 20, freeQuantity: 5 },
] as const;

export interface WholesaleSchemeInput {
  mode: WholesaleSchemeMode;
  label?: string;
  buyQuantity?: number;
  freeQuantity?: number;
  unit?: "base" | "pack";
}

export interface WholesaleBatchAllocationInput {
  batchId: string;
  quantity: number;
}

export interface WholesaleQuoteLineInput {
  lineId: string;
  medicineId: string;
  expectedUnitVersion: number;
  expectedStockRevision?: number;
  expectedLineTotalPaise?: number;
  packs?: number;
  looseUnits?: number;
  quantity?: number;
  freePacks?: number;
  freeLooseUnits?: number;
  freeQuantity?: number;
  scheme?: WholesaleSchemeInput;
  batchAllocations?: WholesaleBatchAllocationInput[];
  priceBasis: WholesalePriceBasis;
  manualUnitPricePaise?: number;
  rateUnit: "base" | "pack";
  overrideReason?: string;
  tradeDiscountBps: number;
  discountPaise: number;
}

export interface WholesaleScheduleXControlInput {
  vaultCustodyVerified?: boolean;
  signedIndentRef?: string;
  consignmentNoteRef?: string;
  buyerLicenceNumber?: string;
}

export interface WholesaleQuoteInput {
  locationId: string;
  customerId: string;
  expectedInventoryMode?: "tracked" | "billing_only";
  supplyNature?: WholesaleSupplyNature;
  thirdPartyShipTo?: ThirdPartyShipToInput;
  shippingStateCode?: string;
  shippingAddress?: string;
  shippingCity?: string;
  shippingPinCode?: string;
  invoiceDiscountPaise: number;
  roundOffPaise: number;
  scheduleXControl?: WholesaleScheduleXControlInput;
  lines: WholesaleQuoteLineInput[];
}

export interface WholesalePdcInput {
  amountPaise: number;
  referenceNumber: string;
  chequeDate: string;
  bankName?: string;
  manualConfirmed: true;
}

export interface WholesaleIssueInput extends WholesaleQuoteInput {
  expectedProfileRevision: number;
  expectedCustomerRevision: number;
  expectedTotalPaise: number;
  expectedQuoteHash?: string;
  includeDocument?: true;
  creditOverrideReference?: string;
  creditOverrideReason?: string;
  paymentTermsDays?: number;
  advanceAppliedPaise?: number;
  postDatedCheque?: WholesalePdcInput;
  payment?: ReturnType<typeof pharmacyCollectionInput>;
  dispatch?: DispatchFieldsInput;
}

function parseBatchAllocations(raw: unknown): WholesaleBatchAllocationInput[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || !raw.length || raw.length > 25) {
    throw new CommandError(400, "Manual batch selection requires 1 to 25 distinct batches per line");
  }
  const seen = new Set<string>();
  return raw.map((item: unknown) => {
    const row = object(item, ["batchId", "quantity"]);
    const batchId = identifier(row.batchId);
    const quantity = whole(row.quantity, "batch quantity", Number.MAX_SAFE_INTEGER);
    if (!quantity || seen.has(batchId)) {
      throw new CommandError(400, "Manual batch allocations require distinct batches and positive whole quantities");
    }
    seen.add(batchId);
    return { batchId, quantity };
  });
}

function parseWholesaleScheme(raw: unknown): WholesaleSchemeInput | undefined {
  if (raw === undefined) return undefined;
  const row = object(raw, ["mode", "label", "buyQuantity", "freeQuantity", "unit"]);
  const mode = String(row.mode || "");
  if (!(WHOLESALE_SCHEME_MODES as readonly string[]).includes(mode)) {
    throw new CommandError(400, "Invalid wholesale scheme mode (expected none, manual, preset, or configured)");
  }
  const typedMode = mode as WholesaleSchemeMode;
  if (typedMode === "none") {
    if (row.buyQuantity !== undefined || row.freeQuantity !== undefined || row.unit !== undefined || (typeof row.label === "string" && row.label.trim())) {
      throw new CommandError(400, "Do not supply scheme parameters when scheme mode is none");
    }
    return { mode: "none" };
  }
  const label = typeof row.label === "string" && row.label.trim() ? text(row.label, "scheme label", 1, 40) : undefined;
  if (typedMode === "manual") {
    if (row.buyQuantity !== undefined || row.freeQuantity !== undefined) {
      throw new CommandError(400, "Manual free quantity uses freePacks, freeLooseUnits, or freeQuantity instead of buy/free ratio");
    }
    const unit = row.unit === undefined ? undefined : String(row.unit);
    if (unit !== undefined && unit !== "base" && unit !== "pack") {
      throw new CommandError(400, "Invalid scheme unit (expected base or pack)");
    }
    return { mode: "manual", ...(label ? { label } : {}), ...(unit ? { unit: unit as "base" | "pack" } : {}) };
  }
  const buyQuantity = whole(row.buyQuantity, "scheme buy quantity", 1_000_000);
  const freeQuantity = whole(row.freeQuantity, "scheme free quantity", 1_000_000);
  if (buyQuantity < 1 || freeQuantity < 1) {
    throw new CommandError(400, "Scheme buy and free quantities must be at least 1");
  }
  const unit = row.unit === undefined ? "base" : String(row.unit);
  if (unit !== "base" && unit !== "pack") {
    throw new CommandError(400, "Scheme unit must be base or pack");
  }
  if (typedMode === "preset") {
    const matched = WHOLESALE_SCHEME_PRESETS.find(p => p.buyQuantity === buyQuantity && p.freeQuantity === freeQuantity);
    if (!matched) {
      throw new CommandError(400, "Supported quick wholesale scheme presets are 10+1, 10+2, and 20+5");
    }
    return { mode: "preset", label: label || matched.label, buyQuantity, freeQuantity, unit: unit as "base" | "pack" };
  }
  return { mode: "configured", ...(label ? { label } : {}), buyQuantity, freeQuantity, unit: unit as "base" | "pack" };
}

function parseWholesaleLines(rawLines: unknown, forIssue: boolean): WholesaleQuoteLineInput[] {
  if (!Array.isArray(rawLines) || !rawLines.length || rawLines.length > 100) {
    throw new CommandError(400, forIssue ? "A wholesale invoice requires 1 to 100 product lines" : "A wholesale quotation requires 1 to 100 product lines");
  }

  const lineIds = new Set<string>();
  const products = new Set<string>();
  const allowedFields = [
    "lineId",
    "medicineId",
    "expectedUnitVersion",
    ...(forIssue ? ["expectedStockRevision", "expectedLineTotalPaise"] : []),
    "packs",
    "looseUnits",
    "quantity",
    "freePacks",
    "freeLooseUnits",
    "freeQuantity",
    "scheme",
    "batchAllocations",
    "priceBasis",
    "manualUnitPricePaise",
    "rateUnit",
    "overrideReason",
    "tradeDiscountBps",
    "discountPaise",
  ];

  return rawLines.map((rawLine: unknown) => {
    const line = object(rawLine, allowedFields);
    const lineId = text(line.lineId, "wholesale line reference", 8, 100);
    const medicineId = identifier(line.medicineId);
    if (!/^[a-zA-Z0-9_-]+$/.test(lineId) || lineIds.has(lineId) || products.has(medicineId)) {
      throw new CommandError(400, "Wholesale lines require distinct line references and products");
    }
    lineIds.add(lineId);
    products.add(medicineId);

    const hasPackOrLoose = line.packs !== undefined || line.looseUnits !== undefined;
    const packs = line.packs === undefined ? undefined : whole(line.packs, "packs", Number.MAX_SAFE_INTEGER);
    const looseUnits = line.looseUnits === undefined ? undefined : whole(line.looseUnits, "loose units", Number.MAX_SAFE_INTEGER);
    const quantity = line.quantity === undefined ? undefined : whole(line.quantity, "base quantity", Number.MAX_SAFE_INTEGER);
    if (!hasPackOrLoose && quantity === undefined) {
      throw new CommandError(400, "Provide packs/loose units or a positive base quantity");
    }
    if (quantity !== undefined && quantity < 1) {
      throw new CommandError(400, "Base quantity must be positive");
    }

    const freePacks = line.freePacks === undefined ? undefined : whole(line.freePacks, "free packs", Number.MAX_SAFE_INTEGER);
    const freeLooseUnits = line.freeLooseUnits === undefined ? undefined : whole(line.freeLooseUnits, "free loose units", Number.MAX_SAFE_INTEGER);
    const freeQuantity = line.freeQuantity === undefined ? undefined : whole(line.freeQuantity, "free base quantity", Number.MAX_SAFE_INTEGER);
    const scheme = parseWholesaleScheme(line.scheme);
    if (scheme?.mode === "none" && ((freePacks ?? 0) > 0 || (freeLooseUnits ?? 0) > 0 || (freeQuantity ?? 0) > 0)) {
      throw new CommandError(400, "Free quantities must be zero when scheme mode is none");
    }

    const batchAllocations = parseBatchAllocations(line.batchAllocations);

    const priceBasis = line.priceBasis === undefined ? "wholesale_default" : String(line.priceBasis);
    if (!(WHOLESALE_PRICE_BASES as readonly string[]).includes(priceBasis)) {
      throw new CommandError(400, "Invalid wholesale price basis (expected ptr, pts, wholesale_default, manual, or contract)");
    }

    let manualUnitPricePaise: number | undefined;
    let overrideReason: string | undefined;
    if (priceBasis === "manual") {
      manualUnitPricePaise = whole(line.manualUnitPricePaise, "manual wholesale rate");
      if (line.overrideReason !== undefined && String(line.overrideReason).trim()) {
        overrideReason = text(line.overrideReason, "override reason", 3, 200);
      }
    } else if (line.manualUnitPricePaise !== undefined || line.overrideReason !== undefined) {
      throw new CommandError(400, "Manual wholesale rate applies only when priceBasis is manual");
    }

    const rateUnit = line.rateUnit === undefined ? "base" : String(line.rateUnit);
    if (!["base", "pack"].includes(rateUnit)) {
      throw new CommandError(400, "Invalid rateUnit (expected base or pack)");
    }

    const tradeDiscountBps =
      line.tradeDiscountBps === undefined ? 0 : whole(line.tradeDiscountBps, "trade discount basis points", 10000);
    const discountPaise =
      line.discountPaise === undefined ? 0 : whole(line.discountPaise, "flat trade discount");

    return {
      lineId,
      medicineId,
      expectedUnitVersion: whole(line.expectedUnitVersion, "unit version", Number.MAX_SAFE_INTEGER),
      ...(forIssue ? { expectedStockRevision: line.expectedStockRevision === undefined ? 0 : whole(line.expectedStockRevision, "stock revision", Number.MAX_SAFE_INTEGER - 1) } : {}),
      ...(forIssue && line.expectedLineTotalPaise !== undefined ? { expectedLineTotalPaise: whole(line.expectedLineTotalPaise, "confirmed line amount") } : {}),
      ...(packs !== undefined ? { packs } : {}),
      ...(looseUnits !== undefined ? { looseUnits } : {}),
      ...(quantity !== undefined ? { quantity } : {}),
      ...(freePacks !== undefined ? { freePacks } : {}),
      ...(freeLooseUnits !== undefined ? { freeLooseUnits } : {}),
      ...(freeQuantity !== undefined ? { freeQuantity } : {}),
      ...(scheme ? { scheme } : {}),
      ...(batchAllocations ? { batchAllocations } : {}),
      priceBasis: priceBasis as WholesalePriceBasis,
      ...(manualUnitPricePaise !== undefined ? { manualUnitPricePaise } : {}),
      rateUnit: rateUnit as "base" | "pack",
      ...(overrideReason ? { overrideReason } : {}),
      tradeDiscountBps,
      discountPaise,
    };
  });
}

function parseThirdPartyShipTo(raw: unknown): ThirdPartyShipToInput | undefined {
  if (raw === undefined) return undefined;
  const row = object(raw, ["legalName", "gstin", "address", "city", "pincode", "stateCode", "licenceNumber", "licenceFormType", "directionReference"]);
  const legalName = text(row.legalName, "consignee legal name", 2, 200);
  const address = text(row.address, "consignee shipping address", 3, 500);
  const city = typeof row.city === "string" && row.city.trim() ? text(row.city, "consignee shipping city", 2, 100) : undefined;
  const pincode = typeof row.pincode === "string" && row.pincode.trim() ? normalizePinCode(row.pincode) : undefined;
  const stateCode = text(row.stateCode, "consignee shipping state code", 2, 2);
  if (MERGED_STATE_CODES[stateCode]) {
    throw new CommandError(400, "Consignee shipping state code 25 merged into 26 (DNH & DD); select state code 26");
  }
  if (!GST_STATE_CODE_REGEX.test(stateCode)) {
    throw new CommandError(400, "Consignee shipping state code must be a valid 2-digit Indian GST state/territory code (01–38 or 97)");
  }
  const gstin = typeof row.gstin === "string" && row.gstin.trim() ? text(row.gstin, "consignee GSTIN", 15, 15).toUpperCase() : undefined;
  if (gstin && (!GSTIN_REGEX.test(gstin) || gstin.slice(0, 2) !== stateCode)) {
    throw new CommandError(400, "Consignee GSTIN must be valid and match consignee shipping state code");
  }
  const licenceNumber = text(row.licenceNumber, "consignee drug licence number", 3, 80);
  const licenceFormType = String(row.licenceFormType || "").trim();
  if (!(DRUG_LICENCE_FORM_TYPES as readonly string[]).includes(licenceFormType) || licenceFormType === "other") {
    throw new CommandError(400, "Select a valid consignee drug licence form type");
  }
  const directionReference = text(row.directionReference, "buyer Bill-To / Ship-To direction reference", 3, 200);
  return {
    legalName,
    ...(gstin ? { gstin } : {}),
    address,
    ...(city ? { city } : {}),
    ...(pincode ? { pincode } : {}),
    stateCode,
    licenceNumber,
    licenceFormType,
    directionReference,
  };
}

function parseShippingAndTotals(body: Record<string, any>) {
  if (body.expectedInventoryMode !== undefined && !["tracked", "billing_only"].includes(String(body.expectedInventoryMode))) {
    throw new CommandError(400, "Invalid inventory mode");
  }
  const supplyNature = body.supplyNature === undefined ? undefined : String(body.supplyNature);
  if (supplyNature !== undefined && !(WHOLESALE_SUPPLY_NATURES as readonly string[]).includes(supplyNature)) {
    throw new CommandError(400, "Invalid wholesale supply nature (expected ordinary_delivery, third_party_bill_to_ship_to, or counter_pickup)");
  }
  const thirdPartyShipTo = parseThirdPartyShipTo(body.thirdPartyShipTo);
  if (supplyNature === "third_party_bill_to_ship_to" && !thirdPartyShipTo) {
    throw new CommandError(400, "Third-party Bill-To / Ship-To (IGST Sec 10(1)(b)) requires consignee thirdPartyShipTo details");
  }
  if (supplyNature !== "third_party_bill_to_ship_to" && thirdPartyShipTo) {
    throw new CommandError(400, "Consignee thirdPartyShipTo details require supplyNature = third_party_bill_to_ship_to");
  }
  let shippingStateCode =
    typeof body.shippingStateCode === "string" && body.shippingStateCode.trim()
      ? text(body.shippingStateCode, "shipping state code", 2, 2)
      : undefined;
  if (shippingStateCode && MERGED_STATE_CODES[shippingStateCode]) {
    throw new CommandError(400, "Shipping state code 25 merged into 26 (DNH & DD); select state code 26");
  }
  if (shippingStateCode && !GST_STATE_CODE_REGEX.test(shippingStateCode)) {
    throw new CommandError(400, "Shipping state code must be a valid 2-digit Indian GST state/territory code (01–38 or 97)");
  }
  if (thirdPartyShipTo) {
    if (shippingStateCode && shippingStateCode !== thirdPartyShipTo.stateCode) {
      throw new CommandError(400, "Shipping state code must match consignee thirdPartyShipTo.stateCode");
    }
    shippingStateCode = thirdPartyShipTo.stateCode;
  }
  const shippingAddress =
    typeof body.shippingAddress === "string" && body.shippingAddress.trim()
      ? text(body.shippingAddress, "shipping address", 3, 500)
      : thirdPartyShipTo?.address;
  const shippingCity =
    typeof body.shippingCity === "string" && body.shippingCity.trim()
      ? text(body.shippingCity, "shipping city", 2, 100)
      : thirdPartyShipTo?.city;
  const shippingPinCode =
    typeof body.shippingPinCode === "string" && body.shippingPinCode.trim()
      ? normalizePinCode(body.shippingPinCode)
      : thirdPartyShipTo?.pincode;
  const roundOffPaise = body.roundOffPaise === undefined ? 0 : body.roundOffPaise;
  if (!Number.isSafeInteger(roundOffPaise) || Math.abs(roundOffPaise) > 99) {
    throw new CommandError(400, "Round-off must be a whole integer between -99 and 99 paise");
  }
  return {
    ...(supplyNature ? { supplyNature: supplyNature as WholesaleSupplyNature } : {}),
    ...(thirdPartyShipTo ? { thirdPartyShipTo } : {}),
    shippingStateCode,
    shippingAddress,
    shippingCity,
    shippingPinCode,
    roundOffPaise: roundOffPaise as number,
    invoiceDiscountPaise: body.invoiceDiscountPaise === undefined ? 0 : whole(body.invoiceDiscountPaise, "invoice discount"),
  };
}

function parseWholesaleScheduleXControl(raw: unknown): WholesaleScheduleXControlInput | undefined {
  if (raw === undefined) return undefined;
  const sx = object(raw, ["vaultCustodyVerified", "signedIndentRef", "consignmentNoteRef", "buyerLicenceNumber"]);
  return {
    vaultCustodyVerified: sx.vaultCustodyVerified === true,
    ...(typeof sx.signedIndentRef === "string" && sx.signedIndentRef.trim()
      ? { signedIndentRef: text(sx.signedIndentRef, "signed Schedule X indent reference", 2, 120) }
      : {}),
    ...(typeof sx.consignmentNoteRef === "string" && sx.consignmentNoteRef.trim()
      ? { consignmentNoteRef: text(sx.consignmentNoteRef, "NDPS Rule 52D consignment note reference", 2, 120) }
      : {}),
    ...(typeof sx.buyerLicenceNumber === "string" && sx.buyerLicenceNumber.trim()
      ? { buyerLicenceNumber: text(sx.buyerLicenceNumber, "buyer licence number", 2, 100) }
      : {}),
  };
}

export function wholesaleQuoteInput(raw: unknown): WholesaleQuoteInput {
  const body = object(raw, [
    "locationId",
    "customerId",
    "expectedInventoryMode",
    "supplyNature",
    "thirdPartyShipTo",
    "shippingStateCode",
    "shippingAddress",
    "shippingCity",
    "shippingPinCode",
    "invoiceDiscountPaise",
    "roundOffPaise",
    "scheduleXControl",
    "lines",
    "organizationId",
    "organization_id",
  ]);
  const common = parseShippingAndTotals(body);
  const scheduleXControl = parseWholesaleScheduleXControl(body.scheduleXControl);
  return {
    locationId: identifier(body.locationId),
    customerId: identifier(body.customerId),
    ...(body.expectedInventoryMode !== undefined ? { expectedInventoryMode: body.expectedInventoryMode as "tracked" | "billing_only" } : {}),
    ...(common.supplyNature ? { supplyNature: common.supplyNature } : {}),
    ...(common.thirdPartyShipTo ? { thirdPartyShipTo: common.thirdPartyShipTo } : {}),
    ...(common.shippingStateCode ? { shippingStateCode: common.shippingStateCode } : {}),
    ...(common.shippingAddress ? { shippingAddress: common.shippingAddress } : {}),
    ...(common.shippingCity ? { shippingCity: common.shippingCity } : {}),
    ...(common.shippingPinCode ? { shippingPinCode: common.shippingPinCode } : {}),
    invoiceDiscountPaise: common.invoiceDiscountPaise,
    roundOffPaise: common.roundOffPaise,
    ...(scheduleXControl ? { scheduleXControl } : {}),
    lines: parseWholesaleLines(body.lines, false),
  };
}

export function wholesaleIssueInput(raw: unknown): WholesaleIssueInput {
  const body = object(raw, [
    "locationId",
    "customerId",
    "expectedCustomerRevision",
    "expectedProfileRevision",
    "expectedInventoryMode",
    "expectedTotalPaise",
    "expectedQuoteHash",
    "includeDocument",
    "creditOverrideReference",
    "creditOverrideReason",
    "paymentTermsDays",
    "advanceAppliedPaise",
    "postDatedCheque",
    "payment",
    "dispatch",
    "supplyNature",
    "thirdPartyShipTo",
    "shippingStateCode",
    "shippingAddress",
    "shippingCity",
    "shippingPinCode",
    "invoiceDiscountPaise",
    "roundOffPaise",
    "scheduleXControl",
    "lines",
    "organizationId",
    "organization_id",
  ]);
  if (body.includeDocument !== undefined && body.includeDocument !== true) {
    throw new CommandError(400, "Invalid wholesale document request");
  }
  if (body.expectedQuoteHash !== undefined && (typeof body.expectedQuoteHash !== "string" || !/^[a-f0-9]{64}$/.test(body.expectedQuoteHash))) {
    throw new CommandError(400, "Invalid quote reference");
  }
  const common = parseShippingAndTotals(body);
  const expectedTotalPaise = whole(body.expectedTotalPaise, "confirmed wholesale total");
  const creditOverrideReference =
    body.creditOverrideReference === undefined
      ? undefined
      : text(body.creditOverrideReference, "owner credit override reference", 3, 200);
  const creditOverrideReason =
    body.creditOverrideReason === undefined || !String(body.creditOverrideReason).trim()
      ? undefined
      : text(body.creditOverrideReason, "credit override reason", 3, 500);
  if (creditOverrideReason && !creditOverrideReference) {
    throw new CommandError(400, "Provide a credit override approval reference with the override reason");
  }
  const paymentTermsDays = body.paymentTermsDays === undefined ? undefined : whole(body.paymentTermsDays, "payment terms days", 365);
  if (paymentTermsDays !== undefined && paymentTermsDays < 1) {
    throw new CommandError(400, "Payment terms days must be between 1 and 365");
  }
  const advanceAppliedPaise = body.advanceAppliedPaise === undefined ? undefined : whole(body.advanceAppliedPaise, "advance applied");
  if (advanceAppliedPaise !== undefined && advanceAppliedPaise > expectedTotalPaise) {
    throw new CommandError(400, "Customer advance applied cannot exceed the invoice total");
  }

  let postDatedCheque: WholesalePdcInput | undefined;
  if (body.postDatedCheque !== undefined) {
    const pdc = object(body.postDatedCheque, ["amountPaise", "referenceNumber", "chequeDate", "bankName", "manualConfirmed"]);
    const amountPaise = whole(pdc.amountPaise, "post-dated cheque amount");
    if (!amountPaise || pdc.manualConfirmed !== true) {
      throw new CommandError(400, "Confirm post-dated cheque details and a positive amount");
    }
    postDatedCheque = {
      amountPaise,
      referenceNumber: text(pdc.referenceNumber, "cheque number", 3, 200).normalize("NFKC"),
      chequeDate: calendarDate(pdc.chequeDate),
      ...(pdc.bankName !== undefined && String(pdc.bankName).trim() ? { bankName: text(pdc.bankName, "bank name", 2, 120) } : {}),
      manualConfirmed: true,
    };
  }

  const payment = body.payment === undefined ? undefined : pharmacyCollectionInput(body.payment);
  const dispatch = body.dispatch === undefined ? undefined : parseDispatchFields(body.dispatch, false);
  if (common.supplyNature === "counter_pickup" && dispatch?.mode === "delivery") {
    throw new CommandError(400, "Counter pickup supply (IGST Sec 10(1)(c)) cannot be combined with delivery dispatch mode");
  }
  if (common.thirdPartyShipTo && dispatch?.shippingStateCode && dispatch.shippingStateCode !== common.thirdPartyShipTo.stateCode) {
    throw new CommandError(400, "Dispatch shippingStateCode must match thirdPartyShipTo.stateCode");
  }
  const collected = payment?.entries.reduce((sum, entry) => sum + entry.amountPaise, 0);
  if (payment && (payment.locationId !== body.locationId || payment.expectedPaymentRevision !== 0 || payment.expectedBalancePaise !== expectedTotalPaise ||
      !Number.isSafeInteger(collected) || collected! > expectedTotalPaise)) {
    throw new CommandError(400, "Wholesale payment must match the confirmed invoice location and cannot exceed the invoice total");
  }
  const cashAndAdvance = (collected || 0) + (advanceAppliedPaise || 0);
  if (cashAndAdvance > expectedTotalPaise) {
    throw new CommandError(400, "Immediate payment plus customer advance exceeds confirmed wholesale total");
  }
  if (postDatedCheque && cashAndAdvance + postDatedCheque.amountPaise > expectedTotalPaise) {
    throw new CommandError(400, "Post-dated cheque plus immediate settlements cannot exceed confirmed wholesale total");
  }

  const scheduleXControl = parseWholesaleScheduleXControl(body.scheduleXControl);

  return {
    locationId: identifier(body.locationId),
    customerId: identifier(body.customerId),
    expectedCustomerRevision: whole(body.expectedCustomerRevision, "customer revision", Number.MAX_SAFE_INTEGER - 1),
    expectedProfileRevision: whole(body.expectedProfileRevision, "issuer profile revision", Number.MAX_SAFE_INTEGER),
    ...(body.expectedInventoryMode !== undefined ? { expectedInventoryMode: body.expectedInventoryMode as "tracked" | "billing_only" } : {}),
    expectedTotalPaise,
    ...(body.expectedQuoteHash !== undefined ? { expectedQuoteHash: body.expectedQuoteHash as string } : {}),
    ...(body.includeDocument === true ? { includeDocument: true as const } : {}),
    ...(creditOverrideReference ? { creditOverrideReference } : {}),
    ...(creditOverrideReason ? { creditOverrideReason } : {}),
    ...(paymentTermsDays !== undefined ? { paymentTermsDays } : {}),
    ...(advanceAppliedPaise !== undefined && advanceAppliedPaise > 0 ? { advanceAppliedPaise } : {}),
    ...(postDatedCheque ? { postDatedCheque } : {}),
    ...(payment ? { payment } : {}),
    ...(dispatch ? { dispatch } : {}),
    ...(scheduleXControl ? { scheduleXControl } : {}),
    ...(common.supplyNature ? { supplyNature: common.supplyNature } : {}),
    ...(common.thirdPartyShipTo ? { thirdPartyShipTo: common.thirdPartyShipTo } : {}),
    ...(common.shippingStateCode ? { shippingStateCode: common.shippingStateCode } : {}),
    ...(common.shippingAddress ? { shippingAddress: common.shippingAddress } : {}),
    ...(common.shippingCity ? { shippingCity: common.shippingCity } : {}),
    ...(common.shippingPinCode ? { shippingPinCode: common.shippingPinCode } : {}),
    invoiceDiscountPaise: common.invoiceDiscountPaise,
    roundOffPaise: common.roundOffPaise,
    lines: parseWholesaleLines(body.lines, true),
  };
}
