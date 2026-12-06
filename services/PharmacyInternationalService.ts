import crypto from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import mongoose from "mongoose";
import { Organization } from "../models/Organization.ts";
import { Location } from "../models/Location.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { Invoice } from "../models/Invoice.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { PharmacyCashEvent } from "../models/PharmacyCashEvent.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { pharmacyRequestAllows } from "./PharmacyCapabilityService.ts";
import { loadActiveReservedBatchMap } from "./PharmacyInventoryService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { claimCashierDrawer } from "./CashierDrawerService.ts";
import { appendStockMovement } from "./PharmacyStockMovementService.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { requireStockTransaction } from "../utilities/pharmacyInventory.ts";
import { COUNTRY_SETTINGS, type CountryCode } from "../utilities/countrySettings.ts";
import {
  calculateInternationalTax,
  getCurrencySpec,
  roundCashMinorUnits,
  VALIDATED_PHARMACY_JURISDICTIONS,
} from "../utilities/internationalTaxEngine.ts";
import { identifier, object, text, whole } from "../schemas/pharmacyPurchases.ts";

async function loadValidatedInternationalContext(
  organizationId: string | mongoose.Types.ObjectId,
  locationId: string | mongoose.Types.ObjectId,
) {
  const orgId = String(organizationId);
  const locId = String(locationId);
  const [org, location, profile] = await Promise.all([
    Organization.findById(orgId).select("countryCode currency name").lean(),
    Location.findOne({ _id: locId as any, organizationId: orgId as any, isActive: { $ne: false } }).select("name address").lean(),
    PharmacyTaxProfile.findOne({ organizationId: orgId as any, locationId: locId as any }).lean(),
  ]);
  if (!org) throw new CommandError(404, "Organization not found");
  if (!location) throw new CommandError(404, "Active branch not found");
  const countryCode = String(org.countryCode || "").toUpperCase();
  if (countryCode === "IN") {
    throw new CommandError(409, "Indian organizations must use the standard Indian GST POS/Wholesale workflows");
  }
  const spec = VALIDATED_PHARMACY_JURISDICTIONS[countryCode];
  if (!spec) {
    throw new CommandError(
      409,
      `Jurisdiction "${countryCode || "UNSET"}" is not validated for pharmacy operations`,
    );
  }
  const currency = String(org.currency || spec.currency).toUpperCase();
  if (currency !== spec.currency) {
    throw new CommandError(409, `${countryCode} branch currency mismatch: expected ${spec.currency}, got ${currency}`);
  }
  return { org, location, profile, spec, countryCode, currency };
}

export async function configureInternationalTaxProfile(req: FastifyRequest, reply: FastifyReply) {
  const input = object(req.body, [
    "locationId",
    "legalName",
    "address",
    "internationalTaxId",
    "organisationSignatory",
    "requestStatutoryFiling",
    "requestPbmIntegration",
    "requestSerialization",
    "requestControlledSubstances",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, input.locationId);
  if (input.requestStatutoryFiling === true) {
    throw new CommandError(503, "Statutory e-filing for this jurisdiction is disabled pending validated authority specifications and credentials");
  }
  if (input.requestPbmIntegration === true) {
    throw new CommandError(503, "External PBM / payer adjudication is disabled pending validated partner specs and credentials");
  }
  if (input.requestSerialization === true) {
    throw new CommandError(503, "National drug serialization network (DSCSA/FMD/Tatmeen) is disabled pending credentials");
  }
  if (input.requestControlledSubstances === true) {
    throw new CommandError(409, "Controlled/narcotic prescribing & EPCS is disabled pending jurisdiction regulatory validation");
  }

  const ctx = await loadValidatedInternationalContext(scope.organizationId, scope.locationId);
  const legalName = text(input.legalName || ctx.org.name, "legal name", 2, 200);
  const address = text(input.address || ctx.location.address || "Registered Pharmacy Address", "address", 2, 300);
  const internationalTaxId = text(input.internationalTaxId, ctx.spec.taxIdLabel, 2, 80);

  const saved = await PharmacyTaxProfile.findOneAndUpdate(
    { organizationId: scope.organizationId, locationId: scope.locationId },
    {
      $set: {
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        registration: "regular",
        legalName,
        address,
        stateCode: "00",
        drugLicenceNumbers: [`${ctx.countryCode}-VALIDATED`],
        authorisedSignatory: String(input.organisationSignatory || "Branch Manager"),
        reviewReference: `INTL-${ctx.countryCode}`,
        pricesIncludeTax: false,
        electronicReportingRequired: false,
        minimumHsnDigits: 4,
        countryCode: ctx.countryCode,
        currency: ctx.currency,
        internationalTaxId,
        internationalValidated: true,
        confirmedAt: new Date(),
        confirmedBy: scope.actorId,
      },
      $inc: { revision: 1 },
    },
    { upsert: true, returnDocument: "after", setDefaultsOnInsert: true },
  );

  return reply.send({
    success: true,
    data: {
      countryCode: ctx.countryCode,
      currency: ctx.currency,
      regime: ctx.spec.regime,
      taxIdLabel: ctx.spec.taxIdLabel,
      internationalTaxId,
      minorUnitExponent: getCurrencySpec(ctx.currency).minorUnitExponent,
      gates: ctx.spec.gates,
      revision: saved.revision,
    },
  });
}

export async function quoteInternationalCheckout(req: FastifyRequest, reply: FastifyReply) {
  const input = object(req.body, [
    "locationId",
    "lines",
    "cashRounding",
    "requestStatutoryFiling",
    "requestPbmIntegration",
    "requestSerialization",
    "organizationId",
    "organization_id",
  ]);
  if (input.requestStatutoryFiling === true || input.requestPbmIntegration === true || input.requestSerialization === true) {
    throw new CommandError(503, "Statutory filing, PBM claim routing, and serialization networks are disabled for this jurisdiction");
  }
  const scope = await purchaseScope(req, input.locationId);
  const ctx = await loadValidatedInternationalContext(scope.organizationId, scope.locationId);
  const rawLines = Array.isArray(input.lines) ? input.lines : [];
  if (!rawLines.length || rawLines.length > 50) throw new CommandError(400, "Checkout requires 1 to 50 lines");

  const currencySpec = getCurrencySpec(ctx.currency);
  const pricedLines: Array<{
    medicineId: string;
    name: string;
    quantity: number;
    unitMinorUnits: number;
    taxRateBps: number;
    netMinorUnits: number;
    taxMinorUnits: number;
    grossMinorUnits: number;
  }> = [];

  for (const r of rawLines as Array<Record<string, unknown>>) {
    const medicineId = identifier(r?.medicineId);
    const quantity = whole(r?.quantity, "quantity");
    if (quantity < 1) throw new CommandError(400, "Quantity must be positive");
    const med = await Medicine.findOne({ _id: medicineId, locationId: scope.locationId, deletedAt: null }).lean();
    if (!med) throw new CommandError(404, "Medicine not found at this branch");
    if (["schedule_x", "narcotic"].includes(med.scheduleType || "") || ["compounding", "radiopharmacy"].includes((med as any).specialtyProfile?.mode || "standard")) {
      throw new CommandError(409, `${med.name}: controlled, compounding, and radiopharmacy dispensing is disabled for international jurisdictions pending regulatory validation`);
    }
    const unitMinorUnits = r?.unitMinorUnits !== undefined
      ? whole(r.unitMinorUnits, "unit price minor units")
      : Math.round(Number((med as any).price || 0) * currencySpec.smallestUnitFactor);
    const taxRateBps = r?.taxRateBps !== undefined
      ? whole(r.taxRateBps, "tax rate bps", 5000)
      : Math.round(Number((med as any).gstRate ?? (ctx.spec.defaultTaxRateBps / 100)) * 100);
    const netMinorUnits = unitMinorUnits * quantity;
    const calc = calculateInternationalTax({
      countryCode: ctx.countryCode,
      currency: ctx.currency,
      netMinorUnits,
      taxRateBps,
      cashRounding: false,
    });
    pricedLines.push({
      medicineId,
      name: med.name,
      quantity,
      unitMinorUnits,
      taxRateBps,
      netMinorUnits,
      taxMinorUnits: calc.taxMinorUnits,
      grossMinorUnits: calc.grossMinorUnits,
    });
  }

  const netMinorUnits = pricedLines.reduce((s, l) => s + l.netMinorUnits, 0);
  const taxMinorUnits = pricedLines.reduce((s, l) => s + l.taxMinorUnits, 0);
  const rawGross = netMinorUnits + taxMinorUnits;
  const rounding = input.cashRounding === true
    ? roundCashMinorUnits(rawGross, ctx.currency)
    : { rounded: rawGross, adjustment: 0 };

  return reply.send({
    success: true,
    data: {
      countryCode: ctx.countryCode,
      currency: ctx.currency,
      minorUnitExponent: currencySpec.minorUnitExponent,
      regime: ctx.spec.regime,
      taxRegistrationId: ctx.profile?.internationalTaxId || "",
      netMinorUnits,
      taxMinorUnits,
      roundingAdjustmentMinor: rounding.adjustment,
      grossMinorUnits: rounding.rounded,
      lines: pricedLines,
      gates: ctx.spec.gates,
    },
  });
}

export async function issueInternationalCheckout(req: FastifyRequest, reply: FastifyReply) {
  const input = object(req.body, [
    "locationId",
    "idempotencyKey",
    "lines",
    "paymentMethod",
    "paidMinorUnits",
    "cashRounding",
    "customerName",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, input.locationId);
  const ctx = await loadValidatedInternationalContext(scope.organizationId, scope.locationId);
  const key = text(input.idempotencyKey, "idempotency key", 6, 120);
  const generationKey = `intl:${scope.organizationId}:${scope.locationId}:${key}`;

  const existing = await Invoice.findOne({ organizationId: scope.organizationId, generationKey }).lean();
  if (existing) {
    return reply.send({ success: true, data: { invoiceId: String(existing._id), invoiceNumber: existing.invoiceNumber, replayed: true, internationalTaxSnapshot: (existing as any).internationalTaxSnapshot } });
  }

  const rawLines = Array.isArray(input.lines) ? input.lines : [];
  if (!rawLines.length || rawLines.length > 50) throw new CommandError(400, "Checkout requires 1 to 50 lines");
  const currencySpec = getCurrencySpec(ctx.currency);
  const paymentMethod = String(input.paymentMethod || "cash");
  if (!["cash", "card", "bank"].includes(paymentMethod)) {
    throw new CommandError(400, "International payment method must be cash, card, or bank");
  }

  const out = await withTransaction(async session => {
    requireStockTransaction(session);
    const items: Array<{ description: string; quantity: number; amount: number; lineAmount: number }> = [];
    let netMinorUnits = 0;
    let taxMinorUnits = 0;

    for (const r of rawLines as Array<Record<string, unknown>>) {
      const medicineId = identifier(r?.medicineId);
      const quantity = whole(r?.quantity, "quantity");
      const med = await Medicine.findOne({ _id: medicineId, locationId: scope.locationId, deletedAt: null }).session(session);
      if (!med) throw new CommandError(404, "Medicine not found at this branch");
      if (["schedule_x", "narcotic"].includes(med.scheduleType || "") || ["compounding", "radiopharmacy"].includes((med as any).specialtyProfile?.mode || "standard")) {
        throw new CommandError(409, `${med.name}: controlled/compounding/radiopharmacy dispensing is disabled pending local regulatory validation`);
      }
      if (med.stockQuantity < quantity) throw new CommandError(409, `Insufficient stock for ${med.name}`);

      const now = new Date();
      let remaining = quantity;
      const reservedByBatch = await loadActiveReservedBatchMap({
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        medicineIds: [String(med._id)],
        session,
      });
      const batches = await MedicineBatch.find({
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        medicineId: med._id,
        stockOwnership: { $ne: "consignment" },
        "saleControl.blocked": { $ne: true },
        expiryDate: { $gt: now },
        status: "active",
        quantity: { $gt: 0 },
      })
        .sort({ expiryDate: 1, _id: 1 })
        .session(session);
      const allocations: Array<{ batchId: mongoose.Types.ObjectId; beforeQuantity: number; afterQuantity: number; quantityDelta: number }> = [];
      for (const b of batches) {
        if (remaining <= 0) break;
        const available = Math.max(0, b.quantity - (reservedByBatch.get(String(b._id)) ?? 0));
        if (available <= 0) continue;
        const take = Math.min(remaining, available);
        const nextQty = b.quantity - take;
        const batchUpd = await MedicineBatch.updateOne(
          { _id: b._id, organizationId: scope.organizationId, locationId: scope.locationId, quantity: b.quantity, status: "active" },
          { $inc: { quantity: -take }, $set: { status: nextQty === 0 ? "depleted" : "active" } },
          { session },
        );
        if (batchUpd.modifiedCount !== 1) throw new CommandError(409, `Batch stock changed concurrently for ${med.name}`);
        allocations.push({ batchId: b._id, beforeQuantity: b.quantity, afterQuantity: nextQty, quantityDelta: -take });
        remaining -= take;
      }
      if (remaining > 0) throw new CommandError(409, `Insufficient active unreserved batch stock for ${med.name}`);

      const medUpd = await Medicine.updateOne(
        { _id: med._id, locationId: scope.locationId, deletedAt: null, stockQuantity: med.stockQuantity, stockRevision: med.stockRevision ?? 0 },
        { $inc: { stockQuantity: -quantity, stockRevision: 1 }, $set: { stockLedgerStartedAt: med.stockLedgerStartedAt || now } },
        { session },
      );
      if (medUpd.modifiedCount !== 1) throw new CommandError(409, `Medicine stock changed concurrently for ${med.name}`);
      await appendStockMovement(med, "dispense", med.stockQuantity - quantity, allocations, session, {
        actorId: scope.actorId,
        notes: `International POS checkout (${ctx.countryCode}/${ctx.currency})`,
      });

      const canOverrideRate = req.user?.role === "root" || await pharmacyRequestAllows(req, "overrideWholesalePrice") || await pharmacyRequestAllows(req, "manageCatalog");
      if ((r?.unitMinorUnits !== undefined || r?.taxRateBps !== undefined) && !canOverrideRate) {
        throw new CommandError(403, "Catalogue/price override permission is required to override international prices or tax rates");
      }
      const unitMinor = r?.unitMinorUnits !== undefined
        ? whole(r.unitMinorUnits, "unit price minor units")
        : Math.round(Number((med as any).price || 0) * currencySpec.smallestUnitFactor);
      const rateBps = r?.taxRateBps !== undefined
        ? whole(r.taxRateBps, "tax rate bps", 5000)
        : Math.round(Number((med as any).gstRate ?? (ctx.spec.defaultTaxRateBps / 100)) * 100);
      const lineNet = unitMinor * quantity;
      const calc = calculateInternationalTax({ countryCode: ctx.countryCode, currency: ctx.currency, netMinorUnits: lineNet, taxRateBps: rateBps });
      netMinorUnits += lineNet;
      taxMinorUnits += calc.taxMinorUnits;
      items.push({
        description: med.name,
        quantity,
        amount: unitMinor / currencySpec.smallestUnitFactor,
        lineAmount: calc.grossMinorUnits / currencySpec.smallestUnitFactor,
      });
    }

    const docCalc = calculateInternationalTax({
      countryCode: ctx.countryCode,
      currency: ctx.currency,
      netMinorUnits,
      taxRateBps: 0,
      cashRounding: false,
    });
    const rawGross = netMinorUnits + taxMinorUnits;
    const rounding = input.cashRounding === true && paymentMethod === "cash"
      ? roundCashMinorUnits(rawGross, ctx.currency)
      : { rounded: rawGross, adjustment: 0 };

    const internationalTaxSnapshot = {
      countryCode: ctx.countryCode,
      currency: ctx.currency,
      minorUnitExponent: currencySpec.minorUnitExponent,
      regime: ctx.spec.regime,
      taxRegistrationId: ctx.profile?.internationalTaxId || "",
      netMinorUnits,
      taxMinorUnits,
      roundingAdjustmentMinor: rounding.adjustment,
      grossMinorUnits: rounding.rounded,
      breakdown: [{ label: docCalc.breakdown[0]?.label || "Tax", amountMinorUnits: taxMinorUnits }],
    };

    const paidMinor = Math.min(
      rounding.rounded,
      Math.max(0, whole(input.paidMinorUnits ?? rounding.rounded, "paid amount minor units")),
    );
    const totalMajor = rounding.rounded / currencySpec.smallestUnitFactor;
    const paidMajor = paidMinor / currencySpec.smallestUnitFactor;
    const issuedAt = new Date();
    const financialYear = String(issuedAt.getUTCFullYear());
    const sourceDate = issuedAt.toISOString().slice(0, 10);
    const invoiceNumber = `INTL-${ctx.countryCode}-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
    const drawer = paidMinor > 0 ? await claimCashierDrawer(scope, ctx.currency, session, false) : null;

    const invoice = await createWithSession(
      Invoice,
      {
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        kind: "pharmacy",
        documentVersion: 6,
        generationKey,
        invoiceNumber,
        issuedAt,
        currency: ctx.currency,
        subtotal: netMinorUnits / currencySpec.smallestUnitFactor,
        tax: taxMinorUnits / currencySpec.smallestUnitFactor,
        totalAmount: totalMajor,
        amountPaid: paidMajor,
        balanceDue: (rounding.rounded - paidMinor) / currencySpec.smallestUnitFactor,
        status: paidMinor >= rounding.rounded ? "paid" : paidMinor > 0 ? "partially_paid" : "unpaid",
        paymentMethod: paidMinor > 0 ? paymentMethod : undefined,
        paymentDate: paidMinor > 0 ? issuedAt : undefined,
        payments: paidMinor > 0
          ? [
              {
                amount: paidMajor,
                operationKey: generationKey,
                actorId: scope.actorId,
                ...(drawer ? { shiftId: drawer._id } : {}),
                paymentMethod,
                referenceNumber: invoiceNumber,
                paidAt: issuedAt,
              },
            ]
          : [],
        items,
        internationalTaxSnapshot,
        customerSnapshot: {
          anonymous: true,
          name: typeof input.customerName === "string" && input.customerName.trim() ? input.customerName.trim() : "Walk-in Customer",
        },
        createdBy: scope.actorId,
      },
      session,
    );

    if (paidMinor > 0) {
      await createWithSession(
        PharmacyCashEvent,
        {
          organizationId: scope.organizationId,
          locationId: scope.locationId,
          invoiceId: invoice._id,
          kind: "international_receipt",
          domain: "pharmacy",
          direction: "in",
          amountPaise: paidMinor,
          unallocatedAmountPaise: 0,
          currency: ctx.currency,
          paymentMethod,
          instrumentStatus: "cleared",
          ...(drawer ? { shiftId: drawer._id, drawerCode: drawer.drawerCode, drawerOwnerId: drawer.cashierId } : {}),
          referenceNumber: invoiceNumber,
          normalizedReference: invoiceNumber.toUpperCase(),
          financialYear,
          sourceDate,
          reviewReference: `INTL-POS-${ctx.countryCode}`,
          evidenceMode: "staff_confirmed_manual",
          operationKey: `intl-rcpt:${generationKey}`,
          recordedAt: issuedAt,
          allocations: [{ invoiceId: invoice._id, amountPaise: paidMinor }],
          actorId: scope.actorId,
        },
        session,
      );
    }

    return {
      invoiceId: String(invoice._id),
      invoiceNumber,
      replayed: false,
      internationalTaxSnapshot,
    };
  });

  return reply.code(201).send({ success: true, data: out });
}

export async function refundInternationalInvoice(req: FastifyRequest, reply: FastifyReply) {
  const input = object(req.body, ["locationId", "invoiceId", "refundMinorUnits", "reason", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, input.locationId);
  const ctx = await loadValidatedInternationalContext(scope.organizationId, scope.locationId);
  const invoiceId = identifier(input.invoiceId);
  const refundMinor = whole(input.refundMinorUnits, "refund minor units");
  if (refundMinor < 1) throw new CommandError(400, "Refund amount must be positive");
  const spec = getCurrencySpec(ctx.currency);

  const out = await withTransaction(async session => {
    if (!session) throw new CommandError(503, "International refund requires transaction support");
    const inv = await Invoice.findOne({
      _id: invoiceId,
      organizationId: scope.organizationId,
      locationId: scope.locationId,
      documentVersion: 6,
      deletedAt: null,
      status: { $nin: ["cancelled", "refunded"] },
    }).session(session);
    if (!inv) throw new CommandError(404, "International invoice not found or cannot be refunded");
    const paidMinor = Math.round(Number(inv.amountPaid || 0) * spec.smallestUnitFactor);
    const alreadyRefunded = inv.refundedPaise || 0;
    if (alreadyRefunded + refundMinor > paidMinor) {
      throw new CommandError(409, "Refund exceeds paid amount collected on this invoice");
    }

    inv.refundedPaise = alreadyRefunded + refundMinor;
    inv.paymentRevision = (inv.paymentRevision || 0) + 1;
    if (inv.refundedPaise >= paidMinor) inv.status = "refunded";
    await inv.save({ session });

    const refundedAt = new Date();
    const drawer = await claimCashierDrawer(scope, ctx.currency, session, false);
    const refundRef = `REF-${inv.invoiceNumber}-${inv.paymentRevision}`;
    await createWithSession(
      PharmacyCashEvent,
      {
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        invoiceId: inv._id,
        kind: "international_refund",
        domain: "pharmacy",
        direction: "out",
        amountPaise: refundMinor,
        unallocatedAmountPaise: 0,
        currency: ctx.currency,
        paymentMethod: ["cash", "card", "bank"].includes(String(inv.paymentMethod || "")) ? String(inv.paymentMethod) : "cash",
        instrumentStatus: "cleared",
        ...(drawer ? { shiftId: drawer._id, drawerCode: drawer.drawerCode, drawerOwnerId: drawer.cashierId } : {}),
        referenceNumber: refundRef,
        normalizedReference: refundRef.toUpperCase(),
        financialYear: String(refundedAt.getUTCFullYear()),
        sourceDate: refundedAt.toISOString().slice(0, 10),
        reviewReference: String(input.reason || "Customer refund"),
        evidenceMode: "staff_confirmed_manual",
        operationKey: `intl-ref:${String(inv._id)}:${inv.paymentRevision}`,
        recordedAt: refundedAt,
        allocations: [{ invoiceId: inv._id, amountPaise: refundMinor }],
        actorId: scope.actorId,
      },
      session,
    );

    return { invoiceId: String(inv._id), refundedMinorUnits: inv.refundedPaise, currency: ctx.currency, status: inv.status };
  });

  return reply.send({ success: true, data: out });
}

export async function getInternationalTaxReport(req: FastifyRequest, reply: FastifyReply) {
  const query = object(req.query, ["locationId", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, query.locationId);
  const ctx = await loadValidatedInternationalContext(scope.organizationId, scope.locationId);

  const [invoices, medicines] = await Promise.all([
    Invoice.find({
      organizationId: scope.organizationId,
      locationId: scope.locationId,
      documentVersion: 6,
      status: { $ne: "cancelled" },
    })
      .select("invoiceNumber currency internationalTaxSnapshot status refundedPaise issuedAt")
      .sort({ issuedAt: -1 })
      .limit(200)
      .lean(),
    Medicine.find({
      locationId: String(scope.locationId) as any,
      deletedAt: null,
      stockQuantity: { $gt: 0 },
      scheduleType: { $nin: ["schedule_x", "narcotic"] },
    })
      .select("name price gstRate stockQuantity specialtyProfile")
      .sort({ name: 1 })
      .limit(50)
      .lean(),
  ]);

  let totalNetMinorUnits = 0;
  let totalTaxMinorUnits = 0;
  let totalGrossMinorUnits = 0;
  let totalRefundedMinorUnits = 0;
  let zeroRatedNetMinorUnits = 0;
  let standardRatedNetMinorUnits = 0;

  for (const inv of invoices as Array<any>) {
    const snap = inv.internationalTaxSnapshot;
    if (!snap) continue;
    totalNetMinorUnits += snap.netMinorUnits || 0;
    totalTaxMinorUnits += snap.taxMinorUnits || 0;
    totalGrossMinorUnits += snap.grossMinorUnits || 0;
    totalRefundedMinorUnits += inv.refundedPaise || 0;
    if ((snap.taxMinorUnits || 0) === 0) zeroRatedNetMinorUnits += snap.netMinorUnits || 0;
    else standardRatedNetMinorUnits += snap.netMinorUnits || 0;
  }

  const currencySpec = getCurrencySpec(ctx.currency);
  const sellableMedicines = (medicines as Array<any>)
    .filter(m => !["compounding", "radiopharmacy"].includes(m.specialtyProfile?.mode || "standard"))
    .slice(0, 30)
    .map(m => ({
      id: String(m._id),
      name: String(m.name),
      stockQuantity: Number(m.stockQuantity || 0),
      unitMinorUnits: Math.round(Number(m.price || 0) * currencySpec.smallestUnitFactor),
      taxRateBps: Math.round(Number(m.gstRate ?? ctx.spec.defaultTaxRateBps / 100) * 100),
    }));

  const recentInvoices = (invoices as Array<any>).slice(0, 15).map(inv => ({
    id: String(inv._id),
    invoiceNumber: String(inv.invoiceNumber),
    currency: String(inv.currency || ctx.currency),
    grossMinorUnits: Number(inv.internationalTaxSnapshot?.grossMinorUnits || 0),
    refundedMinorUnits: Number(inv.refundedPaise || 0),
    status: String(inv.status),
    issuedAt: inv.issuedAt ? new Date(inv.issuedAt).toISOString() : "",
  }));

  return reply.send({
    success: true,
    data: {
      countryCode: ctx.countryCode,
      currency: ctx.currency,
      minorUnitExponent: currencySpec.minorUnitExponent,
      regime: ctx.spec.regime,
      invoiceCount: invoices.length,
      totalNetMinorUnits,
      totalTaxMinorUnits,
      totalGrossMinorUnits,
      totalRefundedMinorUnits,
      zeroRatedNetMinorUnits,
      standardRatedNetMinorUnits,
      gates: ctx.spec.gates,
      sellableMedicines,
      recentInvoices,
    },
  });
}

export { COUNTRY_SETTINGS, type CountryCode };
