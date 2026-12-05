import mongoose from "mongoose";
import type { FastifyRequest } from "fastify";
import { PharmacyItcEntry } from "../models/PharmacyItcEntry.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { UTGST_STATE_CODES } from "../utilities/pharmacyTax.ts";
import { object, identifier, text } from "../schemas/pharmacyPurchases.ts";

const normInv = (value?: string) => (value || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");

export async function recordPurchaseItcInTransaction(
  params: {
    organizationId: unknown;
    locationId: unknown;
    actorId: unknown;
    purchaseId: string;
    supplierId: unknown;
    supplierGstin?: string;
    invoiceNumber: string;
    invoiceDate: string;
    taxablePaise: number;
    cgstPaise: number;
    sgstPaise: number;
    utgstPaise?: number;
    igstPaise: number;
  },
  session: mongoose.ClientSession,
) {
  const utgstPaise = Math.max(0, Math.round(params.utgstPaise ?? 0));
  const totalTaxPaise = params.cgstPaise + params.sgstPaise + utgstPaise + params.igstPaise;
  if (totalTaxPaise <= 0 || !params.supplierGstin) return null;
  return createWithSession(
    PharmacyItcEntry,
    {
      organizationId: params.organizationId,
      locationId: params.locationId,
      entryKind: "eligible_purchase",
      direction: "credit",
      sourceType: "purchase",
      sourceId: params.purchaseId,
      supplierId: params.supplierId,
      supplierGstin: params.supplierGstin.trim().toUpperCase(),
      invoiceNumber: params.invoiceNumber,
      invoiceDate: params.invoiceDate,
      taxablePaise: Math.max(0, Math.round(params.taxablePaise)),
      cgstPaise: Math.max(0, Math.round(params.cgstPaise)),
      sgstPaise: Math.max(0, Math.round(params.sgstPaise)),
      utgstPaise,
      igstPaise: Math.max(0, Math.round(params.igstPaise)),
      totalTaxPaise,
      sectionRef: "Sec 16",
      gstr2bStatus: "pending",
      actorId: params.actorId,
    },
    session,
  );
}

export async function recordWriteOffItcReversalInTransaction(
  params: {
    organizationId: unknown;
    locationId: unknown;
    actorId: unknown;
    movementId: string;
    reason: "damaged" | "expired";
    costPaise: number;
    gstRatePercent: number;
    notes?: string;
  },
  session: mongoose.ClientSession,
) {
  const profile = await PharmacyTaxProfile.findOne({ organizationId: params.organizationId as mongoose.Types.ObjectId, locationId: params.locationId as mongoose.Types.ObjectId })
    .select("registration stateCode")
    .session(session)
    .lean();
  if (profile && profile.registration !== "regular") return null;
  const taxablePaise = Math.max(0, Math.round(params.costPaise));
  const totalTaxPaise = Math.round((taxablePaise * Math.max(0, params.gstRatePercent)) / 100);
  if (totalTaxPaise <= 0) return null;
  const isUt = Boolean(profile?.stateCode && UTGST_STATE_CODES.has(profile.stateCode));
  const cgstPaise = Math.floor(totalTaxPaise / 2);
  const secondHalf = totalTaxPaise - cgstPaise;
  return createWithSession(
    PharmacyItcEntry,
    {
      organizationId: params.organizationId,
      locationId: params.locationId,
      entryKind: "write_off_reversal",
      direction: "reversal",
      sourceType: "stock_adjustment",
      sourceId: params.movementId,
      taxablePaise,
      cgstPaise,
      sgstPaise: isUt ? 0 : secondHalf,
      utgstPaise: isUt ? secondHalf : 0,
      igstPaise: 0,
      totalTaxPaise,
      sectionRef: "Sec 17(5)(h)",
      reason: params.notes?.trim() || `Stock write-off (${params.reason})`,
      gstr2bStatus: "not_applicable",
      actorId: params.actorId,
    },
    session,
  );
}

export async function recordSupplierReturnItcReversalInTransaction(
  params: {
    organizationId: unknown;
    locationId: unknown;
    actorId: unknown;
    returnId: string;
    supplierId: unknown;
    supplierGstin?: string;
    invoiceNumber?: string;
    taxablePaise: number;
    cgstPaise: number;
    sgstPaise: number;
    utgstPaise?: number;
    igstPaise: number;
    reason: string;
  },
  session: mongoose.ClientSession,
) {
  const profile = await PharmacyTaxProfile.findOne({ organizationId: params.organizationId as mongoose.Types.ObjectId, locationId: params.locationId as mongoose.Types.ObjectId })
    .select("registration")
    .session(session)
    .lean();
  if (profile && profile.registration !== "regular") return null;
  const utgstPaise = Math.max(0, Math.round(params.utgstPaise ?? 0));
  const totalTaxPaise = params.cgstPaise + params.sgstPaise + utgstPaise + params.igstPaise;
  if (totalTaxPaise <= 0) return null;
  return createWithSession(
    PharmacyItcEntry,
    {
      organizationId: params.organizationId,
      locationId: params.locationId,
      entryKind: "supplier_return_reversal",
      direction: "reversal",
      sourceType: "purchase_return",
      sourceId: params.returnId,
      supplierId: params.supplierId,
      ...(params.supplierGstin ? { supplierGstin: params.supplierGstin.trim().toUpperCase() } : {}),
      ...(params.invoiceNumber ? { invoiceNumber: params.invoiceNumber } : {}),
      taxablePaise: Math.max(0, Math.round(params.taxablePaise)),
      cgstPaise: Math.max(0, Math.round(params.cgstPaise)),
      sgstPaise: Math.max(0, Math.round(params.sgstPaise)),
      utgstPaise,
      igstPaise: Math.max(0, Math.round(params.igstPaise)),
      totalTaxPaise,
      sectionRef: "Sec 17(5)(h) / CN",
      reason: params.reason,
      gstr2bStatus: "not_applicable",
      actorId: params.actorId,
    },
    session,
  );
}

export async function recordSampleItcReversal(req: FastifyRequest) {
  const input = object(req.body, [
    "locationId",
    "taxablePaise",
    "cgstPaise",
    "sgstPaise",
    "utgstPaise",
    "igstPaise",
    "reason",
    "invoiceNumber",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, input.locationId);
  const taxablePaise = Math.max(0, Math.round(Number(input.taxablePaise || 0)));
  const cgstPaise = Math.max(0, Math.round(Number(input.cgstPaise || 0)));
  const sgstPaise = Math.max(0, Math.round(Number(input.sgstPaise || 0)));
  const utgstPaise = Math.max(0, Math.round(Number(input.utgstPaise || 0)));
  const igstPaise = Math.max(0, Math.round(Number(input.igstPaise || 0)));
  const totalTaxPaise = cgstPaise + sgstPaise + utgstPaise + igstPaise;
  if (totalTaxPaise <= 0) throw new CommandError(400, "ITC reversal tax amount must be greater than zero");
  const reason = text(input.reason, "reversal reason", 3, 240);
  const invoiceNumber =
    typeof input.invoiceNumber === "string" && input.invoiceNumber.trim() ? input.invoiceNumber.trim() : undefined;

  const entry = await withTransaction(async session => {
    if (!session) throw new CommandError(503, "ITC ledger requires transaction support");
    const created = await createWithSession(
      PharmacyItcEntry,
      {
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        entryKind: "sample_reversal",
        direction: "reversal",
        sourceType: "manual_sample",
        ...(invoiceNumber ? { invoiceNumber } : {}),
        taxablePaise,
        cgstPaise,
        sgstPaise,
        utgstPaise,
        igstPaise,
        totalTaxPaise,
        sectionRef: "Sec 17(5)(h)",
        reason,
        gstr2bStatus: "not_applicable",
        actorId: scope.actorId,
      },
      session,
    );
    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_ITC_SAMPLE_REVERSAL",
        category: "BILLING",
        targetModel: "PharmacyItcEntry",
        targetId: created._id,
        details: { totalTaxPaise, sectionRef: "Sec 17(5)(h)", reason },
      },
      session,
    );
    return created;
  });

  return {
    id: String(entry._id),
    entryKind: entry.entryKind,
    totalTaxPaise: entry.totalTaxPaise,
    sectionRef: entry.sectionRef,
  };
}

export async function listItcEntries(req: FastifyRequest) {
  const query = object(req.query, ["locationId", "direction", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, query.locationId);
  const filter: Record<string, unknown> = {
    organizationId: scope.organizationId,
    locationId: scope.locationId,
  };
  if (query.direction === "credit" || query.direction === "reversal") {
    filter.direction = query.direction;
  }
  const rows = await PharmacyItcEntry.find(filter).sort({ createdAt: -1 }).limit(200).lean();
  let eligiblePaise = 0;
  let reversedPaise = 0;
  let matchedCount = 0;
  let mismatchCount = 0;
  let pendingCount = 0;
  for (const row of rows) {
    if (row.direction === "credit") {
      eligiblePaise += row.totalTaxPaise;
      if (row.gstr2bStatus === "matched") matchedCount += 1;
      else if (row.gstr2bStatus === "mismatch") mismatchCount += 1;
      else if (row.gstr2bStatus === "pending") pendingCount += 1;
    } else {
      reversedPaise += row.totalTaxPaise;
    }
  }
  return {
    summary: {
      eligiblePaise,
      reversedPaise,
      netItcPaise: eligiblePaise - reversedPaise,
      matchedCount,
      mismatchCount,
      pendingCount,
    },
    items: rows.map(row => ({
      id: String(row._id),
      entryKind: row.entryKind,
      direction: row.direction,
      sourceType: row.sourceType,
      sourceId: row.sourceId,
      supplierGstin: row.supplierGstin,
      invoiceNumber: row.invoiceNumber,
      invoiceDate: row.invoiceDate,
      taxablePaise: row.taxablePaise,
      cgstPaise: row.cgstPaise,
      sgstPaise: row.sgstPaise,
      utgstPaise: row.utgstPaise ?? 0,
      igstPaise: row.igstPaise,
      totalTaxPaise: row.totalTaxPaise,
      sectionRef: row.sectionRef,
      reason: row.reason,
      gstr2bStatus: row.gstr2bStatus,
      gstr2bDiffPaise: row.gstr2bDiffPaise,
      createdAt: row.createdAt.toISOString(),
    })),
  };
}

export async function matchGstr2bJson(req: FastifyRequest) {
  const input = object(req.body, ["locationId", "b2b", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, input.locationId);
  const b2b = Array.isArray(input.b2b) ? input.b2b : null;
  if (!b2b) throw new CommandError(400, "GSTR-2B payload must include a b2b supplier array");

  const ledgerRows = await PharmacyItcEntry.find({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
    entryKind: "eligible_purchase",
  }).lean();

  const lookup = new Map<string, (typeof ledgerRows)[number]>();
  for (const row of ledgerRows) {
    if (row.supplierGstin && row.invoiceNumber) {
      lookup.set(`${row.supplierGstin}:${normInv(row.invoiceNumber)}`, row);
    }
  }

  let matched = 0;
  let mismatched = 0;
  const notInBooks: Array<{ supplierGstin: string; invoiceNumber: string; portalTaxPaise: number }> = [];
  const updates: Array<{ id: mongoose.Types.ObjectId; status: "matched" | "mismatch"; diffPaise: number }> = [];

  for (const supplier of b2b as Array<{ ctin?: string; inv?: Array<Record<string, any>> }>) {
    const ctin = typeof supplier?.ctin === "string" ? supplier.ctin.trim().toUpperCase() : "";
    const invoices = Array.isArray(supplier?.inv) ? supplier.inv : [];
    for (const inv of invoices) {
      const inum = typeof inv?.inum === "string" ? inv.inum.trim() : "";
      if (!ctin || !inum) continue;
      const items = Array.isArray(inv?.itms) ? inv.itms : [];
      let portalTaxPaise = 0;
      for (const item of items) {
        const det = item?.itm_det || {};
        portalTaxPaise += Math.round(
          (Number(det.camt || 0) + Number(det.samt || 0) + Number(det.iamt || 0)) * 100,
        );
      }
      const match = lookup.get(`${ctin}:${normInv(inum)}`);
      if (!match) {
        notInBooks.push({ supplierGstin: ctin, invoiceNumber: inum, portalTaxPaise });
        continue;
      }
      const diffPaise = portalTaxPaise - match.totalTaxPaise;
      const status = Math.abs(diffPaise) <= 100 ? "matched" : "mismatch";
      if (status === "matched") matched += 1;
      else mismatched += 1;
      updates.push({ id: match._id, status, diffPaise });
    }
  }

  const now = new Date();
  if (updates.length > 0) {
    await withTransaction(async session => {
      if (!session) throw new CommandError(503, "GSTR-2B matching requires transaction support");
      for (const u of updates) {
        await PharmacyItcEntry.updateOne(
          { _id: u.id, organizationId: scope.organizationId, locationId: scope.locationId },
          { $set: { gstr2bStatus: u.status, gstr2bMatchedAt: now, gstr2bDiffPaise: u.diffPaise } },
          { session },
        );
      }
      await createWithSession(
        AuditLog,
        {
          organizationId: scope.organizationId,
          userId: scope.actorId,
          action: "PHARMACY_GSTR2B_MATCHED",
          category: "BILLING",
          targetModel: "Location",
          targetId: scope.locationId,
          details: { matched, mismatched, notInBooksCount: notInBooks.length },
        },
        session,
      );
    });
  }

  return { matched, mismatched, notInBooks };
}

export function itcLocationIdentifier(value: unknown) {
  return identifier(value);
}
