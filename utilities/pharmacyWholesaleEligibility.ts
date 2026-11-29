export const PHARMACY_CUSTOMER_TYPES = ["retail", "distributor", "stockist", "chemist", "institution"] as const;
export type PharmacyCustomerType = (typeof PHARMACY_CUSTOMER_TYPES)[number];

export const B2B_CUSTOMER_TYPES = ["distributor", "stockist", "chemist", "institution"] as const;
export type B2BCustomerType = (typeof B2B_CUSTOMER_TYPES)[number];

export const DRUG_LICENCE_FORM_TYPES = ["20B_21B", "20_21", "institutional", "other"] as const;
export type DrugLicenceFormType = (typeof DRUG_LICENCE_FORM_TYPES)[number];

const statePattern = /^(0[1-9]|[12][0-9]|3[0-8])$/;
const gstPattern = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

export function isB2BCustomerType(value: unknown): value is B2BCustomerType {
  return typeof value === "string" && (B2B_CUSTOMER_TYPES as readonly string[]).includes(value);
}

export interface SellerProfileSnapshot {
  dispensaryMode?: string | null;
  registration?: string | null;
  stateCode?: string | null;
  gstin?: string | null;
  drugLicenceNumbers?: string[] | null;
  wholesaleDrugLicenceNumbers?: string[] | null;
}

export interface PharmacyCapabilitySnapshot {
  enabled?: boolean | null;
  retailEnabled?: boolean | null;
  wholesaleEnabled?: boolean | null;
}

export interface BuyerPartySnapshot {
  archived?: boolean | null;
  kinds?: string[] | null;
  customerType?: string | null;
  gstRegistration?: string | null;
  gstin?: string | null;
  stateCode?: string | null;
  shippingStateCode?: string | null;
  licence?: { number?: string | null; validUntil?: string | null; formType?: string | null } | null;
}

/** Validate seller wholesale authorisation under Indian GST and Drugs & Cosmetics Rules (Form 20B/21B). */
export function validateSellerWholesaleAuthorisation(
  profile: SellerProfileSnapshot | null | undefined,
  capability: PharmacyCapabilitySnapshot | null | undefined,
) {
  const reasons: string[] = [];
  if (!capability?.enabled) reasons.push("Pharmacy operations must be enabled at this location.");
  if (!capability?.wholesaleEnabled) reasons.push("Outbound wholesale / B2B billing is not enabled in branch pharmacy settings.");
  if (!profile) {
    reasons.push("Branch issuer and tax profile must be reviewed before wholesale billing.");
    return { eligible: false, reasons };
  }
  if (profile.dispensaryMode === "schedule_k_practitioner") {
    reasons.push("Schedule K Item 5 clinic practitioner dispensaries are restricted to own-patient supply and cannot issue wholesale B2B supplies.");
  }
  if (profile.registration !== "regular") {
    reasons.push("Wholesale B2B GST invoicing requires a Regular GST registration (Composition and Unregistered profiles are ineligible).");
  }
  if (!statePattern.test(profile.stateCode || "") || !gstPattern.test(profile.gstin || "") || profile.gstin!.slice(0, 2) !== profile.stateCode) {
    reasons.push("Seller GSTIN and 2-digit state code must be valid and consistent.");
  }
  if (!Array.isArray(profile.wholesaleDrugLicenceNumbers) || !profile.wholesaleDrugLicenceNumbers.some(v => typeof v === "string" && v.trim().length >= 3)) {
    reasons.push("Record at least one valid wholesale drug licence number (Form 20B / 21B) in the branch issuer profile.");
  }
  return { eligible: reasons.length === 0, reasons };
}

/** Validate buyer B2B eligibility under Indian Drugs & Cosmetics Rules (Rule 65) and GST Place of Supply rules. */
export function validateBuyerWholesaleEligibility(
  party: BuyerPartySnapshot | null | undefined,
  todayKey: string,
) {
  const reasons: string[] = [];
  if (!party) {
    return { eligible: false, reasons: ["Business customer record not found."], buyerStateCode: null as string | null, shippingStateCode: null as string | null };
  }
  if (party.archived) reasons.push("Archived business parties cannot receive wholesale supplies.");
  if (!Array.isArray(party.kinds) || !party.kinds.includes("customer")) {
    reasons.push("Party must have the customer role enabled.");
  }
  if (!isB2BCustomerType(party.customerType)) {
    reasons.push("Customer type must be distributor, stockist, chemist, or eligible institution.");
  }

  const buyerStateCode = party.stateCode || (party.gstin && gstPattern.test(party.gstin) ? party.gstin.slice(0, 2) : null);
  if (!buyerStateCode || !statePattern.test(buyerStateCode)) {
    reasons.push("Buyer 2-digit GST state code is required for Place of Supply.");
  }
  if (party.gstRegistration === "registered") {
    if (!gstPattern.test(party.gstin || "")) {
      reasons.push("Registered B2B buyer requires a valid 15-character GSTIN.");
    } else if (buyerStateCode && party.gstin!.slice(0, 2) !== buyerStateCode) {
      reasons.push("Buyer GSTIN prefix does not match buyer state code.");
    }
  }
  if (party.shippingStateCode && !statePattern.test(party.shippingStateCode)) {
    reasons.push("Shipping state code must be a valid 2-digit Indian state code.");
  }

  const licenceNumber = party.licence?.number?.trim();
  const licenceForm = party.licence?.formType;
  const validUntil = party.licence?.validUntil;

  if (!licenceNumber || licenceNumber.length < 3) {
    reasons.push(
      party.customerType === "institution"
        ? "Eligible institutional buyer requires a drug licence or hospital/clinical registration number."
        : "Buyer drug licence number is required for wholesale drug supply.",
    );
  }
  if (validUntil && validUntil < todayKey) {
    reasons.push(`Buyer drug licence expired on ${validUntil}.`);
  }
  if ((party.customerType === "distributor" || party.customerType === "stockist") && licenceForm && licenceForm !== "20B_21B") {
    reasons.push("Distributors and stockists require a Form 20B / 21B wholesale drug licence.");
  }
  if (party.customerType === "chemist" && licenceForm && !["20_21", "20B_21B"].includes(licenceForm)) {
    reasons.push("Retail chemists require a Form 20 / 21 or Form 20B / 21B drug licence.");
  }

  return {
    eligible: reasons.length === 0,
    reasons,
    buyerStateCode: buyerStateCode && statePattern.test(buyerStateCode) ? buyerStateCode : null,
    shippingStateCode: party.shippingStateCode && statePattern.test(party.shippingStateCode) ? party.shippingStateCode : null,
  };
}

export function evaluateWholesaleEligibility(params: {
  sellerProfile: SellerProfileSnapshot | null | undefined;
  capability: PharmacyCapabilitySnapshot | null | undefined;
  party: BuyerPartySnapshot | null | undefined;
  todayKey: string;
}) {
  const seller = validateSellerWholesaleAuthorisation(params.sellerProfile, params.capability);
  const buyer = validateBuyerWholesaleEligibility(params.party, params.todayKey);
  const effectiveBuyerState = buyer.shippingStateCode || buyer.buyerStateCode;
  const sellerState = params.sellerProfile?.stateCode;
  const placeOfSupplyMode =
    sellerState && effectiveBuyerState && statePattern.test(sellerState) && statePattern.test(effectiveBuyerState)
      ? sellerState === effectiveBuyerState
        ? ("intra_state" as const)
        : ("inter_state" as const)
      : null;

  return {
    sellerEligible: seller.eligible,
    buyerEligible: buyer.eligible,
    eligible: seller.eligible && buyer.eligible,
    sellerReasons: seller.reasons,
    buyerReasons: buyer.reasons,
    placeOfSupplyMode,
    buyerStateCode: buyer.buyerStateCode,
    shippingStateCode: buyer.shippingStateCode,
  };
}
