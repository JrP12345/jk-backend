import crypto from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import mongoose from "mongoose";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { Invoice } from "../models/Invoice.ts";
import { Organization } from "../models/Organization.ts";
import { PharmacyIpdRequisition } from "../models/PharmacyIpdRequisition.ts";
import { PharmacyCrashCart } from "../models/PharmacyCrashCart.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { appendStockMovement } from "./PharmacyStockMovementService.ts";
import { loadPharmacyIssuer } from "./PharmacyDocumentService.ts";
import { qualifyPharmacyProfessional } from "./PharmacyPharmacistAuthority.ts";
import { prepareRestrictedSupply, recordRestrictedSupply } from "./PharmacyRestrictedSupply.ts";
import { pharmacyRequestAllows } from "./PharmacyCapabilityService.ts";
import { validateSellerLicences } from "../utilities/pharmacyLicences.ts";
import { isControlledSchedule } from "../utilities/pharmacyControlledPolicy.ts";
import { getLocationTimezone, locationDateKey } from "../utilities/locationTime.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { requireStockTransaction } from "../utilities/pharmacyInventory.ts";
import { identifier, object, text, whole } from "../schemas/pharmacyPurchases.ts";

export async function listIpdRequisitions(req: FastifyRequest, reply: FastifyReply) {
  const query = object(req.query, ["locationId", "status", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, query.locationId);
  const filter: Record<string, unknown> = {
    organizationId: scope.organizationId,
    locationId: scope.locationId,
  };
  if (typeof query.status === "string" && ["requested", "issued", "partially_returned", "returned", "cancelled"].includes(query.status)) {
    filter.status = query.status;
  }
  const items = await PharmacyIpdRequisition.find(filter).sort({ createdAt: -1 }).limit(100).lean();
  return reply.send({ success: true, data: { items } });
}

export async function createIpdRequisition(req: FastifyRequest, reply: FastifyReply) {
  const input = object(req.body, [
    "locationId",
    "patientId",
    "admissionRef",
    "wardName",
    "bedNumber",
    "lines",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, input.locationId);
  const admissionRef = text(input.admissionRef, "admission reference", 2, 80);
  const wardName = text(input.wardName, "ward name", 2, 100);
  const rawLines = Array.isArray(input.lines) ? input.lines : [];
  if (!rawLines.length || rawLines.length > 50) {
    throw new CommandError(400, "IPD requisition requires 1 to 50 medicine lines");
  }

  const lines: Array<{ lineId: string; medicineId: mongoose.Types.ObjectId; medicineName: string; requestedQty: number }> = [];
  for (const raw of rawLines as Array<Record<string, unknown>>) {
    const medicineId = identifier(raw?.medicineId);
    const requestedQty = whole(raw?.requestedQty, "requested quantity");
    if (requestedQty < 1) throw new CommandError(400, "Requested quantity must be positive");
    const med = await Medicine.findOne({ _id: medicineId, locationId: scope.locationId, deletedAt: null }).select("name").lean();
    if (!med) throw new CommandError(404, "Medicine not found at this pharmacy branch");
    lines.push({
      lineId: `ipd_${crypto.randomUUID().slice(0, 8)}`,
      medicineId: new mongoose.Types.ObjectId(medicineId),
      medicineName: med.name,
      requestedQty,
    });
  }

  const created = await withTransaction(async session => {
    if (!session) throw new CommandError(503, "IPD requisition requires transaction support");
    const doc = await createWithSession(
      PharmacyIpdRequisition,
      {
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        ...(input.patientId ? { patientId: identifier(input.patientId) } : {}),
        admissionRef,
        wardName,
        ...(typeof input.bedNumber === "string" && input.bedNumber.trim() ? { bedNumber: input.bedNumber.trim() } : {}),
        status: "requested",
        lines,
        requestedBy: scope.actorId,
      },
      session,
    );
    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_IPD_REQUISITION_CREATED",
        category: "CLINICAL_WRITE",
        targetModel: "PharmacyIpdRequisition",
        targetId: doc._id,
        details: { admissionRef, wardName, linesCount: lines.length },
      },
      session,
    );
    return doc;
  });

  return reply.code(201).send({ success: true, data: created.toJSON() });
}

export async function issueIpdRequisition(req: FastifyRequest, reply: FastifyReply) {
  const { id } = req.params as { id: string };
  const input = object(req.body, ["locationId", "doctorId", "vaultCustodyVerified", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, input.locationId);
  const reqId = identifier(id);

  const updated = await withTransaction(async session => {
    requireStockTransaction(session);
    const reqDoc = await PharmacyIpdRequisition.findOne({
      _id: reqId,
      organizationId: scope.organizationId,
      locationId: scope.locationId,
    }).session(session);
    if (!reqDoc) throw new CommandError(404, "IPD requisition not found");
    if (reqDoc.status !== "requested") throw new CommandError(409, "IPD requisition is already issued or closed");

    const [issuer, org, timezone] = await Promise.all([
      loadPharmacyIssuer(scope.organizationId, scope.locationId),
      Organization.findById(scope.organizationId).select("workspaceProfile").session(session).lean(),
      getLocationTimezone(scope.locationId),
    ]);
    const todayKey = locationDateKey(new Date(), timezone);
    const issuedAt = new Date();
    const ipdDispenseId = new mongoose.Types.ObjectId();

    for (const line of reqDoc.lines) {
      const med = await Medicine.findOne({ _id: line.medicineId, locationId: scope.locationId, deletedAt: null }).session(session);
      if (!med || med.stockQuantity < line.requestedQty) {
        throw new CommandError(409, `Insufficient stock for ${line.medicineName}`);
      }
      validateSellerLicences(issuer, todayKey, {
        channel: "hospital_ipd",
        scheduleType: med.scheduleType,
        requiresScheduleC: Boolean((med as any).requiresScheduleC),
        workspaceProfile: org?.workspaceProfile,
        locationId: scope.locationId,
        stateCode: issuer.stateCode,
      });
      let restrictedPlan: Awaited<ReturnType<typeof prepareRestrictedSupply>> = null;
      if (isControlledSchedule(med.scheduleType)) {
        if (req.user?.role !== "root" && !await pharmacyRequestAllows(req, "dispense")) {
          throw new CommandError(403, "Controlled medicine permission (PHARMACY_DISPENSE_RESTRICTED) is required for IPD controlled issue");
        }
        if (!input.doctorId) {
          throw new CommandError(409, "Prescriber review (doctorId) is required for IPD controlled medicine issues");
        }
        restrictedPlan = await prepareRestrictedSupply(String(med._id), scope.locationId, line.requestedQty, {
          organizationId: scope.organizationId,
          patientId: reqDoc.patientId,
          doctorId: identifier(input.doctorId),
          dispenseId: ipdDispenseId,
          dispensedBy: scope.actorId,
          dispensedAt: issuedAt,
          channel: "hospital_ipd",
          hospitalIpd: true,
          vaultCustodyVerified: input.vaultCustodyVerified === true,
          prescriptionCopyRef: `IPD-${reqDoc.admissionRef}`,
        });
      } else if (med.scheduleType === "schedule_h" || med.scheduleType === "schedule_h1") {
        await qualifyPharmacyProfessional(scope.organizationId, scope.locationId, scope.actorId, "pharmacist");
        if (!input.doctorId) {
          throw new CommandError(409, "Prescriber review (doctorId) is required for IPD Schedule H / H1 ward issues");
        }
        await qualifyPharmacyProfessional(scope.organizationId, scope.locationId, identifier(input.doctorId), "prescriber");
      }
      let remaining = line.requestedQty;
      const batches = await MedicineBatch.find({
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        medicineId: line.medicineId,
        status: "active",
        quantity: { $gt: 0 },
      })
        .sort({ expiryDate: 1, _id: 1 })
        .session(session);

      const allocations: Array<{ batchId: mongoose.Types.ObjectId; beforeQuantity: number; afterQuantity: number; quantityDelta: number }> = [];
      const recordLots: Array<{ batchId?: string; batchNumber: string; expiryDate?: Date; quantity: number }> = [];
      for (const batch of batches) {
        if (remaining <= 0) break;
        const take = Math.min(remaining, batch.quantity);
        const nextQty = batch.quantity - take;
        await MedicineBatch.updateOne(
          { _id: batch._id, quantity: batch.quantity },
          { $inc: { quantity: -take }, $set: { status: nextQty === 0 ? "depleted" : "active" } },
          { session },
        );
        allocations.push({
          batchId: batch._id,
          beforeQuantity: batch.quantity,
          afterQuantity: nextQty,
          quantityDelta: -take,
        });
        recordLots.push({ batchId: String(batch._id), batchNumber: batch.batchNumber, expiryDate: batch.expiryDate, quantity: take });
        line.batchAllocations.push({ batchId: batch._id, quantity: take });
        remaining -= take;
      }
      if (remaining > 0) throw new CommandError(409, `Insufficient active batch stock for ${line.medicineName}`);
      if (restrictedPlan) {
        await recordRestrictedSupply(restrictedPlan, recordLots);
      }

      const afterMedQty = med.stockQuantity - line.requestedQty;
      await Medicine.updateOne(
        { _id: med._id, stockQuantity: med.stockQuantity },
        { $inc: { stockQuantity: -line.requestedQty, stockRevision: 1 }, $set: { stockLedgerStartedAt: med.stockLedgerStartedAt || new Date() } },
        { session },
      );
      await appendStockMovement(med, "dispense", afterMedQty, allocations, session, {
        actorId: scope.actorId,
        notes: `IPD ward issue (${reqDoc.wardName} / ${reqDoc.admissionRef})`,
      });
      line.issuedQty = line.requestedQty;
    }

    reqDoc.status = "issued";
    reqDoc.issuedBy = new mongoose.Types.ObjectId(scope.actorId);
    reqDoc.issuedAt = new Date();
    await reqDoc.save({ session });
    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_IPD_WARD_ISSUED",
        category: "CLINICAL_WRITE",
        targetModel: "PharmacyIpdRequisition",
        targetId: reqDoc._id,
        details: { admissionRef: reqDoc.admissionRef, wardName: reqDoc.wardName },
      },
      session,
    );
    return reqDoc;
  });

  return reply.send({ success: true, data: updated.toJSON() });
}

export async function recordMarAdministration(req: FastifyRequest, reply: FastifyReply) {
  const { id } = req.params as { id: string };
  const input = object(req.body, ["locationId", "lineId", "doseQty", "notes", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, input.locationId);
  const reqId = identifier(id);
  const lineId = text(input.lineId, "line reference", 2, 80);
  const doseQty = whole(input.doseQty, "MAR dose quantity");
  if (doseQty < 1) throw new CommandError(400, "Dose quantity must be positive");

  const updated = await withTransaction(async session => {
    if (!session) throw new CommandError(503, "MAR recording requires transaction support");
    const reqDoc = await PharmacyIpdRequisition.findOne({
      _id: reqId,
      organizationId: scope.organizationId,
      locationId: scope.locationId,
    }).session(session);
    if (!reqDoc) throw new CommandError(404, "IPD requisition not found");
    if (!["issued", "partially_returned"].includes(reqDoc.status)) {
      throw new CommandError(409, "MAR can only be recorded after ward issue");
    }
    const line = reqDoc.lines.find(l => l.lineId === lineId);
    if (!line) throw new CommandError(404, "Requisition line not found");
    const administeredSoFar = line.marEntries.reduce((s, e) => s + e.doseQty, 0);
    if (administeredSoFar + doseQty > line.issuedQty - line.returnedQty) {
      throw new CommandError(409, "Administered MAR dose exceeds remaining ward-issued quantity");
    }
    line.marEntries.push({
      administeredAt: new Date(),
      administeredBy: new mongoose.Types.ObjectId(scope.actorId),
      doseQty,
      ...(typeof input.notes === "string" && input.notes.trim() ? { notes: input.notes.trim() } : {}),
    });
    await reqDoc.save({ session });
    return reqDoc;
  });

  return reply.send({ success: true, data: updated.toJSON() });
}

export async function returnIpdWardStock(req: FastifyRequest, reply: FastifyReply) {
  const { id } = req.params as { id: string };
  const input = object(req.body, ["locationId", "lineId", "returnQty", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, input.locationId);
  const reqId = identifier(id);
  const lineId = text(input.lineId, "line reference", 2, 80);
  const returnQty = whole(input.returnQty, "return quantity");
  if (returnQty < 1) throw new CommandError(400, "Return quantity must be positive");

  const updated = await withTransaction(async session => {
    requireStockTransaction(session);
    const reqDoc = await PharmacyIpdRequisition.findOne({
      _id: reqId,
      organizationId: scope.organizationId,
      locationId: scope.locationId,
    }).session(session);
    if (!reqDoc) throw new CommandError(404, "IPD requisition not found");
    if (!["issued", "partially_returned"].includes(reqDoc.status)) {
      throw new CommandError(409, "Only issued ward stock can be returned");
    }
    const line = reqDoc.lines.find(l => l.lineId === lineId);
    if (!line) throw new CommandError(404, "Requisition line not found");
    const administered = line.marEntries.reduce((s, e) => s + e.doseQty, 0);
    const maxReturnable = line.issuedQty - line.returnedQty - administered;
    if (returnQty > maxReturnable) {
      throw new CommandError(409, "Return quantity exceeds unadministered ward-issued doses");
    }

    const med = await Medicine.findOne({ _id: line.medicineId, locationId: scope.locationId, deletedAt: null }).session(session);
    if (!med) throw new CommandError(404, "Medicine not found");
    const targetBatchId = line.batchAllocations[0]?.batchId;
    const batch = targetBatchId
      ? await MedicineBatch.findOne({ _id: targetBatchId, locationId: scope.locationId }).session(session)
      : null;
    if (!batch) throw new CommandError(409, "Original ward-issued batch not found for return");

    const afterBatchQty = batch.quantity + returnQty;
    await MedicineBatch.updateOne(
      { _id: batch._id },
      { $inc: { quantity: returnQty }, $set: { status: "active" } },
      { session },
    );
    const afterMedQty = med.stockQuantity + returnQty;
    await Medicine.updateOne(
      { _id: med._id },
      { $inc: { stockQuantity: returnQty, stockRevision: 1 }, $set: { stockLedgerStartedAt: med.stockLedgerStartedAt || new Date() } },
      { session },
    );
    await appendStockMovement(
      med,
      "adjustment",
      afterMedQty,
      [{ batchId: batch._id, beforeQuantity: batch.quantity, afterQuantity: afterBatchQty, quantityDelta: returnQty }],
      session,
      { reason: "restock", actorId: scope.actorId, notes: `IPD ward return (${reqDoc.wardName} / ${reqDoc.admissionRef})` },
    );

    line.returnedQty += returnQty;
    const allReturned = reqDoc.lines.every(l => l.returnedQty >= l.issuedQty);
    reqDoc.status = allReturned ? "returned" : "partially_returned";
    await reqDoc.save({ session });
    return reqDoc;
  });

  return reply.send({ success: true, data: updated.toJSON() });
}

export async function listCrashCarts(req: FastifyRequest, reply: FastifyReply) {
  const query = object(req.query, ["locationId", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, query.locationId);
  const items = await PharmacyCrashCart.find({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
  })
    .sort({ cartCode: 1 })
    .limit(100)
    .lean();
  return reply.send({ success: true, data: { items } });
}

export async function saveCrashCart(req: FastifyRequest, reply: FastifyReply) {
  const input = object(req.body, [
    "locationId",
    "cartCode",
    "wardOrOtName",
    "sealNumber",
    "items",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, input.locationId);
  const cartCode = text(input.cartCode, "crash cart code", 2, 60);
  const wardOrOtName = text(input.wardOrOtName, "ward or OT name", 2, 100);
  const rawItems = Array.isArray(input.items) ? input.items : [];
  if (!rawItems.length) throw new CommandError(400, "Crash cart requires at least 1 par-level medicine item");

  const items: Array<{ medicineId: mongoose.Types.ObjectId; medicineName: string; parLevelQty: number; currentQty: number }> = [];
  for (const r of rawItems as Array<Record<string, unknown>>) {
    const medicineId = identifier(r?.medicineId);
    const parLevelQty = whole(r?.parLevelQty, "par level quantity");
    const currentQty = whole(r?.currentQty ?? parLevelQty, "current quantity");
    const med = await Medicine.findOne({ _id: medicineId, locationId: scope.locationId, deletedAt: null }).select("name").lean();
    if (!med) throw new CommandError(404, "Crash cart medicine not found");
    items.push({ medicineId: new mongoose.Types.ObjectId(medicineId), medicineName: med.name, parLevelQty, currentQty });
  }

  const belowPar = items.some(i => i.currentQty < i.parLevelQty);
  const doc = await PharmacyCrashCart.create({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
    cartCode,
    wardOrOtName,
    ...(typeof input.sealNumber === "string" && input.sealNumber.trim() ? { sealNumber: input.sealNumber.trim() } : {}),
    status: belowPar ? "replenishment_due" : "sealed",
    items,
    lastCheckedAt: new Date(),
    lastCheckedBy: scope.actorId,
  });

  return reply.code(201).send({ success: true, data: doc.toJSON() });
}

export async function reconcileIpdDischarge(req: FastifyRequest, reply: FastifyReply) {
  const input = object(req.body, ["locationId", "admissionRef", "patientId", "encounterId", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, input.locationId);
  const admissionRef = text(input.admissionRef, "admission reference", 2, 80);

  const result = await withTransaction(async session => {
    if (!session) throw new CommandError(503, "Discharge reconciliation requires transaction support");
    const reqs = await PharmacyIpdRequisition.find({
      organizationId: scope.organizationId,
      locationId: scope.locationId,
      admissionRef,
      status: { $in: ["issued", "partially_returned"] },
      dischargeReconciled: { $ne: true },
    }).session(session);
    if (!reqs.length) {
      throw new CommandError(409, "No unreconciled IPD ward issues found for this admission");
    }

    const patientId = input.patientId ? identifier(input.patientId) : reqs.find(r => r.patientId)?.patientId;
    if (!patientId) throw new CommandError(400, "Patient ID is required to post IPD discharge pharmacy charges");

    const qtyByMed = new Map<string, { medicineId: mongoose.Types.ObjectId; name: string; qty: number }>();
    for (const r of reqs) {
      for (const l of r.lines) {
        const net = l.issuedQty - l.returnedQty;
        if (net <= 0) continue;
        const key = String(l.medicineId);
        const cur = qtyByMed.get(key) || { medicineId: l.medicineId, name: l.medicineName, qty: 0 };
        cur.qty += net;
        qtyByMed.set(key, cur);
      }
    }
    if (qtyByMed.size === 0) {
      throw new CommandError(409, "All ward-issued doses were returned; no discharge charges to post");
    }

    const meds = await Medicine.find({
      _id: { $in: [...qtyByMed.values()].map(v => v.medicineId) },
      locationId: scope.locationId,
    })
      .select("price")
      .session(session)
      .lean();
    const priceById = new Map(meds.map(m => [String(m._id), Number((m as any).price || 0)]));

    const invoiceItems: Array<{ description: string; quantity: number; amount: number; lineAmount: number }> = [];
    let totalAmount = 0;
    for (const entry of qtyByMed.values()) {
      const unitPrice = priceById.get(String(entry.medicineId)) ?? 0;
      const lineTotal = Number((unitPrice * entry.qty).toFixed(2));
      totalAmount = Number((totalAmount + lineTotal).toFixed(2));
      invoiceItems.push({ description: `${entry.name} (IPD ${admissionRef})`, quantity: entry.qty, amount: unitPrice, lineAmount: lineTotal });
    }

    const invoiceNumber = `IPD-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
    const invoice = await createWithSession(
      Invoice,
      {
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        patientId,
        doctorId: scope.actorId,
        ...(input.encounterId ? { encounterId: identifier(input.encounterId) } : {}),
        kind: "clinical",
        invoiceNumber,
        subtotal: totalAmount,
        taxAmount: 0,
        totalAmount,
        balanceDue: totalAmount,
        status: "unpaid",
        items: invoiceItems,
        notes: `IPD Pharmacy Discharge Reconciliation (${admissionRef})`,
      },
      session,
    );

    const now = new Date();
    await PharmacyIpdRequisition.updateMany(
      { _id: { $in: reqs.map(r => r._id) }, dischargeReconciled: { $ne: true } },
      { $set: { dischargeReconciled: true, dischargeInvoiceId: invoice._id, dischargedAt: now } },
      { session },
    );

    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_IPD_DISCHARGE_RECONCILED",
        category: "BILLING",
        targetModel: "Invoice",
        targetId: invoice._id,
        details: { admissionRef, totalAmount, requisitionsCount: reqs.length },
      },
      session,
    );

    return { invoiceId: String(invoice._id), invoiceNumber, totalAmount, requisitionsCount: reqs.length, items: invoiceItems };
  });

  return reply.code(201).send({ success: true, data: result });
}

export async function consumeCrashCart(req: FastifyRequest, reply: FastifyReply) {
  const { id } = req.params as { id: string };
  const input = object(req.body, ["locationId", "medicineId", "usedQty", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, input.locationId);
  const cartId = identifier(id);
  const medicineId = identifier(input.medicineId);
  const usedQty = whole(input.usedQty, "consumed quantity");
  if (usedQty < 1) throw new CommandError(400, "Consumed quantity must be positive");

  const updated = await withTransaction(async session => {
    if (!session) throw new CommandError(503, "Crash cart update requires transaction support");
    const cart = await PharmacyCrashCart.findOne({
      _id: cartId,
      organizationId: scope.organizationId,
      locationId: scope.locationId,
    }).session(session);
    if (!cart) throw new CommandError(404, "Crash cart not found");
    const item = cart.items.find(i => String(i.medicineId) === medicineId);
    if (!item) throw new CommandError(404, "Medicine not in this crash cart");
    if (usedQty > item.currentQty) throw new CommandError(409, "Consumed quantity exceeds current crash cart stock");

    item.currentQty -= usedQty;
    cart.status = cart.items.some(i => i.currentQty < i.parLevelQty) ? "replenishment_due" : "opened";
    cart.lastCheckedAt = new Date();
    cart.lastCheckedBy = new mongoose.Types.ObjectId(scope.actorId);
    await cart.save({ session });
    return cart;
  });

  return reply.send({ success: true, data: updated.toJSON() });
}

export async function replenishCrashCart(req: FastifyRequest, reply: FastifyReply) {
  const { id } = req.params as { id: string };
  const input = object(req.body, ["locationId", "sealNumber", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, input.locationId);
  const cartId = identifier(id);

  const updated = await withTransaction(async session => {
    requireStockTransaction(session);
    const cart = await PharmacyCrashCart.findOne({
      _id: cartId,
      organizationId: scope.organizationId,
      locationId: scope.locationId,
    }).session(session);
    if (!cart) throw new CommandError(404, "Crash cart not found");

    const [issuer, org, timezone] = await Promise.all([
      loadPharmacyIssuer(scope.organizationId, scope.locationId),
      Organization.findById(scope.organizationId).select("workspaceProfile").session(session).lean(),
      getLocationTimezone(scope.locationId),
    ]);
    const todayKey = locationDateKey(new Date(), timezone);
    for (const item of cart.items) {
      const needed = item.parLevelQty - item.currentQty;
      if (needed <= 0) continue;
      const med = await Medicine.findOne({ _id: item.medicineId, locationId: scope.locationId, deletedAt: null }).session(session);
      if (!med || med.stockQuantity < needed) {
        throw new CommandError(409, `Insufficient pharmacy stock to replenish ${item.medicineName}`);
      }
      if (isControlledSchedule(med.scheduleType)) {
        throw new CommandError(409, "Controlled Schedule X / NDPS medicines cannot be replenished via automated crash-cart bulk stock");
      }
      validateSellerLicences(issuer, todayKey, {
        channel: "hospital_ipd",
        scheduleType: med.scheduleType,
        requiresScheduleC: Boolean((med as any).requiresScheduleC),
        workspaceProfile: org?.workspaceProfile,
        locationId: scope.locationId,
        stateCode: issuer.stateCode,
      });
      let remaining = needed;
      const batches = await MedicineBatch.find({
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        medicineId: item.medicineId,
        status: "active",
        quantity: { $gt: 0 },
      })
        .sort({ expiryDate: 1, _id: 1 })
        .session(session);

      const allocations: Array<{ batchId: mongoose.Types.ObjectId; beforeQuantity: number; afterQuantity: number; quantityDelta: number }> = [];
      let lastBatch: { batchNumber?: string; expiryDate?: Date } | null = null;
      for (const batch of batches) {
        if (remaining <= 0) break;
        const take = Math.min(remaining, batch.quantity);
        const nextQty = batch.quantity - take;
        await MedicineBatch.updateOne(
          { _id: batch._id, quantity: batch.quantity },
          { $inc: { quantity: -take }, $set: { status: nextQty === 0 ? "depleted" : "active" } },
          { session },
        );
        allocations.push({ batchId: batch._id, beforeQuantity: batch.quantity, afterQuantity: nextQty, quantityDelta: -take });
        lastBatch = { batchNumber: batch.batchNumber, expiryDate: batch.expiryDate };
        remaining -= take;
      }
      if (remaining > 0) throw new CommandError(409, `Insufficient active batch stock to replenish ${item.medicineName}`);

      const afterMedQty = med.stockQuantity - needed;
      await Medicine.updateOne(
        { _id: med._id, stockQuantity: med.stockQuantity },
        { $inc: { stockQuantity: -needed, stockRevision: 1 }, $set: { stockLedgerStartedAt: med.stockLedgerStartedAt || new Date() } },
        { session },
      );
      await appendStockMovement(med, "dispense", afterMedQty, allocations, session, {
        actorId: scope.actorId,
        notes: `Crash cart replenishment (${cart.cartCode})`,
      });

      item.currentQty = item.parLevelQty;
      if (lastBatch?.batchNumber) item.batchNumber = lastBatch.batchNumber;
      if (lastBatch?.expiryDate) item.expiryDate = lastBatch.expiryDate;
    }

    if (typeof input.sealNumber === "string" && input.sealNumber.trim()) {
      cart.sealNumber = input.sealNumber.trim();
    }
    cart.status = "sealed";
    cart.lastCheckedAt = new Date();
    cart.lastCheckedBy = new mongoose.Types.ObjectId(scope.actorId);
    await cart.save({ session });
    return cart;
  });

  return reply.send({ success: true, data: updated.toJSON() });
}
