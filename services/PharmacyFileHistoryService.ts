import type { FastifyRequest } from "fastify";
import { PharmacyPrescriptionAttachment } from "../models/PharmacyPrescriptionAttachment.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { prescriptionAttachmentView } from "./PharmacyPrescriptionAttachmentService.ts";
import { custodyView, fileCustody, fileStorageAvailable, requireRetainedFile } from "./PharmacyFileCustodyService.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { identifier, object } from "../schemas/pharmacyPurchases.ts";
import { decryptField } from "../utilities/cryptoEnvelope.ts";
import { generatePresignedDownloadUrl } from "../utilities/r2.ts";
export async function prescriptionFileHistory(req: FastifyRequest) {
  const query = object(req.query, ["locationId", "sourceKind", "prescriptionId", "cursor"]), owner = await purchaseScope(req, query.locationId);
  if (query.sourceKind !== undefined && !["outside", "clinic"].includes(query.sourceKind)) throw new CommandError(400, "Choose clinic or outside prescription files");
  const filter = { organizationId: owner.organizationId, locationId: owner.locationId, ...(query.sourceKind ? { sourceKind: query.sourceKind } : {}), ...(query.prescriptionId ? { prescriptionId: identifier(query.prescriptionId) } : {}), ...(query.cursor ? { _id: { $lt: identifier(query.cursor) } } : {}) };
  const rows = await PharmacyPrescriptionAttachment.find(filter).select("+nameCiphertext").sort({ _id: -1 }).limit(26).maxTimeMS(3000);
  const items = await Promise.all(rows.slice(0, 25).map(async row => ({ ...prescriptionAttachmentView(row), sourceKind: row.sourceKind, prescriptionId: String(row.prescriptionId), createdAt: row.createdAt.toISOString(), custody: custodyView(await fileCustody(owner, String(row._id))) })));
  await AuditLog.create({ userId: owner.actorId, organizationId: owner.organizationId, action: "PHARMACY_RX_FILE_HISTORY_READ", targetModel: "Location", targetId: owner.locationId, category: "CLINICAL_READ", details: { locationId: owner.locationId, fileIds: items.map(row => row.id), sourceKind: query.sourceKind || "all", prescriptionId: query.prescriptionId || null } });
  return { locationId: owner.locationId, uploadsAvailable: fileStorageAvailable(), items, nextCursor: rows.length > 25 ? String(rows[24]._id) : null };
}
export async function historicalFileDownload(req: FastifyRequest) {
  const query = object(req.query, ["locationId"]), owner = await purchaseScope(req, query.locationId), fileId = identifier((req.params as { fileId: string }).fileId);
  const row = await PharmacyPrescriptionAttachment.findOne({ _id: fileId, organizationId: owner.organizationId, locationId: owner.locationId, state: "attached" }).select("+objectKeyCiphertext +nameCiphertext").maxTimeMS(3000);
  if (!row) throw new CommandError(404, "Retained file not found at this branch"); await requireRetainedFile(owner, fileId);
  if (!fileStorageAvailable()) throw new CommandError(503, "Private prescription file storage is not configured");
  const url = await generatePresignedDownloadUrl(decryptField(row.objectKeyCiphertext), 60);
  await AuditLog.create({ userId: owner.actorId, organizationId: owner.organizationId, action: "PHARMACY_RX_FILE_HISTORY_DOWNLOAD", targetModel: "PharmacyPrescriptionAttachment", targetId: row._id, category: "CLINICAL_READ", details: { locationId: owner.locationId, sourceKind: row.sourceKind, prescriptionId: row.prescriptionId } });
  return { url, name: decryptField(row.nameCiphertext), expiresInSeconds: 60 };
}
