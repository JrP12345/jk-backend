import { CommandError } from "../services/CommandReceiptService.ts";
import { splitPharmacyTax } from "../services/InvoiceCalculationService.ts";
import {
  DRUG_LICENCE_FORM_CODES,
  evaluateLicenceDateStatus,
  evaluateSellerLicences,
  normalizeStateCode,
  type SellerLicenceRecord,
} from "./pharmacyLicences.ts";

export const GST_STATE_CODE_REGEX = /^(0[1-9]|[12][0-9]|3[0-8]|97)$/;
export const GSTIN_REGEX = /^(0[1-9]|[12][0-9]|3[0-8]|97)[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

/** State codes consolidated by Parliament: 25 (Daman & Diu) merged into 26 (DNH & DD) w.e.f. 26 Jan 2020. */
export const MERGED_STATE_CODES: Record<string, string> = { "25": "26" };

/** Indian Union Territories without legislature (CGST + UTGST for intra-UT supplies).
 * Delhi (07), Jammu & Kashmir (01), and Puducherry (34) have legislatures and levy CGST + SGST. */
export const UTGST_STATE_CODES = new Set(["04", "26", "31", "35", "38", "97"]);

export const PHARMACY_TAX_TREATMENTS = ["taxable", "exempt", "nil_rated", "zero_rated", "non_gst"] as const;
export type PharmacyTaxTreatment = (typeof PHARMACY_TAX_TREATMENTS)[number];

export const GST_SLAB_RATES = [0, 5, 12, 18, 28] as const;

export function assertValidGstStateCode(value: unknown, statusCode: 400 | 409 = 409, label = "State code"): string {
  const code = typeof value === "string" ? value.trim() : "";
  if (MERGED_STATE_CODES[code]) {
    throw new CommandError(
      statusCode,
      `${label} ${code} merged into ${MERGED_STATE_CODES[code]} (Dadra & Nagar Haveli and Daman & Diu); select state code ${MERGED_STATE_CODES[code]}`,
    );
  }
  if (!GST_STATE_CODE_REGEX.test(code)) {
    throw new CommandError(statusCode, `${label} must be a valid 2-digit Indian GST state/territory code (01–38 or 97)`);
  }
  return code;
}

export function resolveJurisdictionTaxMode(sellerStateCode: string, placeOfSupplyStateCode: string, sellerRegistration: string = "regular"): {
  taxMode: "sgst" | "utgst" | "igst" | "none";
  supplyType: "intra_state" | "intra_ut" | "inter_state";
  isInterstate: boolean;
} {
  const seller = sellerStateCode.trim();
  const pos = placeOfSupplyStateCode.trim();
  const isUt = UTGST_STATE_CODES.has(seller);
  if (sellerRegistration === "composition") {
    if (pos !== seller) {
      throw new CommandError(409, "Composition-registered suppliers cannot make inter-state outward supplies (CGST Sec 10(2)(c))");
    }
    return { taxMode: "none", supplyType: isUt ? "intra_ut" : "intra_state", isInterstate: false };
  }
  if (sellerRegistration !== "regular") {
    return { taxMode: "none", supplyType: pos !== seller ? "inter_state" : isUt ? "intra_ut" : "intra_state", isInterstate: pos !== seller };
  }
  if (pos !== seller) {
    return { taxMode: "igst", supplyType: "inter_state", isInterstate: true };
  }
  return { taxMode: isUt ? "utgst" : "sgst", supplyType: isUt ? "intra_ut" : "intra_state", isInterstate: false };
}

export function resolveRetailTaxContext(
  issuer: { registration: string; stateCode: string },
  options?: { supplyMode?: string | null; shippingStateCode?: string | null },
): {
  placeOfSupply: string;
  supplyBasis: "seller_location" | "shipping_state";
  supplyType: "intra_state" | "intra_ut" | "inter_state";
  taxMode: "sgst" | "utgst" | "igst" | "none";
  isInterstate: boolean;
} {
  const sellerState = typeof issuer?.stateCode === "string" ? issuer.stateCode.trim() : "";
  if (!sellerState) {
    return {
      placeOfSupply: "",
      supplyBasis: "seller_location",
      supplyType: "intra_state",
      taxMode: issuer?.registration === "regular" ? "sgst" : "none",
      isInterstate: false,
    };
  }
  const shipping = typeof options?.shippingStateCode === "string" && options.shippingStateCode.trim()
    ? options.shippingStateCode.trim()
    : undefined;
  const placeOfSupply = options?.supplyMode === "delivery" && shipping ? shipping : sellerState;
  const supplyBasis = options?.supplyMode === "delivery" && shipping ? "shipping_state" : "seller_location";
  const resolved = resolveJurisdictionTaxMode(sellerState, placeOfSupply, issuer.registration);
  return { placeOfSupply, supplyBasis, ...resolved };
}

export function resolvePharmacyDocumentKind(
  registration: string,
  treatments: Array<string | undefined | null>,
): "tax_invoice" | "bill_of_supply" | "invoice_cum_bill_of_supply" | "ordinary_bill" {
  if (registration === "unregistered") return "ordinary_bill";
  if (registration === "composition") return "bill_of_supply";
  const normalized = treatments.map(t => t || "taxable");
  const hasTaxableOrZero = normalized.some(t => t === "taxable" || t === "zero_rated");
  const hasNonTaxable = normalized.some(t => t === "exempt" || t === "nil_rated" || t === "non_gst");
  if (hasTaxableOrZero && hasNonTaxable) return "invoice_cum_bill_of_supply";
  if (hasTaxableOrZero) return "tax_invoice";
  return "bill_of_supply";
}

export interface EffectiveMedicineTax {
  hsnCode: string;
  unitCode: string;
  gstRate: number;
  treatment: PharmacyTaxTreatment;
  effectiveFrom?: string;
  allowedBatchGstRates: Set<number>;
}

/** Resolve reviewed medicine GST rate & treatment effective on supplyDateKey (CGST Sec 14). */
export function resolveEffectiveMedicineTax(medicine: any, supplyDateKey?: string): EffectiveMedicineTax {
  const reviewed = medicine?.taxClassification;
  if (!reviewed || !reviewed.confirmedAt || !reviewed.confirmedBy || typeof reviewed.reviewReference !== "string" || !reviewed.reviewReference.trim()) {
    throw new CommandError(409, "Review medicine HSN, unit and GST rate before supply");
  }
  const dateKey = supplyDateKey && /^\d{4}-\d{2}-\d{2}$/.test(supplyDateKey) ? supplyDateKey : istDateKey();
  const history = Array.isArray(reviewed.taxRateHistory)
    ? [...reviewed.taxRateHistory]
        .filter((entry: any) => entry && typeof entry.effectiveFrom === "string" && /^\d{4}-\d{2}-\d{2}$/.test(entry.effectiveFrom) && Number.isFinite(entry.gstRate))
        .sort((a: any, b: any) => a.effectiveFrom.localeCompare(b.effectiveFrom))
    : [];

  let activeEntry: any = null;
  for (const entry of history) {
    if (entry.effectiveFrom <= dateKey) activeEntry = entry;
  }

  const hsnCode: string = activeEntry?.hsnCode || reviewed.hsnCode;
  const unitCode: string = activeEntry?.unitCode || reviewed.unitCode;
  const gstRate: number = activeEntry ? activeEntry.gstRate : reviewed.gstRate;
  const treatment = (activeEntry?.treatment || reviewed.treatment) as PharmacyTaxTreatment;
  const effectiveFrom: string | undefined = activeEntry?.effectiveFrom || reviewed.effectiveFrom;

  if (typeof hsnCode !== "string" || typeof unitCode !== "string" || !/^[A-Z]{3}$/.test(unitCode) ||
      !(PHARMACY_TAX_TREATMENTS as readonly string[]).includes(treatment) ||
      !Number.isFinite(gstRate) || gstRate < 0 || gstRate > 28) {
    throw new CommandError(409, "Review medicine HSN, unit and GST rate before supply");
  }
  if (medicine.hsnCode !== reviewed.hsnCode || medicine.gstRate !== reviewed.gstRate) {
    throw new CommandError(409, "Medicine catalogue changed after GST classification review; review again before supply");
  }
  if ((treatment === "exempt" || treatment === "nil_rated" || treatment === "zero_rated" || treatment === "non_gst") && gstRate !== 0) {
    throw new CommandError(409, `${treatment.replace("_", "-")} medicine classification must carry a 0% GST rate`);
  }

  const allowedBatchGstRates = new Set<number>([gstRate, reviewed.gstRate]);
  for (const entry of history) {
    if (entry.hsnCode === hsnCode && Number.isFinite(entry.gstRate)) {
      allowedBatchGstRates.add(entry.gstRate);
    }
  }

  return { hsnCode, unitCode, gstRate, treatment, ...(effectiveFrom ? { effectiveFrom } : {}), allowedBatchGstRates };
}

function istDateKey(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
}

/**
 * CBIC Notification No. 9/2025-Central Tax (Rate) & Notification No. 10/2025-Central Tax (Rate)
 * (effective 22 Sep 2025): moved general Chapter 30 medicines under HSN 3003/3004 from 12% to 5%
 * and exempted notified critical/rare-disease medicines at 0% (Nil). Returns an advisory notice
 * without overriding an operator's explicit reviewed entry.
 */
export function evaluateHsnGstAdvisory(
  hsnCode: string,
  gstRate: number,
  treatment: PharmacyTaxTreatment,
  effectiveFrom: string,
): string | undefined {
  const cleanHsn = typeof hsnCode === "string" ? hsnCode.trim() : "";
  if ((cleanHsn.startsWith("3003") || cleanHsn.startsWith("3004")) && effectiveFrom >= "2025-09-22" && treatment === "taxable" && gstRate === 12) {
    return "CBIC Notification 9/2025-CT(R) reduced general HSN 3003/3004 formulations from 12% to 5% w.e.f. 2025-09-22 (and Notification 10/2025-CT(R) exempts specified life-saving drugs at 0%). Verify statutory basis before retaining 12%.";
  }
  return undefined;
}

export function validatePharmacyProfile(profile: any, forIssue = true) {
  const dispensaryMode = profile.dispensaryMode || "licensed_pharmacy";
  if (!["licensed_pharmacy", "schedule_k_practitioner"].includes(dispensaryMode)) {
    throw new CommandError(409, "Unsupported dispensary operating mode");
  }
  const isScheduleK = dispensaryMode === "schedule_k_practitioner";
  if (isScheduleK && (typeof profile.medicalPractitionerRegNo !== "string" || profile.medicalPractitionerRegNo.trim().length < 3)) {
    throw new CommandError(409, "Schedule K Item 5 exemption requires a Registered Medical Practitioner registration number");
  }
  const rawState = typeof profile.stateCode === "string" ? profile.stateCode.trim() : "";
  if (MERGED_STATE_CODES[rawState]) {
    throw new CommandError(409, `State code ${rawState} merged into ${MERGED_STATE_CODES[rawState]} (DNH & DD); update issuer stateCode to ${MERGED_STATE_CODES[rawState]}`);
  }
  if (!["regular", "composition", "unregistered"].includes(profile.registration) ||
      ![profile.legalName, profile.address, profile.authorisedSignatory, profile.reviewReference].every(value => typeof value === "string" && value.trim().length >= 3) ||
      !GST_STATE_CODE_REGEX.test(rawState) ||
      !Array.isArray(profile.drugLicenceNumbers) ||
      (!isScheduleK && !profile.drugLicenceNumbers.length) ||
      profile.drugLicenceNumbers.some((value: unknown) => typeof value !== "string" || value.trim().length < 3) ||
      typeof profile.pricesIncludeTax !== "boolean" || typeof profile.electronicReportingRequired !== "boolean" || ![4, 6, 8].includes(profile.minimumHsnDigits)) {
    throw new CommandError(409, "Complete the reviewed pharmacy issuer profile");
  }
  if (isScheduleK && Array.isArray(profile.wholesaleDrugLicenceNumbers) && profile.wholesaleDrugLicenceNumbers.length > 0) {
    throw new CommandError(409, "Schedule K Item 5 practitioner dispensaries are exempt only for own-patient supply and cannot hold wholesale licences under this mode");
  }
  if (isScheduleK && Array.isArray(profile.drugLicences) && profile.drugLicences.length > 0) {
    throw new CommandError(409, "Schedule K Item 5 practitioner dispensaries cannot hold pharmacy retail/wholesale licence forms under practitioner exemption mode");
  }
  if (profile.registration === "unregistered" ? Boolean(profile.gstin) : (!GSTIN_REGEX.test(profile.gstin || "") || profile.gstin.slice(0, 2) !== rawState)) {
    throw new CommandError(409, "GST registration and issuer state do not match the selected pharmacy profile");
  }
  if (profile.drugLicences !== undefined) {
    if (!Array.isArray(profile.drugLicences) || profile.drugLicences.length > 10) {
      throw new CommandError(409, "Structured seller drug licences must contain 0 to 10 entries");
    }
    const profileState = normalizeStateCode(profile.stateCode);
    for (const entry of profile.drugLicences as SellerLicenceRecord[]) {
      if (!entry || typeof entry !== "object" || !(DRUG_LICENCE_FORM_CODES as readonly string[]).includes(entry.formType)) {
        throw new CommandError(409, "Each structured seller drug licence requires a valid statutory formType");
      }
      if (typeof entry.number !== "string" || entry.number.trim().length < 3) {
        throw new CommandError(409, "Each structured seller drug licence requires a valid licence number");
      }
      const entryState = normalizeStateCode(entry.stateCode);
      if (entryState && entryState !== profileState) {
        throw new CommandError(409, `Seller drug licence ${entry.number} stateCode (${entryState}) must match branch stateCode (${profileState})`);
      }
    }
  }
  if (profile.wholesaleDrugLicenceNumbers !== undefined) {
    if (!Array.isArray(profile.wholesaleDrugLicenceNumbers) || profile.wholesaleDrugLicenceNumbers.length > 10 ||
        profile.wholesaleDrugLicenceNumbers.some((value: unknown) => typeof value !== "string" || value.trim().length < 3 || value.trim().length > 500) ||
        new Set(profile.wholesaleDrugLicenceNumbers.map((value: string) => value.trim())).size !== profile.wholesaleDrugLicenceNumbers.length) {
      throw new CommandError(409, "Wholesale drug licence numbers must be 0 to 10 distinct licence entries");
    }
  }
  if (profile.wholesaleAuthorisedSignatory !== undefined && profile.wholesaleAuthorisedSignatory !== "" &&
      (typeof profile.wholesaleAuthorisedSignatory !== "string" || profile.wholesaleAuthorisedSignatory.trim().length < 3)) {
    throw new CommandError(409, "Wholesale authorised signatory must be at least 3 characters");
  }
  if (profile.pincode !== undefined && profile.pincode !== "" && !/^[1-9][0-9]{5}$/.test(String(profile.pincode).trim())) {
    throw new CommandError(409, "Seller PIN code must be a valid 6-digit Indian postal PIN");
  }
  if (profile.complianceConfig !== undefined && profile.complianceConfig !== null) {
    const cfg = profile.complianceConfig;
    if (typeof cfg !== "object" || Array.isArray(cfg)) throw new CommandError(409, "Invalid compliance configuration");
    if (cfg.eInvoiceMode && !["blocked", "manual_portal", "gsp_api"].includes(cfg.eInvoiceMode)) {
      throw new CommandError(409, "Unsupported e-invoice mode");
    }
    if (cfg.turnoverTier && !["under_5cr", "5cr_to_10cr", "10cr_and_above"].includes(cfg.turnoverTier)) {
      throw new CommandError(409, "Unsupported turnover tier");
    }
    if (cfg.eWayBillMode && !["none", "irp_integrated", "gsp_api", "manual_portal"].includes(cfg.eWayBillMode)) {
      throw new CommandError(409, "Unsupported e-way bill mode");
    }
    if (cfg.eWayBillEnabled && (!cfg.eWayBillMode || cfg.eWayBillMode === "none")) {
      throw new CommandError(409, "Select an e-way bill API workflow mode (IRP integrated or GSP API) or disable automatic API sync to use manual portal");
    }
    if (cfg.eWayBillMode === "irp_integrated" && profile.registration !== "regular") {
      throw new CommandError(409, "IRP-integrated E-Way Bill requires a Regular GST registration");
    }
    if (cfg.eInvoiceMode && cfg.eInvoiceMode !== "blocked" && profile.registration !== "regular") {
      throw new CommandError(409, "GST e-Invoicing requires a Regular GST registration");
    }
  }
  if (forIssue && !isScheduleK) {
    const todayKey = istDateKey();
    const licences: SellerLicenceRecord[] = Array.isArray(profile.drugLicences) ? profile.drugLicences : [];
    const profileState = normalizeStateCode(profile.stateCode);
    const hasActiveBranchLicence = licences.some(
      l =>
        l.formType !== "other" &&
        normalizeStateCode(l.stateCode) === profileState &&
        evaluateLicenceDateStatus(l, todayKey).valid,
    );
    if (!hasActiveBranchLicence) {
      throw new CommandError(
        409,
        "At least one active, non-expired structured seller drug licence endorsed for this branch state is required before issuing documents",
      );
    }
  }
  if (forIssue && !profile.pricesIncludeTax) throw new CommandError(409, "Only inclusive pharmacy counter prices are supported by this document path");
  if (forIssue && profile.electronicReportingRequired) throw new CommandError(409, "This issuer requires electronic reporting that is not supported by this pharmacy document path");
}

export function branchSupplySupportFlags(profile: any, todayKey = istDateKey()) {
  if (!profile) {
    return { retailSupported: false, wholesaleSupported: false, clinicalSupported: false };
  }
  const retailCheck = evaluateSellerLicences(profile, todayKey, {
    channel: "retail",
    scheduleType: "general",
    stateCode: profile.stateCode,
    locationId: profile.locationId ? String(profile.locationId) : undefined,
  });
  const wholesaleCheck = evaluateSellerLicences(profile, todayKey, {
    channel: "wholesale",
    scheduleType: "general",
    stateCode: profile.stateCode,
    locationId: profile.locationId ? String(profile.locationId) : undefined,
  });
  const clinicalCheck = evaluateSellerLicences(profile, todayKey, {
    channel: "clinical",
    scheduleType: "general",
    stateCode: profile.stateCode,
    locationId: profile.locationId ? String(profile.locationId) : undefined,
  });
  return {
    retailSupported: retailCheck.eligible,
    wholesaleSupported: wholesaleCheck.eligible,
    clinicalSupported: clinicalCheck.eligible,
  };
}

export function toPaise(value: number) {
  const scaled = value * 100;
  if (!Number.isFinite(value) || value < 0 || !Number.isSafeInteger(Math.round(scaled)) || Math.abs(scaled - Math.round(scaled)) > 0.000001) {
    throw new CommandError(409, "Pharmacy prices must be nonnegative, bounded amounts with at most two decimal places");
  }
  return Math.round(scaled);
}
export function inclusiveTax(grossPaise: number, gstRate: number) {
  const rate = Math.round(gstRate * 100);
  if (!Number.isSafeInteger(grossPaise) || grossPaise < 0 || !Number.isFinite(gstRate) || gstRate < 0 || gstRate > 100 || Math.abs(rate - gstRate * 100) > 0.000001) {
    throw new CommandError(409, "Invalid reviewed pharmacy tax rate or amount");
  }
  const { baseAmountPaise, cgstPaise, sgstPaise, grossAmountPaise } = splitPharmacyTax(grossPaise, rate, "inclusive", "sgst");
  return { baseAmountPaise, cgstPaise, sgstPaise, grossAmountPaise };
}
export function inclusiveTaxSplit(grossPaise: number, gstRate: number, taxMode: "sgst" | "utgst" | "igst" | "none" = "sgst") {
  const rate = Math.round(gstRate * 100);
  if (!Number.isSafeInteger(grossPaise) || grossPaise < 0 || !Number.isFinite(gstRate) || gstRate < 0 || gstRate > 100 || Math.abs(rate - gstRate * 100) > 0.000001) {
    throw new CommandError(409, "Invalid reviewed pharmacy tax rate or amount");
  }
  const { baseAmountPaise, cgstPaise, sgstPaise, utgstPaise, igstPaise, grossAmountPaise } = splitPharmacyTax(grossPaise, rate, "inclusive", taxMode);
  return { baseAmountPaise, cgstPaise, sgstPaise, utgstPaise, igstPaise, grossAmountPaise };
}
