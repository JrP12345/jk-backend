export type TaxRegime = "IN_GST" | "US_SALES_TAX" | "CA_GST_HST" | "EU_UK_VAT" | "GCC_VAT";

export interface CurrencySpec {
  code: string;
  symbol: string;
  minorUnitExponent: number;
  smallestUnitFactor: number;
  cashRoundingStepMinor: number;
}

export const PHARMACY_CURRENCY_SPECS: Record<string, CurrencySpec> = {
  INR: { code: "INR", symbol: "₹", minorUnitExponent: 2, smallestUnitFactor: 100, cashRoundingStepMinor: 1 },
  USD: { code: "USD", symbol: "$", minorUnitExponent: 2, smallestUnitFactor: 100, cashRoundingStepMinor: 1 },
  CAD: { code: "CAD", symbol: "CA$", minorUnitExponent: 2, smallestUnitFactor: 100, cashRoundingStepMinor: 5 },
  GBP: { code: "GBP", symbol: "£", minorUnitExponent: 2, smallestUnitFactor: 100, cashRoundingStepMinor: 1 },
  AED: { code: "AED", symbol: "AED ", minorUnitExponent: 2, smallestUnitFactor: 100, cashRoundingStepMinor: 25 },
  EUR: { code: "EUR", symbol: "€", minorUnitExponent: 2, smallestUnitFactor: 100, cashRoundingStepMinor: 1 },
  BHD: { code: "BHD", symbol: "BD ", minorUnitExponent: 3, smallestUnitFactor: 1000, cashRoundingStepMinor: 5 },
  OMR: { code: "OMR", symbol: "OMR ", minorUnitExponent: 3, smallestUnitFactor: 1000, cashRoundingStepMinor: 5 },
  KWD: { code: "KWD", symbol: "KWD ", minorUnitExponent: 3, smallestUnitFactor: 1000, cashRoundingStepMinor: 5 },
};

export interface JurisdictionSpec {
  countryCode: string;
  currency: string;
  regime: TaxRegime;
  defaultTaxRateBps: number;
  taxIdLabel: string;
  gates: {
    statutoryFilingEnabled: boolean;
    pbmIntegrationEnabled: boolean;
    serializationEnabled: boolean;
    controlledSubstancesEnabled: boolean;
  };
}

export const VALIDATED_PHARMACY_JURISDICTIONS: Record<string, JurisdictionSpec> = {
  IN: {
    countryCode: "IN",
    currency: "INR",
    regime: "IN_GST",
    defaultTaxRateBps: 1200,
    taxIdLabel: "GSTIN",
    gates: {
      statutoryFilingEnabled: true,
      pbmIntegrationEnabled: false,
      serializationEnabled: true,
      controlledSubstancesEnabled: false,
    },
  },
  AE: {
    countryCode: "AE",
    currency: "AED",
    regime: "GCC_VAT",
    defaultTaxRateBps: 500,
    taxIdLabel: "TRN",
    gates: {
      statutoryFilingEnabled: false,
      pbmIntegrationEnabled: false,
      serializationEnabled: false,
      controlledSubstancesEnabled: false,
    },
  },
  GB: {
    countryCode: "GB",
    currency: "GBP",
    regime: "EU_UK_VAT",
    defaultTaxRateBps: 2000,
    taxIdLabel: "VAT Reg No",
    gates: {
      statutoryFilingEnabled: false,
      pbmIntegrationEnabled: false,
      serializationEnabled: false,
      controlledSubstancesEnabled: false,
    },
  },
  US: {
    countryCode: "US",
    currency: "USD",
    regime: "US_SALES_TAX",
    defaultTaxRateBps: 0,
    taxIdLabel: "EIN / State Tax ID",
    gates: {
      statutoryFilingEnabled: false,
      pbmIntegrationEnabled: false,
      serializationEnabled: false,
      controlledSubstancesEnabled: false,
    },
  },
  CA: {
    countryCode: "CA",
    currency: "CAD",
    regime: "CA_GST_HST",
    defaultTaxRateBps: 500,
    taxIdLabel: "GST/HST BN",
    gates: {
      statutoryFilingEnabled: false,
      pbmIntegrationEnabled: false,
      serializationEnabled: false,
      controlledSubstancesEnabled: false,
    },
  },
};

export interface InternationalTaxResult {
  countryCode: string;
  currency: string;
  minorUnitExponent: number;
  regime: TaxRegime;
  netMinorUnits: number;
  taxMinorUnits: number;
  roundingAdjustmentMinor: number;
  grossMinorUnits: number;
  breakdown: Array<{ label: string; amountMinorUnits: number }>;
}

export function resolveTaxRegime(countryCode: string): TaxRegime {
  const code = countryCode.trim().toUpperCase();
  if (code === "IN") return "IN_GST";
  if (code === "US") return "US_SALES_TAX";
  if (code === "CA") return "CA_GST_HST";
  if (["AE", "SA", "BH", "OM", "KW", "QA"].includes(code)) return "GCC_VAT";
  return "EU_UK_VAT";
}

export function getCurrencySpec(currency: string): CurrencySpec {
  const key = currency.trim().toUpperCase();
  return PHARMACY_CURRENCY_SPECS[key] || {
    code: key,
    symbol: `${key} `,
    minorUnitExponent: 2,
    smallestUnitFactor: 100,
    cashRoundingStepMinor: 1,
  };
}

export function roundCashMinorUnits(grossMinorUnits: number, currency: string): { rounded: number; adjustment: number } {
  const spec = getCurrencySpec(currency);
  const step = spec.cashRoundingStepMinor;
  if (step <= 1) return { rounded: grossMinorUnits, adjustment: 0 };
  const rounded = Math.round(grossMinorUnits / step) * step;
  return { rounded, adjustment: rounded - grossMinorUnits };
}

export function calculateInternationalTax(params: {
  countryCode: string;
  currency: string;
  netMinorUnits: number;
  taxRateBps: number;
  interstate?: boolean;
  cashRounding?: boolean;
}): InternationalTaxResult {
  const spec = getCurrencySpec(params.currency);
  const net = Math.max(0, Math.round(params.netMinorUnits));
  const rateBps = Math.max(0, Math.round(params.taxRateBps));
  const tax = Math.round((net * rateBps) / 10000);
  const regime = resolveTaxRegime(params.countryCode);

  let breakdown: Array<{ label: string; amountMinorUnits: number }>;
  if (regime === "IN_GST") {
    if (params.interstate) {
      breakdown = [{ label: "IGST", amountMinorUnits: tax }];
    } else {
      const cgst = Math.floor(tax / 2);
      breakdown = [
        { label: "CGST", amountMinorUnits: cgst },
        { label: "SGST", amountMinorUnits: tax - cgst },
      ];
    }
  } else if (regime === "US_SALES_TAX") {
    breakdown = [{ label: "Sales Tax", amountMinorUnits: tax }];
  } else if (regime === "CA_GST_HST") {
    breakdown = [{ label: "GST/HST", amountMinorUnits: tax }];
  } else {
    breakdown = [{ label: "VAT", amountMinorUnits: tax }];
  }

  const rawGross = net + tax;
  const rounding = params.cashRounding ? roundCashMinorUnits(rawGross, spec.code) : { rounded: rawGross, adjustment: 0 };

  return {
    countryCode: params.countryCode.toUpperCase(),
    currency: spec.code,
    minorUnitExponent: spec.minorUnitExponent,
    regime,
    netMinorUnits: net,
    taxMinorUnits: tax,
    roundingAdjustmentMinor: rounding.adjustment,
    grossMinorUnits: rounding.rounded,
    breakdown,
  };
}
