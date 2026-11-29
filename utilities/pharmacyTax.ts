import { CommandError } from "../services/CommandReceiptService.ts";
import { splitPharmacyTax } from "../services/InvoiceCalculationService.ts";
const statePattern = /^(0[1-9]|[12][0-9]|3[0-8])$/;
const gstPattern = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
export function validatePharmacyProfile(profile: any, forIssue = true) {
  const dispensaryMode = profile.dispensaryMode || "licensed_pharmacy";
  if (!["licensed_pharmacy", "schedule_k_practitioner"].includes(dispensaryMode)) {
    throw new CommandError(409, "Unsupported dispensary operating mode");
  }
  const isScheduleK = dispensaryMode === "schedule_k_practitioner";
  if (isScheduleK && (typeof profile.medicalPractitionerRegNo !== "string" || profile.medicalPractitionerRegNo.trim().length < 3)) {
    throw new CommandError(409, "Schedule K Item 5 exemption requires a Registered Medical Practitioner registration number");
  }
  if (!["regular", "composition", "unregistered"].includes(profile.registration) ||
      ![profile.legalName, profile.address, profile.authorisedSignatory, profile.reviewReference].every(value => typeof value === "string" && value.trim().length >= 3) ||
      !statePattern.test(profile.stateCode) ||
      !Array.isArray(profile.drugLicenceNumbers) ||
      (!isScheduleK && !profile.drugLicenceNumbers.length) ||
      profile.drugLicenceNumbers.some((value: unknown) => typeof value !== "string" || value.trim().length < 3) ||
      typeof profile.pricesIncludeTax !== "boolean" || typeof profile.electronicReportingRequired !== "boolean" || ![4, 6, 8].includes(profile.minimumHsnDigits)) {
    throw new CommandError(409, "Complete the reviewed pharmacy issuer profile");
  }
  if (isScheduleK && Array.isArray(profile.wholesaleDrugLicenceNumbers) && profile.wholesaleDrugLicenceNumbers.length > 0) {
    throw new CommandError(409, "Schedule K Item 5 practitioner dispensaries are exempt only for own-patient supply and cannot hold wholesale licences under this mode");
  }
  if (profile.registration === "unregistered" ? Boolean(profile.gstin) : (!gstPattern.test(profile.gstin || "") || profile.gstin.slice(0, 2) !== profile.stateCode)) {
    throw new CommandError(409, "GST registration and issuer state do not match the selected pharmacy profile");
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
      throw new CommandError(409, "Select an e-way bill workflow mode (IRP integrated, GSP API, or manual portal)");
    }
    if (cfg.eInvoiceMode && cfg.eInvoiceMode !== "blocked" && profile.registration !== "regular") {
      throw new CommandError(409, "GST e-Invoicing requires a Regular GST registration");
    }
  }
  if (forIssue && !profile.pricesIncludeTax) throw new CommandError(409, "Only inclusive pharmacy counter prices are supported by this document path");
  if (forIssue && profile.electronicReportingRequired) throw new CommandError(409, "This issuer requires electronic reporting that is not supported by this pharmacy document path");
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
