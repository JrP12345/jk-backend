import crypto from "node:crypto";
import type { FastifyRequest } from "fastify";
import mongoose from "mongoose";
import { AuditLog } from "../models/AuditLog.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { PharmacyInwardChallan } from "../models/PharmacyInwardChallan.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyPurchase } from "../models/PharmacyPurchase.ts";
import { calendarDate, identifier, object, text, whole } from "../schemas/pharmacyPurchases.ts";
import { normalizeUnitDefinition } from "../utilities/medicineCatalogue.ts";
import { parseGs1Qr } from "../utilities/gs1QrParser.ts";
import { getLocationTimezone, locationDateKey } from "../utilities/locationTime.ts";
import { resolveEffectiveMedicineTax } from "../utilities/pharmacyTax.ts";
import { pinPharmacyContinuityLocation } from "../utilities/pharmacyCapability.ts";
import { requireStockTransaction } from "../utilities/pharmacyInventory.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { CommandError, executeRecordedCommand } from "./CommandReceiptService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { receivePharmacyStockInTransaction } from "./PharmacyStockReceiptService.ts";

function idempotencyKey(req: FastifyRequest) {
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) {
    throw new CommandError(428, "A stable Idempotency-Key header is required");
  }
  return key;
}

export async function listInwardChallans(req: FastifyRequest) {
  const query = object(req.query, ["locationId", "supplierId", "status", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, query.locationId);
  const filter: Record<string, unknown> = {
    organizationId: scope.organizationId,
    locationId: scope.locationId,
  };
  if (query.supplierId) filter.supplierId = identifier(query.supplierId);
  if (query.status && ["open", "reconciled"].includes(String(query.status))) {
    filter.status = String(query.status);
  }
  const rows = await PharmacyInwardChallan.find(filter).sort({ _id: -1 }).limit(100).lean();
  return {
    locationId: scope.locationId,
    items: rows.map(r => ({
      id: String(r._id),
      supplierId: String(r.supplierId),
      supplierName: r.supplierSnapshot?.name || "Supplier",
      challanNumber: r.challanNumber,
      challanDate: r.challanDate,
      status: r.status,
      revision: r.revision,
      linkedPurchaseId: r.linkedPurchaseId ? String(r.linkedPurchaseId) : undefined,
      linkedPurchaseInvoiceNumber: r.linkedPurchaseInvoiceNumber,
      notes: r.notes || "",
      lines: r.lines.map((l: any) => ({
        ...l,
        medicineId: String(l.medicineId),
        batchId: String(l.batchId),
      })),
      createdAt: r.createdAt,
    })),
  };
}

export async function receiveInwardChallan(req: FastifyRequest) {
  const body = object(req.body, [
    "locationId",
    "supplierId",
    "challanNumber",
    "challanDate",
    "notes",
    "lines",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, body.locationId);
  const key = idempotencyKey(req);
  const supplierId = identifier(body.supplierId);
  const challanNumber = text(body.challanNumber, "supplier challan number", 2, 60);
  const normalizedChallanNumber = challanNumber.toUpperCase().replace(/\s+/g, "");
  const challanDate = calendarDate(body.challanDate);
  const notes = typeof body.notes === "string" ? body.notes.trim().slice(0, 500) : "";

  if (!Array.isArray(body.lines) || !body.lines.length || body.lines.length > 100) {
    throw new CommandError(400, "Inward supplier challan requires 1 to 100 product lines");
  }

  const parsedLines = body.lines.map((rawLine: unknown, idx: number) => {
    const l = object(rawLine, ["lineId", "medicineId", "batchNumber", "expiry", "packs", "looseUnits", "costTotalPaise", "sellingPricePaise", "mrpPaise", "gs1Qr"]);
    const medicineId = identifier(l.medicineId);
    const batchNumber = text(l.batchNumber, `line ${idx + 1} batch number`, 1, 60);
    const exp = object(l.expiry, ["precision", "value"]);
    const precision = exp.precision === "month" ? ("month" as const) : ("day" as const);
    const value = text(exp.value, `line ${idx + 1} expiry`, 7, 10);
    const scan = l.gs1Qr === undefined ? undefined : parseGs1Qr(text(l.gs1Qr, `line ${idx + 1} GS1 scan`, 1, 512));
    if (scan && (scan.batchNumber !== batchNumber || scan.expiry?.precision !== precision || scan.expiry.value !== value)) {
      throw new CommandError(400, `Line ${idx + 1} GS1 scan must match the received batch and expiry`);
    }
    const packs = l.packs === undefined ? 0 : whole(l.packs, `line ${idx + 1} packs`, 1_000_000);
    const looseUnits = l.looseUnits === undefined ? 0 : whole(l.looseUnits, `line ${idx + 1} loose units`, 1_000_000);
    if (packs === 0 && looseUnits === 0) {
      throw new CommandError(400, `Line ${idx + 1} requires positive packs or loose units`);
    }
    const costTotalPaise = whole(l.costTotalPaise, `line ${idx + 1} cost`, 100_000_000);
    const sellingPricePaise = whole(l.sellingPricePaise, `line ${idx + 1} selling price`, 100_000_000);
    const mrpPaise = l.mrpPaise === undefined ? undefined : whole(l.mrpPaise, `line ${idx + 1} MRP`, 100_000_000);
    return {
      lineId: typeof l.lineId === "string" && l.lineId.trim() ? l.lineId.trim().slice(0, 60) : `ic_${idx + 1}`,
      medicineId,
      batchNumber,
      expiry: { precision, value },
      ...(scan ? { gs1Scan: { rawQr: scan.rawQr, gtin: scan.gtin, serial: scan.serial } } : {}),
      packs,
      looseUnits,
      costTotalPaise,
      sellingPricePaise,
      mrpPaise,
    };
  });

  const command = await executeRecordedCommand(
    `pharmacy-inward-challan:${scope.organizationId}:${scope.locationId}`,
    key,
    { actorId: scope.actorId, supplierId, normalizedChallanNumber, challanDate, notes, parsedLines },
    () =>
      withTransaction(async session => {
        requireStockTransaction(session);
        const supplier = await PharmacyParty.findOne({
          _id: supplierId,
          organizationId: scope.organizationId,
          locationIds: scope.locationId,
          kinds: "supplier",
          archived: false,
        }).session(session);
        if (!supplier) throw new CommandError(404, "Supplier not found at this branch");

        const timezone = await getLocationTimezone(scope.locationId);
        const challanDateKey = /^\d{4}-\d{2}-\d{2}$/.test(challanDate || "")
          ? challanDate
          : locationDateKey(new Date(), timezone);
        const challanId = new mongoose.Types.ObjectId();
        const savedLines: any[] = [];

        for (let i = 0; i < parsedLines.length; i++) {
          const pl = parsedLines[i];
          const medicine = await Medicine.findOne({ _id: pl.medicineId, locationId: scope.locationId, deletedAt: null }).session(session);
          if (!medicine?.unitDefinition) {
            throw new CommandError(409, "Product unit definition is required before receiving inward challan stock");
          }
          if (pl.gs1Scan?.gtin && Array.isArray(medicine.barcodes) && medicine.barcodes.length > 0) {
            const gtinMatched = medicine.barcodes.some((code: string) => {
              const trimmed = code.trim();
              return trimmed === pl.gs1Scan!.gtin || (/^\d{12,13}$/.test(trimmed) && `0${trimmed}`.padStart(14, "0") === pl.gs1Scan!.gtin);
            });
            if (!gtinMatched) {
              throw new CommandError(409, `Scanned GS1 GTIN (${pl.gs1Scan.gtin}) does not match any barcode assigned to ${medicine.name}`);
            }
          }
          let lineHsn = medicine.taxClassification?.hsnCode || medicine.hsnCode || "3004";
          let lineGstRate = medicine.taxClassification?.gstRate ?? medicine.gstRate ?? 0;
          try {
            const resolved = resolveEffectiveMedicineTax(medicine, challanDateKey);
            lineHsn = resolved.hsnCode;
            lineGstRate = resolved.gstRate;
          } catch {
            // Unreviewed products retain fallback rate while requiring review before outward billing.
          }
          const receiptLineId = `ic_${challanId}_${i}_${crypto.randomUUID().slice(0, 8)}`;
          const received = await receivePharmacyStockInTransaction(
            { organizationId: scope.organizationId, locationId: scope.locationId, actorId: scope.actorId },
            `${key}:${i}`,
            {
              kind: "receipt",
              locationId: scope.locationId,
              medicineId: pl.medicineId,
              expectedUnitVersion: medicine.unitDefinition.version || 1,
              receiptLineId,
              batchNumber: pl.batchNumber,
              expiry: pl.expiry,
              packs: pl.packs,
              looseUnits: pl.looseUnits,
              purchaseTotalPaise: pl.costTotalPaise,
              sellingPricePaise: pl.sellingPricePaise,
              ...(pl.mrpPaise !== undefined ? { mrpPaise: pl.mrpPaise } : {}),
              openingSourceReference: `Inward Challan ${challanNumber}`,
            },
            session,
          );
          await MedicineBatch.updateOne({ _id: received.batchId }, { $set: { inwardChallanId: challanId, hsnCode: lineHsn, gstRate: lineGstRate } }, { session });

          savedLines.push({
            lineId: pl.lineId,
            medicineId: medicine._id,
            medicineSnapshot: { name: medicine.name, genericName: medicine.genericName, strength: medicine.strength },
            unitSnapshot: normalizeUnitDefinition(medicine.unitDefinition, medicine.unitDefinition.version),
            batchId: new mongoose.Types.ObjectId(received.batchId),
            batchNumber: pl.batchNumber,
            expiryPrecision: pl.expiry.precision,
            expiryValue: pl.expiry.value,
            ...(pl.gs1Scan ? { gs1Scan: pl.gs1Scan } : {}),
            packs: pl.packs,
            looseUnits: pl.looseUnits,
            baseQuantity: received.receivedQuantity,
            costTotalPaise: pl.costTotalPaise,
            sellingPricePaise: pl.sellingPricePaise,
            ...(pl.mrpPaise !== undefined ? { mrpPaise: pl.mrpPaise } : {}),
            hsnCode: lineHsn,
            gstRate: lineGstRate,
          });
        }

        await createWithSession(
          PharmacyInwardChallan,
          {
            _id: challanId,
            organizationId: scope.organizationId,
            locationId: scope.locationId,
            supplierId: supplier._id,
            supplierSnapshot: {
              partyId: supplier._id,
              revision: supplier.revision ?? 1,
              name: supplier.name,
              address: supplier.address,
              city: supplier.city,
              pincode: supplier.pincode,
              stateCode: supplier.stateCode,
              gstRegistration: supplier.gstRegistration,
              gstin: supplier.gstin,
            },
            challanNumber,
            normalizedChallanNumber,
            challanDate,
            currency: "INR",
            status: "open",
            operationKey: key,
            notes,
            revision: 0,
            lines: savedLines,
            createdBy: scope.actorId,
          },
          session,
        );

        await createWithSession(
          AuditLog,
          {
            organizationId: scope.organizationId,
            userId: scope.actorId,
            action: "PHARMACY_INWARD_CHALLAN_RECEIVED",
            category: "BILLING",
            targetModel: "PharmacyInwardChallan",
            targetId: challanId,
            details: { supplierId, challanNumber, challanDate, lineCount: savedLines.length },
          },
          session,
        );
        await pinPharmacyContinuityLocation(scope.locationId, session);
        return String(challanId);
      }),
    { writeConcern: { w: "majority" } },
  );

  const saved = await PharmacyInwardChallan.findOne({ _id: command.resultId, organizationId: scope.organizationId, locationId: scope.locationId }).lean();
  if (!saved) throw new CommandError(409, "Inward challan could not be confirmed");
  return {
    id: String(saved._id),
    challanNumber: saved.challanNumber,
    status: saved.status,
    revision: saved.revision,
    linesCount: saved.lines.length,
    replayed: command.replayed,
  };
}

export async function reconcileInwardChallanToPurchase(req: FastifyRequest, rawChallanId: string) {
  const challanId = identifier(rawChallanId);
  const body = object(req.body, ["locationId", "purchaseId", "expectedChallanRevision", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, body.locationId);
  const purchaseId = identifier(body.purchaseId);
  const expectedRevision = body.expectedChallanRevision === undefined ? 0 : whole(body.expectedChallanRevision, "challan revision", Number.MAX_SAFE_INTEGER - 1);

  return withTransaction(async session => {
    requireStockTransaction(session);
    const challan = await PharmacyInwardChallan.findOne({
      _id: challanId,
      organizationId: scope.organizationId,
      locationId: scope.locationId,
    }).session(session);
    if (!challan) throw new CommandError(404, "Inward supplier challan not found");
    if (challan.status === "reconciled") {
      if (String(challan.linkedPurchaseId) === purchaseId) {
        return { id: String(challan._id), status: "reconciled", linkedPurchaseId: purchaseId, linkedPurchaseInvoiceNumber: challan.linkedPurchaseInvoiceNumber, replayed: true };
      }
      throw new CommandError(409, `Inward challan ${challan.challanNumber} is already reconciled to ${challan.linkedPurchaseInvoiceNumber}`);
    }
    if (challan.revision !== expectedRevision) {
      throw new CommandError(409, "Inward challan changed; reload before reconciling");
    }

    const purchase = await PharmacyPurchase.findOne({
      _id: purchaseId,
      organizationId: scope.organizationId,
      locationId: scope.locationId,
    }).session(session);
    if (!purchase) throw new CommandError(404, "Consolidated supplier invoice not found");
    if (purchase.status !== "posted") {
      throw new CommandError(409, "Post the consolidated supplier Tax Invoice before reconciling inward challans");
    }
    if (String(purchase.supplierId) !== String(challan.supplierId)) {
      throw new CommandError(409, "Consolidated supplier invoice belongs to a different supplier");
    }

    const progressMap = new Map<string, { lineId: string; billedBaseUnits: number; freeBaseUnits: number; costPaise: number }>(
      (purchase.receiptProgress || []).map((p: any) => [String(p.lineId), { ...p }]),
    );

    for (const cLine of challan.lines as any[]) {
      const pLine = (purchase.lines as any[]).find(pl => String(pl.medicineId) === String(cLine.medicineId));
      if (!pLine) {
        throw new CommandError(409, `Consolidated invoice ${purchase.supplierInvoiceNumber} does not contain ${cLine.medicineSnapshot?.name || cLine.medicineId}`);
      }
      const existingProg = progressMap.get(pLine.lineId) || { lineId: pLine.lineId, billedBaseUnits: 0, freeBaseUnits: 0, costPaise: 0 };
      const maxUnits = pLine.billedBaseUnits + pLine.freeBaseUnits;
      if (existingProg.billedBaseUnits + existingProg.freeBaseUnits + cLine.baseQuantity > maxUnits) {
        throw new CommandError(409, `Reconciled challan units exceed invoiced quantity for ${cLine.medicineSnapshot?.name || pLine.lineId}`);
      }
      const addBilled = Math.min(cLine.baseQuantity, Math.max(0, pLine.billedBaseUnits - existingProg.billedBaseUnits));
      const addFree = cLine.baseQuantity - addBilled;
      existingProg.billedBaseUnits += addBilled;
      existingProg.freeBaseUnits += addFree;
      existingProg.costPaise += cLine.costTotalPaise;
      progressMap.set(pLine.lineId, existingProg);
    }

    purchase.receiptProgress = Array.from(progressMap.values()) as any;
    purchase.receiptCount = (purchase.receiptCount || 0) + 1;
    purchase.revision = (purchase.revision || 0) + 1;
    purchase.updatedBy = new mongoose.Types.ObjectId(scope.actorId);
    await purchase.save({ session });

    challan.status = "reconciled";
    challan.linkedPurchaseId = purchase._id;
    challan.linkedPurchaseInvoiceNumber = purchase.supplierInvoiceNumber;
    challan.reconciledAt = new Date();
    challan.reconciledBy = new mongoose.Types.ObjectId(scope.actorId);
    challan.revision = challan.revision + 1;
    await challan.save({ session });

    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_INWARD_CHALLAN_RECONCILED",
        category: "BILLING",
        targetModel: "PharmacyInwardChallan",
        targetId: challan._id,
        details: { challanNumber: challan.challanNumber, purchaseId, supplierInvoiceNumber: purchase.supplierInvoiceNumber },
      },
      session,
    );

    return {
      id: String(challan._id),
      challanNumber: challan.challanNumber,
      status: "reconciled",
      revision: challan.revision,
      linkedPurchaseId: purchaseId,
      linkedPurchaseInvoiceNumber: purchase.supplierInvoiceNumber,
      replayed: false,
    };
  });
}
