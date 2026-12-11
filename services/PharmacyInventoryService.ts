import { recordDocumentSaveAudit } from "../utilities/auditPlugin.ts";
import mongoose from "mongoose";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { PharmacyStockReservation } from "../models/PharmacyStockReservation.ts";
import { prepareRestrictedSupply, recordRestrictedSupply, type RestrictedSupplyContext } from "./PharmacyRestrictedSupply.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { PharmacyInventoryError, requireStockTransaction, stockRevisionFilter } from "../utilities/pharmacyInventory.ts";
import { appendStockMovement } from "./PharmacyStockMovementService.ts";
import { pinActivePharmacyLocation } from "../utilities/pharmacyCapability.ts";
import { validateCapturedLot, createCapturedLotValidator } from "../utilities/pharmacyLot.ts";
import { Location } from "../models/Location.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { requireTrackedInventory } from "../utilities/pharmacyInventoryMode.ts";
import { assertSaleAllowed, saleBlocked } from "../utilities/pharmacySaleControl.ts";
export { PharmacyInventoryError } from "../utilities/pharmacyInventory.ts";

const counterProof = Symbol("counter-stock");
export type CounterStockPreparation = Readonly<{ [counterProof]: true }>;
type CounterMedicine = InstanceType<typeof Medicine>;
type CounterBatch = InstanceType<typeof MedicineBatch>;
type CounterBatchWrite = { batch: CounterBatch; beforeQuantity: number; beforeStatus: CounterBatch["status"] };
type CounterBatchWrites = Map<string, CounterBatchWrite>;
export type CounterBatchAllocation = { batchId: string; quantity: number };
const counterPreparations = new WeakMap<CounterStockPreparation, {
  medicine: CounterMedicine; batches: CounterBatch[]; quantity: number; locationId: string;
  session: mongoose.ClientSession; transaction: object; locationPin?: { done: boolean }; batchWrites?: CounterBatchWrites;
  selectedAllocations?: CounterBatchAllocation[];
}>();

function transactionIdentity(session: mongoose.ClientSession): object {
  // The installed driver replaces this runtime object on every startTransaction,
  // including retries. Its public serverSession number advances only on first I/O.
  const identity: unknown = Reflect.get(session, "transaction");
  if (!identity || typeof identity !== "object") throw new PharmacyInventoryError("Transaction identity is unavailable; refresh the sale");
  return identity;
}

/** Fresh read shared by pricing and allocation. No client/cache evidence is accepted. */
export async function prepareCounterStock(medicine: CounterMedicine, scope: { organizationId: string; locationId: string }, quantity: number, session: mongoose.ClientSession | null, retain = false, validateLot = createCapturedLotValidator(), batchAllocations?: CounterBatchAllocation[]) {
  const inventory = await MedicineBatch.find({ medicineId: medicine._id }).sort({ expiryDate: 1, receivedAt: 1, _id: 1 }).limit(5001).session(session);
  return prepareCounterInventory(medicine, scope, quantity, session, retain, validateLot, inventory, undefined, undefined, batchAllocations);
}

export async function loadActiveReservedBatchMap(params: {
  organizationId: string;
  locationId: string;
  medicineIds: Array<string | mongoose.Types.ObjectId>;
  excludeSourceId?: string;
  session?: mongoose.ClientSession | null;
}) {
  const { organizationId, locationId, medicineIds, excludeSourceId, session } = params;
  const reservedByBatch = new Map<string, number>();
  if (!medicineIds.length) return reservedByBatch;
  const rows = await PharmacyStockReservation.find({
    organizationId,
    locationId,
    medicineId: { $in: medicineIds },
    status: "active",
    expiresAt: { $gt: new Date() },
    ...(excludeSourceId && mongoose.isValidObjectId(excludeSourceId)
      ? { sourceId: { $ne: new mongoose.Types.ObjectId(excludeSourceId) } }
      : {}),
  })
    .select("batchId quantity")
    .session(session ?? null)
    .lean();
  for (const row of rows) {
    const key = String(row.batchId);
    reservedByBatch.set(key, (reservedByBatch.get(key) ?? 0) + Number(row.quantity || 0));
  }
  return reservedByBatch;
}

/** Read the usual counter cart in one bounded query, preserving the per-product review limit. */
export async function createCounterStockPreparer(medicines: CounterMedicine[], scope: { organizationId: string; locationId: string }, session: mongoose.ClientSession | null, retain = false, validateLot = createCapturedLotValidator(), batchPersistence = false, auditAuthority?: { actorId: string; organizationId: string }, excludeReservationSourceId?: string) {
  if (batchPersistence && (!retain || !auditAuthority || auditAuthority.organizationId !== scope.organizationId || !mongoose.isValidObjectId(auditAuthority.actorId))) throw new PharmacyInventoryError("Counter batch writes require the original actor and organization");
  const inventory = medicines.length > 1 ? await MedicineBatch.find({ medicineId: { $in: medicines.map(medicine => medicine._id) } }).sort({ expiryDate: 1, receivedAt: 1, _id: 1 }).limit(5001).session(session) : null;
  const reservedByBatch = await loadActiveReservedBatchMap({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
    medicineIds: medicines.map(m => m._id),
    excludeSourceId: excludeReservationSourceId,
    session,
  });
  // A truncated shared result must never be interpreted as complete stock. Large
  // histories retain the existing individual bounded reads and reconciliation.
  const grouped = inventory && inventory.length <= 5000 ? new Map<string, CounterBatch[]>() : null;
  if (grouped) for (const lot of inventory!) {
    const id = String(lot.medicineId), rows = grouped.get(id) || [];
    rows.push(lot); grouped.set(id, rows);
  }
  const owned = new Set(medicines), locationPin = { done: false };
  const transaction = session?.inTransaction() ? transactionIdentity(session) : null;
  const batchWrites = retain && batchPersistence ? new Map<string, CounterBatchWrite>() : undefined;
  const prepare = async (medicine: CounterMedicine, quantity: number, batchAllocations?: CounterBatchAllocation[]) => {
    if (!owned.has(medicine) || session && (!session.inTransaction() || transaction !== transactionIdentity(session))) throw new PharmacyInventoryError("Counter stock read changed; refresh the sale");
    const rows = grouped ? grouped.get(String(medicine._id)) || [] : await MedicineBatch.find({ medicineId: medicine._id }).sort({ expiryDate: 1, receivedAt: 1, _id: 1 }).limit(5001).session(session);
    return prepareCounterInventory(medicine, scope, quantity, session, retain, validateLot, rows, locationPin, batchWrites, batchAllocations, reservedByBatch);
  };
  return Object.assign(prepare, { commitBatches: async () => {
    if (!batchWrites?.size) return;
    requireStockTransaction(session);
    if (transaction !== transactionIdentity(session)) throw new PharmacyInventoryError("Counter stock transaction changed; refresh the sale");
    const writes = [...batchWrites.values()], changedAt = new Date();
    for (const { batch } of writes) { batch.updatedAt = changedAt; await batch.validate(); }
    const saved = await MedicineBatch.bulkWrite(writes.map(({ batch, beforeQuantity, beforeStatus }) => ({ updateOne: {
      filter: { _id: batch._id, medicineId: batch.medicineId, locationId: batch.locationId, organizationId: batch.organizationId, quantity: beforeQuantity, status: beforeStatus },
      update: { $set: { quantity: batch.quantity, status: batch.status, updatedAt: changedAt } }, timestamps: false,
    } })), { session, ordered: true });
    if (saved.matchedCount !== writes.length || saved.modifiedCount !== writes.length) throw new PharmacyInventoryError("Counter batch stock changed; refresh the sale");
    // bulkWrite has no document save hooks. Explicitly retain the same required
    // redacted, chained audit records inside this transaction, in serial order.
    for (const { batch } of writes) { batch.$session(session); await recordDocumentSaveAudit(batch, auditAuthority); }
    batchWrites.clear();
  } });
}

function prepareCounterInventory(medicine: CounterMedicine, scope: { organizationId: string; locationId: string }, quantity: number, session: mongoose.ClientSession | null, retain: boolean, validateLot: ReturnType<typeof createCapturedLotValidator>, inventory: CounterBatch[], locationPin?: { done: boolean }, batchWrites?: CounterBatchWrites, batchAllocations?: CounterBatchAllocation[], reservedByBatch?: Map<string, number>) {
  assertSaleAllowed(medicine);
  if (String(medicine.locationId) !== scope.locationId || medicine.deletedAt) throw new PharmacyInventoryError("Medicine is not assigned to the selected location", 404);
  if (!inventory.length || inventory.length > 5000 || inventory.some(lot => lot.lotVersion !== 1 || String(lot.locationId) !== scope.locationId || String(lot.organizationId) !== scope.organizationId)) throw new CommandError(409, "Counter stock needs captured owned lots within the review bound");
  for (const lot of inventory) validateLot(lot, medicine.unitDefinition, scope.organizationId);
  if (!Number.isSafeInteger(medicine.stockQuantity) || medicine.stockQuantity < 0 || inventory.reduce((sum, lot) => sum + BigInt(lot.quantity), 0n) !== BigInt(medicine.stockQuantity)) throw new CommandError(409, "Counter lot and aggregate stock do not reconcile");
  const now = new Date(), batches = inventory.filter(batch => !saleBlocked(batch) && batch.status === "active" && batch.expiryDate > now && batch.quantity > 0);
  const availQty = (batch: CounterBatch) => Math.max(0, batch.quantity - (reservedByBatch?.get(String(batch._id)) ?? 0));
  const selected: Array<{ batch: CounterBatch; quantity: number }> = [];
  if (batchAllocations?.length) {
    const byId = new Map(batches.map(batch => [String(batch._id), batch]));
    const seen = new Set<string>();
    let sum = 0;
    for (const allocation of batchAllocations) {
      if (!Number.isSafeInteger(allocation.quantity) || allocation.quantity <= 0 || seen.has(allocation.batchId)) {
        throw new CommandError(400, `Invalid batch allocation quantity for ${medicine.name}`);
      }
      seen.add(allocation.batchId);
      const batch = byId.get(allocation.batchId);
      if (!batch || availQty(batch) < allocation.quantity) {
        throw new CommandError(409, `Selected batch for ${medicine.name} is unavailable, expired, blocked, reserved, or has insufficient stock`);
      }
      selected.push({ batch, quantity: allocation.quantity });
      sum += allocation.quantity;
    }
    if (sum !== quantity) {
      throw new CommandError(400, `Allocated batch quantities (${sum}) must match requested quantity (${quantity}) for ${medicine.name}`);
    }
  } else {
    let remaining = quantity;
    for (const batch of batches) {
      if (!remaining) break;
      const avail = availQty(batch);
      if (avail <= 0) continue;
      const take = Math.min(remaining, avail); selected.push({ batch, quantity: take }); remaining -= take;
    }
    if (remaining) throw new CommandError(409, "Insufficient eligible batch stock; refresh the sale");
  }
  let preparation: CounterStockPreparation | undefined;
  if (retain) {
    requireStockTransaction(session);
    preparation = Object.freeze({ [counterProof]: true as const });
    counterPreparations.set(preparation, {
      medicine, batches, quantity, locationId: scope.locationId, session: session!, transaction: transactionIdentity(session!), locationPin, batchWrites,
      ...(batchAllocations?.length ? { selectedAllocations: selected.map(row => ({ batchId: String(row.batch._id), quantity: row.quantity })) } : {}),
    });
  }
  return { selected, preparation };
}

function consumeCounterPreparation(proof: CounterStockPreparation, medicineId: string, locationId: string, quantity: number, session: mongoose.ClientSession) {
  const prepared = counterPreparations.get(proof);
  // A proof is single-use and cannot survive driver retry, commit, another bill or branch.
  counterPreparations.delete(proof);
  // The driver replaces this object at startTransaction; its server txn number advances lazily.
  if (!prepared || prepared.session !== session || !session.inTransaction() || prepared.transaction !== transactionIdentity(session) || String(prepared.medicine._id) !== medicineId || prepared.locationId !== locationId || prepared.quantity !== quantity) throw new PharmacyInventoryError("Counter stock preparation changed; refresh the sale");
  return prepared;
}

export interface DispenseAuditContext extends RestrictedSupplyContext {
  organizationId?: string | mongoose.Types.ObjectId;
  patientId?: string | mongoose.Types.ObjectId;
  patientName?: string;
  patientAddress?: string;
  patientPhone?: string;
  doctorId?: string | mongoose.Types.ObjectId;
  doctorName?: string;
  doctorRegNumber?: string;
  prescriptionId?: string | mongoose.Types.ObjectId;
  encounterId?: string | mongoose.Types.ObjectId;
  invoiceId?: string | mongoose.Types.ObjectId;
  dispensedBy?: string | mongoose.Types.ObjectId;
  dispensedByName?: string;
  notes?: string;
  wholesaleSupply?: {
    billedQuantity: number;
    freeQuantity: number;
    schemeLabel?: string;
  };
}

export interface BatchAddInput {
  medicineId: string;
  locationId: string;
  batchNumber: string;
  expiryDate: string | Date;
  quantity: number;
  purchaseCost: number;
  sellingPrice: number;
  mrp?: number;
  hsnCode?: string;
  gstRate?: number;
  unlinkedInwardReason?: string;
}

export async function addBatchToMedicine(input: BatchAddInput): Promise<any> {
  const expDate = new Date(input.expiryDate);
  if (isNaN(expDate.getTime())) {
    throw new PharmacyInventoryError("Invalid expiration date", 400);
  }

  const batchNumber = typeof input.batchNumber === "string" ? input.batchNumber.trim() : "";
  if (!batchNumber) throw new PharmacyInventoryError("Batch number is required", 400);
  if (!Number.isSafeInteger(input.quantity) || input.quantity <= 0) throw new PharmacyInventoryError("Quantity must be a positive safe integer", 400);
  if (!Number.isFinite(input.purchaseCost) || input.purchaseCost < 0 || !Number.isFinite(input.sellingPrice) || input.sellingPrice < 0) {
    throw new PharmacyInventoryError("Batch prices must be non-negative finite numbers", 400);
  }
  if (input.mrp !== undefined && (!Number.isFinite(input.mrp) || input.mrp < 0)) {
    throw new PharmacyInventoryError("MRP must be a non-negative finite number", 400);
  }
  return withTransaction(async (session) => {
    requireStockTransaction(session);
    const queryOptions = session ? { session } : undefined;
    const medicine = await Medicine.findOne({ _id: input.medicineId, deletedAt: null }, null, queryOptions);
    if (!medicine) {
      throw new PharmacyInventoryError("Medicine record not found", 404);
    }
    if (medicine.locationId.toString() !== input.locationId) {
      throw new PharmacyInventoryError("Medicine is not assigned to the selected location", 404);
    }
    await requireTrackedInventory(input.locationId, session);
    if (medicine.retailNonLot) {
      throw new PharmacyInventoryError("General merchandise without batch details cannot receive physical stock batches", 409);
    }
    if (!Number.isSafeInteger(medicine.stockQuantity) || medicine.stockQuantity < 0 ||
        !Number.isSafeInteger(medicine.stockQuantity + input.quantity)) {
      throw new PharmacyInventoryError("Resulting stock must be a non-negative safe integer; review inventory");
    }
    const revisionFilter = stockRevisionFilter(medicine.stockRevision ?? 0);

    if (await MedicineBatch.exists({ medicineId: medicine._id, lotVersion: 1 }).session(session)) throw new PharmacyInventoryError("Use explicit stock receipts for this product; legacy inward cannot mix with captured lot units");

    const duplicateBatch = await MedicineBatch.findOne(
      { medicineId: input.medicineId, locationId: input.locationId, batchNumber },
      null,
      queryOptions
    );
    if (duplicateBatch) throw new PharmacyInventoryError("A batch with this number already exists for the medicine");

    const batch = await createWithSession(
      MedicineBatch,
      {
        medicineId: input.medicineId,
        locationId: input.locationId,
        batchNumber,
        expiryDate: expDate,
        quantity: input.quantity,
        purchaseCost: input.purchaseCost,
        sellingPrice: input.sellingPrice,
        mrp: input.mrp,
        hsnCode: input.hsnCode || medicine.get("hsnCode") || "3004",
        gstRate: input.gstRate !== undefined ? input.gstRate : (medicine.get("gstRate") ?? 5),
        status: expDate < new Date() ? "expired" : "active",
      },
      session
    );

    const updated = await Medicine.findOneAndUpdate(
      { _id: input.medicineId, locationId: input.locationId, deletedAt: null,
        stockQuantity: medicine.stockQuantity, ...revisionFilter },
      { $inc: { stockQuantity: input.quantity, stockRevision: 1 },
        $set: { stockLedgerStartedAt: medicine.stockLedgerStartedAt || new Date() } },
      { returnDocument: "after", ...queryOptions }
    );
    if (!updated) throw new PharmacyInventoryError("Medicine unavailable or stock changed; review inventory");
    await appendStockMovement(medicine, "receipt", medicine.stockQuantity + input.quantity, [{
      batchId: batch._id, beforeQuantity: 0, afterQuantity: input.quantity, quantityDelta: input.quantity,
    }], session, { notes: input.unlinkedInwardReason });

    await pinActivePharmacyLocation(input.locationId, session, true, true);
    return batch;
  });
}

/**
 * Dispense medicine using FEFO (First-Expired, First-Out) strategy.
 * Automatically selects nearest-expiring non-expired active batch.
 */
export async function dispenseMedicineFEFO(
  medicineId: string,
  locationId: string,
  dispenseQuantity: number,
  existingSession?: mongoose.ClientSession | null,
  auditContext?: DispenseAuditContext,
  counterPreparation?: CounterStockPreparation,
): Promise<{ dispensedBatches: Array<{ batchId: string; batchNumber: string; quantity: number }>; totalCost: number;
  pricedAllocations: Array<{ batchId?: string; batchNumber: string; expiryDate: Date; quantity: number; unitPrice: number; hsnCode: string; gstRate?: number }> }> {
  if (!Number.isSafeInteger(dispenseQuantity) || dispenseQuantity <= 0) {
    throw new PharmacyInventoryError("Dispense quantity must be a positive safe integer", 400);
  }

  const execute = async (session: mongoose.ClientSession | null) => {
    requireStockTransaction(session);
    const queryOptions = session ? { session } : undefined;
    const prepared = counterPreparation ? consumeCounterPreparation(counterPreparation, medicineId, locationId, dispenseQuantity, session!) : undefined;
    const pinLocation = async () => {
      // The first allocation pins branch/product authority for the entire shared
      // transaction. A retry gets a new preparer; the outer issue also rechecks it.
      if (prepared?.locationPin?.done) return;
      await pinActivePharmacyLocation(locationId, session, true, true);
      if (prepared?.locationPin) prepared.locationPin.done = true;
    };
    const medicine = prepared?.medicine || await Medicine.findOne({ _id: medicineId, deletedAt: null }, null, queryOptions);
    if (!medicine) {
      throw new PharmacyInventoryError("Medicine record not found", 404);
    }
    assertSaleAllowed(medicine);
    if (medicine.locationId.toString() !== locationId) {
      throw new PharmacyInventoryError("Medicine is not assigned to the selected location", 404);
    }
    if (!Number.isSafeInteger(medicine.stockQuantity) || medicine.stockQuantity < 0) {
      throw new PharmacyInventoryError("Invalid medicine stock; review inventory");
    }
    if (medicine.stockQuantity < dispenseQuantity) {
      throw new PharmacyInventoryError(`Insufficient stock. Required: ${dispenseQuantity}, Available: ${medicine.stockQuantity}`, 409);
    }
    const revisionFilter = stockRevisionFilter(medicine.stockRevision ?? 0);
    // Every dispense passes through seller-licence, premises, channel, and restricted-supply verification.
    const restricted = await prepareRestrictedSupply(medicineId, locationId, dispenseQuantity, auditContext);

    const now = new Date();
    const batches = prepared ? prepared.batches.filter(batch => !saleBlocked(batch) && (batch as any).stockOwnership !== "consignment" && batch.status === "active" && batch.expiryDate > now && batch.quantity > 0) : await MedicineBatch.find({
      medicineId,
      locationId,
      stockOwnership: { $ne: "consignment" },
      "saleControl.blocked": { $ne: true },
      status: "active",
      expiryDate: { $gt: now },
      quantity: { $gt: 0 },
    }).sort({ expiryDate: 1, receivedAt: 1, _id: 1 }).session(session);

    if (!prepared && batches.some(batch => batch.lotVersion === 1)) {
      const location = await Location.findById(locationId).select("organizationId").session(session);
      if (!location || !medicine.unitDefinition) throw new PharmacyInventoryError("Captured lot ownership or units need inventory review");
      for (const batch of batches) validateCapturedLot(batch, medicine.unitDefinition, String(location.organizationId));
    }

    if (batches.length === 0) {
      // Any batch history establishes structured stock, including depleted,
      // expired or incorrectly located records. Never bypass it via aggregate stock.
      if (await MedicineBatch.exists({ medicineId }).session(session)) {
        throw new PharmacyInventoryError("Insufficient eligible batch stock; review inventory", 400);
      }
      if (!medicine.expiryDate || !Number.isFinite(new Date(medicine.expiryDate).getTime())) {
        throw new PharmacyInventoryError("Cannot dispense medicine with unknown expiry; review inventory", 400);
      }
      if (new Date(medicine.expiryDate) <= now) {
        throw new PharmacyInventoryError(`Cannot dispense expired medicine ${medicine.name}`, 400);
      }
      if (!Number.isFinite(medicine.price) || medicine.price < 0) {
        throw new PharmacyInventoryError("Invalid medicine price; review inventory");
      }
    } else if (batches.some(batch => !Number.isSafeInteger(batch.quantity) ||
        !Number.isFinite(batch.sellingPrice) || batch.sellingPrice < 0)) {
      throw new PharmacyInventoryError("Invalid medicine batch quantity or price; review inventory");
    }

    // A medicine without batch records is an older aggregate-only record. Preserve that
    // existing storage mode, but never partially consume a structured batch inventory.
    const originalBatchQuantities = batches.map((batch) => ({
      batch,
      quantity: batch.quantity,
      status: batch.status,
    }));

    if (batches.length === 0) {
      const updated = await Medicine.findOneAndUpdate(
        { _id: medicineId, locationId, deletedAt: null, stockQuantity: medicine.stockQuantity, ...revisionFilter },
        { $inc: { stockQuantity: -dispenseQuantity, stockRevision: 1 },
          $set: { stockLedgerStartedAt: medicine.stockLedgerStartedAt || new Date() } },
        { returnDocument: "after", ...queryOptions }
      );
      if (!updated) {
        throw new PharmacyInventoryError(`Insufficient stock or concurrent modification for medicine ${medicine.name}`, 409);
      }
      await recordRestrictedSupply(restricted, [{ batchNumber: medicine.batchNumber || "", expiryDate: medicine.expiryDate || undefined, quantity: dispenseQuantity }]);
      await appendStockMovement(medicine, auditContext?.movementKind || "dispense", medicine.stockQuantity - dispenseQuantity, [], session,
        { actorId: auditContext?.dispensedBy ? String(auditContext.dispensedBy) : undefined, reason: auditContext?.movementKind === "challan_out" ? "challan_out" : undefined, disposition: auditContext?.movementKind === "challan_out" ? "challan_out" : undefined, notes: auditContext?.notes, wholesaleSupply: auditContext?.wholesaleSupply });
      const storedTax = await Medicine.findOne({ _id: medicine._id, locationId }).select("hsnCode gstRate").lean().session(session);
      await pinLocation();
      return { dispensedBatches: [], totalCost: dispenseQuantity * medicine.price, pricedAllocations: [{
        batchNumber: medicine.batchNumber || "", expiryDate: medicine.expiryDate!, quantity: dispenseQuantity,
        unitPrice: medicine.price, hsnCode: storedTax?.hsnCode || "", gstRate: storedTax?.gstRate,
      }] };
    }

    const orgIdStr = auditContext?.organizationId ? String(auditContext.organizationId) : undefined;
    const directReservedByBatch = !prepared && batches.length > 0 && orgIdStr
      ? await loadActiveReservedBatchMap({ organizationId: orgIdStr, locationId, medicineIds: [medicineId], excludeSourceId: (auditContext as { reservationSourceId?: string } | undefined)?.reservationSourceId, session })
      : undefined;
    const availForDirectBatch = (batch: CounterBatch) => Math.max(0, batch.quantity - (directReservedByBatch?.get(String(batch._id)) ?? 0));
    const structuredQuantity = prepared
      ? batches.reduce((total, batch) => total + batch.quantity, 0)
      : batches.reduce((total, batch) => total + availForDirectBatch(batch), 0);
    if (structuredQuantity < dispenseQuantity) {
      throw new PharmacyInventoryError(`Insufficient batch stock. Required: ${dispenseQuantity}, Available: ${structuredQuantity}`, 409);
    }

    const allocationsToDeduct: Array<{ batch: CounterBatch; quantity: number }> = [];
    if (prepared?.selectedAllocations?.length) {
      const byBatchId = new Map(batches.map(batch => [String(batch._id), batch]));
      for (const wanted of prepared.selectedAllocations) {
        const target = byBatchId.get(wanted.batchId);
        if (!target || target.quantity < wanted.quantity) {
          throw new PharmacyInventoryError(`Selected batch for ${medicine.name} has insufficient stock; refresh the sale`, 409);
        }
        allocationsToDeduct.push({ batch: target, quantity: wanted.quantity });
      }
    } else {
      let remainingToDispense = dispenseQuantity;
      for (const batch of batches) {
        if (remainingToDispense <= 0) break;
        const cap = prepared ? batch.quantity : availForDirectBatch(batch);
        if (cap <= 0) continue;
        const qtyFromThisBatch = Math.min(cap, remainingToDispense);
        allocationsToDeduct.push({ batch, quantity: qtyFromThisBatch });
        remainingToDispense -= qtyFromThisBatch;
      }
      if (remainingToDispense !== 0) {
        throw new PharmacyInventoryError("Unable to allocate the requested quantity from medicine batches", 409);
      }
    }

    const dispensedBatches: Array<{ batchId: string; batchNumber: string; quantity: number }> = [];
    let totalCost = 0;
    // Read before saving hydrated batches, since save may persist schema defaults.
    const storedTaxRows = prepared ? batches : await MedicineBatch.find({ _id: { $in: batches.map(batch => batch._id) }, medicineId, locationId })
      .select("hsnCode gstRate").lean().session(session);

    for (const { batch, quantity: qtyFromThisBatch } of allocationsToDeduct) {
      const beforeQuantity = batch.quantity, beforeStatus = batch.status;
      batch.quantity -= qtyFromThisBatch;
      if (batch.quantity === 0) batch.status = "depleted";
      if (prepared?.batchWrites) prepared.batchWrites.set(String(batch._id), { batch, beforeQuantity, beforeStatus });
      else await batch.save(queryOptions);

      dispensedBatches.push({
        batchId: batch._id.toString(),
        batchNumber: batch.batchNumber,
        quantity: qtyFromThisBatch,
      });
      totalCost += qtyFromThisBatch * batch.sellingPrice;
    }

    const updated = await Medicine.findOneAndUpdate(
      { _id: medicineId, locationId, deletedAt: null, stockQuantity: medicine.stockQuantity, ...revisionFilter },
      { $inc: { stockQuantity: -dispenseQuantity, stockRevision: 1 },
        $set: { stockLedgerStartedAt: medicine.stockLedgerStartedAt || new Date() } },
      { returnDocument: "after", ...queryOptions }
    );
    if (!updated) {
      throw new PharmacyInventoryError(`Insufficient stock or concurrent modification for medicine ${medicine.name}`, 409);
    }

    await recordRestrictedSupply(restricted, dispensedBatches.map(lot => ({ ...lot, expiryDate: batches.find(batch => String(batch._id) === lot.batchId)!.expiryDate })));

    await appendStockMovement(medicine, auditContext?.movementKind || "dispense", medicine.stockQuantity - dispenseQuantity,
      originalBatchQuantities.filter(original => original.quantity !== original.batch.quantity).map(original => ({
        batchId: original.batch._id, beforeQuantity: original.quantity, afterQuantity: original.batch.quantity,
        quantityDelta: original.batch.quantity - original.quantity,
      })), session, { actorId: auditContext?.dispensedBy ? String(auditContext.dispensedBy) : undefined, reason: auditContext?.movementKind === "challan_out" ? "challan_out" : undefined, disposition: auditContext?.movementKind === "challan_out" ? "challan_out" : undefined, notes: auditContext?.notes, wholesaleSupply: auditContext?.wholesaleSupply });
    // Lean reads preserve missing legacy tax fields; hydrated schema defaults must not become tax evidence.
    await pinLocation();
    return { dispensedBatches, totalCost, pricedAllocations: dispensedBatches.map(allocation => {
      const batch = batches.find(batch => String(batch._id) === allocation.batchId)!;
      const storedTax = storedTaxRows.find(row => String(row._id) === allocation.batchId);
      return { ...allocation, expiryDate: batch.expiryDate, unitPrice: batch.sellingPrice, hsnCode: storedTax?.hsnCode || "", gstRate: storedTax?.gstRate };
    }) };
  };

  return existingSession ? execute(existingSession) : withTransaction(execute);
}

/**
 * Get expiring medicine batches within N days.
 */
export async function getExpiringBatches(locationId: string, daysThreshold: number = 30, includePurchaseCost = true): Promise<any[]> {
  await requireTrackedInventory(locationId, null);
  const targetDate = new Date(Date.now() + daysThreshold * 86400000);

  const rows = await MedicineBatch.find({
    locationId,
    status: { $in: ["active", "expired"] },
    quantity: { $gt: 0 },
    expiryDate: { $lte: targetDate },
  })
    .select(`organizationId locationId medicineId batchNumber expiryDate quantity sellingPrice mrp status lotVersion unitSnapshot expirySnapshot receivedAt receivedQuantity sellingPricePaise mrpPaise${includePurchaseCost ? " purchaseCost costBasis" : ""}`)
    .populate({ path: "medicineId", select: "name genericName reorderLevel hsnCode", match: { locationId } })
    .sort({ expiryDate: 1, _id: 1 }).limit(101).maxTimeMS(5000);
  if (rows.length > 100) throw new PharmacyInventoryError("This quick expiry list exceeds 100 lots. Use the paginated stock alerts or expiry report.", 409);
  return rows;
}
