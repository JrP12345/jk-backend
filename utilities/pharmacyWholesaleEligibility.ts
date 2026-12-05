import { CommandError } from "../services/CommandReceiptService.ts";
import { GSTIN_REGEX, GST_STATE_CODE_REGEX, MERGED_STATE_CODES } from "./pharmacyTax.ts";
import type { WholesaleSupplyNature } from "./pharmacyWholesaleGst.ts";
import {
  DRUG_LICENCE_FORM_CODES,
  evaluateLicenceDateStatus,
  evaluateSellerLicences,
  normalizeStateCode,
  type DrugLicenceFormCode,
  type LicenceContinuationKind,
  type LicenceStatus,
  type SellerLicenceInputLike,
  type SellerLicenceRecord,
} from "./pharmacyLicences.ts";

export interface ThirdPartyShipToLike {
  legalName?: string | null;
  gstin?: string | null;
  address?: string | null;
  city?: string | null;
  pincode?: string | null;
  stateCode?: string | null;
  licenceNumber?: string | null;
  licenceFormType?: string | null;
  directionReference?: string | null;
}

export const B2B_CUSTOMER_TYPES = ["distributor", "stockist", "chemist", "institution"] as const;
export type B2bCustomerType = (typeof B2B_CUSTOMER_TYPES)[number];
export const PHARMACY_CUSTOMER_TYPES = ["retail", "distributor", "stockist", "chemist", "institution"] as const;
export type PharmacyCustomerType = (typeof PHARMACY_CUSTOMER_TYPES)[number];
export const DRUG_LICENCE_FORM_TYPES = [
  "20",
  "21",
  "20B",
  "21B",
  "20A",
  "21A",
  "20F",
  "20G",
  "ndps_chemist",
  "ndps_dealer",
  "ndps_rmi",
  "20B_21B",
  "20_21",
  "institutional",
  "other",
] as const;

export type BuyerDrugLicenceFormType =
  | Exclude<DrugLicenceFormCode, "other">
  | "20B_21B"
  | "20_21"
  | "institutional"
  | "other";

export interface WholesaleSellerProfileLike {
  legalName?: string | null;
  stateCode?: string | null;
  locationId?: unknown;
  dispensaryMode?: string | null;
  medicalPractitionerRegNo?: string | null;
  drugLicenceNumbers?: string[] | null;
  wholesaleDrugLicenceNumbers?: string[] | null;
  drugLicences?: SellerLicenceInputLike[] | null;
}

export interface WholesalePartyLike {
  name?: string | null;
  customerType?: string | null;
  gstRegistration?: string | null;
  gstin?: string | null;
  stateCode?: string | null;
  shippingStateCode?: string | null;
  archived?: boolean | null;
  licence?: {
    number?: string | null;
    validUntil?: string | null;
    formType?: BuyerDrugLicenceFormType | string | null;
    stateCode?: string | null;
    retentionPaidAt?: string | null;
    retentionReceiptRef?: string | null;
    nextRetentionDue?: string | null;
    continuationKind?: LicenceContinuationKind | null;
    continuationRef?: string | null;
    continuationSubmittedOn?: string | null;
    status?: LicenceStatus | null;
  } | null;
}

export interface WholesaleEligibilityResult {
  eligible: boolean;
  reasons: string[];
  sellerEligible: boolean;
  sellerReasons: string[];
  buyerEligible: boolean;
  buyerReasons: string[];
  buyerStateCode?: string;
  inGracePeriod?: boolean;
}

function defaultTodayKey(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
}

const BUYER_FORMS_BY_CUSTOMER_TYPE: Record<B2bCustomerType, string[]> = {
  distributor: ["20B", "21B", "20B_21B", "20G", "ndps_dealer"],
  stockist: ["20B", "21B", "20B_21B", "20G", "ndps_dealer"],
  chemist: ["20", "21", "20_21", "20B", "21B", "20B_21B", "20F", "20G", "ndps_chemist", "ndps_dealer"],
  institution: ["institutional", "20", "21", "20_21", "20B", "21B", "20B_21B", "20F", "ndps_rmi"],
};

function requiredBuyerFormsForMedicine(
  customerType: B2bCustomerType,
  scheduleType?: string,
  requiresScheduleC?: boolean,
): string[] {
  const schedule = scheduleType || "general";
  if (schedule === "narcotic") {
    if (customerType === "distributor" || customerType === "stockist") return ["ndps_dealer"];
    if (customerType === "chemist") return ["ndps_chemist", "ndps_dealer"];
    return ["ndps_rmi", "ndps_chemist"];
  }
  if (schedule === "schedule_x") {
    if (customerType === "distributor" || customerType === "stockist") return ["20G"];
    if (customerType === "chemist") return ["20F", "20G"];
    return ["20F"];
  }
  if (requiresScheduleC) {
    return ["21", "20_21", "21B", "20B_21B", "institutional"].filter(form =>
      BUYER_FORMS_BY_CUSTOMER_TYPE[customerType].includes(form),
    );
  }
  return ["20", "20_21", "20B", "20B_21B", "institutional"].filter(form =>
    BUYER_FORMS_BY_CUSTOMER_TYPE[customerType].includes(form),
  );
}

export function validateSellerWholesaleAuthorisation(
  profile: WholesaleSellerProfileLike | null | undefined,
  capability: { enabled?: boolean; wholesaleEnabled?: boolean } | null | undefined,
  todayKey = defaultTodayKey(),
  opts: { scheduleType?: string; requiresScheduleC?: boolean; locationId?: string | null } = {},
): { eligible: boolean; reasons: string[]; matchedLicence?: SellerLicenceRecord; inGracePeriod?: boolean } {
  const reasons: string[] = [];

  if (!capability?.enabled || !capability?.wholesaleEnabled) {
    reasons.push("Branch wholesale capability is disabled");
    return { eligible: false, reasons };
  }
  if (!profile) {
    reasons.push("Pharmacy issuer and drug-licence profile is missing");
    return { eligible: false, reasons };
  }
  if (profile.dispensaryMode === "schedule_k_practitioner") {
    reasons.push("Schedule K practitioner mode covers own-patient clinical dispensing only; wholesale billing requires licensed wholesale forms");
    return { eligible: false, reasons };
  }

  const check = evaluateSellerLicences(profile, todayKey, {
    channel: "wholesale",
    scheduleType: opts.scheduleType || "general",
    requiresScheduleC: opts.requiresScheduleC,
    locationId: opts.locationId ?? (profile.locationId ? String(profile.locationId) : undefined),
    stateCode: profile.stateCode,
  });

  if (!check.eligible) {
    return { eligible: false, reasons: check.reasons };
  }
  return {
    eligible: true,
    reasons: [],
    matchedLicence: check.matchedLicence,
    inGracePeriod: check.inGracePeriod,
  };
}

export function validateBuyerWholesaleEligibility(
  party: WholesalePartyLike | null | undefined,
  todayKey: string,
  opts: {
    scheduleType?: string;
    requiresScheduleC?: boolean;
    shippingStateCode?: string;
    supplyNature?: WholesaleSupplyNature;
    thirdPartyShipTo?: ThirdPartyShipToLike;
  } = {},
): { eligible: boolean; reasons: string[]; buyerStateCode?: string; inGracePeriod?: boolean } {
  const reasons: string[] = [];

  if (!party) {
    reasons.push("Buyer party record is missing");
    return { eligible: false, reasons };
  }
  if (party.archived) {
    reasons.push("Buyer party record is archived");
    return { eligible: false, reasons };
  }
  if (!party.customerType || !B2B_CUSTOMER_TYPES.includes(party.customerType as B2bCustomerType)) {
    reasons.push("Customer type must be a B2B pharmacy buyer (distributor, stockist, chemist, or institution)");
    return { eligible: false, reasons };
  }
  const customerType = party.customerType as B2bCustomerType;
  const licenceNumber = party.licence?.number?.trim() || "";
  if (licenceNumber.length < 3) {
    reasons.push("Buyer drug licence number is required for wholesale pharmaceutical supply");
    return { eligible: false, reasons };
  }

  const formType = String(party.licence?.formType || "").trim();
  const knownBuyerForms = new Set<string>([
    ...DRUG_LICENCE_FORM_CODES,
    "20B_21B",
    "20_21",
    "institutional",
  ]);
  if (!formType || !knownBuyerForms.has(formType) || formType === "other" || formType === "20A" || formType === "21A") {
    reasons.push(
      formType === "20A" || formType === "21A"
        ? `Buyer restricted retail Form ${formType} cannot purchase wholesale drugs`
        : "Buyer drug licence must specify an eligible statutory form type (e.g. 20, 21, 20_21, 20B, 21B, 20B_21B, institutional)",
    );
    return { eligible: false, reasons };
  }

  if (!BUYER_FORMS_BY_CUSTOMER_TYPE[customerType].includes(formType)) {
    reasons.push(`Buyer licence form '${formType}' is not valid for B2B customer type '${customerType}'`);
    return { eligible: false, reasons };
  }

  const dateStatus = evaluateLicenceDateStatus(party.licence, todayKey);
  if (!dateStatus.valid) {
    reasons.push(dateStatus.reason || "Buyer drug licence validity / retention evidence is missing or expired");
    return { eligible: false, reasons };
  }

  const supplyNature: WholesaleSupplyNature = opts.supplyNature || "ordinary_delivery";
  const buyerLicenceState = normalizeStateCode(party.licence?.stateCode);
  let expectedBuyerState: string;

  if (supplyNature === "third_party_bill_to_ship_to") {
    expectedBuyerState = normalizeStateCode(party.stateCode || party.gstin?.slice(0, 2));
    if (!expectedBuyerState || buyerLicenceState !== expectedBuyerState) {
      reasons.push(
        `Bill-To buyer drug licence premises state (${buyerLicenceState || "unconfigured"}) must match Bill-To billing state (${expectedBuyerState || "unconfigured"})`,
      );
      return { eligible: false, reasons };
    }
    const consignee = opts.thirdPartyShipTo;
    const consigneeState = normalizeStateCode(consignee?.stateCode || opts.shippingStateCode);
    if (!consignee || !consignee.legalName?.trim() || !consignee.address?.trim() || !consignee.directionReference?.trim()) {
      reasons.push("Third-party Bill-To / Ship-To supply (IGST Sec 10(1)(b)) requires consignee legal name, delivery address, and buyer direction reference");
      return { eligible: false, reasons };
    }
    if (!consigneeState || MERGED_STATE_CODES[consigneeState] || !GST_STATE_CODE_REGEX.test(consigneeState)) {
      reasons.push("Third-party consignee Ship-To requires a valid 2-digit Indian GST state/territory code");
      return { eligible: false, reasons };
    }
    if (consignee.gstin?.trim()) {
      const cGstin = consignee.gstin.trim().toUpperCase();
      if (!GSTIN_REGEX.test(cGstin) || cGstin.slice(0, 2) !== consigneeState) {
        reasons.push("Third-party consignee GSTIN must be valid and match consignee Ship-To stateCode");
        return { eligible: false, reasons };
      }
    }
    const cLic = String(consignee.licenceNumber || "").trim();
    const cForm = String(consignee.licenceFormType || "").trim();
    if (cLic.length < 3 || !knownBuyerForms.has(cForm) || cForm === "other" || cForm === "20A" || cForm === "21A") {
      reasons.push("Third-party pharmaceutical consignee must record an eligible drug licence number and statutory form type");
      return { eligible: false, reasons };
    }
  } else if (supplyNature === "counter_pickup") {
    expectedBuyerState = normalizeStateCode(party.stateCode || party.gstin?.slice(0, 2));
    if (!expectedBuyerState || buyerLicenceState !== expectedBuyerState) {
      reasons.push(
        `Buyer drug licence premises state (${buyerLicenceState || "unconfigured"}) must match buyer state (${expectedBuyerState || "unconfigured"})`,
      );
      return { eligible: false, reasons };
    }
  } else {
    expectedBuyerState = normalizeStateCode(opts.shippingStateCode || party.shippingStateCode || party.stateCode);
    if (!expectedBuyerState || buyerLicenceState !== expectedBuyerState) {
      reasons.push(
        `Buyer drug licence premises state (${buyerLicenceState || "unconfigured"}) must match buyer delivery/billing state (${expectedBuyerState || "unconfigured"})`,
      );
      return { eligible: false, reasons };
    }
  }

  if (opts.scheduleType || opts.requiresScheduleC !== undefined) {
    const allowedForms = requiredBuyerFormsForMedicine(customerType, opts.scheduleType, opts.requiresScheduleC);
    if (!allowedForms.includes(formType)) {
      reasons.push(
        `Buyer licence form '${formType}' does not cover ${opts.requiresScheduleC ? "Schedule C/C1 " : ""}${opts.scheduleType || "general"} wholesale supply (requires: ${allowedForms.join(" / ")})`,
      );
      return { eligible: false, reasons };
    }
  }

  return { eligible: true, reasons: [], buyerStateCode: expectedBuyerState, inGracePeriod: dateStatus.inGracePeriod };
}

export function buildWholesaleControlledContext(
  party: { licence?: { number?: string | null; formType?: string | null; stateCode?: string | null } | null },
  sx: unknown,
) {
  if (!sx || typeof sx !== "object") return {};
  const raw = sx as Record<string, unknown>;
  const verifiedNumber = String(party.licence?.number || "").trim();
  if (typeof raw.buyerLicenceNumber === "string" && raw.buyerLicenceNumber.trim()) {
    const submitted = raw.buyerLicenceNumber.trim().toUpperCase().replace(/\s+/g, "");
    const expected = verifiedNumber.toUpperCase().replace(/\s+/g, "");
    if (!expected || submitted !== expected) {
      throw new CommandError(409, "Submitted buyer drug licence number does not match the verified buyer party licence on record");
    }
  }
  return {
    vaultCustodyVerified: raw.vaultCustodyVerified === true,
    ...(typeof raw.signedIndentRef === "string" ? { signedIndentRef: raw.signedIndentRef } : {}),
    ...(typeof raw.consignmentNoteRef === "string" ? { consignmentNoteRef: raw.consignmentNoteRef } : {}),
    buyerLicenceNumber: verifiedNumber,
    ...(party.licence?.formType ? { buyerLicenceForm: String(party.licence.formType) } : {}),
    ...(party.licence?.stateCode ? { buyerLicenceStateCode: String(party.licence.stateCode) } : {}),
  };
}

export function evaluateWholesaleEligibility(params: {
  sellerProfile: WholesaleSellerProfileLike | null | undefined;
  capability: { enabled?: boolean; wholesaleEnabled?: boolean } | null | undefined;
  party: WholesalePartyLike | null | undefined;
  todayKey: string;
  scheduleType?: string;
  requiresScheduleC?: boolean;
  locationId?: string | null;
}): WholesaleEligibilityResult {
  const seller = validateSellerWholesaleAuthorisation(params.sellerProfile, params.capability, params.todayKey, {
    scheduleType: params.scheduleType,
    requiresScheduleC: params.requiresScheduleC,
    locationId: params.locationId,
  });
  const buyer = validateBuyerWholesaleEligibility(params.party, params.todayKey, {
    scheduleType: params.scheduleType,
    requiresScheduleC: params.requiresScheduleC,
  });
  const reasons = [...seller.reasons, ...buyer.reasons];
  return {
    eligible: seller.eligible && buyer.eligible,
    reasons,
    sellerEligible: seller.eligible,
    sellerReasons: seller.reasons,
    buyerEligible: buyer.eligible,
    buyerReasons: buyer.reasons,
    buyerStateCode: buyer.buyerStateCode,
    inGracePeriod: seller.inGracePeriod || buyer.inGracePeriod,
  };
}
