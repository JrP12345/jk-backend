import { PharmacyDispense } from "../models/PharmacyDispense.ts";
import { Invoice } from "../models/Invoice.ts";
import { resolveStaffLocationGrant } from "./LocationAccessService.ts";
import { getEffectivePermissions } from "../utilities/permissions.ts";
import { pharmacyRequestAllows } from "./PharmacyCapabilityService.ts";
import type { FastifyRequest } from "fastify";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { Location } from "../models/Location.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { PharmacyOfflineAuthority } from "../models/PharmacyOfflineAuthority.ts";
import { PharmacyOfflineSnapshotPage } from "../models/PharmacyOfflineSnapshotPage.ts";
import { identifier, object, text, whole } from "../schemas/pharmacyPurchases.ts";
import { withTransaction, createWithSession } from "../utilities/transaction.ts";
import { requireStockTransaction } from "../utilities/pharmacyInventory.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { CommandError } from "./CommandReceiptService.ts";

export async function readMedicineSaleControls(req: FastifyRequest, id: string) {
  const query = object(req.query, ["locationId", "cursor", "organizationId", "organization_id"]), scope = await purchaseScope(req, query.locationId);
  const medicine = await Medicine.findOne({ _id: identifier(id), locationId: scope.locationId, deletedAt: null }).select("name saleControl").lean();
  if (!medicine) throw new CommandError(404, "Product not found at this branch");
  const lots = await MedicineBatch.find({ medicineId: medicine._id, locationId: scope.locationId, organizationId: scope.organizationId,
    ...(query.cursor ? { _id: { $gt: identifier(query.cursor) } } : {}) }).select("batchNumber expiryDate status saleControl").sort({ _id: 1 }).limit(26).maxTimeMS(5000).lean();
  return { medicineId: id, locationId: scope.locationId, name: medicine.name, saleControl: medicine.saleControl || null,
    batches: lots.slice(0, 25).map(lot => ({ id: String(lot._id), batchNumber: lot.batchNumber, expiryDate: lot.expiryDate, status: lot.status, saleControl: lot.saleControl || null })),
    nextCursor: lots.length > 25 ? String(lots[24]._id) : null };
}

export async function savePharmacySaleControl(req: FastifyRequest, id: string, kind: "product" | "batch") {
  const input = object(req.body, ["locationId", "expectedRevision", "blocked", "reason", "reviewReference", "confirmed", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, input.locationId), targetId = identifier(id), expectedRevision = whole(input.expectedRevision, "sale-control revision", Number.MAX_SAFE_INTEGER - 1);
  if (typeof input.blocked !== "boolean" || input.confirmed !== true) throw new CommandError(400, "Confirm the exact product/batch and the sale-control action");
  const reason = text(input.reason, "reason", 3, 500), reviewReference = text(input.reviewReference, "review reference", 3, 200);
  if (/[\p{Cc}\p{Cf}]/u.test(reason + reviewReference)) throw new CommandError(400, "Use plain text for sale-control evidence");
  return withTransaction(async session => {
    requireStockTransaction(session);
    const now = new Date();
    // Blocking is allowed even during exclusive offline ownership: safety controls
    // change no stock. Releasing is forbidden until that original PC reconciles.
    const branch = await Location.findOneAndUpdate({ _id: scope.locationId, organizationId: scope.organizationId,
      ...(!input.blocked ? { pharmacyOfflineOwner: { $exists: false } } : {}) },
    { $set: { pharmacySaleControlUpdatedAt: now }, $inc: { __v: 1 } }, { session, returnDocument: "after", timestamps: false });
    if (!branch) throw new CommandError(409, "Reconcile and close the original offline billing session before releasing a sale hold");
    const lot = kind === "batch" ? await MedicineBatch.findOne({ _id: targetId, locationId: scope.locationId, organizationId: scope.organizationId }).session(session) : null;
    if (kind === "batch" && !lot) throw new CommandError(404, "Batch not found at this branch");
    const medicine = await Medicine.findOne({ _id: lot?.medicineId || targetId, locationId: scope.locationId, deletedAt: null }).session(session);
    if (!medicine) throw new CommandError(404, "Product not found at this branch");
    const current = lot?.saleControl || (kind === "product" ? medicine.saleControl : undefined);
    if ((current?.revision || 0) !== expectedRevision) throw new CommandError(409, "Sale control changed; reload its current result before retrying");
    const control = { revision: expectedRevision + 1, blocked: input.blocked, reason, reviewReference, changedAt: now, changedBy: scope.actorId,
      ...(input.blocked ? { blockedAt: current?.blocked && current.blockedAt ? current.blockedAt : now } : {}) };
    const target = lot || medicine;
    target.set("saleControl", control); await target.save({ session });
    // Serializes a batch hold with clinical and billing-only product writes as well.
    if (lot) await Medicine.updateOne({ _id: medicine._id, locationId: scope.locationId }, { $inc: { __v: 1 } }, { session, timestamps: false });
    await createWithSession(AuditLog, { organizationId: scope.organizationId, userId: scope.actorId, action: "PHARMACY_SALE_CONTROL_CHANGED", category: "ADMIN",
      targetModel: lot ? "MedicineBatch" : "Medicine", targetId: target._id,
      details: { locationId: scope.locationId, medicineId: String(medicine._id), blocked: input.blocked, revision: control.revision, reason, reviewReference } }, session);
    return { id: String(target._id), medicineId: String(medicine._id), locationId: scope.locationId, saleControl: control,
      offlineNotice: branch.pharmacyOfflineOwner ? "An offline PC owns this branch. Contact its operator immediately. It will stop new issuance when the authenticated safety check reaches it; disconnected PCs cannot receive new holds." : null };
  }, { writeConcern: { w: "majority" } });
}

/** Authenticated stop signal, separate from immutable already-issued receipt import. */
export async function readOfflineSaleControlStatus(req: FastifyRequest, locationId: string, authorityId: string) {
  if (!/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(authorityId)) throw new CommandError(400, "Invalid original offline authority");
  const scope = await purchaseScope(req, locationId);
  const authority = await PharmacyOfflineAuthority.findOne({ organizationId: scope.organizationId, locationId, authorityId }).select("state checkoutActivatedAt validUntil").lean();
  const manifest = await PharmacyOfflineSnapshotPage.findOne({ organizationId: scope.organizationId, locationId, authorityId, page: -1 }).select("payload sha256").lean();
  if (!authority || !manifest) throw new CommandError(404, "Original offline preparation is unavailable");
  const branch = await Location.findOne({ _id: locationId, organizationId: scope.organizationId }).select("pharmacyOfflineOwner pharmacySaleControlUpdatedAt").lean();
  const preparedAt = new Date(JSON.parse(manifest.payload).preparedAt), now = new Date();
  if (!Number.isFinite(preparedAt.getTime())) throw new CommandError(409, "Original offline preparation needs review");
  return { authorityId, manifestDigest: manifest.sha256, checkedAt: now.toISOString(), controlsUpdatedAt: branch?.pharmacySaleControlUpdatedAt?.toISOString() || null,
    continueIssuance: Boolean(branch?.pharmacyOfflineOwner === authorityId && authority.state === "held" && authority.checkoutActivatedAt && authority.validUntil > now &&
      (!branch.pharmacySaleControlUpdatedAt || branch.pharmacySaleControlUpdatedAt <= preparedAt)) };
}

/** Read-only recall trace. Candidate matching never applies a hold or rewrites stock. */
export async function readRecallImpact(req: FastifyRequest, id: string) {
  const query = object(req.query, ["locationId", "cursor", "supplyCursor", "batchId", "organizationId", "organization_id"]), scope = await purchaseScope(req, query.locationId);
  if (req.user?.role !== "root" && !(await getEffectivePermissions(req.user!.role, req.user!.organization_id, req.user!.authVersion, true)).has("MANAGE_ORGANIZATION")) throw new CommandError(403, "Recall impact requires organization-owner authority");
  const grant = req.user?.role === "root" ? undefined : await resolveStaffLocationGrant(scope.actorId, scope.organizationId, req.user!.role, true);
  return withTransaction(async session => {
    requireStockTransaction(session);
    const product = await Medicine.findOne({ _id: identifier(id), locationId: scope.locationId }).select("name globalProductId barcodes").session(session).lean();
    if (!product) throw new CommandError(404, "Product not found at this branch");
    const sourceLot = query.batchId ? await MedicineBatch.findOne({ _id: identifier(query.batchId), medicineId: product._id, organizationId: scope.organizationId, locationId: scope.locationId }).select("batchNumber").session(session).lean() : null;
    if (query.batchId && !sourceLot) throw new CommandError(404, "Reviewed source batch not found");
    const branches = await Location.find({ organizationId: scope.organizationId, isActive: { $ne: false }, ...(grant ? { _id: { $in: grant } } : {}) }).select("name").limit(101).session(session).lean();
    if (branches.length > 100) throw new CommandError(409, "Recall impact exceeds 100 accessible active branches; review a smaller branch scope");
    const identity = [{ _id: product._id }, ...(product.globalProductId ? [{ globalProductId: product.globalProductId }] : []), ...(product.barcodes?.length ? [{ barcodes: { $in: product.barcodes } }] : [])];
    const candidates = await Medicine.find({ locationId: { $in: branches.map(row => row._id) }, $or: identity, ...(query.cursor ? { _id: { $gt: identifier(query.cursor) } } : {}) }).select("name locationId globalProductId stockQuantity deletedAt saleControl").sort({ _id: 1 }).limit(26).maxTimeMS(3000).session(session).lean();
    const page = candidates.slice(0, 25), ids = page.map(row => row._id);
    const lots = await MedicineBatch.find({ medicineId: { $in: ids }, organizationId: scope.organizationId, locationId: { $in: branches.map(row => row._id) }, ...(sourceLot ? { batchNumber: sourceLot.batchNumber } : {}) }).select("medicineId locationId batchNumber quantity status saleControl").limit(2001).maxTimeMS(3000).session(session).lean();
    if (lots.length > 2000 || lots.some(lot => !Number.isSafeInteger(lot.quantity) || lot.quantity < 0)) throw new CommandError(409, "Recall stock exceeds its safe read budget or needs reconciliation");
    const canTraceBills = await pharmacyRequestAllows(req, "viewSales");
    const supplies = canTraceBills ? await PharmacyDispense.find({ organizationId: scope.organizationId, locationId: { $in: branches.map(row => row._id) }, kind: "pharmacy", lines: { $elemMatch: { medicineId: { $in: ids }, ...(sourceLot ? { $or: [{ "batches.batchNumber": sourceLot.batchNumber }, { "pricingAllocations.batchNumber": sourceLot.batchNumber }] } : {}) } }, ...(query.supplyCursor ? { _id: { $gt: identifier(query.supplyCursor) } } : {}) }).select("invoiceId locationId inventoryMode lines.medicineId lines.quantity lines.batches lines.pricingAllocations createdAt").sort({ _id: 1 }).limit(26).maxTimeMS(3000).session(session).lean() : [];
    const supplyPage = supplies.slice(0, 25);
    const supplyInvoiceIds = [...new Set(supplyPage.map(row => row.invoiceId).filter(Boolean))];
    const invoiceRows = supplyInvoiceIds.length
      ? await Invoice.find({ _id: { $in: supplyInvoiceIds }, organizationId: scope.organizationId }).select("invoiceNumber").session(session).lean()
      : [];
    const invoiceNumberMap = new Map(invoiceRows.map(inv => [String(inv._id), inv.invoiceNumber]));
    return { medicineId: id, locationId: scope.locationId, batchNumber: sourceLot?.batchNumber || null, canTraceBills,
      coverage: "This candidate page covers accessible active branches and retained retail supplies. Barcode candidates need manual identity review. Unlinked local products, inactive branches and clinical supplies require separate review. Counts are physical; holds do not dispose stock.",
      products: page.map(row => { const matched = lots.filter(lot => String(lot.medicineId) === String(row._id) && String(lot.locationId) === String(row.locationId)); const units = matched.reduce((sum, lot) => sum + BigInt(lot.quantity), 0n); if (units > BigInt(Number.MAX_SAFE_INTEGER)) throw new CommandError(409, "Recall quantity exceeds safe precision"); return { medicineId: String(row._id), locationId: String(row.locationId), branch: branches.find(b => String(b._id) === String(row.locationId))!.name, name: row.name, match: String(row._id) === id ? "selected" : product.globalProductId && String(row.globalProductId) === String(product.globalProductId) ? "catalogue identity" : "barcode candidate: verify identity", physicalUnits: Number(units), archived: Boolean(row.deletedAt), blocked: row.saleControl?.blocked === true, batchCount: matched.length }; }),
      nextCursor: candidates.length > 25 ? String(page.at(-1)!._id) : null,
      supplies: supplyPage.map(row => ({ id: String(row._id), invoiceId: String(row.invoiceId), ...(invoiceNumberMap.get(String(row.invoiceId)) ? { invoiceNumber: invoiceNumberMap.get(String(row.invoiceId)) } : {}), locationId: String(row.locationId), suppliedAt: row.createdAt, lines: row.lines.filter(line => ids.some(id => String(id) === String(line.medicineId))).flatMap(line => sourceLot ? (row.inventoryMode === "billing_only" ? line.pricingAllocations : line.batches).filter(lot => lot.batchNumber === sourceLot.batchNumber).map(lot => ({ medicineId: String(line.medicineId), quantity: lot.quantity, batchNumber: lot.batchNumber })) : [{ medicineId: String(line.medicineId), quantity: line.quantity, batchNumber: null }]) })),
      nextSupplyCursor: supplies.length > 25 ? String(supplies[24]._id) : null };
  }, { readConcern: { level: "snapshot" } });
}
