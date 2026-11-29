import { CommandError } from "../services/CommandReceiptService.ts";

const statePattern = /^(0[1-9]|[12][0-9]|3[0-8])$/;

/** Indian Union Territories without legislature (CGST + UTGST for intra-UT supplies).
 * Delhi (07), Jammu & Kashmir (01), and Puducherry (34) have legislatures and levy CGST + SGST. */
export const UTGST_STATE_CODES = new Set(["04", "25", "26", "31", "35", "38"]);

export type WholesaleSupplyType = "intra_state" | "intra_ut" | "inter_state";
export type WholesaleTaxMode = "sgst" | "utgst" | "igst";

export interface WholesaleTaxContext {
  sellerStateCode: string;
  buyerBillingStateCode: string;
  shippingStateCode?: string;
  placeOfSupplyStateCode: string;
  supplyBasis: "shipping_state" | "billing_state";
  supplyType: WholesaleSupplyType;
  taxMode: WholesaleTaxMode;
}

/** Determine Place of Supply (Bill-To / Ship-To) and exact Indian GST split mode. */
export function resolveWholesaleTaxContext(params: {
  sellerStateCode: string;
  buyerBillingStateCode: string;
  buyerShippingStateCode?: string | null;
  overrideShippingStateCode?: string | null;
}): WholesaleTaxContext {
  const sellerStateCode = params.sellerStateCode.trim();
  const buyerBillingStateCode = params.buyerBillingStateCode.trim();
  if (!statePattern.test(sellerStateCode) || !statePattern.test(buyerBillingStateCode)) {
    throw new CommandError(409, "Valid 2-digit seller and buyer state codes are required for GST Place of Supply");
  }
  const explicitShip = params.overrideShippingStateCode?.trim() || undefined;
  const partyShip = params.buyerShippingStateCode?.trim() || undefined;
  const shippingStateCode = explicitShip || partyShip;
  if (shippingStateCode && !statePattern.test(shippingStateCode)) {
    throw new CommandError(400, "Shipping state code must be a valid 2-digit Indian GST state code (01–38)");
  }

  const placeOfSupplyStateCode = shippingStateCode || buyerBillingStateCode;
  const supplyBasis = shippingStateCode ? ("shipping_state" as const) : ("billing_state" as const);

  if (placeOfSupplyStateCode !== sellerStateCode) {
    return {
      sellerStateCode,
      buyerBillingStateCode,
      ...(shippingStateCode ? { shippingStateCode } : {}),
      placeOfSupplyStateCode,
      supplyBasis,
      supplyType: "inter_state",
      taxMode: "igst",
    };
  }

  if (UTGST_STATE_CODES.has(sellerStateCode)) {
    return {
      sellerStateCode,
      buyerBillingStateCode,
      ...(shippingStateCode ? { shippingStateCode } : {}),
      placeOfSupplyStateCode,
      supplyBasis,
      supplyType: "intra_ut",
      taxMode: "utgst",
    };
  }

  return {
    sellerStateCode,
    buyerBillingStateCode,
    ...(shippingStateCode ? { shippingStateCode } : {}),
    placeOfSupplyStateCode,
    supplyBasis,
    supplyType: "intra_state",
    taxMode: "sgst",
  };
}
