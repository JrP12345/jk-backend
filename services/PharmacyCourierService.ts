import crypto from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import mongoose from "mongoose";
import { Invoice } from "../models/Invoice.ts";
import { Medicine } from "../models/Medicine.ts";
import { Organization } from "../models/Organization.ts";
import { PharmacyCourierShipment } from "../models/PharmacyCourierShipment.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { pharmacyRequestAllows } from "./PharmacyCapabilityService.ts";
import { loadPharmacyIssuer } from "./PharmacyDocumentService.ts";
import { qualifyPharmacyProfessional } from "./PharmacyPharmacistAuthority.ts";
import { readExternalPrescription, externalPrescriptionDocument, reviewedExternalMedicine } from "./PharmacyExternalPrescriptionService.ts";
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

export async function createCourierShipment(req: FastifyRequest, reply: FastifyReply) {
  const input = object(req.body, [
    "locationId",
    "invoiceId",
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

  const shipment = await withTransaction(async session => {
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
    const doc = await createWithSession(
      PharmacyCourierShipment,
      {
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        ...(verifiedInvoiceId ? { invoiceId: verifiedInvoiceId } : {}),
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
    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_COURIER_BOOKED",
        category: "BILLING",
        targetModel: "PharmacyCourierShipment",
        targetId: doc._id,
        details: { provider, awbNumber },
      },
      session,
    );
    return doc;
  });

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

  const pickLines: Array<{ medicineId: mongoose.Types.ObjectId; medicineName: string; binLocation: string; quantity: number; picked: boolean }> = [];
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
    if (med.scheduleType !== "general") {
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
  const doc = await withTransaction(async session => {
    if (!session?.inTransaction()) {
      throw new CommandError(503, "Wave-pick scheduling requires a transaction-capable database");
    }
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
      if (extRow.status !== "approved" || extRow.validUntil.getTime() < Date.now()) {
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
    }
    pickLines.sort((a, b) => a.binLocation.localeCompare(b.binLocation));

    return createWithSession(
      PharmacyCourierShipment,
      {
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        provider: "manual",
        awbNumber: `WAVE-${waveCode}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`,
        waveCode,
        recipientName,
        recipientPincode,
        ...(approvedExternalRxId ? { externalPrescriptionId: approvedExternalRxId } : {}),
        ...(approvedPharmacistId ? { pharmacistApprovedBy: approvedPharmacistId, pharmacistApprovedAt: new Date() } : {}),
        pickLines,
        status: "picking",
        trackingEvents: [{ status: "picking", timestamp: new Date(), remarks: `Wave ${waveCode} queued by bin` }],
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

  const doc = await PharmacyCourierShipment.findOne({
    _id: shipmentId,
    organizationId: scope.organizationId,
    locationId: scope.locationId,
  });
  if (!doc) throw new CommandError(404, "Shipment not found");
  if (!["packed", "handover_ready"].includes(doc.status)) {
    throw new CommandError(409, "Shipment must be pack-verified before rider handover");
  }

  doc.riderHandoverRef = riderHandoverRef;
  if (typeof input.awbNumber === "string" && input.awbNumber.trim()) doc.awbNumber = input.awbNumber.trim();
  doc.status = "booked";
  doc.trackingEvents.push({ status: "booked", timestamp: new Date(), remarks: `Handed over (${riderHandoverRef})` });
  await doc.save();
  return reply.send({ success: true, data: doc.toJSON() });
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

  const doc = await PharmacyCourierShipment.findOne({
    _id: shipmentId,
    organizationId: scope.organizationId,
    locationId: scope.locationId,
  });
  if (!doc) throw new CommandError(404, "Shipment not found");

  doc.status = status as any;
  if (input.returnRestocked === true) doc.returnRestocked = true;
  if (input.paymentReconciled === true) doc.paymentReconciled = true;
  doc.trackingEvents.push({
    status,
    timestamp: new Date(),
    remarks: typeof input.remarks === "string" ? input.remarks.trim() : "Delivery exception resolved",
  });
  await doc.save();
  return reply.send({ success: true, data: doc.toJSON() });
}

export async function handleCourierWebhook(req: FastifyRequest, reply: FastifyReply) {
  const secret = process.env.PHARMACY_COURIER_WEBHOOK_SECRET;
  if (secret) {
    const sig = String(req.headers["x-courier-signature"] || "");
    const expected = crypto.createHmac("sha256", secret).update(JSON.stringify(req.body || {})).digest("hex");
    if (sig !== expected) {
      return reply.code(401).send({ success: false, message: "Invalid courier webhook signature" });
    }
  }
  const body = (req.body || {}) as { awbNumber?: string; provider?: string; status?: string; remarks?: string };
  if (!body.awbNumber || !body.status) {
    throw new CommandError(400, "awbNumber and status are required");
  }
  const validStatus = ["booked", "picked_up", "in_transit", "delivered", "failed", "rto", "cancelled"];
  if (!validStatus.includes(body.status)) {
    throw new CommandError(400, "Invalid courier status");
  }
  const updated = await PharmacyCourierShipment.findOneAndUpdate(
    { awbNumber: body.awbNumber.trim(), ...(body.provider ? { provider: body.provider } : {}) } as any,
    {
      $set: { status: body.status },
      $push: { trackingEvents: { status: body.status, timestamp: new Date(), remarks: body.remarks } },
    },
    { returnDocument: "after" },
  );
  if (!updated) throw new CommandError(404, "Shipment not found");
  return reply.send({ success: true, data: { id: String((updated as any)._id), status: (updated as any).status } });
}
