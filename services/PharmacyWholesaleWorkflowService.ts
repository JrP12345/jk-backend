import crypto from "node:crypto";
import mongoose from "mongoose";
import type { FastifyReply, FastifyRequest } from "fastify";
import { AuditLog } from "../models/AuditLog.ts";
import { Location } from "../models/Location.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { Organization } from "../models/Organization.ts";
import { PharmacyBackorder } from "../models/PharmacyBackorder.ts";
import { PharmacyPartnerOrder } from "../models/PharmacyPartnerOrder.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyStockReservation } from "../models/PharmacyStockReservation.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { PharmacyWholesaleQuote } from "../models/PharmacyWholesaleQuote.ts";
import { wholesaleQuoteInput } from "../schemas/pharmacyWholesale.ts";
import { identifier, object, text, whole } from "../schemas/pharmacyPurchases.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { pharmacyRequestAllows } from "./PharmacyCapabilityService.ts";
import { loadActiveReservedBatchMap } from "./PharmacyInventoryService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { prepareWholesaleSale } from "./PharmacyWholesaleQuoteService.ts";
import { issueWholesaleSale } from "./PharmacyWholesaleSaleService.ts";
import { indiaFinancialYear } from "../utilities/invoiceNumber.ts";
import { escapeRegex } from "../utilities/helpers.ts";
import { normalizeUnitDefinition, toBaseUnits } from "../utilities/medicineCatalogue.ts";
import { pinActivePharmacyLocation } from "../utilities/pharmacyCapability.ts";
import { requireStockTransaction } from "../utilities/pharmacyInventory.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";

function resolveLineBaseQuantities(
  line: ReturnType<typeof wholesaleQuoteInput>["lines"][number],
  medicine: any,
) {
  const unit = normalizeUnitDefinition(medicine.unitDefinition, medicine.unitDefinition?.version || 1);
  const billed = line.packs !== undefined || line.looseUnits !== undefined
    ? toBaseUnits(line.packs ?? 0, unit.unitsPerPack) + (line.looseUnits ?? 0)
    : (line.quantity ?? 1);
  let free = 0;
  if (line.freePacks !== undefined || line.freeLooseUnits !== undefined || line.freeQuantity !== undefined) {
    free = line.freePacks !== undefined || line.freeLooseUnits !== undefined
      ? toBaseUnits(line.freePacks ?? 0, unit.unitsPerPack) + (line.freeLooseUnits ?? 0)
      : (line.freeQuantity ?? 0);
  } else if (line.scheme && ["configured", "preset"].includes(line.scheme.mode) && line.scheme.buyQuantity && line.scheme.freeQuantity) {
    const isPack = line.scheme.unit === "pack";
    const basisQty = isPack ? Math.floor(billed / unit.unitsPerPack) : billed;
    const triggers = Math.floor(basisQty / line.scheme.buyQuantity);
    free = triggers * line.scheme.freeQuantity * (isPack ? unit.unitsPerPack : 1);
  }
  return { billed, free, total: billed + free };
}

async function expireStaleQuotes(organizationId: string, locationId: string, session?: mongoose.ClientSession | null) {
  const now = new Date();
  const expiredQuotes = await PharmacyWholesaleQuote.find({
    organizationId,
    locationId,
    status: "open",
    expiresAt: { $lte: now },
  })
    .select("_id")
    .session(session ?? null)
    .lean();
  if (!expiredQuotes.length) return;
  const quoteIds = expiredQuotes.map(q => q._id);
  await PharmacyWholesaleQuote.updateMany(
    { _id: { $in: quoteIds }, status: "open" },
    { $set: { status: "expired" }, $inc: { revision: 1 } },
    session ? { session } : undefined,
  );
  await PharmacyStockReservation.updateMany(
    { organizationId, locationId, sourceKind: "wholesale_quote", sourceId: { $in: quoteIds }, status: "active" },
    { $set: { status: "released", releasedAt: now } },
    session ? { session } : undefined,
  );
}

export async function savePersistentWholesaleQuote(req: FastifyRequest, reply: FastifyReply) {
  const raw = object(req.body ?? {}, [
    "locationId",
    "customerId",
    "expectedInventoryMode",
    "supplyNature",
    "shippingAddress",
    "shippingCity",
    "shippingPinCode",
    "shippingStateCode",
    "thirdPartyShipTo",
    "lines",
    "invoiceDiscountPaise",
    "roundOffPaise",
    "validHours",
    "reserveStock",
    "allowBackorder",
    "notes",
    "organizationId",
    "organization_id",
  ]);
  const { validHours: rawHours, reserveStock: rawReserve, allowBackorder: rawBackorder, notes: rawNotes, ...quotePayload } = raw;
  const input = wholesaleQuoteInput(quotePayload);
  const scope = await purchaseScope(req, input.locationId);

  if (input.lines.some(l => l.priceBasis === "manual") && !await pharmacyRequestAllows(req, "overrideWholesalePrice")) {
    throw new CommandError(403, "Authorised wholesale price override permission is required for manual unit rates");
  }
  const canViewCost = await pharmacyRequestAllows(req, "viewCost");
  const validHours = rawHours === undefined ? 48 : Math.min(720, Math.max(1, whole(rawHours, "quote validity hours", 720)));
  const reserveStock = rawReserve !== false;
  const allowBackorder = rawBackorder !== false;
  const notes = typeof rawNotes === "string" && rawNotes.trim() ? text(rawNotes, "quote notes", 1, 500) : undefined;

  const saved = await withTransaction(async session => {
    requireStockTransaction(session);
    await expireStaleQuotes(scope.organizationId, scope.locationId, session);

    const organization = await Organization.findById(scope.organizationId).select("countryCode currency").session(session).lean();
    const location = await Location.findOne({ _id: scope.locationId, organizationId: scope.organizationId }).select("pharmacyCapability").session(session).lean();
    const issuer = await PharmacyTaxProfile.findOne({ organizationId: scope.organizationId, locationId: scope.locationId }).session(session).lean();
    const party = await PharmacyParty.findOne({ _id: input.customerId, organizationId: scope.organizationId, locationIds: scope.locationId }).session(session).lean();
    if (organization?.countryCode !== "IN" || organization.currency !== "INR") {
      throw new CommandError(409, "Wholesale B2B quotes require an India/INR organization");
    }
    if (!location) throw new CommandError(404, "Branch not found");
    if (!issuer) throw new CommandError(409, "Configure and review the branch tax profile before quoting");
    if (!party) throw new CommandError(404, "Business customer not found at this branch");

    const medIds = input.lines.map(l => l.medicineId);
    const meds = await Medicine.find({ _id: { $in: medIds }, locationId: scope.locationId, deletedAt: null }).session(session).lean();
    const medById = new Map(meds.map(m => [String(m._id), m]));
    const now = new Date();
    const reservedByBatch = await loadActiveReservedBatchMap({
      organizationId: scope.organizationId,
      locationId: scope.locationId,
      medicineIds: medIds,
      session,
    });
    const allBatches = await MedicineBatch.find({
      organizationId: scope.organizationId,
      locationId: scope.locationId,
      medicineId: { $in: medIds },
      status: "active",
      expiryDate: { $gt: now },
      quantity: { $gt: 0 },
      "saleControl.blocked": { $ne: true },
      stockOwnership: { $ne: "consignment" },
    })
      .sort({ expiryDate: 1, receivedAt: 1, _id: 1 })
      .session(session)
      .lean();
    const batchesByMed = new Map<string, typeof allBatches>();
    for (const batch of allBatches) {
      const k = String(batch.medicineId);
      const list = batchesByMed.get(k) || [];
      list.push(batch);
      batchesByMed.set(k, list);
    }

    const billingOnly = (location.pharmacyCapability?.inventoryMode || "tracked") === "billing_only";
    const availableLines: typeof input.lines = [];
    const lineMeta: Array<{
      lineId: string;
      medicineId: mongoose.Types.ObjectId;
      medicineName: string;
      requestedQuantity: number;
      quotedQuantity: number;
      shortageQuantity: number;
      priceBasis: string;
      allocatedBatches: Array<{ batchId: mongoose.Types.ObjectId; quantity: number }>;
    }> = [];

    for (const line of input.lines) {
      const med = medById.get(line.medicineId);
      if (!med) throw new CommandError(404, "Selected wholesale product was not found at this branch");
      const reqQty = resolveLineBaseQuantities(line, med);
      let availTotal = reqQty.total;
      const allocatedBatches: Array<{ batchId: mongoose.Types.ObjectId; quantity: number }> = [];

      if (!billingOnly) {
        const lots = batchesByMed.get(line.medicineId) || [];
        let availUnits = 0;
        for (const lot of lots) {
          availUnits += Math.max(0, lot.quantity - (reservedByBatch.get(String(lot._id)) ?? 0));
        }
        availTotal = availUnits;
      }

      const quotedTotal = Math.min(reqQty.total, availTotal);
      const shortage = Math.max(0, reqQty.total - quotedTotal);
      if (shortage > 0 && !allowBackorder) {
        throw new CommandError(409, `Insufficient unreserved stock for ${med.name} (requested ${reqQty.total}, available ${availTotal})`);
      }

      if (!billingOnly && quotedTotal > 0) {
        let rem = quotedTotal;
        for (const lot of batchesByMed.get(line.medicineId) || []) {
          if (rem <= 0) break;
          const freeInLot = Math.max(0, lot.quantity - (reservedByBatch.get(String(lot._id)) ?? 0));
          if (freeInLot <= 0) continue;
          const take = Math.min(rem, freeInLot);
          allocatedBatches.push({ batchId: lot._id, quantity: take });
          reservedByBatch.set(String(lot._id), (reservedByBatch.get(String(lot._id)) ?? 0) + take);
          rem -= take;
        }
      }

      if (quotedTotal > 0) {
        const quotedBilled = Math.min(reqQty.billed, quotedTotal);
        const quotedFree = Math.max(0, quotedTotal - quotedBilled);
        const isManualOrUnchanged = quotedTotal === reqQty.total;
        availableLines.push({
          ...line,
          ...(isManualOrUnchanged
            ? {}
            : {
                packs: undefined,
                looseUnits: undefined,
                quantity: quotedBilled,
                freePacks: undefined,
                freeLooseUnits: undefined,
                freeQuantity: quotedFree,
                scheme: quotedFree > 0 ? { mode: "manual" as const, label: line.scheme?.label || "Partial", unit: "base" as const } : { mode: "none" as const },
              }),
        });
      }

      lineMeta.push({
        lineId: line.lineId,
        medicineId: med._id,
        medicineName: med.name,
        requestedQuantity: reqQty.total,
        quotedQuantity: quotedTotal,
        shortageQuantity: shortage,
        priceBasis: line.priceBasis,
        allocatedBatches,
      });
    }

    let prepared: Awaited<ReturnType<typeof prepareWholesaleSale>> | null = null;
    if (availableLines.length > 0) {
      prepared = await prepareWholesaleSale({
        input: { ...input, lines: availableLines },
        scope,
        issuer,
        location,
        party,
        session,
        canViewCost,
        retainStock: false,
        enforceStockRevision: false,
      });
    }

    const quoteId = new mongoose.Types.ObjectId();
    const quoteNumber = `QTE-${indiaFinancialYear(now).code}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
    const expiresAt = new Date(now.getTime() + validHours * 3600_000);
    const calcByLineId = new Map(
      (prepared?.preparedLines || []).map((pl, idx) => [pl.lineId, { prepared: pl, calc: prepared!.calculation.lines[idx] }]),
    );

    const persistedLines = lineMeta.map(meta => {
      const hit = calcByLineId.get(meta.lineId);
      return {
        lineId: meta.lineId,
        medicineId: meta.medicineId,
        medicineName: meta.medicineName,
        requestedQuantity: meta.requestedQuantity,
        quotedQuantity: meta.quotedQuantity,
        shortageQuantity: meta.shortageQuantity,
        priceBasis: meta.priceBasis,
        unitRateNumeratorPaise: hit?.prepared.billedRateNumeratorPaise ?? 0,
        unitRateDenominatorUnits: hit?.prepared.billedRateDenominatorUnits ?? 1,
        lineTotalPaise: hit?.calc.grossAmountPaise ?? 0,
      };
    });

    const totals = prepared?.calculation.totals ?? {
      baseAmountPaise: 0,
      cgstPaise: 0,
      sgstPaise: 0,
      utgstPaise: 0,
      igstPaise: 0,
      payablePaise: 0,
    };

    const snapshotPayload = {
      locationId: scope.locationId,
      customerId: String(party._id),
      supplyNature: input.supplyNature || "ordinary_delivery",
      ...(input.shippingAddress ? { shippingAddress: input.shippingAddress } : {}),
      ...(input.shippingCity ? { shippingCity: input.shippingCity } : {}),
      ...(input.shippingPinCode ? { shippingPinCode: input.shippingPinCode } : {}),
      ...(input.shippingStateCode ? { shippingStateCode: input.shippingStateCode } : {}),
      ...(input.thirdPartyShipTo ? { thirdPartyShipTo: input.thirdPartyShipTo } : {}),
      invoiceDiscountPaise: input.invoiceDiscountPaise,
      roundOffPaise: input.roundOffPaise,
      lines: availableLines,
      expectedTotalPaise: totals.payablePaise,
    };

    const quoteDoc = await createWithSession(
      PharmacyWholesaleQuote,
      {
        _id: quoteId,
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        customerId: party._id,
        customerName: party.name,
        quoteNumber,
        status: "open",
        revision: 1,
        expiresAt,
        supplyNature: input.supplyNature || "ordinary_delivery",
        priceBasis: availableLines[0]?.priceBasis || input.lines[0].priceBasis,
        quoteHash: prepared?.quoteHash || crypto.createHash("sha256").update(JSON.stringify(snapshotPayload)).digest("hex"),
        payloadSnapshot: JSON.stringify(snapshotPayload),
        lines: persistedLines,
        totals: {
          baseAmountPaise: totals.baseAmountPaise,
          cgstPaise: totals.cgstPaise,
          sgstPaise: totals.sgstPaise,
          utgstPaise: totals.utgstPaise,
          igstPaise: totals.igstPaise,
          payablePaise: totals.payablePaise,
        },
        ...(notes ? { notes } : {}),
        createdBy: scope.actorId,
      },
      session,
    );

    const reservationRows: Array<Record<string, unknown>> = [];
    if (reserveStock && !billingOnly) {
      for (const meta of lineMeta) {
        for (const alloc of meta.allocatedBatches) {
          reservationRows.push({
            organizationId: scope.organizationId,
            locationId: scope.locationId,
            sourceKind: "wholesale_quote",
            sourceId: quoteId,
            sourceNumber: quoteNumber,
            medicineId: meta.medicineId,
            batchId: alloc.batchId,
            quantity: alloc.quantity,
            expiresAt,
            status: "active",
            createdBy: scope.actorId,
          });
        }
      }
      if (reservationRows.length) {
        await PharmacyStockReservation.insertMany(reservationRows, { session, ordered: true });
      }
    }

    const backorderRows = lineMeta
      .filter(meta => meta.shortageQuantity > 0)
      .map(meta => ({
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        sourceKind: "wholesale_quote" as const,
        sourceId: quoteId,
        sourceNumber: quoteNumber,
        customerId: party._id,
        partyName: party.name,
        medicineId: meta.medicineId,
        medicineName: meta.medicineName,
        requestedQuantity: meta.requestedQuantity,
        fulfilledQuantity: meta.quotedQuantity,
        shortageQuantity: meta.shortageQuantity,
        status: meta.quotedQuantity > 0 ? ("partially_fulfilled" as const) : ("open" as const),
        createdBy: scope.actorId,
      }));
    if (backorderRows.length) {
      await PharmacyBackorder.insertMany(backorderRows, { session, ordered: true });
    }

    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_WHOLESALE_QUOTE_SAVED",
        category: "BILLING",
        targetModel: "PharmacyWholesaleQuote",
        targetId: quoteId,
        details: {
          quoteNumber,
          customerId: String(party._id),
          reservationsCount: reservationRows.length,
          backordersCount: backorderRows.length,
          payablePaise: totals.payablePaise,
        },
      },
      session,
    );
    await pinActivePharmacyLocation(scope.locationId, session, true, false, "wholesale");

    return {
      ...quoteDoc.toJSON(),
      id: String(quoteDoc._id),
      reservationsCount: reservationRows.length,
      backordersCount: backorderRows.length,
    };
  });

  return reply.code(201).send({ success: true, data: saved });
}

export async function listWholesaleQuotes(req: FastifyRequest, reply: FastifyReply) {
  const query = object(req.query, ["locationId", "status", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, query.locationId);
  await expireStaleQuotes(scope.organizationId, scope.locationId);
  const filter: Record<string, unknown> = {
    organizationId: scope.organizationId,
    locationId: scope.locationId,
  };
  if (typeof query.status === "string" && ["open", "converted", "expired", "cancelled"].includes(query.status)) {
    filter.status = query.status;
  }
  const rows = await PharmacyWholesaleQuote.find(filter).sort({ createdAt: -1 }).limit(100).lean();
  return reply.send({
    success: true,
    data: {
      items: rows.map(row => ({
        ...row,
        id: String(row._id),
        customerId: String(row.customerId),
        ...(row.convertedInvoiceId ? { convertedInvoiceId: String(row.convertedInvoiceId) } : {}),
        ...(row.convertedChallanId ? { convertedChallanId: String(row.convertedChallanId) } : {}),
      })),
    },
  });
}

export async function cancelWholesaleQuote(req: FastifyRequest, reply: FastifyReply) {
  const { id } = req.params as { id: string };
  const input = object(req.body, ["locationId", "reason", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, input.locationId);
  const quoteId = identifier(id);

  const updated = await withTransaction(async session => {
    if (!session) throw new CommandError(503, "Cancelling wholesale quote requires transaction support");
    const quote = await PharmacyWholesaleQuote.findOne({
      _id: quoteId,
      organizationId: scope.organizationId,
      locationId: scope.locationId,
    }).session(session);
    if (!quote) throw new CommandError(404, "Wholesale quote not found");
    if (quote.status !== "open") throw new CommandError(409, `Quote is already ${quote.status}`);

    const now = new Date();
    quote.status = "cancelled";
    quote.cancelledAt = now;
    quote.cancelledBy = new mongoose.Types.ObjectId(scope.actorId);
    if (typeof input.reason === "string" && input.reason.trim()) quote.cancellationReason = text(input.reason, "cancellation reason", 2, 300);
    quote.revision += 1;
    await quote.save({ session });

    await PharmacyStockReservation.updateMany(
      { organizationId: scope.organizationId, locationId: scope.locationId, sourceKind: "wholesale_quote", sourceId: quote._id, status: "active" },
      { $set: { status: "released", releasedAt: now } },
      { session },
    );
    await PharmacyBackorder.updateMany(
      { organizationId: scope.organizationId, locationId: scope.locationId, sourceKind: "wholesale_quote", sourceId: quote._id, status: { $in: ["open", "partially_fulfilled"] } },
      { $set: { status: "cancelled", updatedBy: scope.actorId } },
      { session },
    );
    return quote;
  });

  return reply.send({ success: true, data: { ...updated.toJSON(), id: String(updated._id) } });
}

export async function convertWholesaleQuote(req: FastifyRequest, reply: FastifyReply) {
  const { id } = req.params as { id: string };
  const input = object(req.body ?? {}, [
    "locationId",
    "payment",
    "dispatch",
    "paymentTermsDays",
    "advanceAppliedPaise",
    "creditOverrideReference",
    "creditOverrideReason",
    "includeDocument",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, input.locationId);
  const quoteId = identifier(id);

  const quote = await PharmacyWholesaleQuote.findOne({
    _id: quoteId,
    organizationId: scope.organizationId,
    locationId: scope.locationId,
  }).lean();
  if (!quote) throw new CommandError(404, "Wholesale quote not found");
  if (quote.status !== "open") throw new CommandError(409, `Cannot convert quote in ${quote.status} state`);
  if (quote.expiresAt.getTime() <= Date.now()) {
    await expireStaleQuotes(scope.organizationId, scope.locationId);
    throw new CommandError(409, "Wholesale quote expired before conversion; generate a fresh quotation");
  }

  const snapshot = JSON.parse(quote.payloadSnapshot) as {
    customerId: string;
    supplyNature: string;
    shippingAddress?: string;
    shippingCity?: string;
    shippingPinCode?: string;
    shippingStateCode?: string;
    thirdPartyShipTo?: unknown;
    invoiceDiscountPaise: number;
    roundOffPaise: number;
    lines: Array<{ medicineId: string; lineId: string; [k: string]: unknown }>;
    expectedTotalPaise: number;
  };
  if (!snapshot.lines.length) {
    throw new CommandError(409, "All items on this quote are backordered with zero allocatable stock");
  }

  const [issuer, party, meds, location] = await Promise.all([
    PharmacyTaxProfile.findOne({ organizationId: scope.organizationId, locationId: scope.locationId }).select("revision").lean(),
    PharmacyParty.findOne({ _id: quote.customerId, organizationId: scope.organizationId, locationIds: scope.locationId }).select("revision").lean(),
    Medicine.find({ _id: { $in: snapshot.lines.map(l => l.medicineId) }, locationId: scope.locationId }).select("stockRevision").lean(),
    Location.findOne({ _id: scope.locationId, organizationId: scope.organizationId }).select("pharmacyCapability").lean(),
  ]);
  if (!issuer || !party || !location) throw new CommandError(409, "Seller profile, buyer party, or branch configuration changed");
  const stockRevByMed = new Map(meds.map(m => [String(m._id), m.stockRevision ?? 0]));
  const invMode = (location.pharmacyCapability?.inventoryMode || "tracked") as "tracked" | "billing_only";

  const bodyOverride = {
    locationId: scope.locationId,
    customerId: snapshot.customerId,
    expectedProfileRevision: issuer.revision,
    expectedCustomerRevision: party.revision,
    expectedInventoryMode: invMode,
    supplyNature: snapshot.supplyNature,
    ...(snapshot.shippingAddress ? { shippingAddress: snapshot.shippingAddress } : {}),
    ...(snapshot.shippingCity ? { shippingCity: snapshot.shippingCity } : {}),
    ...(snapshot.shippingPinCode ? { shippingPinCode: snapshot.shippingPinCode } : {}),
    ...(snapshot.shippingStateCode ? { shippingStateCode: snapshot.shippingStateCode } : {}),
    ...(snapshot.thirdPartyShipTo ? { thirdPartyShipTo: snapshot.thirdPartyShipTo } : {}),
    invoiceDiscountPaise: snapshot.invoiceDiscountPaise,
    roundOffPaise: snapshot.roundOffPaise,
    expectedTotalPaise: snapshot.expectedTotalPaise,
    ...(input.payment ? { payment: input.payment } : {}),
    ...(input.dispatch ? { dispatch: input.dispatch } : {}),
    ...(input.paymentTermsDays !== undefined ? { paymentTermsDays: input.paymentTermsDays } : {}),
    ...(input.advanceAppliedPaise !== undefined ? { advanceAppliedPaise: input.advanceAppliedPaise } : {}),
    ...(input.creditOverrideReference ? { creditOverrideReference: input.creditOverrideReference } : {}),
    ...(input.creditOverrideReason ? { creditOverrideReason: input.creditOverrideReason } : {}),
    ...(input.includeDocument === true ? { includeDocument: true } : {}),
    lines: snapshot.lines.map(line => ({
      ...line,
      ...(invMode === "tracked" ? { expectedStockRevision: stockRevByMed.get(line.medicineId) ?? 0 } : {}),
    })),
  };

  const key = typeof req.headers["idempotency-key"] === "string"
    ? req.headers["idempotency-key"]
    : `conv_quote_${String(quote._id)}_r${quote.revision}`;

  const issued = await issueWholesaleSale(req, undefined, {
    excludeReservationSourceId: String(quote._id),
    bodyOverride,
    idempotencyKeyOverride: key,
    afterCommitInSession: async (session, res) => {
      const updated = await PharmacyWholesaleQuote.updateOne(
        { _id: quote._id, status: "open", revision: quote.revision },
        { $set: { status: "converted", convertedInvoiceId: res.invoiceId, convertedAt: new Date() }, $inc: { revision: 1 } },
        { session },
      );
      if (updated.modifiedCount !== 1) {
        throw new CommandError(409, "Quote status changed concurrently before conversion");
      }
      await PharmacyStockReservation.updateMany(
        { organizationId: scope.organizationId, locationId: scope.locationId, sourceKind: "wholesale_quote", sourceId: quote._id, status: "active" },
        { $set: { status: "fulfilled", releasedAt: new Date() } },
        { session },
      );
    },
  });

  return reply.code(201).send({ success: true, data: issued });
}

export async function listStockReservations(req: FastifyRequest, reply: FastifyReply) {
  const query = object(req.query, ["locationId", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, query.locationId);
  await expireStaleQuotes(scope.organizationId, scope.locationId);
  const rows = await PharmacyStockReservation.find({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
    status: "active",
    expiresAt: { $gt: new Date() },
  })
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
  return reply.send({
    success: true,
    data: {
      items: rows.map(r => ({
        id: String(r._id),
        sourceKind: r.sourceKind,
        sourceId: String(r.sourceId),
        sourceNumber: r.sourceNumber,
        medicineId: String(r.medicineId),
        batchId: String(r.batchId),
        quantity: r.quantity,
        expiresAt: r.expiresAt.toISOString(),
        status: r.status,
      })),
    },
  });
}

export async function releaseStockReservation(req: FastifyRequest, reply: FastifyReply) {
  const { id } = req.params as { id: string };
  const input = object(req.body, ["locationId", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, input.locationId);
  const resId = identifier(id);

  const row = await PharmacyStockReservation.findOneAndUpdate(
    { _id: resId, organizationId: scope.organizationId, locationId: scope.locationId, status: "active" },
    { $set: { status: "released", releasedAt: new Date() } },
    { returnDocument: "after" },
  );
  if (!row) throw new CommandError(404, "Active stock reservation not found");
  return reply.send({ success: true, data: { id: String(row._id), status: row.status } });
}

export async function listBackorders(req: FastifyRequest, reply: FastifyReply) {
  const query = object(req.query, ["locationId", "status", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, query.locationId);
  const filter: Record<string, unknown> = {
    organizationId: scope.organizationId,
    locationId: scope.locationId,
  };
  if (typeof query.status === "string" && ["open", "partially_fulfilled", "fulfilled", "cancelled"].includes(query.status)) {
    filter.status = query.status;
  }
  const rows = await PharmacyBackorder.find(filter).sort({ createdAt: -1 }).limit(100).lean();
  return reply.send({
    success: true,
    data: {
      items: rows.map(r => ({
        ...r,
        id: String(r._id),
        sourceId: String(r.sourceId),
        ...(r.customerId ? { customerId: String(r.customerId) } : {}),
        ...(r.medicineId ? { medicineId: String(r.medicineId) } : {}),
      })),
    },
  });
}

export async function updateBackorderStatus(req: FastifyRequest, reply: FastifyReply) {
  const { id } = req.params as { id: string };
  const input = object(req.body, ["locationId", "status", "fulfilledQuantity", "notes", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, input.locationId);
  const boId = identifier(id);
  const status = String(input.status || "");
  if (!["open", "partially_fulfilled", "fulfilled", "cancelled"].includes(status)) {
    throw new CommandError(400, "Invalid backorder status");
  }
  const row = await PharmacyBackorder.findOne({ _id: boId, organizationId: scope.organizationId, locationId: scope.locationId });
  if (!row) throw new CommandError(404, "Backorder not found");
  row.status = status as any;
  if (input.fulfilledQuantity !== undefined) {
    const fq = whole(input.fulfilledQuantity, "fulfilled quantity", row.requestedQuantity);
    row.fulfilledQuantity = fq;
    row.shortageQuantity = Math.max(0, row.requestedQuantity - fq);
  }
  if (typeof input.notes === "string" && input.notes.trim()) row.notes = text(input.notes, "notes", 1, 500);
  row.updatedBy = new mongoose.Types.ObjectId(scope.actorId);
  await row.save();
  return reply.send({ success: true, data: { ...row.toJSON(), id: String(row._id) } });
}

async function resolvePartnerOrderMedicines(
  locationId: string,
  order: { lines: Array<{ lineId: string; medicineName: string; quantity: number }> },
  overrides?: Array<{ lineId: string; medicineId: string; quantity?: number }>,
  session?: mongoose.ClientSession | null,
) {
  const overrideByLine = new Map((overrides || []).map(o => [o.lineId, o]));
  const result: Array<{ lineId: string; requestedQty: number; medicine: any | null }> = [];
  for (const line of order.lines) {
    const ov = overrideByLine.get(line.lineId);
    const med = ov?.medicineId
      ? await Medicine.findOne({ _id: identifier(ov.medicineId), locationId, deletedAt: null }).session(session ?? null).lean()
      : await Medicine.findOne({ locationId, deletedAt: null, name: new RegExp(`^${escapeRegex(line.medicineName.trim())}$`, "i") })
          .session(session ?? null)
          .lean();
    const requestedQty = ov?.quantity !== undefined
      ? whole(ov.quantity, "partner order line quantity", 1_000_000)
      : line.quantity;
    if (requestedQty < 1) throw new CommandError(400, "Partner order line quantity must be positive");
    result.push({ lineId: line.lineId, requestedQty, medicine: med });
  }
  return result;
}

export async function acceptPartnerOrder(req: FastifyRequest, reply: FastifyReply) {
  const { id } = req.params as { id: string };
  const input = object(req.body ?? {}, ["locationId", "reserveStock", "validHours", "lineMappings", "notes", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, input.locationId);
  const orderId = identifier(id);
  const reserveStock = input.reserveStock !== false;
  const validHours = input.validHours === undefined ? 48 : Math.min(720, Math.max(1, whole(input.validHours, "reservation hours", 720)));
  const mappings = Array.isArray(input.lineMappings)
    ? (input.lineMappings as Array<{ lineId: string; medicineId: string; quantity?: number }>)
    : undefined;

  const updated = await withTransaction(async session => {
    requireStockTransaction(session);
    const order = await PharmacyPartnerOrder.findOne({
      _id: orderId,
      supplierOrganizationId: scope.organizationId,
      supplierLocationId: scope.locationId,
    }).session(session);
    if (!order) throw new CommandError(404, "Partner order not found at this branch");
    if (order.status !== "received") {
      throw new CommandError(409, `Partner order is already ${order.status}`);
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + validHours * 3600_000);
    const resolved = await resolvePartnerOrderMedicines(scope.locationId, order, mappings, session);
    const medIds = resolved.filter(r => r.medicine).map(r => r.medicine._id);
    const reservedByBatch = await loadActiveReservedBatchMap({
      organizationId: scope.organizationId,
      locationId: scope.locationId,
      medicineIds: medIds,
      session,
    });
    const batches = medIds.length
      ? await MedicineBatch.find({
          organizationId: scope.organizationId,
          locationId: scope.locationId,
          medicineId: { $in: medIds },
          status: "active",
          expiryDate: { $gt: now },
          quantity: { $gt: 0 },
          "saleControl.blocked": { $ne: true },
          stockOwnership: { $ne: "consignment" },
        })
          .sort({ expiryDate: 1, receivedAt: 1, _id: 1 })
          .session(session)
          .lean()
      : [];

    const batchesByMed = new Map<string, typeof batches>();
    for (const b of batches) {
      const k = String(b.medicineId);
      const list = batchesByMed.get(k) || [];
      list.push(b);
      batchesByMed.set(k, list);
    }

    const reservations: Array<Record<string, unknown>> = [];
    const backorders: Array<Record<string, unknown>> = [];
    for (let i = 0; i < resolved.length; i++) {
      const entry = resolved[i];
      const origName = order.lines[i].medicineName;
      if (!entry.medicine) {
        backorders.push({
          organizationId: scope.organizationId,
          locationId: scope.locationId,
          sourceKind: "partner_order",
          sourceId: order._id,
          sourceNumber: order.buyerOrderNumber,
          partyName: order.buyerPartyName,
          medicineName: origName,
          requestedQuantity: entry.requestedQty,
          fulfilledQuantity: 0,
          shortageQuantity: entry.requestedQty,
          status: "open",
          createdBy: scope.actorId,
        });
        continue;
      }
      let rem = entry.requestedQty;
      let reservedQty = 0;
      for (const lot of batchesByMed.get(String(entry.medicine._id)) || []) {
        if (rem <= 0) break;
        const avail = Math.max(0, lot.quantity - (reservedByBatch.get(String(lot._id)) ?? 0));
        if (avail <= 0) continue;
        const take = Math.min(rem, avail);
        reservedQty += take;
        rem -= take;
        reservedByBatch.set(String(lot._id), (reservedByBatch.get(String(lot._id)) ?? 0) + take);
        if (reserveStock) {
          reservations.push({
            organizationId: scope.organizationId,
            locationId: scope.locationId,
            sourceKind: "partner_order",
            sourceId: order._id,
            sourceNumber: order.buyerOrderNumber,
            medicineId: entry.medicine._id,
            batchId: lot._id,
            quantity: take,
            expiresAt,
            status: "active",
            createdBy: scope.actorId,
          });
        }
      }
      if (rem > 0) {
        backorders.push({
          organizationId: scope.organizationId,
          locationId: scope.locationId,
          sourceKind: "partner_order",
          sourceId: order._id,
          sourceNumber: order.buyerOrderNumber,
          partyName: order.buyerPartyName,
          medicineId: entry.medicine._id,
          medicineName: entry.medicine.name,
          requestedQuantity: entry.requestedQty,
          fulfilledQuantity: reservedQty,
          shortageQuantity: rem,
          status: reservedQty > 0 ? "partially_fulfilled" : "open",
          createdBy: scope.actorId,
        });
      }
    }

    if (reservations.length) await PharmacyStockReservation.insertMany(reservations, { session, ordered: true });
    if (backorders.length) await PharmacyBackorder.insertMany(backorders, { session, ordered: true });

    order.status = "accepted";
    order.acceptedAt = now;
    order.updatedBy = new mongoose.Types.ObjectId(scope.actorId);
    if (typeof input.notes === "string" && input.notes.trim()) order.notes = text(input.notes, "notes", 1, 500);
    await order.save({ session });
    return {
      ...order.toJSON(),
      id: String(order._id),
      reservationsCount: reservations.length,
      backordersCount: backorders.length,
    };
  });

  return reply.send({ success: true, data: updated });
}

export async function rejectPartnerOrder(req: FastifyRequest, reply: FastifyReply) {
  const { id } = req.params as { id: string };
  const input = object(req.body ?? {}, ["locationId", "reason", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, input.locationId);
  const orderId = identifier(id);

  const updated = await withTransaction(async session => {
    if (!session) throw new CommandError(503, "Partner order rejection requires transaction support");
    const order = await PharmacyPartnerOrder.findOne({
      _id: orderId,
      supplierOrganizationId: scope.organizationId,
      supplierLocationId: scope.locationId,
    }).session(session);
    if (!order) throw new CommandError(404, "Partner order not found at this branch");
    if (!["received", "accepted"].includes(order.status)) {
      throw new CommandError(409, `Cannot reject partner order in ${order.status} state`);
    }

    const now = new Date();
    order.status = "rejected";
    order.rejectedAt = now;
    order.rejectionReason = typeof input.reason === "string" && input.reason.trim()
      ? text(input.reason, "rejection reason", 2, 300)
      : "Declined by supplier pharmacy";
    order.updatedBy = new mongoose.Types.ObjectId(scope.actorId);
    await order.save({ session });

    await PharmacyStockReservation.updateMany(
      { organizationId: scope.organizationId, locationId: scope.locationId, sourceKind: "partner_order", sourceId: order._id, status: "active" },
      { $set: { status: "released", releasedAt: now } },
      { session },
    );
    await PharmacyBackorder.updateMany(
      { organizationId: scope.organizationId, locationId: scope.locationId, sourceKind: "partner_order", sourceId: order._id, status: { $in: ["open", "partially_fulfilled"] } },
      { $set: { status: "cancelled", updatedBy: scope.actorId } },
      { session },
    );
    return order;
  });

  return reply.send({ success: true, data: { ...updated.toJSON(), id: String(updated._id) } });
}

export async function convertPartnerOrderToInvoice(req: FastifyRequest, reply: FastifyReply) {
  const { id } = req.params as { id: string };
  const input = object(req.body ?? {}, [
    "locationId",
    "customerId",
    "lineMappings",
    "supplyNature",
    "priceBasis",
    "payment",
    "dispatch",
    "creditOverrideReference",
    "creditOverrideReason",
    "includeDocument",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, input.locationId);
  const orderId = identifier(id);

  const order = await PharmacyPartnerOrder.findOne({
    _id: orderId,
    supplierOrganizationId: scope.organizationId,
    supplierLocationId: scope.locationId,
  }).lean();
  if (!order) throw new CommandError(404, "Partner order not found at this branch");
  if (!["received", "accepted"].includes(order.status)) {
    throw new CommandError(409, `Partner order is already ${order.status}`);
  }

  let customer = input.customerId
    ? await PharmacyParty.findOne({ _id: identifier(input.customerId), organizationId: scope.organizationId, locationIds: scope.locationId, kinds: "customer", archived: false }).lean()
    : await PharmacyParty.findOne({
        organizationId: scope.organizationId,
        locationIds: scope.locationId,
        kinds: "customer",
        archived: false,
        $or: [
          { linkedOrganizationId: order.buyerOrganizationId, linkedLocationId: order.buyerLocationId },
          ...(order.buyerGstin ? [{ gstin: order.buyerGstin }] : []),
        ],
      }).lean();
  if (!customer) {
    throw new CommandError(400, "Select a valid B2B buyer party for this partner order before converting to invoice");
  }

  const mappings = Array.isArray(input.lineMappings)
    ? (input.lineMappings as Array<{ lineId: string; medicineId: string; quantity?: number; priceBasis?: string }>)
    : undefined;
  const resolved = await resolvePartnerOrderMedicines(scope.locationId, order, mappings);
  if (resolved.some(r => !r.medicine)) {
    const missing = resolved.filter(r => !r.medicine).map((r, i) => order.lines[i]?.medicineName || r.lineId).join(", ");
    throw new CommandError(409, `Map all partner order products to local branch inventory before converting (${missing})`);
  }

  const [issuer, location] = await Promise.all([
    PharmacyTaxProfile.findOne({ organizationId: scope.organizationId, locationId: scope.locationId }).lean(),
    Location.findOne({ _id: scope.locationId, organizationId: scope.organizationId }).select("pharmacyCapability").lean(),
  ]);
  if (!issuer || !location) throw new CommandError(409, "Branch tax profile and capability are required before invoicing");

  const invMode = (location.pharmacyCapability?.inventoryMode || "tracked") as "tracked" | "billing_only";
  const priceBasis = typeof input.priceBasis === "string" ? input.priceBasis : "ptr";
  const draftLines = resolved.map((entry, idx) => {
    const mapItem = mappings?.find(m => m.lineId === entry.lineId);
    const lineId = `po_${String(entry.lineId).replace(/[^a-zA-Z0-9_-]/g, "")}_${idx + 1}`.padEnd(10, "0");
    return {
      lineId,
      medicineId: String(entry.medicine._id),
      expectedUnitVersion: entry.medicine.unitDefinition?.version ?? 1,
      ...(invMode === "tracked" ? { expectedStockRevision: entry.medicine.stockRevision ?? 0 } : {}),
      quantity: entry.requestedQty,
      priceBasis: mapItem?.priceBasis || priceBasis,
      rateUnit: "base" as const,
      tradeDiscountBps: 0,
      discountPaise: 0,
    };
  });

  const prepared = await prepareWholesaleSale({
    input: {
      locationId: scope.locationId,
      customerId: String(customer._id),
      supplyNature: (input.supplyNature as any) || "ordinary_delivery",
      invoiceDiscountPaise: 0,
      roundOffPaise: 0,
      lines: draftLines,
    } as any,
    scope,
    issuer,
    location,
    party: customer,
    session: null,
    canViewCost: false,
    retainStock: false,
    enforceStockRevision: false,
    excludeReservationSourceId: String(order._id),
  });

  const bodyOverride = {
    locationId: scope.locationId,
    customerId: String(customer._id),
    expectedProfileRevision: issuer.revision,
    expectedCustomerRevision: customer.revision,
    expectedInventoryMode: invMode,
    supplyNature: (input.supplyNature as any) || "ordinary_delivery",
    invoiceDiscountPaise: 0,
    roundOffPaise: 0,
    expectedTotalPaise: prepared.calculation.totals.payablePaise,
    ...(input.payment ? { payment: input.payment } : {}),
    ...(input.dispatch ? { dispatch: input.dispatch } : {}),
    ...(input.creditOverrideReference ? { creditOverrideReference: input.creditOverrideReference } : {}),
    ...(input.creditOverrideReason ? { creditOverrideReason: input.creditOverrideReason } : {}),
    ...(input.includeDocument === true ? { includeDocument: true } : {}),
    lines: draftLines,
  };

  const key = typeof req.headers["idempotency-key"] === "string"
    ? req.headers["idempotency-key"]
    : `conv_partner_${String(order._id)}`;

  const issued = await issueWholesaleSale(req, undefined, {
    excludeReservationSourceId: String(order._id),
    bodyOverride,
    idempotencyKeyOverride: key,
    afterCommitInSession: async (session, res) => {
      const updated = await PharmacyPartnerOrder.updateOne(
        { _id: order._id, status: { $in: ["received", "accepted"] } },
        {
          $set: {
            status: "converted",
            convertedSaleId: res.invoiceId,
            convertedInvoiceId: res.invoiceId,
            convertedAt: new Date(),
            updatedBy: scope.actorId,
          },
        },
        { session },
      );
      if (updated.modifiedCount !== 1) {
        throw new CommandError(409, "Partner order state changed concurrently before conversion");
      }
      await PharmacyStockReservation.updateMany(
        { organizationId: scope.organizationId, locationId: scope.locationId, sourceKind: "partner_order", sourceId: order._id, status: "active" },
        { $set: { status: "fulfilled", releasedAt: new Date() } },
        { session },
      );
    },
  });

  return reply.code(201).send({ success: true, data: issued });
}
