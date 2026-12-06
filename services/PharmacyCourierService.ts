import crypto from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import mongoose from "mongoose";
import { Invoice } from "../models/Invoice.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { Organization } from "../models/Organization.ts";
import { PharmacyCourierShipment } from "../models/PharmacyCourierShipment.ts";
import { PharmacyDeliveryChallan } from "../models/PharmacyDeliveryChallan.ts";
import { PharmacyExternalPrescription } from "../models/PharmacyExternalPrescription.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { pharmacyRequestAllows } from "./PharmacyCapabilityService.ts";
import { loadPharmacyIssuer } from "./PharmacyDocumentService.ts";
import { dispenseMedicineFEFO } from "./PharmacyInventoryService.ts";
import { appendStockMovement } from "./PharmacyStockMovementService.ts";
import { qualifyPharmacyProfessional } from "./PharmacyPharmacistAuthority.ts";
import { readExternalPrescription, externalPrescriptionDocument, reviewedExternalMedicine } from "./PharmacyExternalPrescriptionService.ts";
import { pinActivePharmacyLocation } from "../utilities/pharmacyCapability.ts";
import { requireStockTransaction } from "../utilities/pharmacyInventory.ts";
import { validateSellerLicences } from "../utilities/pharmacyLicences.ts";
import { isControlledSchedule } from "../utilities/pharmacyControlledPolicy.ts";
import { assertSaleAllowed } from "../utilities/pharmacySaleControl.ts";
import { getLocationTimezone, locationDateKey } from "../utilities/locationTime.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { identifier, object, text, whole } from "../schemas/pharmacyPurchases.ts";

export async function listCourierShipments(req: FastifyRequest, reply: FastifyReply) {
  const query = object(req.query, ["locationId", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, query.locationId);
  const items = await PharmacyCourierShipment.find({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
  })
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
  return reply.send({ success: true, data: { items } });
}

async function syncLinkedDispatch(
  session: mongoose.ClientSession | null,
  scope: { organizationId: string; locationId: string; actorId: string },
  doc: { invoiceId?: unknown; challanId?: unknown; provider: string; awbNumber: string },
  dispatchStatus: "packed" | "dispatched" | "in_transit" | "delivered",
) {
  const now = new Date();
  const dispatchPatch: Record<string, unknown> = {
    "dispatch.mode": "delivery",
    "dispatch.status": dispatchStatus,
    "dispatch.transporterName": doc.provider,
    "dispatch.consignmentRef": doc.awbNumber,
    "dispatch.updatedBy": scope.actorId,
    ...(dispatchStatus === "packed" ? { "dispatch.packedAt": now } : {}),
    ...(dispatchStatus === "dispatched" ? { "dispatch.dispatchedAt": now } : {}),
    ...(dispatchStatus === "delivered" ? { "dispatch.deliveredAt": now } : {}),
  };
  const opt = session ? { session } : undefined;
  if (doc.invoiceId) {
    await Invoice.updateOne(
      { _id: doc.invoiceId, organizationId: scope.organizationId, locationId: scope.locationId, deletedAt: null },
      { $set: dispatchPatch, $inc: { "dispatch.revision": 1 } },
      opt,
    );
  }
  if (doc.challanId) {
    await PharmacyDeliveryChallan.updateOne(
      { _id: doc.challanId, organizationId: scope.organizationId, locationId: scope.locationId },
      { $set: dispatchPatch, $inc: { "dispatch.revision": 1 } },
      opt,
    );
  }
}

export async function createCourierShipment(req: FastifyRequest, reply: FastifyReply) {
  const input = object(req.body, [
    "locationId",
    "invoiceId",
    "challanId",
    "provider",
    "awbNumber",
    "recipientName",
    "recipientPincode",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, input.locationId);
  const provider = String(input.provider || "manual");
  if (!["shiprocket", "delhivery", "dunzo", "manual"].includes(provider)) {
    throw new CommandError(400, "Unsupported courier provider");
  }
  if (provider !== "manual" && process.env.PHARMACY_COURIER_ENABLED !== "true") {
    throw new CommandError(
      503,
      `Live ${provider} API dispatch requires PHARMACY_COURIER_ENABLED=true and provider credentials; use manual AWB booking otherwise`,
    );
  }
  const awbNumber = text(input.awbNumber, "AWB / tracking number", 3, 100);
  const recipientName = text(input.recipientName, "recipient name", 2, 160);
  const recipientPincode = text(input.recipientPincode, "recipient pincode", 4, 20);

  let shipment;
  try {
    shipment = await withTransaction(async session => {
      if (!session) throw new CommandError(503, "Courier booking requires transaction support");
      let verifiedInvoiceId: string | undefined;
      if (input.invoiceId) {
        verifiedInvoiceId = identifier(input.invoiceId);
        const exists = await Invoice.exists({
          _id: verifiedInvoiceId,
          organizationId: scope.organizationId,
          locationId: scope.locationId,
          kind: "pharmacy",
          deletedAt: null,
        }).session(session);
        if (!exists) throw new CommandError(404, "Referenced invoice not found at this branch");
      }
      let verifiedChallanId: string | undefined;
      if (input.challanId) {
        verifiedChallanId = identifier(input.challanId);
        const challanExists = await PharmacyDeliveryChallan.exists({
          _id: verifiedChallanId,
          organizationId: scope.organizationId,
          locationId: scope.locationId,
        }).session(session);
        if (!challanExists) throw new CommandError(404, "Referenced delivery challan not found at this branch");
      }
      if (await PharmacyCourierShipment.exists({ provider: provider as any, awbNumber }).session(session)) {
        throw new CommandError(409, "A courier shipment with this provider and AWB number already exists");
      }
      const doc = await createWithSession(
        PharmacyCourierShipment,
        {
          organizationId: scope.organizationId,
          locationId: scope.locationId,
          ...(verifiedInvoiceId ? { invoiceId: verifiedInvoiceId } : {}),
          ...(verifiedChallanId ? { challanId: verifiedChallanId } : {}),
          provider,
          awbNumber,
          recipientName,
          recipientPincode,
          status: "booked",
          trackingEvents: [{ status: "booked", timestamp: new Date(), remarks: "Booked from Ekavyu pharmacy" }],
          createdBy: scope.actorId,
        },
        session,
      );
      await syncLinkedDispatch(session, scope, { invoiceId: verifiedInvoiceId, challanId: verifiedChallanId, provider, awbNumber }, "dispatched");
      await createWithSession(
        AuditLog,
        {
          organizationId: scope.organizationId,
          userId: scope.actorId,
          action: "PHARMACY_COURIER_BOOKED",
          category: "BILLING",
          targetModel: "PharmacyCourierShipment",
          targetId: doc._id,
          details: { provider, awbNumber, ...(verifiedInvoiceId ? { invoiceId: verifiedInvoiceId } : {}), ...(verifiedChallanId ? { challanId: verifiedChallanId } : {}) },
        },
        session,
      );
      return doc;
    });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) {
      throw new CommandError(409, "A courier shipment with this provider and AWB number already exists");
    }
    throw err;
  }

  return reply.code(201).send({ success: true, data: shipment.toJSON() });
}

export async function createDarkStoreWavePick(req: FastifyRequest, reply: FastifyReply) {
  const input = object(req.body, [
    "locationId",
    "waveCode",
    "recipientName",
    "recipientPincode",
    "pharmacistApproved",
    "externalPrescriptionId",
    "lines",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, input.locationId);
  const waveCode = text(input.waveCode, "wave code", 2, 60);
  const recipientName = text(input.recipientName, "recipient name", 2, 160);
  const recipientPincode = text(input.recipientPincode, "recipient pincode", 4, 20);
  const rawLines = Array.isArray(input.lines) ? input.lines : [];
  if (!rawLines.length) throw new CommandError(400, "Wave picking requires at least 1 medicine line");

  const [issuer, org, timezone] = await Promise.all([
    loadPharmacyIssuer(scope.organizationId, scope.locationId),
    Organization.findById(scope.organizationId).select("workspaceProfile").lean(),
    getLocationTimezone(scope.locationId),
  ]);
  const todayKey = locationDateKey(new Date(), timezone);

  const pickLines: Array<{
    medicineId: mongoose.Types.ObjectId;
    medicineName: string;
    binLocation: string;
    quantity: number;
    picked: boolean;
    batchAllocations?: Array<{ batchId?: mongoose.Types.ObjectId; batchNumber: string; quantity: number }>;
  }> = [];
  const scheduledByMed = new Map<string, { medicineId: string; quantity: number; med: any }>();
  for (const r of rawLines as Array<Record<string, unknown>>) {
    const medId = identifier(r?.medicineId);
    const quantity = whole(r?.quantity, "pick quantity");
    if (quantity < 1) throw new CommandError(400, "Wave pick quantity must be at least 1");
    const med = await Medicine.findOne({ _id: medId, locationId: scope.locationId, deletedAt: null })
      .select("name scheduleType requiresScheduleC binLocation saleControl dispensingRevision dispensingReview unitDefinition")
      .lean();
    if (!med) throw new CommandError(404, "Pick medicine not found at this branch");
    assertSaleAllowed(med);
    if (isControlledSchedule(med.scheduleType)) {
      throw new CommandError(409, "Controlled Schedule X and NDPS medicines cannot be queued through courier wave picking");
    }
    validateSellerLicences(issuer, todayKey, {
      channel: "retail",
      scheduleType: med.scheduleType,
      requiresScheduleC: Boolean((med as any).requiresScheduleC),
      workspaceProfile: org?.workspaceProfile,
      locationId: scope.locationId,
      stateCode: issuer.stateCode,
    });
    if (!["general", "otc"].includes(med.scheduleType || "")) {
      const prior = scheduledByMed.get(medId);
      scheduledByMed.set(medId, { medicineId: medId, quantity: (prior?.quantity || 0) + quantity, med });
    }
    pickLines.push({
      medicineId: med._id,
      medicineName: med.name,
      binLocation: (med as any).binLocation || "UNASSIGNED",
      quantity,
      picked: false,
    });
  }
  let approvedPharmacistId: string | undefined;
  let approvedExternalRxId: string | undefined;
  let approvedExternalRxRevision: number | undefined;
  const doc = await withTransaction(async session => {
    requireStockTransaction(session);
    const waveShipmentId = new mongoose.Types.ObjectId();
    const waveAwbNumber = `WAVE-${waveCode}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
    const now = new Date();
    if (scheduledByMed.size > 0) {
      if (input.pharmacistApproved !== true) {
        throw new CommandError(409, "Pharmacist approval is required before wave-picking scheduled medicines");
      }
      if (req.user?.role !== "root" && !await pharmacyRequestAllows(req, "dispense")) {
        throw new CommandError(403, "Restricted medicine permission (PHARMACY_DISPENSE_RESTRICTED) is required for scheduled courier picks");
      }
      const pharmacist = await qualifyPharmacyProfessional(scope.organizationId, scope.locationId, scope.actorId, "pharmacist");
      approvedPharmacistId = String(pharmacist.person._id);
      if (!input.externalPrescriptionId) {
        throw new CommandError(409, "Approved external prescription reference is required before wave-picking Schedule H / H1 medicines");
      }
      const rxId = identifier(input.externalPrescriptionId);
      approvedExternalRxId = rxId;
      const extRow = await readExternalPrescription(scope, rxId);
      const extDoc = externalPrescriptionDocument(extRow);
      if (extRow.status !== "approved" || extRow.validUntil.getTime() < now.getTime()) {
        throw new CommandError(409, "External prescription for scheduled wave-pick is not active or has expired");
      }
      for (const { medicineId: sMedId, quantity: totalQty, med: sMed } of scheduledByMed.values()) {
        const allowed = extDoc.lines.find(l => l.medicineId === sMedId);
        if (
          !allowed ||
          !reviewedExternalMedicine(sMed) ||
          sMed.dispensingRevision !== allowed.expectedDispensingRevision ||
          sMed.unitDefinition?.version !== allowed.expectedUnitVersion
        ) {
          throw new CommandError(409, "Scheduled medicine classification or units changed since prescription review");
        }
        if (totalQty > allowed.quantity - allowed.supplied) {
          throw new CommandError(409, "Wave-pick scheduled medicine exceeds approved prescription allowance");
        }
      }
      const extUpdate = await PharmacyExternalPrescription.updateOne(
        { _id: extRow._id, organizationId: scope.organizationId, locationId: scope.locationId, revision: extRow.revision, status: "approved", validUntil: { $gte: now } },
        { $inc: { revision: 1 } },
        { session },
      );
      if (extUpdate.modifiedCount !== 1) {
        throw new CommandError(409, "External prescription changed while queuing dark-store wave pick; reload it");
      }
      approvedExternalRxRevision = extRow.revision + 1;
    }
    pickLines.sort((a, b) => a.binLocation.localeCompare(b.binLocation));

    for (const line of pickLines) {
      const isSched = scheduledByMed.has(String(line.medicineId));
      const fefo = await dispenseMedicineFEFO(String(line.medicineId), scope.locationId, line.quantity, session, {
        organizationId: scope.organizationId,
        shipmentId: waveShipmentId,
        dispenseId: waveShipmentId,
        dispensedBy: scope.actorId,
        dispensedAt: now,
        channel: "retail",
        ...(isSched && approvedExternalRxId ? { externalPrescriptionId: approvedExternalRxId, externalPrescriptionRevision: approvedExternalRxRevision } : {}),
        notes: `Dark-store wave pick (${waveCode})`,
      });
      line.batchAllocations = fefo.dispensedBatches.map(b => ({
        ...(b.batchId ? { batchId: new mongoose.Types.ObjectId(b.batchId) } : {}),
        batchNumber: b.batchNumber,
        quantity: b.quantity,
      }));
    }
    if (scheduledByMed.size > 0 && approvedExternalRxId && approvedExternalRxRevision !== undefined) {
      const extRow = await readExternalPrescription(scope, approvedExternalRxId);
      const extDoc = externalPrescriptionDocument(extRow);
      const supplyLines = [...scheduledByMed.values()].map(s => ({ medicineId: s.medicineId, quantity: s.quantity }));
      const completed = extDoc.lines.every(
        l => l.supplied + (supplyLines.find(s => s.medicineId === l.medicineId)?.quantity || 0) === l.quantity,
      );
      const finalizeRx = await PharmacyExternalPrescription.updateOne(
        { _id: extRow._id, organizationId: scope.organizationId, locationId: scope.locationId, revision: approvedExternalRxRevision, status: "approved" },
        {
          $push: { supplies: { invoiceId: waveShipmentId, invoiceNumber: waveAwbNumber, dispenseId: waveShipmentId, suppliedAt: now, suppliedBy: scope.actorId, lines: supplyLines } },
          ...(completed ? { $set: { status: "completed" } } : {}),
        },
        { session },
      );
      if (finalizeRx.modifiedCount !== 1) {
        throw new CommandError(409, "External prescription supply could not be committed");
      }
    }
    await pinActivePharmacyLocation(scope.locationId, session, true, true);

    return createWithSession(
      PharmacyCourierShipment,
      {
        _id: waveShipmentId,
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        provider: "manual",
        awbNumber: waveAwbNumber,
        waveCode,
        recipientName,
        recipientPincode,
        ...(approvedExternalRxId ? { externalPrescriptionId: approvedExternalRxId } : {}),
        ...(approvedPharmacistId ? { pharmacistApprovedBy: approvedPharmacistId, pharmacistApprovedAt: now } : {}),
        stockDeducted: true,
        pickLines,
        status: "picking",
        trackingEvents: [{ status: "picking", timestamp: now, remarks: `Wave ${waveCode} queued by bin` }],
        createdBy: scope.actorId,
      },
      session,
    );
  });

  return reply.code(201).send({ success: true, data: doc.toJSON() });
}

export async function verifyPackShipment(req: FastifyRequest, reply: FastifyReply) {
  const { id } = req.params as { id: string };
  const input = object(req.body, ["locationId", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, input.locationId);
  const shipmentId = identifier(id);

  const doc = await PharmacyCourierShipment.findOne({
    _id: shipmentId,
    organizationId: scope.organizationId,
    locationId: scope.locationId,
  });
  if (!doc) throw new CommandError(404, "Shipment not found");
  if (doc.status !== "picking") throw new CommandError(409, "Only picking shipments can be pack-verified");

  doc.pickLines = doc.pickLines.map(l => ({ ...l, picked: true })) as any;
  doc.packVerifiedBy = new mongoose.Types.ObjectId(scope.actorId);
  doc.packVerifiedAt = new Date();
  doc.status = "packed";
  doc.trackingEvents.push({ status: "packed", timestamp: new Date(), remarks: "Packing verified" });
  await doc.save();
  return reply.send({ success: true, data: doc.toJSON() });
}

export async function handoverShipment(req: FastifyRequest, reply: FastifyReply) {
  const { id } = req.params as { id: string };
  const input = object(req.body, ["locationId", "riderHandoverRef", "awbNumber", "provider", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, input.locationId);
  const shipmentId = identifier(id);
  const riderHandoverRef = text(input.riderHandoverRef, "rider handover reference", 2, 120);
  const provider = String(input.provider || "manual");
  if (provider !== "manual" && process.env.PHARMACY_COURIER_ENABLED !== "true") {
    throw new CommandError(503, `Live ${provider} handover requires PHARMACY_COURIER_ENABLED=true`);
  }

  const updated = await withTransaction(async session => {
    if (!session) throw new CommandError(503, "Shipment handover requires transaction support");
    const doc = await PharmacyCourierShipment.findOne({
      _id: shipmentId,
      organizationId: scope.organizationId,
      locationId: scope.locationId,
    }).session(session);
    if (!doc) throw new CommandError(404, "Shipment not found");
    if (!["packed", "handover_ready"].includes(doc.status)) {
      throw new CommandError(409, "Shipment must be pack-verified before rider handover");
    }
    const nextAwb = typeof input.awbNumber === "string" && input.awbNumber.trim() ? input.awbNumber.trim() : doc.awbNumber;
    if (nextAwb !== doc.awbNumber || provider !== doc.provider) {
      if (await PharmacyCourierShipment.exists({ _id: { $ne: doc._id } as any, provider: provider as any, awbNumber: nextAwb }).session(session)) {
        throw new CommandError(409, "A courier shipment with this provider and AWB number already exists");
      }
    }
    doc.provider = provider as any;
    doc.riderHandoverRef = riderHandoverRef;
    doc.awbNumber = nextAwb;
    doc.status = "booked";
    doc.trackingEvents.push({ status: "booked", timestamp: new Date(), remarks: `Handed over (${riderHandoverRef})` });
    await doc.save({ session });
    await syncLinkedDispatch(session, scope, { invoiceId: doc.invoiceId, challanId: doc.challanId, provider: doc.provider, awbNumber: doc.awbNumber }, "dispatched");
    return doc;
  });
  return reply.send({ success: true, data: updated.toJSON() });
}

export async function resolveShipmentFailure(req: FastifyRequest, reply: FastifyReply) {
  const { id } = req.params as { id: string };
  const input = object(req.body, ["locationId", "status", "remarks", "returnRestocked", "paymentReconciled", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, input.locationId);
  const shipmentId = identifier(id);
  const status = String(input.status || "failed");
  if (!["failed", "cancelled", "rto"].includes(status)) {
    throw new CommandError(400, "Failure resolution status must be failed, cancelled, or rto");
  }

  const updated = await withTransaction(async session => {
    requireStockTransaction(session);
    const doc = await PharmacyCourierShipment.findOne({
      _id: shipmentId,
      organizationId: scope.organizationId,
      locationId: scope.locationId,
    }).session(session);
    if (!doc) throw new CommandError(404, "Shipment not found");

    const now = new Date();
    if (input.returnRestocked === true && doc.stockDeducted && !doc.returnRestocked) {
      for (const line of doc.pickLines) {
        const med = await Medicine.findOne({ _id: line.medicineId, locationId: scope.locationId, deletedAt: null }).session(session);
        if (!med) throw new CommandError(404, `Medicine not found for courier restock (${line.medicineName})`);
        const batchMovements: Array<{ batchId: mongoose.Types.ObjectId; beforeQuantity: number; afterQuantity: number; quantityDelta: number }> = [];
        for (const alloc of line.batchAllocations || []) {
          if (!alloc.batchId || alloc.quantity <= 0) continue;
          const batch = await MedicineBatch.findOne({
            _id: alloc.batchId,
            organizationId: scope.organizationId,
            locationId: scope.locationId,
          }).session(session);
          if (!batch) throw new CommandError(409, `Original dispatched batch not found for courier restock (${line.medicineName})`);
          const beforeQuantity = batch.quantity;
          const afterQuantity = beforeQuantity + alloc.quantity;
          const nextBatchStatus = ["quarantined", "recalled", "blocked"].includes(batch.status)
            ? batch.status
            : (batch as any).saleControl?.blocked
              ? "quarantined"
              : batch.expiryDate > now ? "active" : "expired";
          const batchUpd = await MedicineBatch.updateOne(
            { _id: batch._id, organizationId: scope.organizationId, locationId: scope.locationId, quantity: beforeQuantity, status: batch.status },
            { $inc: { quantity: alloc.quantity }, $set: { status: nextBatchStatus } },
            { session },
          );
          if (batchUpd.modifiedCount !== 1) {
            throw new CommandError(409, `Batch stock changed concurrently during courier restock (${line.medicineName})`);
          }
          batchMovements.push({ batchId: batch._id, beforeQuantity, afterQuantity, quantityDelta: alloc.quantity });
        }
        const afterMedQty = med.stockQuantity + line.quantity;
        const medUpd = await Medicine.updateOne(
          { _id: med._id, locationId: scope.locationId, deletedAt: null, stockQuantity: med.stockQuantity },
          { $inc: { stockQuantity: line.quantity, stockRevision: 1 }, $set: { stockLedgerStartedAt: med.stockLedgerStartedAt || now } },
          { session },
        );
        if (medUpd.modifiedCount !== 1) {
          throw new CommandError(409, `Medicine stock changed concurrently during courier restock (${line.medicineName})`);
        }
        await appendStockMovement(med, "adjustment", afterMedQty, batchMovements, session, {
          reason: "restock",
          actorId: scope.actorId,
          notes: `Courier ${status} restock (${doc.awbNumber})`,
        });
      }
      await pinActivePharmacyLocation(scope.locationId, session, false);
      doc.returnRestocked = true;
    } else if (input.returnRestocked === true) {
      doc.returnRestocked = true;
    }

    doc.status = status as any;
    if (input.paymentReconciled === true) doc.paymentReconciled = true;
    doc.trackingEvents.push({
      status,
      timestamp: now,
      remarks: typeof input.remarks === "string" ? input.remarks.trim() : "Delivery exception resolved",
    });
    await doc.save({ session });
    return doc;
  });
  return reply.send({ success: true, data: updated.toJSON() });
}

export async function handleCourierWebhook(req: FastifyRequest, reply: FastifyReply) {
  const secret = process.env.PHARMACY_COURIER_WEBHOOK_SECRET;
  if (!secret) {
    return reply.code(503).send({ success: false, message: "Configure PHARMACY_COURIER_WEBHOOK_SECRET before accepting courier webhooks" });
  }
  const sig = String(req.headers["x-courier-signature"] || "");
  const rawPayload = (req as any).rawBody || JSON.stringify(req.body || {});
  const expected = crypto.createHmac("sha256", secret).update(rawPayload).digest("hex");
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return reply.code(401).send({ success: false, message: "Invalid courier webhook signature" });
  }
  const body = (req.body || {}) as { awbNumber?: string; provider?: string; status?: string; remarks?: string };
  if (!body.awbNumber || !body.status) {
    throw new CommandError(400, "awbNumber and status are required");
  }
  const validStatus = ["booked", "picked_up", "in_transit", "delivered", "failed", "rto", "cancelled"];
  if (!validStatus.includes(body.status)) {
    throw new CommandError(400, "Invalid courier status");
  }
  const provider = body.provider ? String(body.provider).trim() : "manual";
  const updated = await PharmacyCourierShipment.findOneAndUpdate(
    { provider, awbNumber: body.awbNumber.trim() } as any,
    {
      $set: { status: body.status },
      $push: { trackingEvents: { status: body.status, timestamp: new Date(), remarks: body.remarks } },
    },
    { returnDocument: "after" },
  );
  if (!updated) throw new CommandError(404, "Shipment not found");
  const mappedDispatch =
    body.status === "delivered"
      ? "delivered"
      : ["picked_up", "in_transit"].includes(body.status)
        ? "in_transit"
        : body.status === "booked"
          ? "dispatched"
          : null;
  if (mappedDispatch && ((updated as any).invoiceId || (updated as any).challanId)) {
    await syncLinkedDispatch(
      null,
      { organizationId: String((updated as any).organizationId), locationId: String((updated as any).locationId), actorId: String((updated as any).createdBy) },
      { invoiceId: (updated as any).invoiceId, challanId: (updated as any).challanId, provider: (updated as any).provider, awbNumber: (updated as any).awbNumber },
      mappedDispatch,
    );
  }
  return reply.send({ success: true, data: { id: String((updated as any)._id), status: (updated as any).status } });
}
