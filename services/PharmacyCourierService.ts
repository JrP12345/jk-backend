import crypto from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import mongoose from "mongoose";
import { Medicine } from "../models/Medicine.ts";
import { PharmacyCourierShipment } from "../models/PharmacyCourierShipment.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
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
    const doc = await createWithSession(
      PharmacyCourierShipment,
      {
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        ...(input.invoiceId ? { invoiceId: identifier(input.invoiceId) } : {}),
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

  const pickLines: Array<{ medicineId: mongoose.Types.ObjectId; medicineName: string; binLocation: string; quantity: number; picked: boolean }> = [];
  let requiresPharmacist = false;
  for (const r of rawLines as Array<Record<string, unknown>>) {
    const medId = identifier(r?.medicineId);
    const quantity = whole(r?.quantity, "pick quantity");
    const med = await Medicine.findOne({ _id: medId, locationId: scope.locationId, deletedAt: null })
      .select("name scheduleType binLocation")
      .lean();
    if (!med) throw new CommandError(404, "Pick medicine not found at this branch");
    if (med.scheduleType !== "general") requiresPharmacist = true;
    pickLines.push({
      medicineId: med._id,
      medicineName: med.name,
      binLocation: (med as any).binLocation || "UNASSIGNED",
      quantity,
      picked: false,
    });
  }
  if (requiresPharmacist && input.pharmacistApproved !== true) {
    throw new CommandError(409, "Pharmacist approval is required before wave-picking scheduled medicines");
  }
  pickLines.sort((a, b) => a.binLocation.localeCompare(b.binLocation));

  const doc = await PharmacyCourierShipment.create({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
    provider: "manual",
    awbNumber: `WAVE-${waveCode}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`,
    waveCode,
    recipientName,
    recipientPincode,
    ...(input.pharmacistApproved === true ? { pharmacistApprovedBy: scope.actorId, pharmacistApprovedAt: new Date() } : {}),
    pickLines,
    status: "picking",
    trackingEvents: [{ status: "picking", timestamp: new Date(), remarks: `Wave ${waveCode} queued by bin` }],
    createdBy: scope.actorId,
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
