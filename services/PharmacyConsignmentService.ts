import type { FastifyReply, FastifyRequest } from "fastify";
import mongoose from "mongoose";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyConsignmentLedger } from "../models/PharmacyConsignmentLedger.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { appendStockMovement } from "./PharmacyStockMovementService.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { requireStockTransaction } from "../utilities/pharmacyInventory.ts";
import { identifier, object, text, whole } from "../schemas/pharmacyPurchases.ts";
import { loadPharmacyIssuer } from "./PharmacyDocumentService.ts";
import { validateSellerLicences } from "../utilities/pharmacyLicences.ts";
import { isControlledSchedule } from "../utilities/pharmacyControlledPolicy.ts";
import { getLocationTimezone, locationDateKey } from "../utilities/locationTime.ts";
import { resolveEffectiveMedicineTax, toPaise } from "../utilities/pharmacyTax.ts";
import { normalizeUnitDefinition } from "../utilities/medicineCatalogue.ts";
import { pinActivePharmacyLocation } from "../utilities/pharmacyCapability.ts";

export async function receiveConsignmentInward(req: FastifyRequest, reply: FastifyReply) {
  const input = object(req.body, [
    "locationId",
    "principalPartyId",
    "medicineId",
    "batchNumber",
    "expiryDate",
    "quantity",
    "consignmentAuthRef",
    "mrpPaise",
    "sellingPricePaise",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, input.locationId);
  const principalPartyId = identifier(input.principalPartyId);
  const medicineId = identifier(input.medicineId);
  const batchNumber = text(input.batchNumber, "batch number", 1, 60);
  const quantity = whole(input.quantity, "consignment quantity");
  const consignmentAuthRef = text(input.consignmentAuthRef, "principal challan/auth reference", 2, 120);
  if (quantity < 1) throw new CommandError(400, "Consignment quantity must be positive");
  const expiryDate = new Date(String(input.expiryDate || ""));
  if (!Number.isFinite(expiryDate.getTime()) || expiryDate <= new Date()) {
    throw new CommandError(400, "Valid future expiry date is required");
  }

  const result = await withTransaction(async session => {
    requireStockTransaction(session);
    const principal = await PharmacyParty.findOne({
      _id: principalPartyId,
      organizationId: scope.organizationId,
      locationIds: scope.locationId,
      archived: false,
    }).session(session);
    if (!principal) throw new CommandError(404, "Principal / manufacturer party not found");

    const med = await Medicine.findOne({ _id: medicineId, locationId: scope.locationId, deletedAt: null }).session(session);
    if (!med) throw new CommandError(404, "Medicine not found at this branch");
    if (isControlledSchedule(med.scheduleType)) {
      throw new CommandError(409, "Controlled Schedule X and NDPS medicines cannot be handled via consignment agency inward");
    }
    const issuer = await loadPharmacyIssuer(scope.organizationId, scope.locationId);
    const todayKey = locationDateKey(new Date(), await getLocationTimezone(scope.locationId));
    validateSellerLicences(issuer, todayKey, {
      channel: "wholesale",
      scheduleType: med.scheduleType,
      requiresScheduleC: Boolean((med as any).requiresScheduleC),
      locationId: scope.locationId,
      stateCode: issuer.stateCode,
    });

    let lineHsn = med.taxClassification?.hsnCode || med.hsnCode || "3004";
    let lineGstRate = med.taxClassification?.gstRate ?? med.gstRate ?? 5;
    try {
      const eff = resolveEffectiveMedicineTax(med, todayKey);
      lineHsn = eff.hsnCode;
      lineGstRate = eff.gstRate;
    } catch {
      // Unreviewed products retain fallback rate while requiring review before outward billing.
    }
    const sellingPrice = Number((med as any).price || 0);
    const sellingPricePaise = input.sellingPricePaise !== undefined
      ? whole(input.sellingPricePaise, "consignment selling price (paise)")
      : toPaise(sellingPrice);
    const mrpPaise = input.mrpPaise !== undefined
      ? whole(input.mrpPaise, "consignment MRP (paise)")
      : undefined;
    if (mrpPaise !== undefined && sellingPricePaise > mrpPaise) {
      throw new CommandError(400, "Consignment selling price cannot exceed printed MRP");
    }
    const expiryIso = expiryDate.toISOString().slice(0, 10);
    const unitSnapshot = med.unitDefinition ? normalizeUnitDefinition(med.unitDefinition, med.unitDefinition.version || 1) : undefined;

    const batch = await createWithSession(
      MedicineBatch,
      {
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        medicineId: med._id,
        batchNumber,
        expiryDate,
        expirySnapshot: {
          precision: "day",
          value: expiryIso,
          timezone: await getLocationTimezone(scope.locationId),
          cutoff: expiryDate,
        },
        ...(unitSnapshot ? { unitSnapshot } : {}),
        quantity,
        sellingPrice: sellingPricePaise / 100,
        sellingPricePaise,
        ...(mrpPaise !== undefined ? { mrpPaise, mrp: mrpPaise / 100 } : {}),
        purchaseCost: 0, // Principal-owned: zero owned-stock acquisition cost
        hsnCode: lineHsn,
        gstRate: lineGstRate,
        receiptKind: "receipt",
        stockOwnership: "consignment",
        principalPartyId: principal._id,
        consignmentAuthRef,
        status: "active",
      },
      session,
    );
    await pinActivePharmacyLocation(scope.locationId, session, true, true);

    await Medicine.updateOne(
      { _id: med._id },
      { $inc: { stockQuantity: quantity, stockRevision: 1 }, $set: { stockLedgerStartedAt: med.stockLedgerStartedAt || new Date() } },
      { session },
    );
    await appendStockMovement(
      med,
      "receipt",
      med.stockQuantity + quantity,
      [{ batchId: batch._id, beforeQuantity: 0, afterQuantity: quantity, quantityDelta: quantity }],
      session,
      { actorId: scope.actorId, notes: `C&F principal consignment inward (${principal.name} / ${consignmentAuthRef})` },
    );

    const ledger = await createWithSession(
      PharmacyConsignmentLedger,
      {
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        principalPartyId: principal._id,
        principalName: principal.name,
        medicineId: med._id,
        medicineName: med.name,
        batchId: batch._id,
        batchNumber,
        eventType: "inward",
        quantityDelta: quantity,
        principalAuthorisedInvoiceRef: consignmentAuthRef,
        actorId: scope.actorId,
      },
      session,
    );

    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_CONSIGNMENT_INWARD",
        category: "BILLING",
        targetModel: "PharmacyConsignmentLedger",
        targetId: ledger._id,
        details: { principalName: principal.name, batchNumber, quantity, consignmentAuthRef },
      },
      session,
    );

    return { batchId: String(batch._id), ledgerId: String(ledger._id), stockOwnership: "consignment", quantity };
  });

  return reply.code(201).send({ success: true, data: result });
}

export async function dispatchConsignmentOutward(req: FastifyRequest, reply: FastifyReply) {
  const input = object(req.body, [
    "locationId",
    "batchId",
    "eventType",
    "quantity",
    "principalAuthorisedInvoiceRef",
    "grossValuePaise",
    "commissionBps",
    "notes",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, input.locationId);
  const batchId = identifier(input.batchId);
  const eventType = String(input.eventType || "outward");
  if (!["outward", "return"].includes(eventType)) {
    throw new CommandError(400, "Consignment dispatch eventType must be outward or return");
  }
  const quantity = whole(input.quantity, "dispatch quantity");
  if (quantity < 1) throw new CommandError(400, "Quantity must be positive");
  const authRef = typeof input.principalAuthorisedInvoiceRef === "string" ? input.principalAuthorisedInvoiceRef.trim() : "";
  if (eventType === "outward" && authRef.length < 3) {
    throw new CommandError(409, "Principal-authorised invoice or dispatch reference is required before releasing consignment stock");
  }

  const grossValuePaise = whole(input.grossValuePaise ?? 0, "gross value");
  const commissionBps = whole(input.commissionBps ?? 0, "agency commission bps", 5000);
  const commissionPaise = eventType === "outward" ? Math.round((grossValuePaise * commissionBps) / 10000) : 0;

  const result = await withTransaction(async session => {
    requireStockTransaction(session);
    const batch = await MedicineBatch.findOne({
      _id: batchId,
      organizationId: scope.organizationId,
      locationId: scope.locationId,
      stockOwnership: "consignment",
    }).session(session);
    if (!batch || batch.quantity < quantity) {
      throw new CommandError(409, "Insufficient principal-owned consignment batch stock");
    }

    const med = await Medicine.findOne({ _id: batch.medicineId, locationId: scope.locationId, deletedAt: null }).session(session);
    if (!med) throw new CommandError(404, "Medicine not found");
    if (isControlledSchedule(med.scheduleType)) {
      throw new CommandError(409, "Controlled Schedule X and NDPS medicines cannot be dispatched via consignment agency");
    }
    const issuer = await loadPharmacyIssuer(scope.organizationId, scope.locationId);
    const todayKey = locationDateKey(new Date(), await getLocationTimezone(scope.locationId));
    validateSellerLicences(issuer, todayKey, {
      channel: "wholesale",
      scheduleType: med.scheduleType,
      requiresScheduleC: Boolean((med as any).requiresScheduleC),
      locationId: scope.locationId,
      stateCode: issuer.stateCode,
    });

    const principal = await PharmacyParty.findById(batch.principalPartyId).select("name").session(session).lean();
    const afterBatchQty = batch.quantity - quantity;
    await MedicineBatch.updateOne(
      { _id: batch._id, quantity: batch.quantity },
      { $inc: { quantity: -quantity }, $set: { status: afterBatchQty === 0 ? "depleted" : "active" } },
      { session },
    );
    await Medicine.updateOne(
      { _id: med._id },
      { $inc: { stockQuantity: -quantity, stockRevision: 1 }, $set: { stockLedgerStartedAt: med.stockLedgerStartedAt || new Date() } },
      { session },
    );
    await appendStockMovement(
      med,
      eventType === "return" ? "purchase_return" : "dispense",
      med.stockQuantity - quantity,
      [{ batchId: batch._id, beforeQuantity: batch.quantity, afterQuantity: afterBatchQty, quantityDelta: -quantity }],
      session,
      { actorId: scope.actorId, notes: `C&F consignment ${eventType} (${authRef || "Principal return"})` },
    );

    const ledger = await createWithSession(
      PharmacyConsignmentLedger,
      {
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        principalPartyId: batch.principalPartyId,
        principalName: principal?.name || "Principal",
        medicineId: med._id,
        medicineName: med.name,
        batchId: batch._id,
        batchNumber: batch.batchNumber,
        eventType,
        quantityDelta: -quantity,
        ...(authRef ? { principalAuthorisedInvoiceRef: authRef } : {}),
        grossValuePaise,
        commissionBps,
        commissionPaise,
        notes: typeof input.notes === "string" ? input.notes.trim() : undefined,
        actorId: scope.actorId,
      },
      session,
    );

    return { ledgerId: String(ledger._id), commissionPaise, remainingBatchQty: afterBatchQty };
  });

  return reply.send({ success: true, data: result });
}

export async function settleConsignmentCommission(req: FastifyRequest, reply: FastifyReply) {
  const input = object(req.body, ["locationId", "principalPartyId", "settledPaise", "notes", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, input.locationId);
  const principalPartyId = identifier(input.principalPartyId);
  const settledPaise = whole(input.settledPaise, "settled commission");
  if (settledPaise < 1) throw new CommandError(400, "Settled commission must be positive");

  const principal = await PharmacyParty.findOne({ _id: principalPartyId, organizationId: scope.organizationId }).select("name").lean();
  if (!principal) throw new CommandError(404, "Principal party not found");

  const doc = await PharmacyConsignmentLedger.create({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
    principalPartyId,
    principalName: principal.name,
    medicineId: new mongoose.Types.ObjectId(),
    medicineName: "Agency Commission Settlement",
    batchNumber: "COMM",
    eventType: "commission_settlement",
    quantityDelta: 0,
    settledPaise,
    notes: typeof input.notes === "string" ? input.notes.trim() : undefined,
    actorId: scope.actorId,
  });

  return reply.code(201).send({ success: true, data: doc.toJSON() });
}

export async function getConsignmentCustodyReport(req: FastifyRequest, reply: FastifyReply) {
  const query = object(req.query, ["locationId", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, query.locationId);

  const [batches, ledgerRows] = await Promise.all([
    MedicineBatch.find({ organizationId: scope.organizationId, locationId: scope.locationId, quantity: { $gt: 0 } })
      .populate("principalPartyId", "name")
      .lean(),
    PharmacyConsignmentLedger.find({ organizationId: scope.organizationId, locationId: scope.locationId })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean(),
  ]);

  let ownedUnits = 0;
  let ownedValuationPaise = 0;
  let consignmentUnits = 0;
  const byPrincipal = new Map<string, { principalName: string; units: number }>();

  for (const b of batches as Array<any>) {
    if (b.stockOwnership === "consignment") {
      consignmentUnits += b.quantity;
      const pid = String(b.principalPartyId?._id || b.principalPartyId || "unknown");
      const cur = byPrincipal.get(pid) || { principalName: b.principalPartyId?.name || "Principal", units: 0 };
      cur.units += b.quantity;
      byPrincipal.set(pid, cur);
    } else {
      ownedUnits += b.quantity;
      ownedValuationPaise += Math.round(Number(b.purchaseCost || 0) * 100) * b.quantity;
    }
  }

  const totalCommissionPaise = ledgerRows.reduce((s, r) => s + (r.commissionPaise || 0), 0);
  const settledCommissionPaise = ledgerRows.reduce((s, r) => s + (r.settledPaise || 0), 0);

  return reply.send({
    success: true,
    data: {
      ownedUnits,
      ownedValuationPaise,
      consignmentUnits,
      totalCommissionPaise,
      settledCommissionPaise,
      pendingCommissionPaise: totalCommissionPaise - settledCommissionPaise,
      principals: [...byPrincipal.entries()].map(([principalId, v]) => ({ principalId, ...v })),
      recentLedger: ledgerRows,
    },
  });
}
