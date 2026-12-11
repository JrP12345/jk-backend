import type { FastifyRequest, FastifyReply } from "fastify";
import mongoose from "mongoose";
import { PharmacyProfessionalReview } from "../models/PharmacyProfessionalReview.ts";
import { Medicine } from "../models/Medicine.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { User } from "../models/User.ts";
import { Doctor } from "../models/Doctor.ts";
import { DoctorAssignment } from "../models/DoctorAssignment.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { checkLocationAccess, checkOperationalRecordAccess } from "../utilities/tenant.ts";
import { withTransaction } from "../utilities/transaction.ts";
import { errorResponse, successResponse } from "../utilities/helpers.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { genuineDetail } from "../utilities/pharmacyEvidence.ts";
import { PharmacyInventoryError, requireStockTransaction } from "../utilities/pharmacyInventory.ts";
import { pinPharmacyContinuityLocation } from "../utilities/pharmacyCapability.ts";

function revisionFilter(revision: number) {
  if (!Number.isSafeInteger(revision) || revision < 0 || revision >= Number.MAX_SAFE_INTEGER) throw new CommandError(400, "Invalid expectedRevision");
  return revision;
}
function failure(reply: FastifyReply, error: unknown) {
  return reply.code(error instanceof CommandError || error instanceof PharmacyInventoryError ? error.statusCode : 500).send(errorResponse(error instanceof CommandError || error instanceof PharmacyInventoryError ? error.message : "Unable to record dispensing review"));
}
export async function getPharmacyLocationMembers(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  const { locationId } = req.params as { locationId: string };
  if (!mongoose.isValidObjectId(locationId)) return reply.code(400).send(errorResponse("Invalid location"));
  const access = await checkLocationAccess(req, locationId);
  if (!access.allowed) return reply.code(access.statusCode).send(errorResponse(access.message));
  if (!access.organizationId) return reply.code(404).send(errorResponse("Organization not found"));

  const [orgMembers, assignments] = await Promise.all([
    OrgMember.find({
      organizationId: access.organizationId,
      role: { $nin: ["patient", "family_member", "guest", "root"] },
      status: { $ne: "inactive" },
    })
      .populate("userId", "name role isActive")
      .lean(),
    DoctorAssignment.find({ organizationId: access.organizationId, locationId, isActive: true }).select("doctorId").lean(),
  ]);

  const userMap = new Map<string, { id: string; name: string; role: string; isActive: boolean; source: "org_member" | "doctor" }>();
  for (const m of orgMembers) {
    const u = m.userId as { _id?: unknown; name?: string; role?: string; isActive?: boolean } | null;
    if (!u?._id || u.isActive === false) continue;
    const mode = m.locationAccess?.mode;
    const ids = (m.locationAccess?.locationIds || []).map(String);
    const hasBranchAccess = mode === "all" || (!m.locationAccess && m.role === "admin") || ids.includes(locationId);
    if (!hasBranchAccess) continue;
    const id = String(u._id);
    if (!userMap.has(id)) {
      userMap.set(id, { id, name: u.name || "Staff", role: m.role || u.role || "staff", isActive: true, source: "org_member" });
    }
  }

  const assignedDoctorIds = [...new Set(assignments.map(a => String(a.doctorId)))];
  if (assignedDoctorIds.length) {
    const doctors = await Doctor.find({ organizationId: access.organizationId, userId: { $in: assignedDoctorIds }, isActive: true })
      .populate("userId", "name isActive")
      .lean();
    for (const d of doctors) {
      const u = d.userId as { _id?: unknown; name?: string; isActive?: boolean } | null;
      if (!u?._id || u.isActive === false) continue;
      const id = String(u._id);
      if (!userMap.has(id)) {
        userMap.set(id, { id, name: u.name || "Doctor", role: "doctor", isActive: true, source: "doctor" });
      }
    }
  }

  return reply.send(successResponse({ members: Array.from(userMap.values()) }));
}
export async function getPharmacyProfessionalReview(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  const { locationId, userId, profession } = req.params as { locationId: string; userId: string; profession: "pharmacist" | "prescriber" };
  if (!mongoose.isValidObjectId(locationId) || !mongoose.isValidObjectId(userId) || !["pharmacist", "prescriber"].includes(profession)) return reply.code(400).send(errorResponse("Invalid professional review subject"));
  const access = await checkLocationAccess(req, locationId);
  if (!access.allowed) return reply.code(access.statusCode).send(errorResponse(access.message));
  return reply.send(successResponse(await PharmacyProfessionalReview.findOne({ organizationId: access.organizationId, locationId, userId, profession }).lean()));
}
export async function savePharmacyProfessionalReview(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const { locationId, userId, profession } = req.params as { locationId: string; userId: string; profession: "pharmacist" | "prescriber" };
    if (!mongoose.isValidObjectId(locationId) || !mongoose.isValidObjectId(userId) || !["pharmacist", "prescriber"].includes(profession)) throw new CommandError(400, "Invalid professional review subject");
    const access = await checkLocationAccess(req, locationId);
    if (!access.allowed) return reply.code(access.statusCode).send(errorResponse(access.message));
    const { expectedRevision, ...declaration } = req.body as any;
    const revision = revisionFilter(expectedRevision);
    if (![declaration.registrationNumber, declaration.council, declaration.address, declaration.reviewReference].every(genuineDetail)) throw new CommandError(409, "Complete genuine professional evidence details");
    if (declaration.active && new Date(declaration.validUntil).getTime() <= Date.now()) throw new CommandError(409, "Active professional review must have a future review deadline");
    const saved = await withTransaction(async session => {
      requireStockTransaction(session);
      const member = await OrgMember.findOneAndUpdate({ userId, organizationId: access.organizationId, role: { $nin: ["patient", "family_member", "guest"] } }, { $inc: { __v: 1 } });
      const user = await User.findOne({ _id: userId, isActive: true });
      if (!member || !user) throw new CommandError(404, "Active staff member not found");
      if (profession === "prescriber" && !await Doctor.exists({ userId, organizationId: access.organizationId, isActive: true, registrationNumber: declaration.registrationNumber })) throw new CommandError(409, "Prescriber registration must match the active doctor profile");
      const scope = { organizationId: access.organizationId, locationId, userId, profession };
      const current = await PharmacyProfessionalReview.findOne(scope);
      if ((current?.revision || 0) !== revision) throw new CommandError(409, "Professional review changed; reload before saving");
      const payload = { ...declaration, ...scope, revision: revision + 1, confirmedBy: req.user!.id, confirmedAt: new Date() };
      const result = current ? await PharmacyProfessionalReview.findOneAndUpdate({ _id: current._id, revision }, { $set: payload }, { returnDocument: "after", runValidators: true }) : await PharmacyProfessionalReview.create(payload);
      if (!result) throw new CommandError(409, "Professional review changed; reload before saving");
      await AuditLog.create({ organizationId: access.organizationId, userId: req.user!.id, action: "PHARMACY_PROFESSIONAL_REVIEWED", targetId: result._id, targetModel: "PharmacyProfessionalReview", category: "ADMIN", details: { revision: revision + 1, locationId, profession } });
      return result;
    });
    return reply.send(successResponse(saved));
  } catch (error) { return failure(reply, error); }
}
export async function reviewMedicineDispensing(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const { id } = req.params as { id: string };
    if (!mongoose.isValidObjectId(id)) throw new CommandError(400, "Invalid medicine");
    const medicine = await Medicine.findOne({ _id: id, deletedAt: null });
    if (!medicine) throw new CommandError(404, "Medicine not found");
    const access = await checkOperationalRecordAccess(req, medicine);
    if (!access.allowed) return reply.code(access.statusCode).send(errorResponse(access.message));
    const { expectedRevision, scheduleType, requiresScheduleC, reviewReference: requestedReviewReference } = req.body as any;
    const revision = revisionFilter(expectedRevision);
    const nextScheduleC = typeof requiresScheduleC === "boolean" ? requiresScheduleC : Boolean(medicine.requiresScheduleC);
    const routine = ["general", "otc"].includes(medicine.scheduleType || "general") && ["general", "otc"].includes(scheduleType) && !medicine.requiresScheduleC && !nextScheduleC && (!medicine.specialtyProfile?.mode || medicine.specialtyProfile.mode === "standard");
    const enteredReference = typeof requestedReviewReference === "string" ? requestedReviewReference.trim() : "";
    if (!routine && (enteredReference.length < 3 || !genuineDetail(enteredReference))) throw new CommandError(409, "A genuine classification review reference is required");
    const reviewReference = enteredReference || "Product classification reviewed";
    if (medicine.retailNonLot && (scheduleType !== "general" || nextScheduleC)) {
      throw new CommandError(409, "General merchandise without lot details cannot use restricted or regulated drug schedules");
    }
    const saved = await withTransaction(async session => {
      const updated = await Medicine.findOneAndUpdate({ _id: id, locationId: medicine.locationId, deletedAt: null,
        scheduleType: medicine.scheduleType, requiresScheduleC: medicine.requiresScheduleC ?? null, "specialtyProfile.mode": medicine.specialtyProfile?.mode ?? null,
        ...(revision ? { dispensingRevision: revision } : { $or: [{ dispensingRevision: 0 }, { dispensingRevision: { $exists: false } }] }) },
      { $set: { scheduleType, requiresScheduleC: nextScheduleC, dispensingReview: { scheduleType, requiresScheduleC: nextScheduleC, reviewReference, confirmedBy: req.user!.id, confirmedAt: new Date() } }, $inc: { dispensingRevision: 1 } }, { returnDocument: "after", runValidators: true });
      if (!updated) throw new CommandError(409, "Dispensing classification changed; reload before saving");
      await pinPharmacyContinuityLocation(String(medicine.locationId), session);
      await AuditLog.create({ organizationId: access.organizationId, userId: req.user!.id, action: "PHARMACY_DISPENSING_CLASSIFICATION_REVIEWED", targetId: medicine._id, targetModel: "Medicine", category: "ADMIN", details: { revision: revision + 1, scheduleType, requiresScheduleC: nextScheduleC } });
      return updated;
    });
    return reply.send(successResponse({ id: saved.id, dispensingRevision: saved.dispensingRevision, scheduleType: saved.scheduleType, requiresScheduleC: Boolean(saved.requiresScheduleC), dispensingReview: saved.dispensingReview }));
  } catch (error) { return failure(reply, error); }
}
