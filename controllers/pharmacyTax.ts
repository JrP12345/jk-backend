import type { FastifyRequest, FastifyReply } from "fastify";
import mongoose from "mongoose";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { Medicine } from "../models/Medicine.ts";
import { Organization } from "../models/Organization.ts";
import { Location } from "../models/Location.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { checkLocationAccess, checkOperationalRecordAccess } from "../utilities/tenant.ts";
import { successResponse, errorResponse } from "../utilities/helpers.ts";
import { withTransaction } from "../utilities/transaction.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { branchSupplySupportFlags, evaluateHsnGstAdvisory, inclusiveTax, validatePharmacyProfile } from "../utilities/pharmacyTax.ts";
import { offlineOwnerFilter } from "../utilities/pharmacyOfflineOwnership.ts";
import { pinPharmacyContinuityLocation } from "../utilities/pharmacyCapability.ts";
import { evaluateLicenceDateStatus, normalizeStateCode, resolveSellerDrugLicenceNumbers, resolveSellerWholesaleLicenceNumbers } from "../utilities/pharmacyLicences.ts";
import { validateSellerWholesaleAuthorisation } from "../utilities/pharmacyWholesaleEligibility.ts";

function expectedRevision(value: unknown) {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) >= Number.MAX_SAFE_INTEGER) throw new CommandError(409, "Reload settings and provide a valid expectedRevision");
}
function respondError(reply: FastifyReply, error: unknown) {
  return reply.code(error instanceof CommandError ? error.statusCode : 500).send(errorResponse(error instanceof CommandError ? error.message : "Unable to save pharmacy tax settings"));
}
function wholesaleComplianceIssueAllowed(profile: any, wholesaleSupported: boolean) {
  if (!wholesaleSupported) return false;
  if (!profile?.electronicReportingRequired) return true;
  const mode = profile?.complianceConfig?.eInvoiceMode || "blocked";
  return mode === "gsp_api" || mode === "manual_portal";
}

export async function getPharmacyTaxProfile(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  const { locationId } = req.params as { locationId: string };
  if (!mongoose.isValidObjectId(locationId)) return reply.code(400).send(errorResponse("Invalid location"));
  const access = await checkLocationAccess(req, locationId);
  if (!access.allowed) return reply.code(access.statusCode).send(errorResponse(access.message));
  const profile = await PharmacyTaxProfile.findOne({ locationId, organizationId: access.organizationId }).lean();
  const support = branchSupplySupportFlags(profile);
  const wholesaleSupported = profile ? validateSellerWholesaleAuthorisation(profile, { enabled: true, wholesaleEnabled: true }).eligible : false;
  const wholesaleIssueSupported = wholesaleComplianceIssueAllowed(profile, wholesaleSupported);
  const retailIssueSupported = Boolean(profile && profile.pricesIncludeTax && !profile.electronicReportingRequired && support.retailSupported);
  return reply.send(successResponse(profile ? { ...profile, issueSupported: Boolean(profile.pricesIncludeTax && !profile.electronicReportingRequired && (support.retailSupported || support.clinicalSupported)), retailSupported: support.retailSupported, retailIssueSupported, clinicalSupported: support.clinicalSupported, wholesaleSupported, wholesaleIssueSupported } : null));
}
export async function savePharmacyTaxProfile(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const { locationId } = req.params as { locationId: string };
    if (!mongoose.isValidObjectId(locationId)) throw new CommandError(400, "Invalid location");
    const access = await checkLocationAccess(req, locationId);
    if (!access.allowed) return reply.code(access.statusCode).send(errorResponse(access.message));
    const { expectedRevision: revision, ...profile } = req.body as any;
    expectedRevision(revision);
    // Preserve a valid declaration of unsupported requirements so it disables future issue,
    // rather than leaving an older supported profile active after a rejected edit.
    validatePharmacyProfile(profile, false);
    const saved = await withTransaction(async () => {
      const location = await Location.findOneAndUpdate({ _id: locationId, organizationId: access.organizationId, ...offlineOwnerFilter(locationId), isActive: true }, { $inc: { __v: 1 } });
      if (!location) throw new CommandError(409, "Branch is unavailable or assigned to an offline billing PC; reconcile it before changing the issuer profile");
      const organization = await Organization.findById(access.organizationId).select("countryCode currency workspaceProfile").lean();
      if (!location || !organization || organization.countryCode !== "IN" || organization.currency !== "INR") throw new CommandError(409, "This pharmacy document profile requires an explicit India/INR organization");
      const dispensaryMode = profile.dispensaryMode || "licensed_pharmacy";
      if (dispensaryMode === "schedule_k_practitioner" && organization.workspaceProfile !== "clinic") {
        throw new CommandError(409, "Schedule K Item 5 practitioner dispensary exemption applies only to clinic workspaces supplying their own patients");
      }
      if (dispensaryMode === "licensed_pharmacy") {
        if (!Array.isArray(profile.drugLicences) || profile.drugLicences.length === 0) {
          throw new CommandError(409, "At least one structured seller drug licence (formType, number, stateCode, and validity date) is required in licensed pharmacy mode");
        }
        const profileState = normalizeStateCode(profile.stateCode);
        for (const item of profile.drugLicences) {
          const itemState = normalizeStateCode(item.stateCode);
          if (!itemState || itemState !== profileState) {
            throw new CommandError(409, `Drug licence ${item.number} must declare premises stateCode matching branch stateCode (${profileState})`);
          }
          if (item.locationId && String(item.locationId) !== locationId) {
            throw new CommandError(409, `Drug licence ${item.number} locationId does not match this branch`);
          }
          const todayKey = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
          const dateEval = evaluateLicenceDateStatus({ ...item, status: "active" }, todayKey);
          if (!dateEval.effectiveValidUntil && item.status !== "suspended" && item.status !== "cancelled") {
            throw new CommandError(409, `Drug licence ${item.number} requires an explicit validUntil or Rule 63 retention due date`);
          }
          if (!dateEval.valid && dateEval.reason?.includes("retention")) {
            throw new CommandError(409, dateEval.reason);
          }
          if (typeof item.continuationSubmittedOn === "string" && item.continuationSubmittedOn.trim() && !/^\d{4}-\d{2}-\d{2}$/.test(item.continuationSubmittedOn.trim())) {
            throw new CommandError(409, `Drug licence ${item.number} continuation submission date must use YYYY-MM-DD format`);
          }
        }
      }
      const normalizedLicences = resolveSellerDrugLicenceNumbers({ ...profile, dispensaryMode });
      const normalizedWholesaleLicences = resolveSellerWholesaleLicenceNumbers(profile);
      const current = await PharmacyTaxProfile.findOne({ locationId, organizationId: access.organizationId });
      if ((current?.revision || 0) !== revision) throw new CommandError(409, "Pharmacy profile changed; reload before saving");
      const { effectiveFrom, itc01ClaimReference, openingStockValuePaise, ...profileFields } = profile;
      const historyList: any[] = [...(current?.registrationHistory?.map(h => (h.toObject ? h.toObject() : h)) || [])];
      if (current && current.registration !== profileFields.registration) {
        historyList.push({
          previousRegistration: current.registration,
          newRegistration: profileFields.registration,
          effectiveFrom: typeof effectiveFrom === "string" && effectiveFrom ? effectiveFrom : new Date().toISOString().slice(0, 10),
          ...(typeof itc01ClaimReference === "string" && itc01ClaimReference.trim() ? { itc01ClaimReference: itc01ClaimReference.trim() } : {}),
          ...(typeof openingStockValuePaise === "number" ? { openingStockValuePaise } : {}),
          recordedBy: new mongoose.Types.ObjectId(req.user!.id),
          recordedAt: new Date(),
        });
      }
      const payload = {
        ...profileFields,
        dispensaryMode,
        ...(profileFields.medicalPractitionerRegNo ? { medicalPractitionerRegNo: String(profileFields.medicalPractitionerRegNo).trim() } : { medicalPractitionerRegNo: undefined }),
        drugLicences: dispensaryMode === "schedule_k_practitioner" ? [] : (profileFields.drugLicences || []),
        drugLicenceNumbers: normalizedLicences,
        wholesaleDrugLicenceNumbers: dispensaryMode === "schedule_k_practitioner" ? [] : normalizedWholesaleLicences,
        gstin: profileFields.registration === "unregistered" ? "" : profileFields.gstin,
        ...(historyList.length ? { registrationHistory: historyList } : {}),
        organizationId: access.organizationId,
        locationId,
        revision: revision + 1,
        confirmedBy: req.user!.id,
        confirmedAt: new Date(),
      };
      const result = current ? await PharmacyTaxProfile.findOneAndUpdate({ _id: current._id, revision }, { $set: payload }, { returnDocument: "after", runValidators: true }) : await PharmacyTaxProfile.create(payload);
      if (!result) throw new CommandError(409, "Pharmacy profile changed; reload before saving");
      await AuditLog.create({ organizationId: access.organizationId, userId: req.user!.id, action: "PHARMACY_TAX_PROFILE_REVIEWED", targetId: result._id,
        targetModel: "PharmacyTaxProfile", category: "ADMIN", details: { revision: revision + 1, locationId } });
      return result;
    });
    const support = branchSupplySupportFlags(saved);
    const issueSupported = Boolean(saved.pricesIncludeTax && !saved.electronicReportingRequired && (support.retailSupported || support.clinicalSupported));
    const wholesaleSupported = validateSellerWholesaleAuthorisation(saved, { enabled: true, wholesaleEnabled: true }).eligible;
    const wholesaleIssueSupported = wholesaleComplianceIssueAllowed(saved, wholesaleSupported);
    const retailIssueSupported = Boolean(saved.pricesIncludeTax && !saved.electronicReportingRequired && support.retailSupported);
    return reply.send(successResponse({ ...saved.toJSON(), issueSupported, retailSupported: support.retailSupported, retailIssueSupported, clinicalSupported: support.clinicalSupported, wholesaleSupported, wholesaleIssueSupported }, issueSupported ? "Reviewed pharmacy issuer profile saved"
      : wholesaleIssueSupported ? "Profile saved; wholesale compliance workflows active, counter issue blocked"
        : "Profile saved; pharmacy document issue is blocked by unsupported requirements"));
  } catch (error) { return respondError(reply, error); }
}
export async function reviewMedicineTax(req: FastifyRequest, reply: FastifyReply) {
  try {
    const { id } = req.params as { id: string };
    if (!mongoose.isValidObjectId(id)) throw new CommandError(400, "Invalid medicine");
    const medicine = await Medicine.findOne({ _id: id, deletedAt: null });
    if (!medicine) throw new CommandError(404, "Medicine not found");
    const access = await checkOperationalRecordAccess(req, medicine);
    if (!access.allowed) return reply.code(access.statusCode).send(errorResponse(access.message));
    const { expectedRevision: revision, hsnCode, unitCode, gstRate, treatment, effectiveFrom, reviewReference: requestedReviewReference } = req.body as any;
    const routine = ["general", "otc"].includes(medicine.scheduleType || "general") && !medicine.requiresScheduleC && (!medicine.specialtyProfile?.mode || medicine.specialtyProfile.mode === "standard");
    const enteredReference = typeof requestedReviewReference === "string" ? requestedReviewReference.trim() : "";
    if (!routine && enteredReference.length < 3) throw new CommandError(409, "A supporting tax review reference is required for this product");
    const reviewReference = enteredReference || "Product tax classification reviewed";
    expectedRevision(revision);
    inclusiveTax(0, gstRate);
    if (!/^\d{4}(\d{2})?(\d{2})?$/.test(hsnCode) || !/^[A-Z]{3}$/.test(unitCode) || !["taxable", "exempt", "nil_rated", "zero_rated", "non_gst"].includes(treatment) ||
        (treatment === "taxable" ? gstRate <= 0 : gstRate !== 0)) {
      throw new CommandError(409, "Review the medicine HSN, tax treatment, rate and supporting reference");
    }
    const todayKey = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
    const targetEffectiveFrom = typeof effectiveFrom === "string" && /^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom) ? effectiveFrom : todayKey;
    const now = new Date();
    const existingClass = (medicine as any).taxClassification;
    const historyMap = new Map<string, any>();
    if (Array.isArray(existingClass?.taxRateHistory)) {
      for (const item of existingClass.taxRateHistory) {
        if (item?.effectiveFrom) {
          historyMap.set(item.effectiveFrom, {
            hsnCode: item.hsnCode,
            unitCode: item.unitCode,
            gstRate: item.gstRate,
            treatment: item.treatment,
            effectiveFrom: item.effectiveFrom,
            reviewReference: item.reviewReference,
            confirmedBy: item.confirmedBy,
            confirmedAt: item.confirmedAt,
          });
        }
      }
    } else if (existingClass?.confirmedAt && existingClass?.hsnCode) {
      const baselineDate = typeof existingClass.effectiveFrom === "string" && /^\d{4}-\d{2}-\d{2}$/.test(existingClass.effectiveFrom)
        ? existingClass.effectiveFrom
        : targetEffectiveFrom > "2017-07-01" ? "2017-07-01" : targetEffectiveFrom;
      historyMap.set(baselineDate, {
        hsnCode: existingClass.hsnCode,
        unitCode: existingClass.unitCode,
        gstRate: existingClass.gstRate,
        treatment: existingClass.treatment,
        effectiveFrom: baselineDate,
        reviewReference: existingClass.reviewReference,
        confirmedBy: existingClass.confirmedBy,
        confirmedAt: existingClass.confirmedAt,
      });
    }
    if (!historyMap.size && targetEffectiveFrom > todayKey) {
      throw new CommandError(409, "Initial GST classification review requires an effectiveFrom date on or before today");
    }
    historyMap.set(targetEffectiveFrom, {
      hsnCode,
      unitCode,
      gstRate,
      treatment,
      effectiveFrom: targetEffectiveFrom,
      reviewReference: reviewReference.trim(),
      confirmedBy: req.user!.id,
      confirmedAt: now,
    });
    const taxRateHistory = Array.from(historyMap.values()).sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
    let activeNow = taxRateHistory[taxRateHistory.length - 1];
    for (const item of taxRateHistory) {
      if (item.effectiveFrom <= todayKey) activeNow = item;
    }
    const saved = await withTransaction(async session => {
      const updated = await Medicine.findOneAndUpdate({ _id: id, locationId: medicine.locationId, deletedAt: null,
        scheduleType: medicine.scheduleType, requiresScheduleC: medicine.requiresScheduleC ?? null, "specialtyProfile.mode": medicine.specialtyProfile?.mode ?? null,
        ...(revision === 0 ? { $or: [{ taxRevision: 0 }, { taxRevision: { $exists: false } }] } : { taxRevision: revision }) },
      { $set: { hsnCode: activeNow.hsnCode, gstRate: activeNow.gstRate, taxClassification: { hsnCode: activeNow.hsnCode, unitCode: activeNow.unitCode, gstRate: activeNow.gstRate, treatment: activeNow.treatment, effectiveFrom: activeNow.effectiveFrom, taxRateHistory, reviewReference: activeNow.reviewReference,
        confirmedBy: activeNow.confirmedBy || req.user!.id, confirmedAt: activeNow.confirmedAt || now } }, $inc: { taxRevision: 1 } }, { returnDocument: "after", runValidators: true });
      if (!updated) throw new CommandError(409, "Medicine tax classification changed; reload before saving");
      await pinPharmacyContinuityLocation(String(medicine.locationId), session);
      await AuditLog.create({ organizationId: access.organizationId, userId: req.user!.id, action: "PHARMACY_MEDICINE_TAX_REVIEWED", targetId: medicine._id,
        targetModel: "Medicine", category: "ADMIN", details: { revision: revision + 1, effectiveFrom: targetEffectiveFrom } });
      return updated;
    });
    const gstRateAdvisory = evaluateHsnGstAdvisory(hsnCode, gstRate, treatment, targetEffectiveFrom);
    return reply.send(successResponse({ id: saved.id, taxRevision: saved.taxRevision, taxClassification: saved.taxClassification,
      hsnCode: saved.hsnCode, gstRate: saved.gstRate, ...(gstRateAdvisory ? { gstRateAdvisory } : {}) }, gstRateAdvisory ? `Reviewed medicine tax classification saved (${gstRateAdvisory})` : "Reviewed medicine tax classification saved"));
  } catch (error) { return respondError(reply, error); }
}
