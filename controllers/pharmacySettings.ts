import type { FastifyRequest, FastifyReply } from "fastify";
import type { QueryFilter } from "mongoose";
import { Location } from "../models/Location.ts";
import { offlineOwnerFilter } from "../utilities/pharmacyOfflineOwnership.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { pharmacyCapabilities, pharmacyRequestAllows } from "../services/PharmacyCapabilityService.ts";
import { loadPharmacyIssuer } from "../services/PharmacyDocumentService.ts";
import { validateSellerWholesaleAuthorisation } from "../utilities/pharmacyWholesaleEligibility.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { PharmacyProfessionalReview } from "../models/PharmacyProfessionalReview.ts";
import { Organization } from "../models/Organization.ts";
import { isControlledWorkflowEnvEnabled } from "../utilities/pharmacyControlledPolicy.ts";
import { evaluateSellerLicences } from "../utilities/pharmacyLicences.ts";
import { getLocationTimezone, locationDateKey } from "../utilities/locationTime.ts";
import { genuineDetail } from "../utilities/pharmacyEvidence.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { withTransaction } from "../utilities/transaction.ts";
import { successResponse, errorResponse } from "../utilities/helpers.ts";
import { PHARMACY_ROLE_PRESETS } from "../utilities/pharmacyPermissions.ts";
import { seedPharmacyPresetRoles } from "../services/OrganizationRoleDefaults.ts";
import { PharmacyDispense } from "../models/PharmacyDispense.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { createWithSession } from "../utilities/transaction.ts";

function failure(reply: FastifyReply, error: unknown) {
  return reply.code(error instanceof CommandError ? error.statusCode : 500).send(errorResponse(error instanceof CommandError ? error.message : "Unable to read or save pharmacy capability"));
}
export async function getPharmacyCapabilities(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try { return reply.send(successResponse(await pharmacyCapabilities(req, (req.params as { locationId: string }).locationId))); }
  catch (error) { return failure(reply, error); }
}
export async function getPharmacySettings(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const capabilities = await pharmacyCapabilities(req, (req.params as { locationId: string }).locationId);
    if (!await pharmacyRequestAllows(req, "manageSettings")) throw new CommandError(403, "Pharmacy settings permission is required");
    const location = await Location.findById(capabilities.locationId).select("pharmacyCapability").lean();
    return reply.send(successResponse({ ...capabilities, review: location?.pharmacyCapability || null }));
  } catch (error) { return failure(reply, error); }
}
export async function savePharmacySettings(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const { locationId } = req.params as { locationId: string };
    const {
      enabled,
      retailEnabled: requestedRetail,
      wholesaleEnabled: requestedWholesale,
      scheduleXEnabled: requestedScheduleX,
      ndpsEnabled: requestedNdps,
      stockOnly,
      expectedRevision,
      reviewReference: requestedReviewReference,
      inventoryMode: requestedMode,
      generalMerchandiseWithoutBatch: requestedWithoutBatch,
    } = req.body as {
      enabled: boolean;
      retailEnabled?: boolean;
      wholesaleEnabled?: boolean;
      scheduleXEnabled?: boolean;
      ndpsEnabled?: boolean;
      stockOnly?: boolean;
      expectedRevision: number;
      reviewReference?: string;
      inventoryMode?: "tracked" | "billing_only";
      generalMerchandiseWithoutBatch?: boolean;
    };
    const enteredReviewReference = requestedReviewReference?.trim() || "";
    const reviewReference = enteredReviewReference || "Branch pharmacy settings updated";
    await withTransaction(async session => {
      if (!session?.inTransaction()) throw new CommandError(409, "Pharmacy capability changes require a transaction-capable database");
      const current = await pharmacyCapabilities(req, locationId);
      if (!await pharmacyRequestAllows(req, "manageSettings")) throw new CommandError(403, "Pharmacy settings permission is required");
      if (current.revision !== expectedRevision) throw new CommandError(409, "Pharmacy settings changed; reload before saving");
      const inventoryMode = requestedMode || current.inventoryMode;
      const generalMerchandiseWithoutBatch = requestedWithoutBatch ?? (inventoryMode === "billing_only" && current.generalMerchandiseWithoutBatch);
      if (generalMerchandiseWithoutBatch && inventoryMode !== "billing_only") throw new CommandError(409, "Simple catalogue and billing requires billing-only inventory mode");
      const retailEnabled = stockOnly ? false : requestedRetail ?? current.retailEnabled;
      const wholesaleEnabled = stockOnly ? false : requestedWholesale ?? current.wholesaleEnabled;
      const disableControlled = !enabled || Boolean(stockOnly) || inventoryMode !== "tracked";
      const scheduleXEnabled = disableControlled ? false : (requestedScheduleX ?? current.scheduleXEnabled);
      const ndpsEnabled = disableControlled ? false : (requestedNdps ?? current.ndpsEnabled);
      if (wholesaleEnabled && !enabled) throw new CommandError(409, "Enable pharmacy at this location before enabling outbound wholesale");
      if (enabled && !retailEnabled && !wholesaleEnabled) {
        const existingWarehouse = !current.retailEnabled && !current.wholesaleEnabled;
        if (inventoryMode !== "tracked" || !(stockOnly ?? existingWarehouse)) {
          throw new CommandError(409, "Choose a sales channel or configure a stock-only warehouse with tracked inventory");
        }
      }
      if (inventoryMode === "tracked" && current.inventoryMode === "billing_only" && await PharmacyDispense.exists({ locationId, organizationId: current.organizationId, inventoryMode: "billing_only" }).session(session)) throw new CommandError(409, "Billing-only sales exist. Reconcile physical stock before enabling stock tracking; automatic switching is unavailable.");
      if (inventoryMode === "tracked" && current.inventoryMode === "billing_only" && await Medicine.exists({ locationId, deletedAt: null, retailNonLot: true }).session(session)) throw new CommandError(409, "General merchandise products without batches exist. Archive them before enabling stock tracking.");
      const todayKey = locationDateKey(new Date(), await getLocationTimezone(locationId));
      const profile = enabled ? await PharmacyTaxProfile.findOne({ locationId, organizationId: current.organizationId }).session(session).lean() : null;
      if (enabled) await loadPharmacyIssuer(current.organizationId!, locationId);
      if (wholesaleEnabled) {
        const sellerCheck = validateSellerWholesaleAuthorisation(profile, { enabled, wholesaleEnabled }, todayKey, { locationId });
        if (!sellerCheck.eligible) throw new CommandError(409, sellerCheck.reasons[0]);
      }
      let controlledQualification: { reviewReference: string; verifiedAt: Date; verifiedBy: string } | undefined;
      if (scheduleXEnabled || ndpsEnabled) {
        if (!isControlledWorkflowEnvEnabled()) {
          throw new CommandError(409, "Schedule X and NDPS controlled medicine workflows are disabled pending statutory qualification");
        }
        if (inventoryMode !== "tracked") {
          throw new CommandError(409, "Controlled medicine workflows require tracked inventory mode");
        }
        if (enteredReviewReference.length < 3 || !genuineDetail(enteredReviewReference)) {
          throw new CommandError(409, "Controlled medicine activation requires a genuine statutory qualification reference");
        }
        const [hasPharmacist, org] = await Promise.all([
          PharmacyProfessionalReview.exists({
            organizationId: current.organizationId,
            locationId,
            profession: "pharmacist",
            active: true,
            validUntil: { $gt: new Date() },
          }).session(session),
          Organization.findById(current.organizationId).select("workspaceProfile").lean(),
        ]);
        if (!hasPharmacist) {
          throw new CommandError(409, "An active verified registered pharmacist review is required before activating controlled medicines");
        }
        const channelsToCheck: Array<"retail" | "wholesale" | "clinical"> = [
          ...(retailEnabled ? (["retail"] as const) : []),
          ...(wholesaleEnabled ? (["wholesale"] as const) : []),
        ];
        if (channelsToCheck.length === 0) channelsToCheck.push("clinical");
        if (scheduleXEnabled) {
          for (const checkChannel of channelsToCheck) {
            const check = evaluateSellerLicences(profile, todayKey, { channel: checkChannel, scheduleType: "schedule_x", workspaceProfile: org?.workspaceProfile, locationId, stateCode: profile?.stateCode });
            if (!check.eligible) throw new CommandError(409, check.reasons[0]);
          }
        }
        if (ndpsEnabled) {
          for (const checkChannel of channelsToCheck) {
            const check = evaluateSellerLicences(profile, todayKey, { channel: checkChannel, scheduleType: "narcotic", workspaceProfile: org?.workspaceProfile, locationId, stateCode: profile?.stateCode });
            if (!check.eligible) throw new CommandError(409, check.reasons[0]);
          }
        }
        const existingLoc = await Location.findById(locationId).select("pharmacyCapability.controlledQualification").session(session).lean();
        const existingQual = existingLoc?.pharmacyCapability?.controlledQualification;
        const keepExistingTimestamp = existingQual?.reviewReference === reviewReference.trim()
          && current.scheduleXEnabled === scheduleXEnabled
          && current.ndpsEnabled === ndpsEnabled;
        controlledQualification = {
          reviewReference: reviewReference.trim(),
          verifiedAt: keepExistingTimestamp && existingQual?.verifiedAt ? existingQual.verifiedAt : new Date(),
          verifiedBy: keepExistingTimestamp && existingQual?.verifiedBy ? String(existingQual.verifiedBy) : req.user!.id,
        };
      }
      const saved = await Location.findOneAndUpdate({ _id: locationId, ...offlineOwnerFilter(locationId), organizationId: current.organizationId, isActive: true,
        ...(expectedRevision === 0 ? { $or: [{ "pharmacyCapability.revision": 0 }, { pharmacyCapability: { $exists: false } }] } : { "pharmacyCapability.revision": expectedRevision }) },
      { $set: { pharmacyCapability: { enabled, retailEnabled, wholesaleEnabled, scheduleXEnabled, ndpsEnabled, ...(controlledQualification ? { controlledQualification } : {}), inventoryMode, generalMerchandiseWithoutBatch, revision: expectedRevision + 1, reviewReference: reviewReference.trim(), confirmedBy: req.user!.id, confirmedAt: new Date() } } }, { session, returnDocument: "after", runValidators: true });
      if (!saved) throw new CommandError(409, "Pharmacy settings changed; reload before saving");
      if (enabled) {
        await seedPharmacyPresetRoles(current.organizationId!, session);
      }
      let convertedProducts = 0;
      if (generalMerchandiseWithoutBatch) {
        const eligible: QueryFilter<InstanceType<typeof Medicine>> = { locationId: saved._id, deletedAt: null, scheduleType: "general", requiresScheduleC: { $in: [false, null] }, globalProductId: null, stockQuantity: 0, billingSupply: null, batchNumber: null, expiryDate: null, retailNonLot: { $exists: false }, $or: [{ "specialtyProfile.mode": "standard" }, { "specialtyProfile.mode": { $exists: false } }] };
        // Zero remaining stock does not erase lot history. Keep those products in
        // their existing workflow, including depleted/expired/zero-quantity lots.
        while (true) {
          const candidates = await Medicine.aggregate<{ _id: typeof saved._id }>([
            { $match: eligible },
            { $lookup: { from: MedicineBatch.collection.name, let: { medicineId: "$_id", branchId: "$locationId" }, pipeline: [{ $match: { $expr: { $and: [{ $eq: ["$medicineId", "$$medicineId"] }, { $eq: ["$locationId", "$$branchId"] }] } } }, { $limit: 1 }, { $project: { _id: 1 } }], as: "existingLots" } },
            { $match: { "existingLots.0": { $exists: false } } },
            { $sort: { _id: 1 } }, { $limit: 200 }, { $project: { _id: 1 } },
          ]).session(session);
          if (!candidates.length) break;
          const converted = await Medicine.updateMany({ ...eligible, _id: { $in: candidates.map(row => row._id) } }, { $set: { retailNonLot: true }, $inc: { stockRevision: 1 } }, { session, runValidators: true });
          if (converted.modifiedCount !== candidates.length) throw new CommandError(409, "Product setup changed; reload before enabling simple billing");
          convertedProducts += converted.modifiedCount;
        }
      }
      await createWithSession(AuditLog, { organizationId: current.organizationId, userId: req.user!.id, action: "PHARMACY_SIMPLE_BILLING_CONFIGURED", targetId: saved._id, targetModel: "Location", category: "ADMIN", details: { locationId, generalMerchandiseWithoutBatch, convertedProducts } }, session);
      await createWithSession(AuditLog, { organizationId: current.organizationId, userId: req.user!.id, action: "PHARMACY_CAPABILITY_REVIEWED", targetId: saved._id, targetModel: "Location", category: "ADMIN", details: { locationId, revision: expectedRevision + 1, enabled, retailEnabled, wholesaleEnabled, scheduleXEnabled, ndpsEnabled, inventoryMode, previousInventoryMode: current.inventoryMode } }, session);
    });
    return reply.send(successResponse(await pharmacyCapabilities(req, locationId)));
  } catch (error) { return failure(reply, error); }
}
export async function getPharmacyRolePresets(_req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  return reply.send(successResponse(PHARMACY_ROLE_PRESETS));
}
