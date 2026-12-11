import crypto from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import mongoose from "mongoose";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { PharmacyCompoundingFormula } from "../models/PharmacyCompoundingFormula.ts";
import { PharmacyLtcCycle } from "../models/PharmacyLtcCycle.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { appendStockMovement } from "./PharmacyStockMovementService.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { requireStockTransaction } from "../utilities/pharmacyInventory.ts";
import { identifier, object, text, whole } from "../schemas/pharmacyPurchases.ts";
import { pinActivePharmacyLocation } from "../utilities/pharmacyCapability.ts";
import { getEffectivePermissions } from "../utilities/permissions.ts";

export async function configureMedicineSpecialtyProfile(req: FastifyRequest, reply: FastifyReply) {
  const { id } = req.params as { id: string };
  const input = object(req.body, [
    "locationId",
    "mode",
    "beyondUseHours",
    "blisterCycleDays",
    "withdrawalPeriodDays",
    "species",
    "ayushSystem",
    "isotopeHalfLifeHours",
    "initialActivityMbq",
    "validated",
    "validatedByRef",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, input.locationId);
  const medicineId = identifier(id);
  const mode = String(input.mode || "standard");
  if (!["standard", "compounding", "ltc_blister", "veterinary", "ayush", "radiopharmacy"].includes(mode)) {
    throw new CommandError(400, "Invalid specialty mode");
  }
  const validated = input.validated === true;
  if (validated) {
    if (req.user?.role !== "root") {
      const perms = await getEffectivePermissions(req.user!.role, req.user!.organization_id, req.user!.authVersion, true);
      if (!perms.has("MANAGE_ORGANIZATION")) {
        throw new CommandError(403, "Administrator review permission (MANAGE_ORGANIZATION) is required to validate specialty dispensing");
      }
    }
    if (typeof input.validatedByRef !== "string" || input.validatedByRef.trim().length < 3) {
      throw new CommandError(400, "Professional validation requires a signer/licence reference");
    }
  }
  const ayushSystem = typeof input.ayushSystem === "string" && input.ayushSystem.trim() ? input.ayushSystem.trim() : undefined;
  if (mode === "ayush" && ayushSystem && !["ayurveda", "unani", "siddha", "homeopathy"].includes(ayushSystem)) {
    throw new CommandError(400, "Invalid AYUSH medicinal system (choose Ayurveda, Unani, Siddha or Homeopathy)");
  }

  const updated = await withTransaction(async session => {
    requireStockTransaction(session);
    const saved = await Medicine.findOneAndUpdate(
      { _id: medicineId, locationId: scope.locationId, deletedAt: null, ...(mode !== "standard" ? { retailNonLot: { $ne: true } } : {}) },
      {
        $set: {
          specialtyProfile: {
            mode,
            ...(input.beyondUseHours !== undefined ? { beyondUseHours: Number(input.beyondUseHours) } : {}),
            ...(input.blisterCycleDays !== undefined ? { blisterCycleDays: Number(input.blisterCycleDays) } : {}),
            ...(input.withdrawalPeriodDays !== undefined ? { withdrawalPeriodDays: Number(input.withdrawalPeriodDays) } : {}),
            ...(typeof input.species === "string" && input.species.trim() ? { species: input.species.trim() } : {}),
            ...(ayushSystem ? { ayushSystem } : {}),
            ...(input.isotopeHalfLifeHours !== undefined ? { isotopeHalfLifeHours: Number(input.isotopeHalfLifeHours) } : {}),
            ...(input.initialActivityMbq !== undefined ? { initialActivityMbq: Number(input.initialActivityMbq) } : {}),
            professionalValidation: {
              validated,
              ...(typeof input.validatedByRef === "string" && input.validatedByRef.trim() ? { validatedByRef: input.validatedByRef.trim() } : {}),
              ...(validated ? { validatedAt: new Date() } : {}),
            },
          },
        },
      },
      { session, returnDocument: "after", runValidators: true },
    );
    if (!saved) {
      if (mode !== "standard" && await Medicine.exists({ _id: medicineId, locationId: scope.locationId, deletedAt: null, retailNonLot: true }).session(session)) {
        throw new CommandError(409, "General merchandise without lot details cannot use specialty dispensing workflows");
      }
      throw new CommandError(404, "Medicine not found at this branch");
    }
    await pinActivePharmacyLocation(scope.locationId, session);
    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_MEDICINE_SPECIALTY_UPDATED",
        category: "ADMIN",
        targetModel: "Medicine",
        targetId: saved._id,
        details: { mode, ...(ayushSystem ? { ayushSystem } : {}), validated },
      },
      session,
    );
    return saved;
  });
  return reply.send({ success: true, data: updated.toJSON() });
}

export async function listCompoundingFormulas(req: FastifyRequest, reply: FastifyReply) {
  const query = object(req.query, ["locationId", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, query.locationId);
  const items = await PharmacyCompoundingFormula.find({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
  })
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
  return reply.send({ success: true, data: { items } });
}

export async function createCompoundingFormula(req: FastifyRequest, reply: FastifyReply) {
  const input = object(req.body, [
    "locationId",
    "formulaName",
    "finishedMedicineId",
    "beyondUseHours",
    "ingredients",
    "validated",
    "validatedByRef",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, input.locationId);
  const formulaName = text(input.formulaName, "formula name", 2, 160);
  const finishedMedicineId = identifier(input.finishedMedicineId);
  const beyondUseHours = Number(input.beyondUseHours || 24);
  const rawIngredients = Array.isArray(input.ingredients) ? input.ingredients : [];
  if (!rawIngredients.length) throw new CommandError(400, "Compounding formula requires at least 1 raw ingredient");

  const ingredients: Array<{ medicineId: mongoose.Types.ObjectId; medicineName: string; qtyPerBatch: number }> = [];
  for (const r of rawIngredients as Array<Record<string, unknown>>) {
    const medId = identifier(r?.medicineId);
    const qtyPerBatch = whole(r?.qtyPerBatch, "ingredient quantity");
    const med = await Medicine.findOne({ _id: medId, locationId: scope.locationId, deletedAt: null }).select("name").lean();
    if (!med) throw new CommandError(404, "Raw ingredient medicine not found");
    ingredients.push({ medicineId: new mongoose.Types.ObjectId(medId), medicineName: med.name, qtyPerBatch });
  }

  const validated = input.validated === true;
  if (validated && (typeof input.validatedByRef !== "string" || input.validatedByRef.trim().length < 3)) {
    throw new CommandError(400, "Approved compounding formulation requires professional validation reference");
  }

  const doc = await PharmacyCompoundingFormula.create({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
    formulaName,
    finishedMedicineId,
    beyondUseHours,
    ingredients,
    professionalValidation: {
      validated,
      ...(typeof input.validatedByRef === "string" && input.validatedByRef.trim() ? { validatedByRef: input.validatedByRef.trim() } : {}),
      ...(validated ? { validatedAt: new Date() } : {}),
    },
  });

  return reply.code(201).send({ success: true, data: doc.toJSON() });
}

export async function produceCompoundingBatch(req: FastifyRequest, reply: FastifyReply) {
  const { id } = req.params as { id: string };
  const input = object(req.body, ["locationId", "batchNumber", "producedQty", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, input.locationId);
  const formulaId = identifier(id);
  const batchNumber = text(input.batchNumber, "compounded batch number", 2, 60);
  const producedQty = whole(input.producedQty ?? 1, "produced quantity");
  if (producedQty < 1) throw new CommandError(400, "Produced quantity must be positive");

  const result = await withTransaction(async session => {
    requireStockTransaction(session);
    const formula = await PharmacyCompoundingFormula.findOne({
      _id: formulaId,
      organizationId: scope.organizationId,
      locationId: scope.locationId,
    }).session(session);
    if (!formula) throw new CommandError(404, "Compounding formula not found");
    if (!formula.professionalValidation?.validated) {
      throw new CommandError(409, "Compounding production is disabled pending professional and regulatory validation");
    }

    const rawLotAllocations: Array<{ medicineId: mongoose.Types.ObjectId; batchId: mongoose.Types.ObjectId; quantity: number }> = [];
    for (const ing of formula.ingredients) {
      const needed = ing.qtyPerBatch * producedQty;
      const med = await Medicine.findOne({ _id: ing.medicineId, locationId: scope.locationId, deletedAt: null }).session(session);
      if (!med || med.stockQuantity < needed) {
        throw new CommandError(409, `Insufficient raw ingredient stock for ${ing.medicineName}`);
      }
      let remaining = needed;
      const batches = await MedicineBatch.find({
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        medicineId: ing.medicineId,
        status: "active",
        quantity: { $gt: 0 },
      })
        .sort({ expiryDate: 1, _id: 1 })
        .session(session);
      const allocations: Array<{ batchId: mongoose.Types.ObjectId; beforeQuantity: number; afterQuantity: number; quantityDelta: number }> = [];
      for (const b of batches) {
        if (remaining <= 0) break;
        const take = Math.min(remaining, b.quantity);
        const nextQty = b.quantity - take;
        await MedicineBatch.updateOne(
          { _id: b._id, quantity: b.quantity },
          { $inc: { quantity: -take }, $set: { status: nextQty === 0 ? "depleted" : "active" } },
          { session },
        );
        allocations.push({ batchId: b._id, beforeQuantity: b.quantity, afterQuantity: nextQty, quantityDelta: -take });
        rawLotAllocations.push({ medicineId: ing.medicineId, batchId: b._id, quantity: take });
        remaining -= take;
      }
      if (remaining > 0) throw new CommandError(409, `Insufficient active raw batch stock for ${ing.medicineName}`);
      await Medicine.updateOne(
        { _id: med._id },
        { $inc: { stockQuantity: -needed, stockRevision: 1 }, $set: { stockLedgerStartedAt: med.stockLedgerStartedAt || new Date() } },
        { session },
      );
      await appendStockMovement(med, "dispense", med.stockQuantity - needed, allocations, session, {
        actorId: scope.actorId,
        notes: `Compounding raw consumption (${formula.formulaName} / ${batchNumber})`,
      });
    }

    const finishedMed = await Medicine.findOne({ _id: formula.finishedMedicineId, locationId: scope.locationId, deletedAt: null }).session(session);
    if (!finishedMed) throw new CommandError(404, "Finished compounded medicine not found");
    const expiryDate = new Date(Date.now() + formula.beyondUseHours * 3600 * 1000);
    const finishedBatch = await createWithSession(
      MedicineBatch,
      {
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        medicineId: finishedMed._id,
        batchNumber,
        expiryDate,
        quantity: producedQty,
        sellingPrice: Number((finishedMed as any).price || 0),
        purchaseCost: 0,
        receiptKind: "receipt",
        status: "active",
      },
      session,
    );
    await Medicine.updateOne(
      { _id: finishedMed._id },
      { $inc: { stockQuantity: producedQty, stockRevision: 1 }, $set: { stockLedgerStartedAt: finishedMed.stockLedgerStartedAt || new Date() } },
      { session },
    );
    await appendStockMovement(
      finishedMed,
      "receipt",
      finishedMed.stockQuantity + producedQty,
      [{ batchId: finishedBatch._id, beforeQuantity: 0, afterQuantity: producedQty, quantityDelta: producedQty }],
      session,
      { actorId: scope.actorId, notes: `Compounded batch produced (${formula.formulaName})` },
    );

    formula.productionHistory.push({
      batchNumber,
      producedQty,
      rawLotAllocations,
      producedAt: new Date(),
      producedBy: new mongoose.Types.ObjectId(scope.actorId),
    });
    await formula.save({ session });
    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_COMPOUNDING_BATCH_PRODUCED",
        category: "CLINICAL_WRITE",
        targetModel: "PharmacyCompoundingFormula",
        targetId: formula._id,
        details: { batchNumber, producedQty, rawLotsCount: rawLotAllocations.length },
      },
      session,
    );

    return { formulaId: String(formula._id), batchId: String(finishedBatch._id), batchNumber, producedQty, rawLotAllocations };
  });

  return reply.code(201).send({ success: true, data: result });
}

export async function listLtcCycles(req: FastifyRequest, reply: FastifyReply) {
  const query = object(req.query, ["locationId", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, query.locationId);
  const items = await PharmacyLtcCycle.find({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
  })
    .sort({ dispensedAt: -1 })
    .limit(100)
    .lean();
  return reply.send({ success: true, data: { items } });
}

export async function recordLtcCycle(req: FastifyRequest, reply: FastifyReply) {
  const input = object(req.body, [
    "locationId",
    "residentName",
    "residentCode",
    "cycleNumber",
    "cycleDays",
    "medicineId",
    "quantity",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, input.locationId);
  const residentName = text(input.residentName, "resident name", 2, 160);
  const residentCode = text(input.residentCode, "resident code", 2, 60);
  const cycleNumber = whole(input.cycleNumber, "cycle number");
  const cycleDays = whole(input.cycleDays ?? 28, "cycle days");
  const medicineId = identifier(input.medicineId);
  const quantity = whole(input.quantity, "quantity");
  const med = await Medicine.findOne({ _id: medicineId, locationId: scope.locationId, deletedAt: null }).select("name").lean();
  if (!med) throw new CommandError(404, "Medicine not found at this branch");

  const doc = await PharmacyLtcCycle.create({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
    residentName,
    residentCode,
    cycleNumber,
    cycleDays,
    medicineId,
    medicineName: med.name,
    quantity,
    dispensedAt: new Date(),
    actorId: scope.actorId,
  });

  return reply.code(201).send({ success: true, data: doc.toJSON() });
}
