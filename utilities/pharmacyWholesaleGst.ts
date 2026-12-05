import { CommandError } from "../services/CommandReceiptService.ts";
import {
  GST_STATE_CODE_REGEX,
  MERGED_STATE_CODES,
  UTGST_STATE_CODES,
  resolveJurisdictionTaxMode,
} from "./pharmacyTax.ts";

export { UTGST_STATE_CODES };

export type WholesaleSupplyType = "intra_state" | "intra_ut" | "inter_state";
export type WholesaleTaxMode = "sgst" | "utgst" | "igst" | "none";
export type WholesaleSupplyNature = "ordinary_delivery" | "third_party_bill_to_ship_to" | "counter_pickup";
export type PlaceOfSupplyRule = "igst_sec_10_1_a" | "igst_sec_10_1_b" | "igst_sec_10_1_c";

export interface WholesaleTaxContext {
  sellerStateCode: string;
  buyerBillingStateCode: string;
  shippingStateCode?: string;
  placeOfSupplyStateCode: string;
  supplyNature: WholesaleSupplyNature;
  placeOfSupplyRule: PlaceOfSupplyRule;
  supplyBasis: "shipping_state" | "billing_state" | "seller_location";
  supplyType: WholesaleSupplyType;
  taxMode: WholesaleTaxMode;
}

/**
 * Determine Place of Supply and Indian GST tax split mode under IGST Act Sec 10(1):
 * - ordinary_delivery (Sec 10(1)(a)): goods move to recipient's location -> shippingStateCode || buyerBillingStateCode
 * - third_party_bill_to_ship_to (Sec 10(1)(b)): delivered to consignee on third person's direction -> buyerBillingStateCode (physical ship state retained separately)
 * - counter_pickup (Sec 10(1)(c)): no movement beyond counter -> sellerStateCode
 */
export function resolveWholesaleTaxContext(params: {
  sellerStateCode: string;
  sellerRegistration?: string;
  buyerBillingStateCode: string;
  buyerShippingStateCode?: string | null;
  overrideShippingStateCode?: string | null;
  supplyNature?: WholesaleSupplyNature | null;
}): WholesaleTaxContext {
  const sellerStateCode = params.sellerStateCode.trim();
  const buyerBillingStateCode = params.buyerBillingStateCode.trim();
  if (MERGED_STATE_CODES[sellerStateCode] || MERGED_STATE_CODES[buyerBillingStateCode]) {
    throw new CommandError(409, "State code 25 merged into 26 (Dadra & Nagar Haveli and Daman & Diu); update state code to 26");
  }
  if (!GST_STATE_CODE_REGEX.test(sellerStateCode) || !GST_STATE_CODE_REGEX.test(buyerBillingStateCode)) {
    throw new CommandError(409, "Valid 2-digit seller and buyer state codes (01–38 or 97) are required for GST Place of Supply");
  }

  const explicitShip = params.overrideShippingStateCode?.trim() || undefined;
  const partyShip = params.buyerShippingStateCode?.trim() || undefined;
  const shippingStateCode = explicitShip || partyShip;
  if (shippingStateCode && MERGED_STATE_CODES[shippingStateCode]) {
    throw new CommandError(400, "Shipping state code 25 merged into 26 (DNH & DD); use state code 26");
  }
  if (shippingStateCode && !GST_STATE_CODE_REGEX.test(shippingStateCode)) {
    throw new CommandError(400, "Shipping state code must be a valid 2-digit Indian GST state/territory code (01–38 or 97)");
  }

  const supplyNature: WholesaleSupplyNature = params.supplyNature || "ordinary_delivery";
  let placeOfSupplyStateCode: string;
  let placeOfSupplyRule: PlaceOfSupplyRule;
  let supplyBasis: "shipping_state" | "billing_state" | "seller_location";

  if (supplyNature === "third_party_bill_to_ship_to") {
    if (!shippingStateCode) {
      throw new CommandError(400, "Qualifying Bill-To / Ship-To supply (IGST Sec 10(1)(b)) requires consignee Ship-To state and address");
    }
    placeOfSupplyStateCode = buyerBillingStateCode;
    placeOfSupplyRule = "igst_sec_10_1_b";
    supplyBasis = "billing_state";
  } else if (supplyNature === "counter_pickup") {
    placeOfSupplyStateCode = sellerStateCode;
    placeOfSupplyRule = "igst_sec_10_1_c";
    supplyBasis = "seller_location";
  } else {
    placeOfSupplyStateCode = shippingStateCode || buyerBillingStateCode;
    placeOfSupplyRule = "igst_sec_10_1_a";
    supplyBasis = shippingStateCode ? "shipping_state" : "billing_state";
  }

  const jurisdiction = resolveJurisdictionTaxMode(sellerStateCode, placeOfSupplyStateCode, params.sellerRegistration ?? "regular");
  return {
    sellerStateCode,
    buyerBillingStateCode,
    ...(shippingStateCode ? { shippingStateCode } : {}),
    placeOfSupplyStateCode,
    supplyNature,
    placeOfSupplyRule,
    supplyBasis,
    supplyType: jurisdiction.supplyType,
    taxMode: jurisdiction.taxMode,
  };
}
