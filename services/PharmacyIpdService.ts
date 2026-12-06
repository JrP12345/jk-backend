import crypto from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import mongoose from "mongoose";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { Invoice } from "../models/Invoice.ts";
import { Organization } from "../models/Organization.ts";
import { Claim } from "../models/Claim.ts";
import { Encounter } from "../models/Encounter.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { Patient } from "../models/Patient.ts";
import { PharmacyIpdRequisition } from "../models/PharmacyIpdRequisition.ts";
import { PharmacyCrashCart } from "../models/PharmacyCrashCart.ts";
import { PharmacyProfessionalReview } from "../models/PharmacyProfessionalReview.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { dispenseMedicineFEFO } from "./PharmacyInventoryService.ts";
import { appendStockMovement } from "./PharmacyStockMovementService.ts";
import { loadPharmacyIssuer } from "./PharmacyDocumentService.ts";
import { qualifyPharmacyProfessional } from "./PharmacyPharmacistAuthority.ts";
import { pharmacyRequestAllows } from "./PharmacyCapabilityService.ts";
import { calculatePharmacyDocument, PHARMACY_CALCULATION_POLICY, type CalculationLine } from "./InvoiceCalculationService.ts";
import { calculatePharmacyInsuranceSplit } from "./PharmacyInsuranceService.ts";
import { allocatePharmacyInvoiceNumber } from "../utilities/invoiceNumber.ts";
import { pinActivePharmacyLocation } from "../utilities/pharmacyCapability.ts";
import { resolveEffectiveMedicineTax, resolveJurisdictionTaxMode, toPaise } from "../utilities/pharmacyTax.ts";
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

  const verifiedPatientId = input.patientId ? identifier(input.patientId) : undefined;
  if (verifiedPatientId && !await Patient.exists({ _id: verifiedPatientId, organizationId: scope.organizationId, deletedAt: null })) {
    throw new CommandError(404, "Patient not found in this organization");
  }

  const created = await withTransaction(async session => {
    if (!session) throw new CommandError(503, "IPD requisition requires transaction support");
    const doc = await createWithSession(
      PharmacyIpdRequisition,
      {
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        ...(verifiedPatientId ? { patientId: verifiedPatientId } : {}),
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

    const issuer = await loadPharmacyIssuer(scope.organizationId, scope.locationId);
    const org = await Organization.findById(scope.organizationId).select("workspaceProfile").session(session).lean();
    const timezone = await getLocationTimezone(scope.locationId);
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
      const restrictedDoctorId: string | undefined = input.doctorId ? identifier(input.doctorId) : undefined;
      if (isControlledSchedule(med.scheduleType)) {
        if (req.user?.role !== "root" && !await pharmacyRequestAllows(req, "dispense")) {
          throw new CommandError(403, "Controlled medicine permission (PHARMACY_DISPENSE_RESTRICTED) is required for IPD controlled issue");
        }
        if (!restrictedDoctorId) {
          throw new CommandError(409, "Prescriber review (doctorId) is required for IPD controlled medicine issues");
        }
      } else if (med.scheduleType === "schedule_h" || med.scheduleType === "schedule_h1") {
        await qualifyPharmacyProfessional(scope.organizationId, scope.locationId, scope.actorId, "pharmacist");
        if (!restrictedDoctorId) {
          throw new CommandError(409, "Prescriber review (doctorId) is required for IPD Schedule H / H1 ward issues");
        }
        await qualifyPharmacyProfessional(scope.organizationId, scope.locationId, restrictedDoctorId, "prescriber");
      }
      if (restrictedDoctorId && !reqDoc.prescriberDoctorId) {
        reqDoc.prescriberDoctorId = new mongoose.Types.ObjectId(restrictedDoctorId);
      }

      const fefo = await dispenseMedicineFEFO(String(med._id), scope.locationId, line.requestedQty, session, {
        organizationId: scope.organizationId,
        patientId: reqDoc.patientId,
        ...(restrictedDoctorId ? { doctorId: restrictedDoctorId } : {}),
        dispenseId: ipdDispenseId,
        dispensedBy: scope.actorId,
        dispensedAt: issuedAt,
        channel: "hospital_ipd",
        hospitalIpd: true,
        vaultCustodyVerified: input.vaultCustodyVerified === true,
        prescriptionCopyRef: `IPD-${reqDoc.admissionRef}`,
        notes: `IPD ward issue (${reqDoc.wardName} / ${reqDoc.admissionRef})`,
      });
      for (const allocated of fefo.dispensedBatches) {
        if (allocated.batchId) {
          line.batchAllocations.push({ batchId: new mongoose.Types.ObjectId(allocated.batchId), quantity: allocated.quantity, returnedQuantity: 0 });
        }
      }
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
    if (reqDoc.dischargeReconciled) {
      throw new CommandError(409, "Cannot record MAR after IPD discharge reconciliation");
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
    if (reqDoc.dischargeReconciled) {
      throw new CommandError(409, "Cannot return ward stock after IPD discharge reconciliation");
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
    const now = new Date();
    const batchMovements: Array<{ batchId: mongoose.Types.ObjectId; beforeQuantity: number; afterQuantity: number; quantityDelta: number }> = [];
    let remainingReturn = returnQty;
    for (const alloc of line.batchAllocations) {
      if (remainingReturn <= 0) break;
      const alreadyReturned = alloc.returnedQuantity || 0;
      const capacity = alloc.quantity - alreadyReturned;
      if (capacity <= 0) continue;
      const take = Math.min(remainingReturn, capacity);
      const batch = await MedicineBatch.findOne({ _id: alloc.batchId, organizationId: scope.organizationId, locationId: scope.locationId }).session(session);
      if (!batch) throw new CommandError(409, "Original ward-issued batch not found for return");
      const beforeBatchQty = batch.quantity;
      const afterBatchQty = beforeBatchQty + take;
      const nextBatchStatus = ["quarantined", "recalled", "blocked"].includes(batch.status)
        ? batch.status
        : (batch as any).saleControl?.blocked
          ? "quarantined"
          : batch.expiryDate > now ? "active" : "expired";
      const batchUpd = await MedicineBatch.updateOne(
        { _id: batch._id, organizationId: scope.organizationId, locationId: scope.locationId, quantity: beforeBatchQty, status: batch.status },
        { $inc: { quantity: take }, $set: { status: nextBatchStatus } },
        { session },
      );
      if (batchUpd.modifiedCount !== 1) throw new CommandError(409, "Batch stock changed concurrently during ward return");
      alloc.returnedQuantity = alreadyReturned + take;
      batchMovements.push({ batchId: batch._id, beforeQuantity: beforeBatchQty, afterQuantity: afterBatchQty, quantityDelta: take });
      remainingReturn -= take;
    }
    if (remainingReturn > 0) {
      throw new CommandError(409, "Original ward-issued batch allocations are insufficient for return");
    }
    const afterMedQty = med.stockQuantity + returnQty;
    const medUpd = await Medicine.updateOne(
      { _id: med._id, locationId: scope.locationId, deletedAt: null, stockQuantity: med.stockQuantity },
      { $inc: { stockQuantity: returnQty, stockRevision: 1 }, $set: { stockLedgerStartedAt: med.stockLedgerStartedAt || now } },
      { session },
    );
    if (medUpd.modifiedCount !== 1) throw new CommandError(409, "Medicine stock changed concurrently during ward return");
    await appendStockMovement(
      med,
      "adjustment",
      afterMedQty,
      batchMovements,
      session,
      { reason: "restock", actorId: scope.actorId, notes: `IPD ward return (${reqDoc.wardName} / ${reqDoc.admissionRef})` },
    );
    await pinActivePharmacyLocation(scope.locationId, session, false);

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

  let doc;
  try {
    doc = await withTransaction(async session => {
      requireStockTransaction(session);
      const issuer = await loadPharmacyIssuer(scope.organizationId, scope.locationId);
      const org = await Organization.findById(scope.organizationId).select("workspaceProfile").session(session).lean();
      const timezone = await getLocationTimezone(scope.locationId);
      const now = new Date();
      const todayKey = locationDateKey(now, timezone);

      const items: Array<{ medicineId: mongoose.Types.ObjectId; medicineName: string; parLevelQty: number; currentQty: number; batchNumber?: string; expiryDate?: Date }> = [];
      for (const r of rawItems as Array<Record<string, unknown>>) {
        const medicineId = identifier(r?.medicineId);
        const parLevelQty = whole(r?.parLevelQty, "par level quantity");
        const currentQty = whole(r?.currentQty ?? 0, "current quantity");
        const med = await Medicine.findOne({ _id: medicineId, locationId: scope.locationId, deletedAt: null })
          .select("name scheduleType requiresScheduleC")
          .session(session)
          .lean();
        if (!med) throw new CommandError(404, "Crash cart medicine not found");
        let lastBatch: { batchNumber?: string; expiryDate?: Date } | undefined;
        if (currentQty > 0) {
          if (isControlledSchedule(med.scheduleType)) {
            throw new CommandError(409, "Controlled Schedule X / NDPS medicines cannot be seeded as unverified crash-cart initial stock");
          }
          validateSellerLicences(issuer, todayKey, {
            channel: "hospital_ipd",
            scheduleType: med.scheduleType,
            requiresScheduleC: Boolean((med as any).requiresScheduleC),
            workspaceProfile: org?.workspaceProfile,
            locationId: scope.locationId,
            stateCode: issuer.stateCode,
          });
          const fefo = await dispenseMedicineFEFO(medicineId, scope.locationId, currentQty, session, {
            organizationId: scope.organizationId,
            dispensedBy: scope.actorId,
            dispensedAt: now,
            channel: "hospital_ipd",
            notes: `Crash cart initial fill (${cartCode})`,
          });
          const tail = fefo.pricedAllocations[fefo.pricedAllocations.length - 1];
          if (tail) lastBatch = { batchNumber: tail.batchNumber, expiryDate: tail.expiryDate };
        }
        items.push({
          medicineId: new mongoose.Types.ObjectId(medicineId),
          medicineName: med.name,
          parLevelQty,
          currentQty,
          ...(lastBatch?.batchNumber ? { batchNumber: lastBatch.batchNumber } : {}),
          ...(lastBatch?.expiryDate ? { expiryDate: lastBatch.expiryDate } : {}),
        });
      }

      const belowPar = items.some(i => i.currentQty < i.parLevelQty);
      return createWithSession(
        PharmacyCrashCart,
        {
          organizationId: scope.organizationId,
          locationId: scope.locationId,
          cartCode,
          wardOrOtName,
          ...(typeof input.sealNumber === "string" && input.sealNumber.trim() ? { sealNumber: input.sealNumber.trim() } : {}),
          status: belowPar ? "replenishment_due" : "sealed",
          items,
          lastCheckedAt: now,
          lastCheckedBy: scope.actorId,
        },
        session,
      );
    });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) {
      throw new CommandError(409, "A crash cart with this code already exists at this branch");
    }
    throw err;
  }

  return reply.code(201).send({ success: true, data: doc.toJSON() });
}

export async function reconcileIpdDischarge(req: FastifyRequest, reply: FastifyReply) {
  const input = object(req.body, [
    "locationId",
    "admissionRef",
    "patientId",
    "encounterId",
    "doctorId",
    "payerName",
    "policyNumber",
    "preAuthCode",
    "preAuthCeilingPaise",
    "defaultCopayPercent",
    "organizationId",
    "organization_id",
  ]);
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
    if (!await Patient.exists({ _id: patientId, organizationId: scope.organizationId, deletedAt: null }).session(session)) {
      throw new CommandError(404, "Patient not found in this organization");
    }

    const qtyByMed = new Map<string, { medicineId: mongoose.Types.ObjectId; name: string; qty: number }>();
    for (const r of reqs) {
      for (const l of r.lines) {
        const netIssued = l.issuedQty - l.returnedQty;
        if (netIssued <= 0) continue;
        const marAdministered = l.marEntries.reduce((s, e) => s + e.doseQty, 0);
        if (l.marEntries.length > 0 && netIssued - marAdministered > 0) {
          throw new CommandError(409, `Return unadministered ward stock for ${l.medicineName} before discharge reconciliation`);
        }
        const billQty = l.marEntries.length > 0 ? marAdministered : netIssued;
        if (billQty <= 0) continue;
        const key = String(l.medicineId);
        const cur = qtyByMed.get(key) || { medicineId: l.medicineId, name: l.medicineName, qty: 0 };
        cur.qty += billQty;
        qtyByMed.set(key, cur);
      }
    }
    if (qtyByMed.size === 0) {
      throw new CommandError(409, "No administered or billable ward doses found for discharge");
    }

    const meds = await Medicine.find({
      _id: { $in: [...qtyByMed.values()].map(v => v.medicineId) },
      locationId: scope.locationId,
    })
      .select("price hsnCode gstRate taxClassification")
      .session(session)
      .lean();
    const issuer = await loadPharmacyIssuer(scope.organizationId, scope.locationId);
    const timezone = await getLocationTimezone(scope.locationId);
    const fallbackPrescriber = await PharmacyProfessionalReview.findOne({
      organizationId: scope.organizationId,
      locationId: scope.locationId,
      profession: "prescriber",
      active: true,
    })
      .select("userId")
      .session(session)
      .lean();
    const now = new Date();
    const todayKey = locationDateKey(now, timezone);
    const medById = new Map(meds.map(m => [String(m._id), m]));
    const taxMode = issuer.stateCode
      ? resolveJurisdictionTaxMode(issuer.stateCode, issuer.stateCode, issuer.registration).taxMode
      : "none";

    const calcLines: CalculationLine[] = [];
    const preparedItems: Array<{
      lineId: string;
      medicineName: string;
      qty: number;
      hsnSacCode: string;
      gstRate: number;
      taxTreatment: string;
      unitCode: string;
    }> = [];
    let idx = 0;
    for (const entry of qtyByMed.values()) {
      idx++;
      const med = medById.get(String(entry.medicineId));
      const unitPricePaise = toPaise(Number((med as any)?.price || 0));
      let hsnCode = String((med as any)?.hsnCode || "3004");
      let gstRate = Number((med as any)?.gstRate || 0);
      let treatment = gstRate > 0 ? "taxable" : "exempt";
      let unitCode = "NOS";
      if ((med as any)?.taxClassification?.confirmedAt) {
        const eff = resolveEffectiveMedicineTax(med, todayKey);
        hsnCode = eff.hsnCode;
        gstRate = eff.gstRate;
        treatment = eff.treatment;
        unitCode = eff.unitCode;
      }
      if (taxMode === "none") {
        gstRate = 0;
        treatment = issuer.registration === "composition" ? "exempt" : "nil_rated";
      }
      const lineId = `ipd-dis-${idx}`;
      calcLines.push({
        lineId,
        quantity: entry.qty,
        unitPrice: { numeratorPaise: unitPricePaise, denominatorUnits: 1 },
        gstRateBps: Math.round(gstRate * 100),
        lineDiscountPaise: 0,
      });
      preparedItems.push({
        lineId,
        medicineName: entry.name,
        qty: entry.qty,
        hsnSacCode: hsnCode,
        gstRate,
        taxTreatment: treatment,
        unitCode,
      });
    }

    const calculation = calculatePharmacyDocument({
      policy: PHARMACY_CALCULATION_POLICY,
      currency: "INR",
      priceMode: issuer.pricesIncludeTax === false ? "exclusive" : "inclusive",
      taxMode,
      lines: calcLines,
      invoiceDiscountPaise: 0,
      roundOffPaise: 0,
    });

    const totals = calculation.totals;
    const totalTaxPaise = totals.cgstPaise + totals.sgstPaise + totals.utgstPaise + totals.igstPaise;
    const invoiceItems = preparedItems.map((meta, i) => {
      const cl = calculation.lines[i];
      return {
        calculationLineId: meta.lineId,
        description: `${meta.medicineName} (IPD ${admissionRef})`,
        quantity: meta.qty,
        amount: cl.baseAmountPaise / meta.qty / 100,
        totalItemAmount: cl.grossAmountPaise / 100,
        lineAmount: cl.grossAmountPaise / 100,
        hsnSacCode: meta.hsnSacCode,
        gstRate: meta.gstRate,
        unitCode: meta.unitCode,
        taxTreatment: meta.taxTreatment,
        baseAmountPaise: cl.baseAmountPaise,
        cgstPaise: cl.cgstPaise,
        sgstPaise: cl.sgstPaise,
        utgstPaise: cl.utgstPaise,
        igstPaise: cl.igstPaise,
        grossAmountPaise: cl.grossAmountPaise,
        cgstAmount: cl.cgstPaise / 100,
        sgstAmount: cl.sgstPaise / 100,
        utgstAmount: cl.utgstPaise / 100,
        igstAmount: cl.igstPaise / 100,
      };
    });

    const doctorId = input.doctorId
      ? identifier(input.doctorId)
      : reqs.find(r => r.prescriberDoctorId)?.prescriberDoctorId || (fallbackPrescriber as any)?.userId || scope.actorId;
    if (String(doctorId) !== String(scope.actorId) && !await OrgMember.exists({ organizationId: scope.organizationId, userId: doctorId }).session(session)) {
      throw new CommandError(404, "Attending doctor does not belong to this organization");
    }
    const encounterId = input.encounterId
      ? identifier(input.encounterId)
      : reqs.find(r => r.encounterId)?.encounterId;
    if (encounterId && !await Encounter.exists({ _id: encounterId, organizationId: scope.organizationId, deletedAt: null }).session(session)) {
      throw new CommandError(404, "Linked encounter not found in this organization");
    }

    const numbering = await allocatePharmacyInvoiceNumber(scope.locationId, now);
    const invoice = await createWithSession(
      Invoice,
      {
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        patientId,
        doctorId,
        ...(encounterId ? { encounterId } : {}),
        kind: "clinical",
        createdBy: scope.actorId,
        issuedAt: now,
        ...numbering,
        supplierGstin: issuer.gstin,
        placeOfSupply: issuer.stateCode,
        isInterstate: taxMode === "igst",
        calculation,
        subtotal: totals.baseAmountPaise / 100,
        taxableAmount: totals.baseAmountPaise / 100,
        tax: totalTaxPaise / 100,
        cgstTotal: totals.cgstPaise / 100,
        sgstTotal: totals.sgstPaise / 100,
        utgstTotal: totals.utgstPaise / 100,
        igstTotal: totals.igstPaise / 100,
        totalAmount: totals.payablePaise / 100,
        balanceDue: totals.payablePaise / 100,
        status: "unpaid",
        items: invoiceItems,
        notes: `IPD Pharmacy Discharge Reconciliation (${admissionRef})`,
      },
      session,
    );

    let linkedClaim: { claimId: string; claimNumber: string; payerSharePaise: number; patientCopayPaise: number } | undefined;
    if (typeof input.payerName === "string" && input.payerName.trim() && typeof input.policyNumber === "string" && input.policyNumber.trim()) {
      const split = await calculatePharmacyInsuranceSplit({
        organizationId: scope.organizationId,
        tpaName: input.payerName.trim(),
        defaultCopayPercent: input.defaultCopayPercent !== undefined ? Number(input.defaultCopayPercent) : 0,
        preAuthCeilingPaise: input.preAuthCeilingPaise !== undefined ? whole(input.preAuthCeilingPaise, "pre-auth ceiling") : undefined,
        lines: [{ totalPaise: totals.payablePaise }],
      });
      const claimDoc = await createWithSession(
        Claim,
        {
          claimNumber: `CLM-${crypto.randomBytes(4).toString("hex").toUpperCase()}`,
          organizationId: scope.organizationId,
          locationId: scope.locationId,
          patientId,
          invoiceId: invoice._id,
          payerName: input.payerName.trim(),
          policyNumber: input.policyNumber.trim(),
          preAuthCode: typeof input.preAuthCode === "string" ? input.preAuthCode.trim() : "",
          totalClaimAmount: split.payerSharePaise / 100,
          status: "submitted",
          submittedAt: now,
        },
        session,
      );
      linkedClaim = {
        claimId: String(claimDoc._id),
        claimNumber: claimDoc.claimNumber,
        payerSharePaise: split.payerSharePaise,
        patientCopayPaise: split.patientCopayPaise,
      };
    }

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
        details: {
          admissionRef,
          invoiceNumber: numbering.invoiceNumber,
          totalAmount: totals.payablePaise / 100,
          taxAmount: totalTaxPaise / 100,
          requisitionsCount: reqs.length,
          ...(linkedClaim ? { claimId: linkedClaim.claimId, claimNumber: linkedClaim.claimNumber } : {}),
        },
      },
      session,
    );
    await pinActivePharmacyLocation(scope.locationId, session, false);

    return {
      invoiceId: String(invoice._id),
      invoiceNumber: numbering.invoiceNumber,
      totalAmount: totals.payablePaise / 100,
      taxAmount: totalTaxPaise / 100,
      requisitionsCount: reqs.length,
      items: invoiceItems,
      ...(linkedClaim ? { claim: linkedClaim } : {}),
    };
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

    const issuer = await loadPharmacyIssuer(scope.organizationId, scope.locationId);
    const org = await Organization.findById(scope.organizationId).select("workspaceProfile").session(session).lean();
    const timezone = await getLocationTimezone(scope.locationId);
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
      const fefo = await dispenseMedicineFEFO(String(med._id), scope.locationId, needed, session, {
        organizationId: scope.organizationId,
        dispensedBy: scope.actorId,
        dispensedAt: new Date(),
        channel: "hospital_ipd",
        notes: `Crash cart replenishment (${cart.cartCode})`,
      });
      const lastBatch = fefo.pricedAllocations[fefo.pricedAllocations.length - 1];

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
