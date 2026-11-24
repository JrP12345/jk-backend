import crypto from "node:crypto";
import type { FastifyRequest } from "fastify";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import { PharmacyPrescriptionAttachment } from "../models/PharmacyPrescriptionAttachment.ts";
import { PharmacyExternalPrescription } from "../models/PharmacyExternalPrescription.ts";
import { Prescription } from "../models/Prescription.ts";
import { finalizedPrescriptionSelection } from "./FinalizedPrescriptionSelection.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { CommandError, commandHash } from "./CommandReceiptService.ts";
import { identifier, object } from "../schemas/pharmacyPurchases.ts";
import { encryptField, decryptField } from "../utilities/cryptoEnvelope.ts";
import { prepareUploadBytes, validateUploadMetadata } from "../utilities/uploadPolicy.ts";
import { s3Client, generatePresignedDownloadUrl } from "../utilities/r2.ts";
import { withTransaction, createWithSession } from "../utilities/transaction.ts";
import { requireStockTransaction } from "../utilities/pharmacyInventory.ts";
import { custodyView, fileCustody, requireRetainedFile, startFileUpload, finishFileUpload } from "./PharmacyFileCustodyService.ts";
const maximum = 4 * 1024 * 1024;
const privateFields = "+nameCiphertext +objectKeyCiphertext +requestHash +requestKey";
const available = () => ["CLOUDFLARE_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET_NAME"].every(key => Boolean(process.env[key]?.trim()));
type Attachment = InstanceType<typeof PharmacyPrescriptionAttachment>;
export const prescriptionAttachmentView = (row: Attachment) => ({ id: String(row._id), name: decryptField(row.nameCiphertext), contentType: row.contentType, size: row.size, sha256: row.sha256, state: row.state, attachedAt: row.attachedAt || null });
export type PrescriptionFileSource = "outside" | "clinic";
async function scope(req: FastifyRequest, locationId: unknown, sourceKind: PrescriptionFileSource) {
  const owner = await purchaseScope(req, locationId), prescriptionId = identifier((req.params as { id: string }).id);
  const filter = { organizationId: owner.organizationId, locationId: owner.locationId, sourceKind, prescriptionId };
  const ownedSource = { _id: prescriptionId, organizationId: owner.organizationId, locationId: owner.locationId };
  let clinicalFilter: object = {};
  if (sourceKind === "clinic") {
    const row = await Prescription.findOne({ ...ownedSource, deletedAt: null, isSealed: true }).select("encounterId").maxTimeMS(3000).lean();
    if (!row) throw new CommandError(404, "Finalized clinic prescription not found at this branch");
    clinicalFilter = { $and: [await finalizedPrescriptionSelection({ organizationId: owner.organizationId, locationId: owner.locationId }, row.encounterId), ownedSource] };
    if (!await Prescription.exists(clinicalFilter)) throw new CommandError(404, "Finalized clinic prescription not found at this branch");
  } else if (!await PharmacyExternalPrescription.exists(ownedSource)) throw new CommandError(404, "Outside prescription not found at this branch");
  return { owner, prescriptionId, filter, ownedSource, clinicalFilter };
}
export async function listPrescriptionAttachments(req: FastifyRequest, sourceKind: PrescriptionFileSource = "outside") {
  const query = object(req.query, ["locationId"]), { owner, prescriptionId, filter } = await scope(req, query.locationId, sourceKind);
  const rows = await PharmacyPrescriptionAttachment.find(filter).select(privateFields).sort({ _id: 1 }).limit(11).maxTimeMS(3000);
  if (rows.length > 10) throw new CommandError(409, "Prescription file history needs review");
  return { locationId: owner.locationId, sourceKind, prescriptionId, uploadsAvailable: available(), items: await Promise.all(rows.map(async row => ({ ...prescriptionAttachmentView(row), custody: custodyView(await fileCustody(owner, String(row._id))) }))) };
}
export async function attachPrescriptionFile(req: FastifyRequest, sourceKind: PrescriptionFileSource = "outside") {
  const input = object(req.body, ["locationId", "name", "contentType", "base64Data", "confirmed"]), { owner, prescriptionId, filter, ownedSource, clinicalFilter } = await scope(req, input.locationId, sourceKind);
  const requestKey = req.headers["idempotency-key"];
  if (typeof requestKey !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(requestKey)) throw new CommandError(428, "Keep a stable original file reference for upload and retry");
  if (input.confirmed !== true || !["application/pdf", "image/png", "image/jpeg", "image/webp"].includes(input.contentType) || validateUploadMetadata(input.name, input.contentType, "prescription")) throw new CommandError(400, "Confirm a PDF or image belonging to this prescription");
  if (typeof input.base64Data !== "string" || input.base64Data.length > Math.ceil(maximum / 3) * 4 || Buffer.from(input.base64Data, "base64").toString("base64") !== input.base64Data) throw new CommandError(400, "Choose a PDF or image up to 4 MB");
  let bytes: Buffer;
  try { ({ buffer: bytes } = await prepareUploadBytes(Buffer.from(input.base64Data, "base64"), input.contentType, maximum, "prescription")); }
  catch { throw new CommandError(400, "File is empty, too large, has a mismatched signature or contains active content"); }
  if (input.contentType === "application/pdf" && /\/(?:JavaScript|JS|Launch|OpenAction|AA|EmbeddedFile|RichMedia|Encrypt|XFA)\b/i.test(bytes.toString("latin1"))) throw new CommandError(400, "Use a flattened PDF without active content or embedded attachments");
  const digest = crypto.createHash("sha256").update(bytes).digest("hex"), requestHash = commandHash({ name: input.name, contentType: input.contentType, digest, size: bytes.length });
  // Reserve the final object identity durably before the external storage call.
  const reserved = await withTransaction(async session => {
    requireStockTransaction(session);
    const source = sourceKind === "clinic" ? await Prescription.findOneAndUpdate(clinicalFilter, { $inc: { __v: 1 } }, { session }) : await PharmacyExternalPrescription.findOneAndUpdate(ownedSource, { $inc: { __v: 1 } }, { session });
    if (!source) throw new CommandError(404, "Original prescription not found at this branch");
    const prior = await PharmacyPrescriptionAttachment.findOne({ ...filter, actorId: owner.actorId, requestKey }).select(privateFields).session(session);
    if (prior) { if (prior.requestHash !== requestHash) throw new CommandError(409, "The original file reference has different content; retain the original file and request"); await requireRetainedFile(owner, String(prior._id), session); return { row: prior, token: prior.state === "attached" ? null : await startFileUpload(owner, String(prior._id), session, false) }; }
    if (!available()) throw new CommandError(503, "Private prescription file storage is not configured");
    if (await PharmacyPrescriptionAttachment.countDocuments(filter).session(session) >= 10) throw new CommandError(409, "At most 10 files, including pending uploads, can be retained for this prescription");
    const extension = { "application/pdf": "pdf", "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" }[input.contentType as "application/pdf"];
    const objectKey = `tenants/${owner.organizationId}/pharmacy-prescriptions/${sourceKind}/${prescriptionId}/${crypto.randomUUID()}.${extension}`;
    const row = await createWithSession<Attachment>(PharmacyPrescriptionAttachment, { ...filter, actorId: owner.actorId, requestKey, requestHash, nameCiphertext: encryptField(input.name), objectKeyCiphertext: encryptField(objectKey), sha256: digest, contentType: input.contentType, size: bytes.length, state: "pending" }, session);
    await createWithSession(AuditLog, { userId: owner.actorId, organizationId: owner.organizationId, action: "PHARMACY_RX_FILE_RESERVED", targetModel: "PharmacyPrescriptionAttachment", targetId: row._id, category: "CLINICAL_WRITE", details: { locationId: owner.locationId, sourceKind, prescriptionId } }, session);
    const token = await startFileUpload(owner, String(row._id), session, true);
    return { row, token };
  });
  if (reserved.row.state === "attached") return { ...prescriptionAttachmentView(reserved.row), custody: custodyView(await fileCustody(owner, String(reserved.row._id))) };
  if (!available()) throw new CommandError(503, "Private file storage is unavailable. Keep the original file and retry the same reference");
  try {
    await s3Client.send(new PutObjectCommand({ Bucket: process.env.R2_BUCKET_NAME!, Key: decryptField(reserved.row.objectKeyCiphertext), Body: bytes, ContentLength: bytes.length, ContentType: reserved.row.contentType, Metadata: { sha256: digest } }), { abortSignal: AbortSignal.timeout(30000) });
  } catch { throw new CommandError(503, "File storage outcome is pending. Keep this original file and retry the same reference"); }
  const result = await withTransaction(async session => {
    requireStockTransaction(session);
    const row = await PharmacyPrescriptionAttachment.findOne({ _id: reserved.row._id, ...filter, actorId: owner.actorId, requestHash }).select(privateFields).session(session);
    if (!row) throw new CommandError(409, "Original file reservation needs review");
    await finishFileUpload(owner, String(row._id), reserved.token!, session);
    if (row.state === "attached") return row;
    row.state = "attached"; row.attachedAt = new Date(); await row.save({ session });
    await createWithSession(AuditLog, { userId: owner.actorId, organizationId: owner.organizationId, action: "PHARMACY_RX_FILE_ATTACHED", targetModel: "PharmacyPrescriptionAttachment", targetId: row._id, category: "CLINICAL_WRITE", details: { locationId: owner.locationId, sourceKind, prescriptionId } }, session);
    return row;
  });
  return { ...prescriptionAttachmentView(result), custody: custodyView(await fileCustody(owner, String(result._id))) };
}
export async function downloadPrescriptionAttachment(req: FastifyRequest, sourceKind: PrescriptionFileSource = "outside") {
  const query = object(req.query, ["locationId", "documentId"]), { owner, prescriptionId, filter } = await scope(req, query.locationId, sourceKind);
  const row = await PharmacyPrescriptionAttachment.findOne({ _id: identifier(query.documentId), ...filter, state: "attached" }).select(privateFields);
  if (!row) throw new CommandError(404, "Attached prescription file not found");
  await requireRetainedFile(owner, String(row._id));
  if (!available()) throw new CommandError(503, "Private prescription file storage is not configured");
  const url = await generatePresignedDownloadUrl(decryptField(row.objectKeyCiphertext), 60);
  await AuditLog.create({ userId: owner.actorId, organizationId: owner.organizationId, action: "PHARMACY_RX_FILE_DOWNLOAD", targetModel: "PharmacyPrescriptionAttachment", targetId: row._id, category: "CLINICAL_READ", details: { locationId: owner.locationId, sourceKind, prescriptionId } });
  return { url, name: decryptField(row.nameCiphertext), expiresInSeconds: 60 };
}
