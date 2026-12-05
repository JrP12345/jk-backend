import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { Organization } from "../models/Organization.ts";
import { User } from "../models/User.ts";
import { CommandError } from "./CommandReceiptService.ts";
import {
  GST_STATE_CODE_REGEX,
  inclusiveTax,
  resolveEffectiveMedicineTax,
  resolvePharmacyDocumentKind,
  resolveRetailTaxContext,
  toPaise,
  validatePharmacyProfile,
} from "../utilities/pharmacyTax.ts";
import { resolveSellerDrugLicenceNumbers } from "../utilities/pharmacyLicences.ts";
import { calculatePharmacyDocument, PHARMACY_CALCULATION_POLICY } from "./InvoiceCalculationService.ts";

export async function loadPharmacyIssuer(organizationId: string, locationId: string, readOnly = false, forCounterIssue = true) {
  const organization = await Organization.findById(organizationId).select("countryCode currency").lean();
  if (organization?.countryCode !== "IN" || organization.currency !== "INR") throw new CommandError(409, "Pharmacy document issue requires an explicit India/INR organization profile");
  const issuer = readOnly ? await PharmacyTaxProfile.findOne({ organizationId, locationId })
    : await PharmacyTaxProfile.findOneAndUpdate({ organizationId, locationId }, { $inc: { __v: 1 } }, { returnDocument: "after" });
  if (!issuer) throw new CommandError(409, "Configure and review the pharmacy issuer tax profile before dispensing");
  if (!issuer.confirmedAt || !issuer.confirmedBy || !Number.isSafeInteger(issuer.revision) || issuer.revision < 1) throw new CommandError(409, "Pharmacy issuer review evidence is incomplete");
  validatePharmacyProfile(issuer, forCounterIssue);
  return issuer;
}

export function pricePharmacySupply(
  medicine: any,
  allocations: Array<{ quantity: number; unitPrice: number; hsnCode: string; gstRate?: number }>,
  issuer: any,
  supplyDateKey?: string,
) {
  const effective = resolveEffectiveMedicineTax(medicine, supplyDateKey);
  if (!/^\d{4}(\d{2})?(\d{2})?$/.test(effective.hsnCode) || effective.hsnCode.length < issuer.minimumHsnDigits ||
      (effective.treatment === "taxable" && effective.gstRate <= 0)) {
    throw new CommandError(409, "Review this medicine's HSN and tax classification before dispensing");
  }
  let gross = 0n;
  inclusiveTax(0, effective.gstRate);
  for (const allocation of allocations) {
    if (allocation.hsnCode !== effective.hsnCode || typeof allocation.gstRate !== "number" || !Number.isFinite(allocation.gstRate) || !effective.allowedBatchGstRates.has(allocation.gstRate)) {
      throw new CommandError(409, "Batch tax classification differs from the reviewed medicine; reconcile it before supply");
    }
    if (!Number.isSafeInteger(allocation.quantity) || allocation.quantity <= 0) throw new CommandError(409, "Pharmacy allocations require positive safe base quantities");
    gross += BigInt(toPaise(allocation.unitPrice)) * BigInt(allocation.quantity);
    if (gross > BigInt(Number.MAX_SAFE_INTEGER)) throw new CommandError(409, "Pharmacy line amount exceeds the supported monetary bound");
  }
  if (!allocations.length) throw new CommandError(409, "Pharmacy supply requires captured lot allocations");
  const retailContext = resolveRetailTaxContext(issuer);
  const gstRate = issuer.registration === "regular" ? effective.gstRate : 0;
  // Aggregate captured lots before decomposition to retain issued inclusive-paise rounding.
  const priced = calculatePharmacyDocument({ policy: PHARMACY_CALCULATION_POLICY, currency: "INR", priceMode: "inclusive", taxMode: retailContext.taxMode,
    lines: [{ lineId: "supply", quantity: 1, unitPrice: { numeratorPaise: Number(gross), denominatorUnits: 1 }, gstRateBps: Math.round(gstRate * 100) }] }).lines[0];
  return {
    baseAmountPaise: priced.baseAmountPaise,
    cgstPaise: priced.cgstPaise,
    sgstPaise: priced.sgstPaise,
    utgstPaise: priced.utgstPaise,
    igstPaise: priced.igstPaise,
    grossAmountPaise: priced.grossAmountPaise,
    gstRate,
    hsnSacCode: effective.hsnCode,
    unitCode: effective.unitCode,
    taxTreatment: effective.treatment,
    taxReviewReference: medicine.taxClassification.reviewReference,
  };
}

export async function pharmacyDocumentSnapshot(issuer: any, patient: any, actorId: string, issuedAt: Date, lines: Array<{ gstRate: number; taxTreatment?: string }>) {
  const user = patient.userId ? await User.findById(patient.userId).select("name").lean() : null;
  const recipientName = patient.name || user?.name;
  if (!recipientName) throw new CommandError(409, "A recipient name is required for this pharmacy document");
  const kind = resolvePharmacyDocumentKind(
    issuer.registration,
    lines.map(line => line.taxTreatment || (line.gstRate > 0 ? "taxable" : "exempt")),
  );
  const retailContext = resolveRetailTaxContext(issuer);
  return { version: 1, kind, pricingPolicy: "inclusive-paise-v1", supplyMode: "counter_pickup", signatureMode: "manual_on_print",
    supplyType: retailContext.supplyType, supplyBasis: retailContext.supplyBasis,
    issuer: { legalName: issuer.legalName, address: issuer.address, stateCode: issuer.stateCode, gstin: issuer.gstin,
      registration: issuer.registration, drugLicenceNumbers: resolveSellerDrugLicenceNumbers(issuer), authorisedSignatory: issuer.authorisedSignatory },
    recipient: { name: recipientName, address: patient.address || "", stateCode: GST_STATE_CODE_REGEX.test(patient.state || "") ? patient.state : "",
      deliveryAddress: issuer.address },
    placeOfSupply: retailContext.placeOfSupply, reverseCharge: false, profileRevision: issuer.revision,
    reviewReference: issuer.reviewReference, issuedBy: actorId, issuedAt,
    notice: issuer.registration === "composition" ? "Composition taxable person, not eligible to collect tax on supplies."
      : issuer.registration === "unregistered" ? "Unregistered supplier. GST is not collected." : "",
  };
}
