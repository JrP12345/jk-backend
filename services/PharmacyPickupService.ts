import crypto from "node:crypto";
import type mongoose from "mongoose";
import type { FastifyRequest } from "fastify";
import { PharmacyPickup, type StoredPharmacyPickup } from "../models/PharmacyPickup.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { Location } from "../models/Location.ts";
import { Invoice } from "../models/Invoice.ts";
import { PharmacyDispense } from "../models/PharmacyDispense.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { CommandError, commandHash, executeRecordedCommand } from "./CommandReceiptService.ts";
import { pharmacyRequestAllows } from "./PharmacyCapabilityService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { invoiceBalancePaise } from "./InvoicePaymentService.ts";
import { ordinaryPublicProducts, publicPharmacyFlags, publicPharmacyLocation, publicRetailAllowsScheduleC } from "./PharmacyStorefrontService.ts";
import { OperationReceipt } from "../models/OperationReceipt.ts";
import { object, identifier, text, whole } from "../schemas/pharmacyPurchases.ts";
import { resolvePublicId } from "../utilities/publicLinks.ts";
import { encryptField, decryptField, computeBlindIndex } from "../utilities/cryptoEnvelope.ts";
import { withTransaction, createWithSession } from "../utilities/transaction.ts";
import { requireStockTransaction } from "../utilities/pharmacyInventory.ts";
import { pinActivePharmacyLocation } from "../utilities/pharmacyCapability.ts";
import { isModuleEnabledForOrganization } from "../utilities/moduleAccess.ts";
import { prepareUploadBytes, validateUploadMetadata } from "../utilities/uploadPolicy.ts";
import { storeVerifiedObject, getObjectBuffer, deleteObjectFromStorage } from "../utilities/r2.ts";

const MAX_PICKUP_FILES = 4;
const MAX_PICKUP_FILE_BYTES = 4 * 1024 * 1024;
const MAX_PICKUP_TOTAL_BYTES = 8 * 1024 * 1024;
const PICKUP_MIMES = ["image/png", "image/jpeg", "image/webp", "application/pdf"] as const;
const pickupSelect = "+customerNameCiphertext +phoneCiphertext +notesCiphertext +attachments.nameCiphertext";
const publicPickupSelect = "+notesCiphertext +attachments.nameCiphertext";
const attachmentByteSelect = "+attachments.nameCiphertext +attachments.objectKeyCiphertext +attachments.dataCiphertext";
const r2Available = () => process.env.NODE_ENV !== "test" && ["CLOUDFLARE_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET_NAME"].every(key => {
  const value = process.env[key]?.trim();
  return Boolean(value) && !value!.startsWith("your_") && !value!.startsWith("test");
});

const hash = (value: string) => crypto.createHash("sha256").update(value).digest("hex");
const requestKey = (req: FastifyRequest) => { const key = req.headers["idempotency-key"]; if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) throw new CommandError(428, "Keep the same request reference when retrying"); return key; };
function ticketToken(raw: unknown) { if (typeof raw !== "string" || !/^[a-f0-9]{64}$/.test(raw)) throw new CommandError(400, "Invalid pickup ticket"); return raw; }
function pickupView(row: StoredPharmacyPickup) {
  return { id: String(row._id), locationId: String(row.locationId), reference: row.reference, status: ["requested", "ready"].includes(row.status) && row.expiresAt <= new Date() ? "expired" : row.status, revision: row.revision,
    createdAt: row.createdAt.toISOString(), expiresAt: row.expiresAt.toISOString(), readyAt: row.readyAt?.toISOString(), collectedAt: row.collectedAt?.toISOString(), invoiceNumber: row.invoiceNumber,
    ...(row.notesCiphertext ? { notes: decryptField(row.notesCiphertext) } : {}),
    attachments: (row.attachments || []).map(att => ({ id: att.attachmentId, name: decryptField(att.nameCiphertext), contentType: att.contentType, size: att.size })),
    items: row.items.map(item => ({ medicineId: String(item.medicineId), name: item.name, strength: item.strength || "", baseUnit: item.baseUnit, unitVersion: item.unitVersion, quantity: item.quantity })) };
}
const staffView = (row: StoredPharmacyPickup) => ({ ...pickupView(row), invoiceId: row.invoiceId ? String(row.invoiceId) : undefined, customerName: decryptField(row.customerNameCiphertext), phone: decryptField(row.phoneCiphertext) });
const hasCustomPickupContent = (row: Pick<StoredPharmacyPickup, "notesCiphertext" | "attachments">) => Boolean(row.notesCiphertext || row.attachments?.length);

/** Part of the counter transaction: preparation never records an imaginary payment. */
export async function pickupForCounter(scope: { organizationId: string; locationId: string }, reference: { id: string; revision: number }, lines: Array<{ medicineId: string; quantity: number; expectedUnitVersion: number }>) {
  const row = await PharmacyPickup.findOne({ _id: reference.id, organizationId: scope.organizationId, locationId: scope.locationId, status: "requested", revision: reference.revision, expiresAt: { $gt: new Date() }, invoiceId: { $exists: false } }).select("+customerNameCiphertext +phoneCiphertext +notesCiphertext");
  if (!row || !lines.length) throw new CommandError(409, "Pickup changed, expired or its requested products/quantities differ. Reload the original parcel request.");
  if (hasCustomPickupContent(row)) {
    if (row.items.some(item => !lines.some(line => line.medicineId === String(item.medicineId) && line.quantity >= item.quantity && line.expectedUnitVersion === item.unitVersion))) {
      throw new CommandError(409, "Pickup changed, expired or pre-selected parcel products/quantities are missing. Reload the original parcel request.");
    }
  } else if (row.items.length !== lines.length || row.items.some(item => !lines.some(line => line.medicineId === String(item.medicineId) && line.quantity === item.quantity && line.expectedUnitVersion === item.unitVersion))) {
    throw new CommandError(409, "Pickup changed, expired or its requested products/quantities differ. Reload the original parcel request.");
  }
  return row;
}
export async function linkCounterPickup(scope: { organizationId: string; locationId: string; actorId: string }, row: Awaited<ReturnType<typeof pickupForCounter>>, invoiceId: mongoose.Types.ObjectId, invoiceNumber: string, session: mongoose.ClientSession | null) {
  requireStockTransaction(session);
  const changed = await PharmacyPickup.updateOne({ _id: row._id, organizationId: scope.organizationId, locationId: scope.locationId, status: "requested", revision: row.revision, expiresAt: { $gt: new Date() }, invoiceId: { $exists: false } },
    { $set: { status: "ready", invoiceId, invoiceNumber, preparedBy: scope.actorId, readyAt: new Date() }, $inc: { revision: 1 } }, { session });
  if (changed.modifiedCount !== 1) throw new CommandError(409, "Pickup changed during billing. No bill or stock change was committed.");
  await createWithSession(AuditLog, { userId: scope.actorId, organizationId: scope.organizationId, category: "ADMIN", action: "PHARMACY_PICKUP_READY", targetModel: "PharmacyPickup", targetId: row._id, details: { invoiceId, revision: row.revision + 1 } }, session);
  return { id: String(row._id), reference: row.reference, status: "ready" as const };
}

export async function requestPublicPickup(req: FastifyRequest) {
  const body = object(req.body, ["name", "phone", "items", "notes", "attachments", "ticketSecret"]), key = requestKey(req), token = ticketToken(body.ticketSecret);
  const name = text(body.name, "customer name", 1, 100), phone = text(body.phone, "phone", 7, 32).replace(/[\s().-]/g, "");
  if (!/^\+?\d{7,15}$/.test(phone)) throw new CommandError(400, "Enter a valid mobile number");
  const rawItems = body.items === undefined ? [] : body.items;
  if (!Array.isArray(rawItems) || rawItems.length > 25) throw new CommandError(400, "Select up to 25 medicines");
  const items = rawItems.map(raw => { const item = object(raw, ["medicineId", "quantity", "unitVersion"]), quantity = whole(item.quantity, "quantity", 1000); if (!quantity) throw new CommandError(400, "Select a positive whole quantity"); return { medicineId: identifier(item.medicineId), quantity, unitVersion: whole(item.unitVersion, "unit version", Number.MAX_SAFE_INTEGER) }; });
  if (new Set(items.map(item => item.medicineId)).size !== items.length) throw new CommandError(400, "Select each medicine once");

  if (body.notes !== undefined && typeof body.notes !== "string") throw new CommandError(400, "Invalid pickup description");
  const notes = typeof body.notes === "string" ? body.notes.trim() : "";
  if (notes.length > 2000) throw new CommandError(400, "Pickup description must be at most 2,000 characters");

  const rawAttachments = body.attachments === undefined ? [] : body.attachments;
  if (!Array.isArray(rawAttachments) || rawAttachments.length > MAX_PICKUP_FILES) throw new CommandError(400, `Upload at most ${MAX_PICKUP_FILES} images or PDF files`);
  if (!items.length && !notes.length && !rawAttachments.length) throw new CommandError(400, "Select at least one medicine, enter a description, or upload an image");

  let totalDecodedBytes = 0;
  const preparedFiles: Array<{ name: string; contentType: typeof PICKUP_MIMES[number]; bytes: Buffer; sha256: string }> = [];
  for (const rawFile of rawAttachments) {
    const file = object(rawFile, ["name", "contentType", "base64Data"]);
    if (!(PICKUP_MIMES as readonly string[]).includes(file.contentType) || validateUploadMetadata(file.name, file.contentType, "prescription")) {
      throw new CommandError(400, "Upload PNG, JPEG, WebP images or a flattened PDF");
    }
    if (typeof file.base64Data !== "string" || !file.base64Data.length || file.base64Data.length > Math.ceil(MAX_PICKUP_FILE_BYTES / 3) * 4 || Buffer.from(file.base64Data, "base64").toString("base64") !== file.base64Data) {
      throw new CommandError(400, "Each uploaded image or PDF must be at most 4 MB");
    }
    let bytes: Buffer;
    try { ({ buffer: bytes } = await prepareUploadBytes(Buffer.from(file.base64Data, "base64"), file.contentType, MAX_PICKUP_FILE_BYTES, "prescription")); }
    catch { throw new CommandError(400, "File is empty, too large, has a mismatched signature or contains active content"); }
    if (file.contentType === "application/pdf" && /\/(?:JavaScript|JS|Launch|OpenAction|AA|EmbeddedFile|RichMedia|Encrypt|XFA)\b/i.test(bytes.toString("latin1"))) {
      throw new CommandError(400, "Use a flattened PDF without active content or embedded attachments");
    }
    totalDecodedBytes += bytes.length;
    if (totalDecodedBytes > MAX_PICKUP_TOTAL_BYTES) throw new CommandError(400, "Uploaded images together must not exceed 8 MB");
    preparedFiles.push({ name: file.name.trim(), contentType: file.contentType, bytes, sha256: hash(bytes.toString("base64")) });
  }

  const slug = (req.params as { slug: string }).slug, locationId = await resolvePublicId("location", slug);
  if (!locationId) throw new CommandError(404, "Pharmacy not found");

  const tokenHash = hash(token), phoneHash = computeBlindIndex(`${locationId}:${phone}`);
  const fingerprint = {
    name,
    phoneHash,
    tokenHash,
    items,
    notesHash: notes ? hash(notes) : "",
    attachments: preparedFiles.map(file => ({ name: file.name, contentType: file.contentType, sha256: file.sha256, size: file.bytes.length })),
  };
  const commandScope = `public-pharmacy-pickup:${locationId}`;
  const prior = await OperationReceipt.findOne({ scope: commandScope, key }).lean();
  if (prior && prior.requestHash !== commandHash(fingerprint)) throw new CommandError(409, "Another request already used this reference");

  const useR2 = r2Available();
  if (preparedFiles.length && !useR2 && process.env.NODE_ENV === "production") {
    throw new CommandError(503, "Private pickup attachment storage is not configured");
  }

  const storedKeys: string[] = [];
  let committedId: string | undefined;
  let storedAttachments: Array<{
    attachmentId: string; nameCiphertext: string; contentType: typeof PICKUP_MIMES[number];
    size: number; sha256: string; storageKind: "r2" | "inline"; objectKeyCiphertext?: string; dataCiphertext?: string; createdAt: Date;
  }> = [];

  try {
    if (!prior?.resultId && preparedFiles.length) {
      const location = await publicPharmacyLocation(slug);
      if (!publicPharmacyFlags(location).pickupEnabled || !await isModuleEnabledForOrganization(String(location.organizationId), "pharmacy")) {
        throw new CommandError(409, "This pharmacy is not accepting pickup requests");
      }
      const now = new Date();
      storedAttachments = await Promise.all(preparedFiles.map(async file => {
        const attachmentId = crypto.randomUUID();
        if (useR2) {
          const objectKey = await storeVerifiedObject(file.bytes, file.contentType, String(location.organizationId));
          storedKeys.push(objectKey);
          return { attachmentId, nameCiphertext: encryptField(file.name), contentType: file.contentType, size: file.bytes.length, sha256: file.sha256, storageKind: "r2" as const, objectKeyCiphertext: encryptField(objectKey), createdAt: now };
        }
        return { attachmentId, nameCiphertext: encryptField(file.name), contentType: file.contentType, size: file.bytes.length, sha256: file.sha256, storageKind: "inline" as const, dataCiphertext: encryptField(file.bytes.toString("base64")), createdAt: now };
      }));
    }

    const result = await executeRecordedCommand(commandScope, key, fingerprint, () => withTransaction(async session => {
      requireStockTransaction(session);
      const branch = await publicPharmacyLocation(slug);
      if (!publicPharmacyFlags(branch).pickupEnabled || !await isModuleEnabledForOrganization(String(branch.organizationId), "pharmacy")) throw new CommandError(409, "This pharmacy is not accepting pickup requests");
      // Serializes public requests with publication/capability changes and other requests at this branch.
      await pinActivePharmacyLocation(locationId, session, true, true, "retail");
      if (await PharmacyPickup.countDocuments({ locationId, phoneHash, status: { $in: ["requested", "ready"] }, expiresAt: { $gt: new Date() } }).session(session) >= 5) throw new CommandError(429, "You already have pending requests here. Contact the pharmacy for help");
      let captured: Array<{ medicineId: string; quantity: number; unitVersion: number; name: string; strength?: string; baseUnit: string }> = [];
      if (items.length) {
        const scheduleCAllowed = await publicRetailAllowsScheduleC(branch.organizationId, branch._id);
        const medicines = await Medicine.find({ ...ordinaryPublicProducts(branch._id, scheduleCAllowed), _id: { $in: items.map(item => item.medicineId) } }).session(session).lean();
        const lots = await MedicineBatch.aggregate([{ $match: { organizationId: branch.organizationId, locationId: branch._id, medicineId: { $in: medicines.map(item => item._id) }, lotVersion: 1, status: "active", "saleControl.blocked": { $ne: true }, quantity: { $gt: 0 }, expiryDate: { $gt: new Date() } } }, { $group: { _id: "$medicineId", quantity: { $sum: "$quantity" } } }]).session(session);
        const available = new Map(lots.map(row => [String(row._id), row.quantity as number]));
        captured = items.map(item => { const medicine = medicines.find(row => String(row._id) === item.medicineId); if (!medicine?.unitDefinition || medicine.unitDefinition.version !== item.unitVersion || !Number.isSafeInteger(available.get(item.medicineId)) || (available.get(item.medicineId) || 0) < item.quantity) throw new CommandError(409, "A medicine, quantity or unit is no longer available. Refresh the list"); return { ...item, name: medicine.name, strength: medicine.strength || "", baseUnit: medicine.unitDefinition.baseUnit }; });
      }
      const createdAt = new Date(), row = await createWithSession<InstanceType<typeof PharmacyPickup>>(PharmacyPickup, {
        organizationId: branch.organizationId, locationId, reference: `PK-${crypto.randomBytes(5).toString("hex").toUpperCase()}`, tokenHash, phoneHash,
        customerNameCiphertext: encryptField(name), phoneCiphertext: encryptField(phone),
        ...(notes ? { notesCiphertext: encryptField(notes) } : {}),
        ...(storedAttachments.length ? { attachments: storedAttachments } : {}),
        status: "requested", revision: 0, items: captured, createdAt, expiresAt: new Date(createdAt.getTime() + 48 * 3600000),
      }, session);
      await createWithSession(AuditLog, { organizationId: branch.organizationId, category: "ADMIN", action: "PHARMACY_PICKUP_REQUESTED", targetModel: "PharmacyPickup", targetId: row._id, details: { itemCount: items.length, hasNotes: Boolean(notes), attachmentCount: storedAttachments.length } }, session);
      return String(row._id);
    }), { writeConcern: { w: "majority" } });
    committedId = result.resultId;
  } finally {
    if (!committedId && storedKeys.length) {
      const committed = await PharmacyPickup.exists({ locationId, tokenHash }).catch(() => true);
      if (!committed) await Promise.all(storedKeys.map(objectKey => deleteObjectFromStorage(objectKey).catch(() => undefined)));
    }
  }
  const saved = await PharmacyPickup.findOne({ _id: committedId, locationId, tokenHash }).select(publicPickupSelect).lean();
  if (!saved) throw new CommandError(409, "Keep the original pickup request reference");
  return pickupView(saved);
}

export async function readPublicPickup(req: FastifyRequest) {
  const body = object(req.body, ["token"]), row = await PharmacyPickup.findOne({ tokenHash: hash(ticketToken(body.token)) }).select(publicPickupSelect).lean();
  if (!row) throw new CommandError(404, "Pickup ticket not found. Check whether the request was confirmed");
  const location = await Location.findById(row.locationId).select("name phone city").lean();
  return { ...pickupView(row), location: location ? { name: location.name, phone: location.phone || "", city: location.city } : null };
}

export async function pickupPage(req: FastifyRequest) {
  const query = object(req.query, ["locationId", "cursor", "status", "organizationId", "organization_id"]), scope = await purchaseScope(req, query.locationId);
  if (query.status !== undefined && !["requested", "ready", "collected", "cancelled"].includes(query.status)) throw new CommandError(400, "Invalid pickup status");
  const rows = await PharmacyPickup.find({ organizationId: scope.organizationId, locationId: scope.locationId, ...(query.status ? { status: query.status } : { status: { $in: ["requested", "ready"] }, expiresAt: { $gt: new Date() } }), ...(query.cursor ? { _id: { $lt: identifier(query.cursor) } } : {}) }).select(pickupSelect).sort({ _id: -1 }).limit(26).lean();
  return { items: rows.slice(0, 25).map(staffView), nextCursor: rows.length > 25 ? String(rows[24]._id) : null };
}
export async function scanPickup(req: FastifyRequest) {
  const body = object(req.body, ["locationId", "ticket"]), scope = await purchaseScope(req, body.locationId), ticket = text(body.ticket, "pickup ticket", 1, 300);
  const filter = /^PK-[A-F0-9]{10}$/.test(ticket) ? { reference: ticket } : { tokenHash: hash(ticketToken(ticket)) };
  const row = await PharmacyPickup.findOne({ ...filter, organizationId: scope.organizationId, locationId: scope.locationId }).select(pickupSelect).lean();
  if (!row) throw new CommandError(404, "No pickup matches this ticket at this branch");
  return staffView(row);
}

async function loadAttachmentBytes(row: StoredPharmacyPickup, attachmentId: string) {
  const att = row.attachments?.find(item => item.attachmentId === attachmentId);
  if (!att) throw new CommandError(404, "Pickup image or file not found");
  const name = decryptField(att.nameCiphertext);
  if (att.storageKind === "r2") {
    if (!att.objectKeyCiphertext || !r2Available()) throw new CommandError(503, "Private pickup attachment storage is not configured");
    const bytes = await getObjectBuffer(decryptField(att.objectKeyCiphertext), MAX_PICKUP_FILE_BYTES + 1024);
    return { bytes, contentType: att.contentType, name };
  }
  if (!att.dataCiphertext) throw new CommandError(404, "Pickup image or file is unavailable");
  return { bytes: Buffer.from(decryptField(att.dataCiphertext), "base64"), contentType: att.contentType, name };
}

export async function readPublicPickupAttachment(req: FastifyRequest) {
  const body = object(req.body, ["token", "attachmentId"]);
  const attachmentId = text(body.attachmentId, "attachment identifier", 8, 80);
  const row = await PharmacyPickup.findOne({ tokenHash: hash(ticketToken(body.token)) }).select(attachmentByteSelect).lean();
  if (!row) throw new CommandError(404, "Pickup ticket not found");
  const content = await loadAttachmentBytes(row, attachmentId);
  return { ...content, download: false };
}

export async function readStaffPickupAttachment(req: FastifyRequest) {
  const query = object(req.query, ["locationId", "download", "organizationId", "organization_id"]), scope = await purchaseScope(req, query.locationId);
  const params = req.params as { id: string; attachmentId: string };
  const id = identifier(params.id), attachmentId = text(params.attachmentId, "attachment identifier", 8, 80);
  const row = await PharmacyPickup.findOne({ _id: id, organizationId: scope.organizationId, locationId: scope.locationId }).select(attachmentByteSelect).lean();
  if (!row) throw new CommandError(404, "Pickup not found at this branch");
  const content = await loadAttachmentBytes(row, attachmentId);
  await AuditLog.create({ userId: scope.actorId, organizationId: scope.organizationId, action: "PHARMACY_PICKUP_ATTACHMENT_VIEWED", targetModel: "PharmacyPickup", targetId: row._id, category: "CLINICAL_READ", details: { locationId: scope.locationId, attachmentId } });
  return { ...content, download: query.download === "1" };
}

export async function transitionPickup(req: FastifyRequest) {
  const body = object(req.body, ["locationId", "expectedRevision", "action", "invoiceNumber"]), scope = await purchaseScope(req, body.locationId), id = identifier((req.params as { id: string }).id), key = requestKey(req);
  if (!await pharmacyRequestAllows(req, "sell")) throw new CommandError(403, "Counter sales permission is required for pickup preparation and handover");
  if (!["ready", "collect", "cancel"].includes(body.action)) throw new CommandError(400, "Invalid pickup action");
  const expected = whole(body.expectedRevision, "pickup revision", Number.MAX_SAFE_INTEGER - 1), invoiceNumber = body.action === "ready" ? text(body.invoiceNumber, "saved bill number", 1, 100) : undefined;
  await executeRecordedCommand(`pharmacy-pickup:${scope.organizationId}:${scope.locationId}`, key, { id, expected, action: body.action, invoiceNumber: invoiceNumber || null, actorId: scope.actorId }, () => withTransaction(async session => {
    requireStockTransaction(session);
    const row = await PharmacyPickup.findOne({ _id: id, organizationId: scope.organizationId, locationId: scope.locationId }).select("+notesCiphertext").session(session);
    if (!row) throw new CommandError(404, "Pickup not found");
    if (row.revision !== expected || !["requested", "ready"].includes(row.status)) throw new CommandError(409, "Pickup already changed. Reload its current status");
    if (body.action !== "cancel" && row.expiresAt <= new Date()) throw new CommandError(409, "This pickup ticket expired. Review a new request");
    const patch: Record<string, unknown> = {};
    if (body.action === "ready" || body.action === "collect") {
      if (body.action === "ready" && row.status !== "requested" || body.action === "collect" && row.status !== "ready") throw new CommandError(409, "Prepare the parcel before handover");
      const invoice = await Invoice.findOne({ ...(body.action === "ready" ? { invoiceNumber } : { _id: row.invoiceId }), organizationId: scope.organizationId, locationId: scope.locationId, kind: "pharmacy", documentVersion: { $in: [1, 2] }, status: { $nin: ["cancelled", "refunded"] }, deletedAt: null }).session(session);
      const source = invoice ? await PharmacyDispense.findOne({ invoiceId: invoice._id, organizationId: scope.organizationId, locationId: scope.locationId, kind: "pharmacy" }).session(session).lean() : null;
      if (!invoice || !source || !invoice.issuedAt || invoice.issuedAt < row.createdAt || !source.lines.length) {
        throw new CommandError(409, "Use a saved counter bill issued for this pickup request");
      }
      const isCustom = hasCustomPickupContent(row);
      if (isCustom) {
        const billedIds = [...new Set(source.lines.map(line => String(line.medicineId)))];
        const products = await Medicine.find({ _id: { $in: billedIds }, locationId: scope.locationId, deletedAt: null }).select("unitDefinition").session(session).lean();
        if (products.length !== billedIds.length || source.lines.some(line => !line.unitSnapshot || !products.some(product => String(product._id) === String(line.medicineId) && product.unitDefinition?.version === line.unitSnapshot!.version && product.unitDefinition?.baseUnit === line.unitSnapshot!.baseUnit))) {
          throw new CommandError(409, "A billed product now needs review. Review the parcel before handover");
        }
        if (row.items.some(item => !source.lines.some(line => String(line.medicineId) === String(item.medicineId) && line.quantity >= item.quantity && line.unitSnapshot?.baseUnit === item.baseUnit && line.unitSnapshot.version === item.unitVersion))) {
          throw new CommandError(409, "Use a saved counter bill including this pickup's pre-selected medicines");
        }
        const pinnedProducts = await Medicine.updateMany({ _id: { $in: billedIds }, locationId: scope.locationId, deletedAt: null }, { $inc: { __v: 1 } }, { session, timestamps: false });
        if (pinnedProducts.matchedCount !== billedIds.length) throw new CommandError(409, "Pickup products changed during preparation");
      } else {
        const scheduleCAllowed = await publicRetailAllowsScheduleC(scope.organizationId, scope.locationId);
        const products = await Medicine.find({ ...ordinaryPublicProducts(scope.locationId, scheduleCAllowed), _id: { $in: row.items.map(item => item.medicineId) } }).select("unitDefinition").session(session).lean();
        if (products.length !== row.items.length || row.items.some(item => !products.some(product => String(product._id) === String(item.medicineId) && product.unitDefinition?.version === item.unitVersion && product.unitDefinition.baseUnit === item.baseUnit))) throw new CommandError(409, "A requested product now needs pharmacist or unit review. Review the parcel before handover");
        // Conflict with simultaneous classification/unit edits; this does not deduct stock again.
        const pinnedProducts = await Medicine.updateMany({ ...ordinaryPublicProducts(scope.locationId, scheduleCAllowed), _id: { $in: products.map(product => product._id) } }, { $inc: { __v: 1 } }, { session, timestamps: false });
        if (pinnedProducts.matchedCount !== row.items.length) throw new CommandError(409, "Pickup products changed during preparation");
        if (source.lines.length !== row.items.length || row.items.some(item => !source.lines.some(line => String(line.medicineId) === String(item.medicineId) && line.quantity === item.quantity && line.unitSnapshot?.baseUnit === item.baseUnit && line.unitSnapshot.version === item.unitVersion))) throw new CommandError(409, "Use a saved counter bill issued for exactly this pickup's medicines and quantities");
      }
      const balance = invoiceBalancePaise(invoice, true);
      if (source.lines.some(line => !line.pricingAllocations.length || line.pricingAllocations.some(lot => !lot.expiryDate || lot.expiryDate <= new Date()))) throw new CommandError(409, "A billed batch has expired. Review the parcel before handover");
      // A later exact-batch hold applies even when the parcel was billed earlier.
      // Pin the original lots to serialize handover with a simultaneous hold.
      const batchIds = [...new Set(source.lines.flatMap(line => line.batches.map(lot => String(lot.batchId))))];
      if (batchIds.length) {
        const batches = await MedicineBatch.updateMany({ _id: { $in: batchIds }, organizationId: scope.organizationId, locationId: scope.locationId, "saleControl.blocked": { $ne: true } },
          { $inc: { __v: 1 } }, { session, timestamps: false });
        if (batches.matchedCount !== batchIds.length) throw new CommandError(409, "A billed batch is on a sale hold or is unavailable. Review the parcel before handover");
      }
      if (balance.creditedPaise || balance.refundedPaise) throw new CommandError(409, "This bill has corrections. Review the parcel before using another bill");
      if (body.action === "collect" && (invoice.status !== "paid" || balance.balancePaise !== 0)) throw new CommandError(409, "Record the bill's payment before handing over this parcel");
      const pinned = await Invoice.updateOne({ _id: invoice._id, paymentRevision: invoice.paymentRevision }, { $inc: { __v: 1 } }, { session, timestamps: false });
      if (pinned.matchedCount !== 1 || await PharmacyPickup.exists({ invoiceId: invoice._id, _id: { $ne: row._id } }).session(session)) throw new CommandError(409, "This bill is already linked or changed. Review the current pickup");
      Object.assign(patch, body.action === "ready" ? { status: "ready", invoiceId: invoice._id, invoiceNumber: invoice.invoiceNumber, preparedBy: scope.actorId, readyAt: new Date() } : { status: "collected", collectedBy: scope.actorId, collectedAt: new Date() });
    } else Object.assign(patch, { status: "cancelled", cancelledBy: scope.actorId, cancelledAt: new Date() });
    const changed = await PharmacyPickup.updateOne({ _id: row._id, revision: expected, status: row.status }, { $set: patch, $inc: { revision: 1 } }, { session, runValidators: true });
    if (changed.modifiedCount !== 1) throw new CommandError(409, "Pickup changed while processing");
    await createWithSession(AuditLog, { organizationId: scope.organizationId, userId: scope.actorId, category: "ADMIN", action: `PHARMACY_PICKUP_${String(body.action).toUpperCase()}`, targetModel: "PharmacyPickup", targetId: row._id, details: { revision: expected + 1, invoiceId: patch.invoiceId || row.invoiceId } }, session);
    return id;
  }), { writeConcern: { w: "majority" } });
  const result = await PharmacyPickup.findOne({ _id: id, organizationId: scope.organizationId, locationId: scope.locationId }).select(pickupSelect).lean();
  if (!result) throw new CommandError(404, "Pickup not found");
  return staffView(result);
}
