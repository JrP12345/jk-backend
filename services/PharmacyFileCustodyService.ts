import crypto from "node:crypto";
import { Types, type ClientSession } from "mongoose";
import type { FastifyRequest } from "fastify";
import { DeleteObjectCommand } from "@aws-sdk/client-s3";
import { PharmacyFileCustody } from "../models/PharmacyFileCustody.ts";
import { PharmacyPrescriptionAttachment } from "../models/PharmacyPrescriptionAttachment.ts";
import { PharmacyExternalPrescription } from "../models/PharmacyExternalPrescription.ts";
import { externalEvidence } from "./PharmacyExternalPrescriptionService.ts";
import { Prescription } from "../models/Prescription.ts";
import { Medicine } from "../models/Medicine.ts";
import { ScheduleH1Register } from "../models/ScheduleH1Register.ts";
import { PharmacyScheduleXRecord } from "../models/PharmacyScheduleXRecord.ts";
import { PharmacyNdpsRecord } from "../models/PharmacyNdpsRecord.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { CommandError, commandHash } from "./CommandReceiptService.ts";
import { identifier, object } from "../schemas/pharmacyPurchases.ts";
import { encryptField, decryptField } from "../utilities/cryptoEnvelope.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { requireStockTransaction } from "../utilities/pharmacyInventory.ts";
import { s3Client } from "../utilities/r2.ts";

type Owner = Awaited<ReturnType<typeof purchaseScope>>;
type Custody = InstanceType<typeof PharmacyFileCustody>;
const secrets = "+policyCiphertext +reviewCiphertext +holdCiphertext +purgeKey +purgeHash +purgeActorId +purgeInputCiphertext";
export const fileStorageAvailable = () => ["CLOUDFLARE_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET_NAME"].every(key => Boolean(process.env[key]?.trim()));
const filter = (owner: Owner, fileId: string) => ({ organizationId: owner.organizationId, locationId: owner.locationId, fileId });

export function addUtcYears(anchor: Date, years: number): Date {
  const next = new Date(anchor.getTime());
  next.setUTCFullYear(next.getUTCFullYear() + years);
  return next;
}

function minimumYearsForSchedule(scheduleType?: string | null): number {
  if (scheduleType === "schedule_h1") return 3;
  if (scheduleType === "schedule_x" || scheduleType === "narcotic") return 2;
  return 0;
}

export async function computeMinimumStatutoryRetention(
  owner: { organizationId: string; locationId: string },
  file: { _id?: unknown; sourceKind: string; prescriptionId: unknown; attachedAt?: Date | null; createdAt?: Date | null },
  session: ClientSession | null = null,
): Promise<{ minimumYears: number; minimumRetainUntil: Date | null }> {
  let medHasH1 = false;
  let medHasControlled = false;
  const rxId = file.prescriptionId as Types.ObjectId;
  if (file.sourceKind === "outside") {
    const ext = await PharmacyExternalPrescription.findOne({
      _id: rxId,
      organizationId: owner.organizationId,
      locationId: owner.locationId,
    }).select("+evidenceCiphertext").session(session).lean();
    let medIds: string[] = [];
    if (ext?.evidenceCiphertext) {
      try {
        medIds = (externalEvidence(ext).lines || []).map(line => line.medicineId).filter(Boolean);
      } catch {
        medIds = [];
      }
    }
    if (medIds.length) {
      const meds = await Medicine.find({ _id: { $in: medIds }, locationId: owner.locationId })
        .select("scheduleType")
        .session(session)
        .lean();
      for (const m of meds) {
        const yrs = minimumYearsForSchedule(m.scheduleType);
        if (yrs === 3) medHasH1 = true;
        if (yrs === 2) medHasControlled = true;
      }
    }
  } else if (file.sourceKind === "clinic") {
    const rx = await Prescription.findOne({ _id: rxId, organizationId: owner.organizationId, locationId: owner.locationId })
      .select("medicineId")
      .session(session)
      .lean();
    if (rx?.medicineId) {
      const med = await Medicine.findOne({ _id: rx.medicineId, locationId: owner.locationId })
        .select("scheduleType")
        .session(session)
        .lean();
      const yrs = minimumYearsForSchedule(med?.scheduleType);
      if (yrs === 3) medHasH1 = true;
      if (yrs === 2) medHasControlled = true;
    }
  }

  const rxFieldFilter = file.sourceKind === "outside" ? { externalPrescriptionId: rxId } : { prescriptionId: rxId };
  const controlledFilter = file.sourceKind === "outside" && file._id
    ? { $or: [rxFieldFilter, { retainedRxAttachmentIds: file._id }] }
    : rxFieldFilter;

  const [h1Latest, sxLatest, ndpsLatest] = await Promise.all([
    ScheduleH1Register.findOne({
      organizationId: owner.organizationId,
      locationId: owner.locationId,
      ...rxFieldFilter,
      scheduleType: "schedule_h1",
    }).sort({ dispensedAt: -1 }).select("dispensedAt").session(session).lean(),
    PharmacyScheduleXRecord.findOne({
      organizationId: owner.organizationId,
      locationId: owner.locationId,
      ...controlledFilter,
    }).sort({ dispensedAt: -1 }).select("dispensedAt").session(session).lean(),
    PharmacyNdpsRecord.findOne({
      organizationId: owner.organizationId,
      locationId: owner.locationId,
      ...controlledFilter,
    }).sort({ dispensedAt: -1 }).select("dispensedAt").session(session).lean(),
  ]);

  const baseAnchor = new Date(file.attachedAt || file.createdAt || new Date());
  const candidates: Array<{ years: number; floor: Date }> = [];
  if (medHasH1 || h1Latest) {
    const h1Anchor = h1Latest?.dispensedAt && new Date(h1Latest.dispensedAt).getTime() > baseAnchor.getTime()
      ? new Date(h1Latest.dispensedAt)
      : baseAnchor;
    candidates.push({ years: 3, floor: addUtcYears(h1Anchor, 3) });
  }
  if (medHasControlled || sxLatest || ndpsLatest) {
    const maxControlledMs = Math.max(
      baseAnchor.getTime(),
      sxLatest?.dispensedAt ? new Date(sxLatest.dispensedAt).getTime() : 0,
      ndpsLatest?.dispensedAt ? new Date(ndpsLatest.dispensedAt).getTime() : 0,
    );
    candidates.push({ years: 2, floor: addUtcYears(new Date(maxControlledMs), 2) });
  }

  if (candidates.length === 0) return { minimumYears: 0, minimumRetainUntil: null };
  candidates.sort((a, b) => b.floor.getTime() - a.floor.getTime());
  return {
    minimumYears: Math.max(...candidates.map(c => c.years)),
    minimumRetainUntil: candidates[0].floor,
  };
}

export async function enforceStatutoryRetentionFloor(
  owner: { organizationId: string; locationId: string },
  attachmentIds: string[],
  minimumYears: number,
  dispensedAt: Date,
  session: ClientSession,
) {
  if (minimumYears <= 0 || attachmentIds.length === 0) return;
  const floorDate = addUtcYears(dispensedAt, minimumYears);
  for (const fileId of attachmentIds) {
    const row = await PharmacyFileCustody.findOne({
      organizationId: owner.organizationId,
      locationId: owner.locationId,
      fileId,
    }).session(session);
    if (!row || row.state !== "retained") continue;
    if (row.retainUntil && row.retainUntil.getTime() < floorDate.getTime()) {
      row.retainUntil = floorDate;
      row.revision++;
      await row.save({ session });
    }
  }
}

export function custodyView(row: Custody) { return { revision: row.revision, state: row.state, retainUntil: row.retainUntil?.toISOString() || null, legalHold: row.legalHold, pendingUploads: row.uploadLeases.length, purgedAt: row.purgedAt?.toISOString() || null }; }
export async function fileCustody(owner: Owner, fileId: string, session: ClientSession | null = null) {
  const row = await PharmacyFileCustody.findOne(filter(owner, fileId)).select(secrets).maxTimeMS(3000).session(session);
  if (!row) throw new CommandError(503, "Retained file custody is unavailable; access and deletion need review"); return row;
}
export async function requireRetainedFile(owner: Owner, fileId: string, session: ClientSession | null = null) {
  const row = await fileCustody(owner, fileId, session); if (row.state !== "retained") throw new CommandError(409, "File removal is pending or completed; the retained audit record remains available"); return row;
}
export async function startFileUpload(owner: Owner, fileId: string, session: ClientSession, create: boolean) {
  const row = create ? await createWithSession<Custody>(PharmacyFileCustody, { ...filter(owner, fileId), revision: 0, state: "retained", retainUntil: null, legalHold: false, uploadLeases: [] }, session) : await requireRetainedFile(owner, fileId, session);
  if (row.uploadLeases.length >= 20) throw new CommandError(409, "Unresolved storage uploads require operator review before another retry");
  const token = crypto.randomUUID(); row.uploadLeases.push({ token, startedAt: new Date() }); row.revision++; await row.save({ session }); return token;
}
export async function finishFileUpload(owner: Owner, fileId: string, token: string, session: ClientSession) {
  const row = await requireRetainedFile(owner, fileId, session), lease = row.uploadLeases.findIndex(value => value.token === token);
  if (lease < 0) throw new CommandError(409, "Original storage upload needs review"); row.uploadLeases.splice(lease, 1); row.revision++; await row.save({ session });
}
const note = (value: unknown, label: string) => { if (typeof value !== "string" || value.trim().length < 3 || value.length > 1000 || /[\p{Cc}\p{Cf}]/u.test(value)) throw new CommandError(400, `Record the actual ${label}`); return value.trim(); };
async function target(req: FastifyRequest, locationId: unknown) {
  const owner = await purchaseScope(req, locationId), fileId = identifier((req.params as { fileId: string }).fileId);
  const file = await PharmacyPrescriptionAttachment.findOne({ _id: fileId, organizationId: owner.organizationId, locationId: owner.locationId }).select("+objectKeyCiphertext").maxTimeMS(3000);
  if (!file) throw new CommandError(404, "Retained file not found at this branch"); return { owner, fileId, file };
}
const details = (row: Custody) => ({ ...custodyView(row), policyReference: decryptField(row.policyCiphertext || ""), reviewReference: decryptField(row.reviewCiphertext || ""), holdReason: decryptField(row.holdCiphertext || "") });
const audit = (owner: Owner, fileId: string, action: string, data: object, session: ClientSession) => createWithSession(AuditLog, { userId: owner.actorId, organizationId: owner.organizationId, category: "CLINICAL_WRITE", action, targetModel: "PharmacyPrescriptionAttachment", targetId: fileId, details: { locationId: owner.locationId, ...data } }, session);
export async function readFileCustody(req: FastifyRequest) {
  const query = object(req.query, ["locationId"]), { owner, fileId, file } = await target(req, query.locationId), row = await fileCustody(owner, fileId);
  const statutory = await computeMinimumStatutoryRetention(owner, file);
  await AuditLog.create({ userId: owner.actorId, organizationId: owner.organizationId, action: "PHARMACY_RX_FILE_CUSTODY_READ", targetModel: "PharmacyPrescriptionAttachment", targetId: fileId, category: "CLINICAL_READ", details: { locationId: owner.locationId, revision: row.revision } });
  return {
    fileId,
    locationId: owner.locationId,
    ...details(row),
    statutoryMinimumYears: statutory.minimumYears,
    statutoryMinimumRetainUntil: statutory.minimumRetainUntil?.toISOString() || null,
    removal: row.state !== "retained" && String(row.purgeActorId) === owner.actorId ? { key: row.purgeKey, input: JSON.parse(decryptField(row.purgeInputCiphertext!)) } : null,
  };
}
export async function updateFileCustody(req: FastifyRequest) {
  const input = object(req.body, ["locationId", "expectedRevision", "retainUntil", "legalHold", "policyReference", "reviewReference", "holdReason", "confirmed"]), { owner, fileId, file } = await target(req, input.locationId);
  const policy = note(input.policyReference, "approved retention policy/reference"), review = note(input.reviewReference, "records review reference"), hold = input.legalHold === true ? note(input.holdReason, "legal hold reason") : "";
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0 || typeof input.legalHold !== "boolean" || input.confirmed !== true || input.retainUntil !== null && (typeof input.retainUntil !== "string" || !Number.isFinite(Date.parse(input.retainUntil)) || new Date(input.retainUntil).toISOString() !== input.retainUntil)) throw new CommandError(400, "Confirm a reviewed policy, explicit hold status and an exact retention timestamp, or retain indefinitely");
  return withTransaction(async session => {
    requireStockTransaction(session); const row = await requireRetainedFile(owner, fileId, session);
    if (row.revision !== input.expectedRevision) throw new CommandError(409, "File custody changed; reload the current record before reviewing it");
    const statutory = await computeMinimumStatutoryRetention(owner, file, session);
    const requestedUntil = input.retainUntil === null ? null : new Date(input.retainUntil);
    if (requestedUntil !== null && statutory.minimumRetainUntil && requestedUntil.getTime() < statutory.minimumRetainUntil.getTime()) {
      throw new CommandError(
        409,
        `Statutory prescription retention requires keeping this file until at least ${statutory.minimumRetainUntil.toISOString().slice(0, 10)} (${statutory.minimumYears} years)`,
      );
    }
    row.retainUntil = requestedUntil; row.legalHold = input.legalHold; row.policyCiphertext = encryptField(policy); row.reviewCiphertext = encryptField(review); row.holdCiphertext = hold ? encryptField(hold) : undefined; row.revision++; await row.save({ session });
    await audit(owner, fileId, "PHARMACY_RX_FILE_CUSTODY_REVIEWED", { revision: row.revision, legalHold: row.legalHold, retainUntil: row.retainUntil, policyReferenceCiphertext: encryptField(policy), reviewReferenceCiphertext: encryptField(review), holdReasonCiphertext: hold ? encryptField(hold) : null }, session);
    return {
      fileId,
      locationId: owner.locationId,
      ...details(row),
      statutoryMinimumYears: statutory.minimumYears,
      statutoryMinimumRetainUntil: statutory.minimumRetainUntil?.toISOString() || null,
    };
  });
}
export async function reconcileFileUploads(req: FastifyRequest) {
  const input = object(req.body, ["locationId", "expectedRevision", "confirmedProviderRequestsSettled", "reviewReference"]), { owner, fileId, file } = await target(req, input.locationId), review = note(input.reviewReference, "provider request completion evidence/reference");
  if (input.confirmedProviderRequestsSettled !== true || !Number.isSafeInteger(input.expectedRevision) || file.state !== "attached") throw new CommandError(400, "Only an attached file can be reviewed after confirming that all original storage requests have finished at the provider");
  return withTransaction(async session => {
    requireStockTransaction(session); const row = await requireRetainedFile(owner, fileId, session);
    if (row.revision !== input.expectedRevision) throw new CommandError(409, "File custody changed; reload before reviewing provider evidence");
    const count = row.uploadLeases.length; if (!count) throw new CommandError(409, "No unresolved original storage requests require review");
    if (row.uploadLeases.some(lease => lease.startedAt.getTime() + 60000 > Date.now())) throw new CommandError(409, "An upload may still be running. Wait for its outcome before reviewing provider completion evidence");
    row.uploadLeases.splice(0); row.revision++; await row.save({ session }); await audit(owner, fileId, "PHARMACY_RX_FILE_UPLOADS_RECONCILED", { revision: row.revision, count, reviewReferenceCiphertext: encryptField(review) }, session);
    return { fileId, locationId: owner.locationId, ...details(row) };
  });
}
export async function purgeFileBytes(req: FastifyRequest) {
  const input = object(req.body, ["locationId", "expectedRevision", "confirmedIrreversibleRemoval", "reviewReference"]), { owner, fileId, file } = await target(req, input.locationId), key = req.headers["idempotency-key"], review = note(input.reviewReference, "file removal approval/reference");
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) throw new CommandError(428, "Retain the original file removal reference for every retry");
  if (!Number.isSafeInteger(input.expectedRevision) || input.confirmedIrreversibleRemoval !== true) throw new CommandError(400, "Confirm irreversible removal against the reviewed file revision");
  const hash = commandHash(input);
  const reserved = await withTransaction(async session => {
    requireStockTransaction(session); const row = await fileCustody(owner, fileId, session);
    if (row.state !== "retained") { if (row.purgeKey !== key || row.purgeHash !== hash || String(row.purgeActorId) !== owner.actorId) throw new CommandError(409, "Retain the original file removal command and actor"); return row; }
    const statutory = await computeMinimumStatutoryRetention(owner, file, session);
    if (statutory.minimumRetainUntil && Date.now() < statutory.minimumRetainUntil.getTime()) {
      throw new CommandError(
        409,
        `Cannot purge prescription file before mandatory ${statutory.minimumYears}-year statutory retention deadline (${statutory.minimumRetainUntil.toISOString().slice(0, 10)})`,
      );
    }
    if (row.revision !== input.expectedRevision || file.state !== "attached" || row.legalHold || !row.retainUntil || row.retainUntil.getTime() > Date.now() || !row.policyCiphertext || row.uploadLeases.length) throw new CommandError(409, "Removal needs an attached file, elapsed reviewed retention, no legal hold, no unresolved uploads and the current revision");
    if (!fileStorageAvailable()) throw new CommandError(503, "Private file storage is not configured");
    row.state = "purging"; row.purgeKey = key; row.purgeHash = hash; row.purgeActorId = new Types.ObjectId(owner.actorId); row.purgeInputCiphertext = encryptField(JSON.stringify(input)); row.revision++; await row.save({ session });
    await audit(owner, fileId, "PHARMACY_RX_FILE_REMOVAL_RESERVED", { revision: row.revision, reviewReferenceCiphertext: encryptField(review) }, session); return row;
  });
  if (reserved.state === "purged") return { fileId, locationId: owner.locationId, requestKey: key, ...custodyView(reserved) };
  if (!fileStorageAvailable()) throw new CommandError(503, "File removal is pending. Restore private storage and retry the original reference");
  try { await s3Client.send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET_NAME!, Key: decryptField(file.objectKeyCiphertext) }), { abortSignal: AbortSignal.timeout(30000) }); }
  catch { throw new CommandError(503, "Storage removal outcome is pending. Access stays blocked; retry the same original reference"); }
  return withTransaction(async session => {
    requireStockTransaction(session); const row = await fileCustody(owner, fileId, session);
    if (row.state === "purged") return { fileId, locationId: owner.locationId, requestKey: key, ...custodyView(row) };
    if (row.state !== "purging" || row.purgeKey !== key || row.purgeHash !== hash) throw new CommandError(409, "Original file removal evidence needs review");
    row.state = "purged"; row.purgedAt = new Date(); row.revision++; await row.save({ session }); await audit(owner, fileId, "PHARMACY_RX_FILE_BYTES_REMOVED", { revision: row.revision }, session);
    return { fileId, locationId: owner.locationId, requestKey: key, ...custodyView(row) };
  });
}
