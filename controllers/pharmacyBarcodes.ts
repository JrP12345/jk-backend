import { randomInt, randomUUID } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import mongoose from "mongoose";
import { AuditLog } from "../models/AuditLog.ts";
import { Medicine } from "../models/Medicine.ts";
import { CommandError, executeRecordedCommand } from "../services/CommandReceiptService.ts";
import { pharmacyRequestAllows } from "../services/PharmacyCapabilityService.ts";
import { receivePharmacyStockInTransaction, requireReceiptIndexes } from "../services/PharmacyStockReceiptService.ts";
import { errorResponse, successResponse } from "../utilities/helpers.ts";
import { catalogueFields, normalizeBarcodes, normalizeUnitDefinition, PHARMACY_DOCUMENT_UNIT_CODES } from "../utilities/medicineCatalogue.ts";
import { medicineSearchAnchor, normalizeMedicineSearch } from "../utilities/medicineSearchIndex.ts";
import { catalogueIdentity } from "../utilities/pharmacyGlobalCatalogue.ts";
import { assertDpcoCeilingCompliance } from "../services/PharmacyDpcoService.ts";
import { Location } from "../models/Location.ts";
import { pinActivePharmacyLocation, pinPharmacyContinuityLocation } from "../utilities/pharmacyCapability.ts";
import { COUNTER_PRODUCT_FIELDS, counterProduct } from "../utilities/pharmacyCounterProduct.ts";
import { normalizeBillingSupply, pharmacyInventoryMode } from "../utilities/pharmacyInventoryMode.ts";
import { lotExpiry, normalizeStockReceipt } from "../utilities/pharmacyLot.ts";
import { PharmacyInventoryError, requireStockTransaction } from "../utilities/pharmacyInventory.ts";
import { inclusiveTax, toPaise } from "../utilities/pharmacyTax.ts";
import { checkLocationAccess, checkOperationalRecordAccess } from "../utilities/tenant.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";


function respondError(reply: FastifyReply, error: unknown, fallback: string) {
  if (error instanceof CommandError || error instanceof PharmacyInventoryError) {
    return reply.code(error.statusCode).send(errorResponse(error.message));
  }
  if ((error as { code?: number })?.code === 11000) {
    return reply.code(409).send(errorResponse("A barcode or reference is already assigned at this branch"));
  }
  return reply.code(500).send(errorResponse(fallback));
}

async function generateUniqueStoreBarcode(locationId: string, prefix: string, reserved: Set<string>, session: mongoose.ClientSession) {
  for (let attempt = 0; attempt < 25; attempt++) {
    const candidate = `${prefix}${String(randomInt(10_000_000, 99_999_999))}`;
    if (reserved.has(candidate)) continue;
    const collision = await Medicine.exists({ locationId, deletedAt: null, barcodes: candidate }).session(session);
    if (!collision) {
      reserved.add(candidate);
      return candidate;
    }
  }
  throw new CommandError(409, "Could not allocate a unique store barcode; retry or enter a custom code");
}

/**
 * Links an explicit scanned/typed barcode alias to one product or generates unique
 * internal store barcodes for up to 100 catalog products without existing barcodes.
 */
export async function assignPharmacyBarcodes(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const body = (req.body || {}) as {
      locationId?: unknown;
      medicineId?: unknown;
      barcode?: unknown;
      mode?: unknown;
      tier?: unknown;
      medicineIds?: unknown;
      prefix?: unknown;
    };
    const locationId = typeof body.locationId === "string" ? body.locationId.trim() : "";
    if (!mongoose.Types.ObjectId.isValid(locationId)) throw new CommandError(400, "A valid branch locationId is required");
    const access = await checkLocationAccess(req, locationId);
    if (!access.allowed) return reply.code(access.statusCode).send(errorResponse(access.message));

    if (body.mode === "suggest") {
      const prefix = typeof body.prefix === "string" && body.prefix.trim() ? body.prefix.trim().toUpperCase() : "EKV";
      if (!/^[A-Z0-9]{2,6}$/.test(prefix)) throw new CommandError(400, "Barcode prefix must be 2 to 6 uppercase letters or digits");
      const suggested = await withTransaction(async session => {
        requireStockTransaction(session);
        return generateUniqueStoreBarcode(locationId, prefix, new Set<string>(), session);
      });
      return reply.code(200).send(successResponse({ barcode: suggested }, "Suggested unique store barcode"));
    }

    if (typeof body.medicineId === "string") {
      if (!mongoose.Types.ObjectId.isValid(body.medicineId)) throw new CommandError(400, "Invalid medicine ID");
      const [code] = normalizeBarcodes([body.barcode]);
      const mode = body.mode === "primary" ? "primary" : "append";
      const tier = body.tier === "baseBarcode" || body.tier === "packBarcode" || body.tier === "outerPackBarcode" ? body.tier : undefined;
      const result = await withTransaction(async session => {
        requireStockTransaction(session);
        const medicine = await Medicine.findOne({ _id: body.medicineId, locationId, deletedAt: null }).session(session);
        if (!medicine) throw new CommandError(404, "Medicine not found at this branch");
        const rec = await checkOperationalRecordAccess(req, medicine);
        if (!rec.allowed) throw new CommandError(rec.statusCode, rec.message);
        const conflict = await Medicine.findOne({ _id: { $ne: medicine._id }, locationId, deletedAt: null, barcodes: code }).select("name").session(session).lean();
        if (conflict) throw new CommandError(409, `Barcode ${code} is already assigned to ${conflict.name}`);
        const orgLocIds = await Location.find({ organizationId: access.organizationId, _id: { $ne: medicine.locationId } }).select("_id").session(session).lean();
        const orgDuplicateCount = orgLocIds.length
          ? await Medicine.countDocuments({ locationId: { $in: orgLocIds.map(l => l._id) }, deletedAt: null, barcodes: code }).session(session)
          : 0;
        const existing = (medicine.barcodes || []).filter((item: string) => item !== code);
        const updated = mode === "primary" ? [code, ...existing] : [...existing, code];
        if (updated.length > 20) throw new CommandError(400, "Each product supports up to 20 barcode aliases");
        medicine.barcodes = updated;
        if (tier) {
          const nextPackBarcodes = { ...((medicine as any).packBarcodes || {}), [tier]: code };
          medicine.set("packBarcodes", nextPackBarcodes);
        }
        await medicine.save({ session });
        await pinActivePharmacyLocation(locationId, session, true, false);
        return {
          id: String(medicine._id),
          name: medicine.name,
          barcodes: updated,
          ...((medicine as any).packBarcodes ? { packBarcodes: (medicine as any).packBarcodes } : {}),
          orgDuplicateCount,
        };
      });
      return reply.code(200).send(successResponse(result, "Barcode assigned"));
    }

    if (!Array.isArray(body.medicineIds) || !body.medicineIds.length || body.medicineIds.length > 100) {
      throw new CommandError(400, "Select 1 to 100 medicines to generate barcodes");
    }
    const ids = [...new Set(body.medicineIds.map(value => {
      if (typeof value !== "string" || !mongoose.Types.ObjectId.isValid(value)) throw new CommandError(400, "Invalid medicine selection");
      return value;
    }))];
    const prefix = typeof body.prefix === "string" && body.prefix.trim() ? body.prefix.trim().toUpperCase() : "EKV";
    if (!/^[A-Z0-9]{2,6}$/.test(prefix)) throw new CommandError(400, "Barcode prefix must be 2 to 6 uppercase letters or digits");

    const data = await withTransaction(async session => {
      requireStockTransaction(session);
      const rows = await Medicine.find({ _id: { $in: ids }, locationId, deletedAt: null }).session(session);
      if (!rows.length) throw new CommandError(404, "No selected medicines were found at this branch");
      const reserved = new Set<string>();
      const assigned: Array<{ id: string; name: string; barcodes: string[] }> = [];
      let skippedCount = 0;

      for (const row of rows) {
        if (row.barcodes?.length) {
          skippedCount += 1;
          continue;
        }
        const generated = await generateUniqueStoreBarcode(locationId, prefix, reserved, session);
        row.barcodes = [generated];
        await row.save({ session });
        assigned.push({ id: String(row._id), name: row.name, barcodes: [generated] });
      }
      if (assigned.length) await pinActivePharmacyLocation(locationId, session, true, false);
      return { assigned, skippedCount };
    });

    return reply.code(200).send(successResponse(data, data.assigned.length ? "Store barcodes generated" : "Selected medicines already have barcodes"));
  } catch (error) {
    return respondError(reply, error, "Barcode assignment could not be completed");
  }
}

/**
 * Registers a quick manual/counter catalog product with optional initial stock receipt
 * and atomic admin sale/tax review in one transaction so counter sales remain auditable.
 */
export async function quickCreateCounterProduct(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const raw = req.body as Record<string, any>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new CommandError(400, "Product details are required");
    const locationId = typeof raw.locationId === "string" ? raw.locationId.trim().toLowerCase() : "";
    if (!mongoose.Types.ObjectId.isValid(locationId)) throw new CommandError(400, "Valid branch locationId is required");
    const access = await checkLocationAccess(req, locationId);
    if (!access.allowed) return reply.code(access.statusCode).send(errorResponse(access.message));

    if (typeof raw.price !== "number" || !Number.isFinite(raw.price) || raw.price < 0) {
      throw new CommandError(400, "A valid non-negative selling price is required");
    }
    const pricePaise = toPaise(raw.price);
    const barcodeList = raw.barcodes !== undefined
      ? normalizeBarcodes(raw.barcodes)
      : raw.barcode ? normalizeBarcodes([raw.barcode]) : undefined;
    const branch = await pharmacyInventoryMode(locationId);
    const withoutBatch = raw.retailNonLot ?? (branch.generalMerchandiseWithoutBatch && !raw.billingSupply && !raw.initialBatch);
    const metadata = catalogueFields({
      name: raw.name,
      genericName: raw.genericName ?? (withoutBatch === true ? raw.name : undefined),
      ...(raw.composition !== undefined ? { composition: raw.composition } : {}),
      ...(raw.manufacturer !== undefined ? { manufacturer: raw.manufacturer } : {}),
      ...(raw.marketer !== undefined ? { marketer: raw.marketer } : {}),
      ...(raw.strength !== undefined ? { strength: raw.strength } : {}),
      ...(raw.rackLocation !== undefined ? { rackLocation: raw.rackLocation } : {}),
      ...(raw.category !== undefined ? { category: raw.category } : {}),
      ...(raw.reorderLevel !== undefined ? { reorderLevel: raw.reorderLevel } : {}),
      ...(barcodeList ? { barcodes: barcodeList } : {}),
    });

    const unitDefinition = normalizeUnitDefinition(raw.unitDefinition, 1);
    const hsnCode = typeof raw.hsnCode === "string" && raw.hsnCode.trim() ? raw.hsnCode.trim() : "3004";
    if (!/^\d{4}(\d{2})?(\d{2})?$/.test(hsnCode)) throw new CommandError(400, "HSN code must be 4, 6 or 8 digits");
    const gstRate = raw.gstRate === undefined ? 5 : Number(raw.gstRate);
    if (!Number.isFinite(gstRate) || gstRate < 0 || gstRate > 100) throw new CommandError(400, "GST rate must be between 0 and 100");
    inclusiveTax(0, gstRate);
    const taxTreatment = raw.taxTreatment ? String(raw.taxTreatment) : gstRate === 0 ? "nil_rated" : "taxable";
    if (!["taxable", "exempt", "nil_rated", "zero_rated", "non_gst"].includes(taxTreatment) || (taxTreatment === "taxable" ? gstRate <= 0 : gstRate !== 0)) {
      throw new CommandError(400, "Tax treatment and GST rate must match");
    }
    const unitCode = typeof raw.unitCode === "string" && raw.unitCode.trim() ? raw.unitCode.trim().toUpperCase() : PHARMACY_DOCUMENT_UNIT_CODES[unitDefinition.baseUnit];
    if (!/^[A-Z]{3}$/.test(unitCode)) throw new CommandError(400, "Document unit code must be 3 uppercase letters");

    const hasInitialBatch = raw.initialBatch !== undefined && raw.initialBatch !== null;
    if (hasInitialBatch && branch.mode === "tracked") {
      if (!await pharmacyRequestAllows(req, "receiveStock") || !await pharmacyRequestAllows(req, "viewCost")) {
        return reply.code(403).send(errorResponse("Stock receipt and acquisition-cost permissions are required to add initial stock"));
      }
    }
    const approveForSale = Boolean(raw.approveForSale);
    if (raw.reviewReference !== undefined && (typeof raw.reviewReference !== "string" || raw.reviewReference.length > 500)) throw new CommandError(400, "Invalid product setup note");
    const reviewReference = typeof raw.reviewReference === "string" && raw.reviewReference.trim() ? raw.reviewReference.trim() : "Product setup recorded";
    if (approveForSale) {
      const canReview = await pharmacyRequestAllows(req, "manageSettings");
      if (!canReview) return reply.code(403).send(errorResponse("Pharmacy settings or administrator permission is required to approve products for counter checkout"));
    }
    const billingSupply = raw.billingSupply !== undefined ? normalizeBillingSupply(raw.billingSupply) : undefined;
    if (billingSupply) {
      if (branch.mode !== "billing_only") throw new CommandError(409, "Billing supply details apply only to billing-only branches");
      if (pricePaise > billingSupply.mrpPaise) throw new CommandError(409, "Selling price cannot exceed printed MRP");
      if (lotExpiry(billingSupply.expiry, branch.timezone).cutoff <= new Date()) throw new CommandError(409, "Printed supply expiry must be in the future");
    }
    await assertDpcoCeilingCompliance({
      organizationId: access.organizationId,
      genericName: String(metadata.genericName || raw.genericName || raw.name),
      strength: metadata.strength ? String(metadata.strength) : undefined,
      dosageForm: metadata.category ? String(metadata.category) : undefined,
      unitSellingPaiseInclTax: Math.max(pricePaise, billingSupply?.mrpPaise ?? 0),
      gstRatePercent: gstRate,
    });
    const retailNonLot = withoutBatch === true;
    if (raw.retailNonLot !== undefined && typeof raw.retailNonLot !== "boolean") throw new CommandError(400, "Invalid merchandise classification");
    if (retailNonLot && (branch.mode !== "billing_only" || billingSupply || hasInitialBatch)) throw new CommandError(409, "General merchandise without lot details requires billing-only mode and no stock or batch evidence");
    if (retailNonLot && (typeof raw.hsnCode !== "string" || raw.hsnCode.trim() !== hsnCode || typeof raw.gstRate !== "number" || !raw.taxTreatment)) throw new CommandError(400, "Enter explicit tax details for this merchandise");
    if (approveForSale && branch.mode === "billing_only" && !billingSupply && !retailNonLot) {
      throw new CommandError(400, "Record billing-only supply batch, expiry and MRP to sell immediately");
    }

    const headerKey = typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"] : undefined;
    if (headerKey !== undefined && !/^[a-zA-Z0-9_-]{8,100}$/.test(headerKey)) {
      throw new CommandError(428, "Invalid Idempotency-Key");
    }
    const receiptKey = (headerKey || `quick-${randomUUID()}`).slice(0, 96);
    const authority = { organizationId: access.organizationId!, locationId, actorId: req.user!.id };

    const batchSpec = hasInitialBatch && branch.mode === "tracked"
      ? {
          batchNumber: raw.initialBatch.batchNumber,
          expiry: raw.initialBatch.expiry,
          packs: Number(raw.initialBatch.packs ?? 0),
          looseUnits: Number(raw.initialBatch.looseUnits ?? 0),
          purchaseTotalPaise: Number(raw.initialBatch.purchaseTotalPaise ?? 0),
          sellingPricePaise: pricePaise,
          mrpPaise: raw.initialBatch.mrpPaise !== undefined ? Number(raw.initialBatch.mrpPaise) : pricePaise,
          kind: raw.initialBatch.kind === "opening" ? "opening" as const : "receipt" as const,
          ...(raw.initialBatch.openingSourceReference ? { openingSourceReference: String(raw.initialBatch.openingSourceReference) } : {}),
        }
      : null;

    if (batchSpec) {
      await requireReceiptIndexes(normalizeStockReceipt({
        medicineId: "000000000000000000000000",
        locationId,
        receiptLineId: `${receiptKey}-1`,
        expectedUnitVersion: 1,
        ...batchSpec,
      }));
    }

    const executeCreate = async () => withTransaction(async session => {
      requireStockTransaction(session);
      if (barcodeList?.length) {
        const conflict = await Medicine.findOne({ locationId, deletedAt: null, barcodes: { $in: barcodeList } }).select("name").session(session).lean();
        if (conflict) throw new CommandError(409, `A barcode is already assigned to ${conflict.name} at this branch`);
      } else {
        const normName = normalizeMedicineSearch(String(metadata.name));
        const candidates = await Medicine.find({ locationId, deletedAt: null, "searchIndex.name.grams": medicineSearchAnchor(normName), "searchIndex.name.value": normName })
          .select("name genericName manufacturer marketer strength category unitDefinition").limit(100).session(session).lean();
        const nextId = catalogueIdentity({ ...metadata, unitDefinition });
        if (candidates.length === 100 || candidates.some(row => catalogueIdentity(row) === nextId)) {
          throw new CommandError(409, "A barcode-free product with this identity and pack already exists at this branch");
        }
      }

      const now = new Date();
      const created = await createWithSession<InstanceType<typeof Medicine>>(Medicine, {
        locationId,
        ...metadata,
        ...(retailNonLot || raw.retailNonLot === false ? { retailNonLot } : {}),
        ...(billingSupply ? { billingSupply } : {}),
        stockQuantity: 0,
        price: raw.price,
        unitDefinition,
        hsnCode,
        gstRate,
        scheduleType: "general",
        ...(approveForSale ? {
          dispensingRevision: 1,
          dispensingReview: { scheduleType: "general", reviewReference, confirmedBy: authority.actorId, confirmedAt: now },
          taxRevision: 1,
          taxClassification: { hsnCode, unitCode, gstRate, treatment: taxTreatment, effectiveFrom: new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(now), reviewReference, confirmedBy: authority.actorId, confirmedAt: now },
        } : {}),
      }, session);

      if (batchSpec) {
        const receiptInput = normalizeStockReceipt({
          medicineId: String(created._id),
          locationId,
          receiptLineId: `${receiptKey}-1`,
          expectedUnitVersion: 1,
          ...batchSpec,
        });
        await receivePharmacyStockInTransaction(authority, receiptKey, receiptInput, session);
      }

      if (approveForSale) {
        await createWithSession(AuditLog, { organizationId: authority.organizationId, userId: authority.actorId, action: "PHARMACY_DISPENSING_CLASSIFICATION_REVIEWED", targetId: created._id, targetModel: "Medicine", category: "ADMIN", details: { revision: 1, scheduleType: "general" } }, session);
        await createWithSession(AuditLog, { organizationId: authority.organizationId, userId: authority.actorId, action: "PHARMACY_MEDICINE_TAX_REVIEWED", targetId: created._id, targetModel: "Medicine", category: "ADMIN", details: { revision: 1 } }, session);
        await pinPharmacyContinuityLocation(locationId, session);
      }

      const location = await pinActivePharmacyLocation(locationId, session, true, Boolean(batchSpec));
      if (raw.retailNonLot === undefined && Boolean(location.pharmacyCapability?.generalMerchandiseWithoutBatch) !== branch.generalMerchandiseWithoutBatch) throw new CommandError(409, "Branch billing defaults changed; reload before creating this product");
      if (retailNonLot && location.pharmacyCapability?.inventoryMode !== "billing_only") throw new CommandError(409, "Branch inventory mode changed; reload before creating merchandise");
      const latestDoc = await Medicine.findById(created._id).session(session);
      const latestCounter = await Medicine.findById(created._id).select(COUNTER_PRODUCT_FIELDS).session(session).lean();
      return {
        medicineId: String(created._id),
        medicine: latestDoc!.toJSON(),
        counterProduct: counterProduct(latestCounter!),
      };
    });

    if (headerKey) {
      const commandScope = `pharmacy-quick-product:${authority.organizationId}:${locationId}`;
      const recorded = await executeRecordedCommand(
        commandScope,
        headerKey,
        { actorId: authority.actorId, raw },
        async () => {
          const payload = await executeCreate();
          return payload.medicineId;
        },
      );
      // Load the current state in both fresh and replayed outcomes cleanly.
      const medDoc = await Medicine.findOne({ _id: recorded.resultId, locationId, deletedAt: null });
      const counterRow = medDoc ? await Medicine.findById(medDoc._id).select(COUNTER_PRODUCT_FIELDS).lean() : null;
      if (!medDoc || !counterRow) throw new CommandError(409, "Created product could not be reloaded");
      return reply.code(recorded.replayed ? 200 : 201).send(successResponse({ medicine: medDoc.toJSON(), counterProduct: counterProduct(counterRow), replayed: recorded.replayed }, "Product saved for counter sale"));
    }

    const createdPayload = await executeCreate();
    return reply.code(201).send(successResponse(createdPayload, "Product saved for counter sale"));
  } catch (error) {
    return respondError(reply, error, "Quick product could not be created");
  }
}
