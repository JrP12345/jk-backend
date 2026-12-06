import mongoose from "mongoose";
import type { FastifyRequest } from "fastify";
import { PharmacyItcEntry } from "../models/PharmacyItcEntry.ts";
import { PharmacyPurchase } from "../models/PharmacyPurchase.ts";
import { PharmacyCashEvent } from "../models/PharmacyCashEvent.ts";
import { PharmacyPurchaseReturn } from "../models/PharmacyPurchaseReturn.ts";
import { PharmacyFinancialNote } from "../models/PharmacyFinancialNote.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { UTGST_STATE_CODES } from "../utilities/pharmacyTax.ts";
import { getLocationTimezone, locationDayRange } from "../utilities/locationTime.ts";
import { indiaFinancialYear } from "../utilities/invoiceNumber.ts";
import { assertAccountingDateOpen } from "./PharmacyAccountingPeriodService.ts";
import { object, identifier, text, calendarDate } from "../schemas/pharmacyPurchases.ts";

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
    reverseCharge?: boolean;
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
  if (totalTaxPaise <= 0 || (!params.supplierGstin && !params.reverseCharge)) return null;
  return createWithSession(
    PharmacyItcEntry,
    {
      organizationId: params.organizationId,
      locationId: params.locationId,
      entryKind: "eligible_purchase",
      direction: "credit",
      sourceType: "purchase",
      sourceId: params.purchaseId,
      ...(mongoose.isValidObjectId(params.purchaseId) ? { relatedPurchaseId: params.purchaseId } : {}),
      supplierId: params.supplierId,
      ...(params.supplierGstin ? { supplierGstin: params.supplierGstin.trim().toUpperCase() } : {}),
      invoiceNumber: params.invoiceNumber,
      invoiceDate: params.invoiceDate,
      reverseCharge: Boolean(params.reverseCharge),
      taxablePaise: Math.max(0, Math.round(params.taxablePaise)),
      cgstPaise: Math.max(0, Math.round(params.cgstPaise)),
      sgstPaise: Math.max(0, Math.round(params.sgstPaise)),
      utgstPaise,
      igstPaise: Math.max(0, Math.round(params.igstPaise)),
      totalTaxPaise,
      sectionRef: params.reverseCharge ? "Sec 16 / RCM" : "Sec 16",
      gstr2bStatus: params.reverseCharge ? "not_applicable" : "pending",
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
    reason: "damaged" | "expired" | "recall_disposal";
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

export async function recordSupplierNoteItcAdjustmentInTransaction(
  params: {
    organizationId: unknown;
    locationId: unknown;
    actorId: unknown;
    financialNoteId: unknown;
    noteKind: "credit_note" | "debit_note";
    supplierId: unknown;
    supplierGstin?: string;
    noteNumber: string;
    invoiceDate: string;
    relatedPurchaseId?: unknown;
    taxablePaise: number;
    cgstPaise: number;
    sgstPaise: number;
    utgstPaise?: number;
    igstPaise: number;
    reason?: string;
  },
  session: mongoose.ClientSession,
) {
  const utgstPaise = Math.max(0, Math.round(params.utgstPaise ?? 0));
  const totalTaxPaise = params.cgstPaise + params.sgstPaise + utgstPaise + params.igstPaise;
  if (totalTaxPaise <= 0) return null;
  const isCreditNote = params.noteKind === "credit_note";
  return createWithSession(
    PharmacyItcEntry,
    {
      organizationId: params.organizationId,
      locationId: params.locationId,
      entryKind: isCreditNote ? "supplier_note_reversal" : "supplier_note_credit",
      direction: isCreditNote ? "reversal" : "credit",
      sourceType: "financial_note",
      sourceId: String(params.financialNoteId),
      ...(params.relatedPurchaseId ? { relatedPurchaseId: params.relatedPurchaseId } : {}),
      supplierId: params.supplierId,
      ...(params.supplierGstin ? { supplierGstin: params.supplierGstin.trim().toUpperCase() } : {}),
      invoiceNumber: params.noteNumber,
      invoiceDate: params.invoiceDate,
      taxablePaise: Math.max(0, Math.round(params.taxablePaise)),
      cgstPaise: Math.max(0, Math.round(params.cgstPaise)),
      sgstPaise: Math.max(0, Math.round(params.sgstPaise)),
      utgstPaise,
      igstPaise: Math.max(0, Math.round(params.igstPaise)),
      totalTaxPaise,
      sectionRef: isCreditNote ? "Sec 17(5) / Supplier CN" : "Sec 34 / Supplier DN",
      ...(params.reason ? { reason: params.reason } : {}),
      gstr2bStatus: params.supplierGstin ? "pending" : "not_applicable",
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
  const query = object(req.query, ["locationId", "direction", "gstr2bStatus", "startDate", "endDate", "limit", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, query.locationId);
  const timezone = await getLocationTimezone(scope.locationId);
  const filter: Record<string, unknown> = {
    organizationId: new mongoose.Types.ObjectId(scope.organizationId),
    locationId: new mongoose.Types.ObjectId(scope.locationId),
  };
  if (query.direction === "credit" || query.direction === "reversal") {
    filter.direction = query.direction;
  }
  if (typeof query.gstr2bStatus === "string" && ["pending", "matched", "mismatch", "not_applicable"].includes(query.gstr2bStatus)) {
    filter.gstr2bStatus = query.gstr2bStatus;
  }
  if (query.startDate || query.endDate) {
    if (!query.startDate || !query.endDate) throw new CommandError(400, "Choose both startDate and endDate");
    const sDate = calendarDate(query.startDate);
    const eDate = calendarDate(query.endDate);
    if (sDate > eDate) throw new CommandError(400, "startDate must be on or before endDate");
    filter.createdAt = {
      $gte: locationDayRange(sDate, timezone).start,
      $lte: locationDayRange(eDate, timezone).end,
    };
  }
  const rawLimit = query.limit === undefined ? 500 : Number(query.limit);
  const limit = Number.isSafeInteger(rawLimit) && rawLimit >= 1 ? Math.min(rawLimit, 2000) : 500;

  const [rows, agg] = await Promise.all([
    PharmacyItcEntry.find(filter).sort({ createdAt: -1 }).limit(limit + 1).lean(),
    PharmacyItcEntry.aggregate([
      { $match: filter },
      {
        $group: {
          _id: null,
          totalMatchingCount: { $sum: 1 },
          eligiblePaise: { $sum: { $cond: [{ $eq: ["$direction", "credit"] }, "$totalTaxPaise", 0] } },
          reversedPaise: { $sum: { $cond: [{ $eq: ["$direction", "reversal"] }, "$totalTaxPaise", 0] } },
          rule37ReversedPaise: { $sum: { $cond: [{ $eq: ["$entryKind", "rule37_reversal"] }, "$totalTaxPaise", 0] } },
          rule37ReclaimedPaise: { $sum: { $cond: [{ $eq: ["$entryKind", "rule37_reclaim"] }, "$totalTaxPaise", 0] } },
          rcmCreditPaise: { $sum: { $cond: [{ $and: [{ $eq: ["$direction", "credit"] }, { $eq: ["$reverseCharge", true] }] }, "$totalTaxPaise", 0] } },
          igstCreditPaise: { $sum: { $cond: [{ $eq: ["$direction", "credit"] }, "$igstPaise", 0] } },
          igstRevPaise: { $sum: { $cond: [{ $eq: ["$direction", "reversal"] }, "$igstPaise", 0] } },
          cgstCreditPaise: { $sum: { $cond: [{ $eq: ["$direction", "credit"] }, "$cgstPaise", 0] } },
          cgstRevPaise: { $sum: { $cond: [{ $eq: ["$direction", "reversal"] }, "$cgstPaise", 0] } },
          sgstCreditPaise: { $sum: { $cond: [{ $eq: ["$direction", "credit"] }, "$sgstPaise", 0] } },
          sgstRevPaise: { $sum: { $cond: [{ $eq: ["$direction", "reversal"] }, "$sgstPaise", 0] } },
          utgstCreditPaise: { $sum: { $cond: [{ $eq: ["$direction", "credit"] }, "$utgstPaise", 0] } },
          utgstRevPaise: { $sum: { $cond: [{ $eq: ["$direction", "reversal"] }, "$utgstPaise", 0] } },
          matchedCount: { $sum: { $cond: [{ $and: [{ $eq: ["$direction", "credit"] }, { $eq: ["$gstr2bStatus", "matched"] }] }, 1, 0] } },
          mismatchCount: { $sum: { $cond: [{ $and: [{ $eq: ["$direction", "credit"] }, { $eq: ["$gstr2bStatus", "mismatch"] }] }, 1, 0] } },
          pendingCount: { $sum: { $cond: [{ $and: [{ $eq: ["$direction", "credit"] }, { $eq: ["$gstr2bStatus", "pending"] }] }, 1, 0] } },
        },
      },
    ]),
  ]);

  const pageRows = rows.slice(0, limit);
  const s = agg[0] || {};
  const eligiblePaise = s.eligiblePaise || 0;
  const reversedPaise = s.reversedPaise || 0;

  return {
    summary: {
      eligiblePaise,
      reversedPaise,
      netItcPaise: eligiblePaise - reversedPaise,
      rule37ReversedPaise: s.rule37ReversedPaise || 0,
      rule37ReclaimedPaise: s.rule37ReclaimedPaise || 0,
      rcmCreditPaise: s.rcmCreditPaise || 0,
      matchedCount: s.matchedCount || 0,
      mismatchCount: s.mismatchCount || 0,
      pendingCount: s.pendingCount || 0,
      byHead: {
        igstPaise: (s.igstCreditPaise || 0) - (s.igstRevPaise || 0),
        cgstPaise: (s.cgstCreditPaise || 0) - (s.cgstRevPaise || 0),
        sgstPaise: (s.sgstCreditPaise || 0) - (s.sgstRevPaise || 0),
        utgstPaise: (s.utgstCreditPaise || 0) - (s.utgstRevPaise || 0),
      },
    },
    totalMatchingCount: s.totalMatchingCount || pageRows.length,
    truncated: rows.length > limit,
    items: pageRows.map((row: any) => ({
      id: String(row._id),
      entryKind: row.entryKind,
      direction: row.direction,
      sourceType: row.sourceType,
      sourceId: row.sourceId,
      relatedPurchaseId: row.relatedPurchaseId ? String(row.relatedPurchaseId) : undefined,
      supplierGstin: row.supplierGstin,
      invoiceNumber: row.invoiceNumber,
      invoiceDate: row.invoiceDate,
      reverseCharge: Boolean(row.reverseCharge),
      taxablePaise: row.taxablePaise,
      cgstPaise: row.cgstPaise,
      sgstPaise: row.sgstPaise ?? 0,
      utgstPaise: row.utgstPaise ?? 0,
      igstPaise: row.igstPaise,
      totalTaxPaise: row.totalTaxPaise,
      sectionRef: row.sectionRef,
      reason: row.reason,
      gstr2bStatus: row.gstr2bStatus,
      gstr2bDiffPaise: row.gstr2bDiffPaise,
      gstr2bPeriod: row.gstr2bPeriod,
      gstr2bSection: row.gstr2bSection,
      gstr2bReason: row.gstr2bReason,
      headMismatch: Boolean(row.headMismatch),
      createdAt: row.createdAt.toISOString(),
    })),
  };
}

function parsePortalDateToFy(rawDate: unknown): string | undefined {
  if (typeof rawDate !== "string" || !rawDate.trim()) return undefined;
  const s = rawDate.trim();
  let iso: string | undefined;
  const dmy = /^(\d{2})[-/](\d{2})[-/](\d{4})$/.exec(s);
  if (dmy) iso = `${dmy[3]}-${dmy[2]}-${dmy[1]}T12:00:00Z`;
  else if (/^\d{4}-\d{2}-\d{2}/.test(s)) iso = `${s.slice(0, 10)}T12:00:00Z`;
  if (!iso) return undefined;
  const parsed = new Date(iso);
  if (!Number.isFinite(parsed.getTime())) return undefined;
  return indiaFinancialYear(parsed).label;
}

export async function matchGstr2bJson(req: FastifyRequest) {
  const input = object(req.body, [
    "locationId",
    "b2b",
    "b2ba",
    "cdn",
    "docdata",
    "data",
    "ret_period",
    "fp",
    "startDate",
    "endDate",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, input.locationId);
  const timezone = await getLocationTimezone(scope.locationId);
  const root: any = (input as any).data?.docdata ? (input as any).data : input;
  const docdata: any = root.docdata || root;
  const b2bList = Array.isArray(docdata.b2b) ? docdata.b2b : null;
  const b2baList = Array.isArray(docdata.b2ba) ? docdata.b2ba : [];
  const cdnList = Array.isArray(docdata.cdn) ? docdata.cdn : [];
  if (!b2bList && !b2baList.length && !cdnList.length) {
    throw new CommandError(400, "GSTR-2B payload must include a b2b, b2ba, or cdn section");
  }
  const retPeriod =
    typeof root.ret_period === "string"
      ? root.ret_period
      : typeof root.fp === "string"
        ? root.fp
        : typeof input.ret_period === "string"
          ? input.ret_period
          : undefined;

  const filter: Record<string, unknown> = {
    organizationId: scope.organizationId,
    locationId: scope.locationId,
    entryKind: { $in: ["eligible_purchase", "supplier_note_credit", "supplier_note_reversal", "supplier_return_reversal"] },
  };
  if (input.startDate && input.endDate) {
    const sDate = calendarDate(input.startDate);
    const eDate = calendarDate(input.endDate);
    filter.createdAt = {
      $gte: locationDayRange(sDate, timezone).start,
      $lte: locationDayRange(eDate, timezone).end,
    };
  }

  const ledgerRows = await PharmacyItcEntry.find(filter).sort({ createdAt: -1 }).lean();

  const b2bLookupByFy = new Map<string, (typeof ledgerRows)[number]>();
  const b2bLookupFallback = new Map<string, (typeof ledgerRows)[number]>();
  const cdnLookup = new Map<string, (typeof ledgerRows)[number]>();
  for (const row of ledgerRows) {
    if (!row.supplierGstin || !row.invoiceNumber) continue;
    const gstin = row.supplierGstin.trim().toUpperCase();
    const invNorm = normInv(row.invoiceNumber);
    if (row.entryKind === "eligible_purchase") {
      const fy = parsePortalDateToFy(row.invoiceDate);
      if (fy) b2bLookupByFy.set(`${gstin}:${invNorm}:${fy}`, row);
      if (!b2bLookupFallback.has(`${gstin}:${invNorm}`)) {
        b2bLookupFallback.set(`${gstin}:${invNorm}`, row);
      }
    } else {
      cdnLookup.set(`${gstin}:${invNorm}`, row);
    }
  }

  let matched = 0;
  let mismatched = 0;
  const notInBooks: Array<{ section: "b2b" | "b2ba" | "cdn"; supplierGstin: string; documentNumber: string; invoiceNumber: string; portalTaxPaise: number; itcAvl?: string; reason?: string }> = [];
  const matchedEntries: Array<{ id: string; section: string; supplierGstin: string; documentNumber: string; bookTaxPaise: number; portalTaxPaise: number }> = [];
  const mismatchedEntries: Array<{ id: string; section: string; supplierGstin: string; documentNumber: string; bookTaxPaise: number; portalTaxPaise: number; diffPaise: number; headMismatch: boolean; reason: string }> = [];
  const updates: Array<{ id: mongoose.Types.ObjectId; status: "matched" | "mismatch"; diffPaise: number; section: "b2b" | "b2ba" | "cdn"; reason?: string; headMismatch: boolean }> = [];

  const sumItems = (items: any[]) => {
    let igst = 0;
    let cgst = 0;
    let sgst = 0;
    for (const item of items) {
      const det = item?.itm_det || item || {};
      igst += Math.round(Number(det.iamt || item.igst || 0) * 100);
      cgst += Math.round(Number(det.camt || item.cgst || 0) * 100);
      sgst += Math.round(Number(det.samt || item.sgst || 0) * 100);
    }
    return { igst, cgst, sgst, total: igst + cgst + sgst };
  };

  const evaluateDoc = (
    section: "b2b" | "b2ba" | "cdn",
    ctin: string,
    docNum: string,
    docDate: unknown,
    items: any[],
    docMeta: Record<string, any>,
    lookupTarget: "b2b" | "cdn",
  ) => {
    const sums = sumItems(items);
    const fy = parsePortalDateToFy(docDate);
    const match =
      lookupTarget === "b2b"
        ? (fy ? b2bLookupByFy.get(`${ctin}:${normInv(docNum)}:${fy}`) : undefined) || b2bLookupFallback.get(`${ctin}:${normInv(docNum)}`)
        : cdnLookup.get(`${ctin}:${normInv(docNum)}`);
    if (!match) {
      notInBooks.push({
        section,
        supplierGstin: ctin,
        documentNumber: docNum,
        invoiceNumber: docNum,
        portalTaxPaise: sums.total,
        ...(docMeta.itcavl ? { itcAvl: String(docMeta.itcavl) } : {}),
        ...(docMeta.rsn ? { reason: String(docMeta.rsn) } : {}),
      });
      return;
    }

    const diffPaise = sums.total - match.totalTaxPaise;
    const bookStateTax = (match.sgstPaise || 0) + (match.utgstPaise || 0);
    const headMismatch =
      ((sums.igst > 0) !== (match.igstPaise > 0) ||
        (sums.cgst > 0) !== (match.cgstPaise > 0) ||
        (sums.sgst > 0) !== (bookStateTax > 0)) &&
      sums.total > 0;
    const ineligibleBy2b = String(docMeta.itcavl || "Y").toUpperCase() === "N";
    const status: "matched" | "mismatch" =
      !ineligibleBy2b && !headMismatch && Math.abs(diffPaise) <= 100 ? "matched" : "mismatch";

    const reasonParts: string[] = [];
    if (ineligibleBy2b) reasonParts.push(String(docMeta.rsn || "GSTR-2B marked ITC ineligible (itcavl=N)"));
    if (headMismatch) reasonParts.push("Tax head mismatch (IGST vs CGST/SGST)");
    if (Math.abs(diffPaise) > 100) reasonParts.push(`Tax difference ${diffPaise} paise`);
    const reasonText = reasonParts.join("; ");

    if (status === "matched") {
      matched += 1;
      matchedEntries.push({
        id: String(match._id),
        section,
        supplierGstin: ctin,
        documentNumber: docNum,
        bookTaxPaise: match.totalTaxPaise,
        portalTaxPaise: sums.total,
      });
    } else {
      mismatched += 1;
      mismatchedEntries.push({
        id: String(match._id),
        section,
        supplierGstin: ctin,
        documentNumber: docNum,
        bookTaxPaise: match.totalTaxPaise,
        portalTaxPaise: sums.total,
        diffPaise,
        headMismatch,
        reason: reasonText,
      });
    }
    updates.push({ id: match._id, status, diffPaise, section, headMismatch, ...(reasonText ? { reason: reasonText } : {}) });
  };

  for (const [section, list] of [["b2b", b2bList || []], ["b2ba", b2baList]] as const) {
    for (const supplier of list as Array<{ ctin?: string; inv?: Array<Record<string, any>> }>) {
      const ctin = typeof supplier?.ctin === "string" ? supplier.ctin.trim().toUpperCase() : "";
      const invoices = Array.isArray(supplier?.inv) ? supplier.inv : [];
      for (const inv of invoices) {
        const inum = typeof inv?.inum === "string" ? inv.inum.trim() : "";
        if (!ctin || !inum) continue;
        const items = Array.isArray(inv?.itms) ? inv.itms : inv?.txval !== undefined ? [inv] : [];
        evaluateDoc(section, ctin, inum, inv.dt || inv.idt, items, inv, "b2b");
      }
    }
  }

  for (const supplier of cdnList as Array<{ ctin?: string; nt?: Array<Record<string, any>> }>) {
    const ctin = typeof supplier?.ctin === "string" ? supplier.ctin.trim().toUpperCase() : "";
    const notes = Array.isArray(supplier?.nt) ? supplier.nt : [];
    for (const nt of notes) {
      const ntnum = String(nt?.ntnum || nt?.nt_num || "").trim();
      if (!ctin || !ntnum) continue;
      const items = Array.isArray(nt?.itms) ? nt.itms : nt?.txval !== undefined ? [nt] : [];
      evaluateDoc("cdn", ctin, ntnum, nt.dt || nt.ntdt, items, nt, "cdn");
    }
  }

  const now = new Date();
  if (updates.length > 0) {
    await withTransaction(async session => {
      if (!session) throw new CommandError(503, "GSTR-2B matching requires transaction support");
      for (const u of updates) {
        await PharmacyItcEntry.updateOne(
          { _id: u.id, organizationId: scope.organizationId, locationId: scope.locationId },
          {
            $set: {
              gstr2bStatus: u.status,
              gstr2bMatchedAt: now,
              gstr2bDiffPaise: u.diffPaise,
              gstr2bSection: u.section,
              headMismatch: u.headMismatch,
              ...(retPeriod ? { gstr2bPeriod: retPeriod } : {}),
              ...(u.reason ? { gstr2bReason: u.reason } : {}),
            },
            ...(u.reason ? {} : { $unset: { gstr2bReason: 1 } }),
          },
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
          details: { retPeriod, matched, mismatched, notInBooksCount: notInBooks.length },
        },
        session,
      );
    });
  }

  return { retPeriod, matched, mismatched, notInBooksCount: notInBooks.length, matchedEntries, mismatchedEntries, notInBooks };
}

export async function listRule37OverduePurchases(req: FastifyRequest) {
  const query = object(req.query, ["locationId", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, query.locationId);
  const owner = { organizationId: scope.organizationId, locationId: scope.locationId };
  const asOfMs = Date.now();
  const cutoffDate = new Date(asOfMs - 180 * 86_400_000);

  const posted = await PharmacyPurchase.find({
    ...owner,
    status: "posted",
    "posting.postedAt": { $lte: cutoffDate },
  })
    .select("_id supplierId supplierInvoiceNumber invoiceDate supplierSnapshot posting settlementRevision")
    .sort({ "posting.postedAt": 1 })
    .limit(500)
    .lean();

  if (!posted.length) return { cutoffDays: 180, items: [], totalAtRiskItcPaise: 0 };

  const purIds = posted.map((p: any) => p._id);
  const [events, returns, fnotes, itcEntries] = await Promise.all([
    PharmacyCashEvent.find({ ...owner, "allocations.purchaseId": { $in: purIds } })
      .select("kind allocations")
      .limit(5000)
      .lean(),
    PharmacyPurchaseReturn.find({ ...owner, purchaseId: { $in: purIds } })
      .select("purchaseId expectedCreditPaise")
      .limit(2000)
      .lean(),
    PharmacyFinancialNote.find({ ...owner, partyRole: "supplier", sourcePurchaseId: { $in: purIds } })
      .select("sourcePurchaseId totalPaise")
      .limit(2000)
      .lean(),
    PharmacyItcEntry.find({
      ...owner,
      $or: [
        { relatedPurchaseId: { $in: purIds } },
        { sourceId: { $in: purIds.map(String) } },
      ],
    })
      .select("relatedPurchaseId sourceId entryKind igstPaise cgstPaise sgstPaise utgstPaise totalTaxPaise")
      .limit(3000)
      .lean(),
  ]);

  const items: any[] = [];
  let totalAtRiskItcPaise = 0;

  for (const p of posted as any[]) {
    const pid = String(p._id);
    const invDate = p.invoiceDate ? new Date(`${p.invoiceDate}T00:00:00Z`) : new Date(p.posting?.postedAt);
    const ageDays = Math.floor((asOfMs - invDate.getTime()) / 86_400_000);
    if (ageDays < 180) continue;

    const payable = p.posting?.payablePaise || 0;
    if (payable <= 0) continue;

    let credit = 0;
    let paid = 0;
    let refunded = 0;
    for (const ev of events as any[]) {
      for (const alloc of (ev.allocations || []).filter((a: any) => String(a.purchaseId) === pid)) {
        if (ev.kind === "supplier_credit") credit += alloc.amountPaise || 0;
        else if (ev.kind === "supplier_payment") paid += alloc.amountPaise || 0;
        else if (ev.kind === "supplier_refund") refunded += alloc.amountPaise || 0;
      }
    }
    const duePaise = Math.max(0, payable - credit - paid + refunded);
    if (duePaise <= 0) continue;

    const relatedItc = (itcEntries as any[]).filter(e => String(e.relatedPurchaseId || e.sourceId) === pid);
    const origEntry = relatedItc.find(e => e.entryKind === "eligible_purchase");
    const totals = p.posting?.calculation?.totals || {};
    const origIgst = origEntry?.igstPaise ?? totals.igstPaise ?? 0;
    const origCgst = origEntry?.cgstPaise ?? totals.cgstPaise ?? 0;
    const origSgst = origEntry?.sgstPaise ?? totals.sgstPaise ?? 0;
    const origUtgst = origEntry?.utgstPaise ?? totals.utgstPaise ?? 0;
    const originalItcPaise = origIgst + origCgst + origSgst + origUtgst;
    if (originalItcPaise <= 0) continue;

    const ratio = duePaise / payable;
    const proIgst = Math.round(origIgst * ratio);
    const proCgst = Math.round(origCgst * ratio);
    const proSgst = Math.round(origSgst * ratio);
    const proUtgst = Math.round(origUtgst * ratio);
    const proratedDueItc = proIgst + proCgst + proSgst + proUtgst;

    let revPaise = 0;
    let recPaise = 0;
    for (const e of relatedItc) {
      if (e.entryKind === "rule37_reversal") revPaise += e.totalTaxPaise || 0;
      else if (e.entryKind === "rule37_reclaim") recPaise += e.totalTaxPaise || 0;
    }
    const netReversedPaise = Math.max(0, revPaise - recPaise);
    const remainingReversiblePaise = Math.max(0, proratedDueItc - netReversedPaise);
    totalAtRiskItcPaise += remainingReversiblePaise;

    items.push({
      purchaseId: pid,
      supplierId: String(p.supplierId),
      supplierName: p.supplierSnapshot?.name || "Supplier",
      supplierGstin: p.supplierSnapshot?.gstin,
      supplierInvoiceNumber: p.supplierInvoiceNumber,
      invoiceDate: p.invoiceDate,
      ageDays,
      payablePaise: payable,
      paidPaise: paid,
      duePaise,
      originalItcPaise,
      netReversedRule37Paise: netReversedPaise,
      remainingReversiblePaise,
      recommendedReversal: {
        taxablePaise: Math.round((totals.baseAmountPaise ?? 0) * ratio),
        igstPaise: proIgst,
        cgstPaise: proCgst,
        sgstPaise: proSgst,
        utgstPaise: proUtgst,
      },
      expectedCountNote: returns.filter((r: any) => String(r.purchaseId) === pid).length + fnotes.filter((n: any) => String(n.sourcePurchaseId) === pid).length,
    });
  }

  return { cutoffDays: 180, items, totalAtRiskItcPaise };
}

export async function recordItcAdjustment(req: FastifyRequest) {
  const input = object(req.body, [
    "locationId",
    "entryKind",
    "purchaseId",
    "taxablePaise",
    "cgstPaise",
    "sgstPaise",
    "utgstPaise",
    "igstPaise",
    "sectionRef",
    "reason",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, input.locationId);
  const kind = String(input.entryKind || "");
  if (!["rule37_reversal", "rule37_reclaim", "rule42_43_reversal"].includes(kind)) {
    throw new CommandError(400, "Adjustment entryKind must be rule37_reversal, rule37_reclaim, or rule42_43_reversal");
  }
  const taxablePaise = Math.max(0, Math.round(Number(input.taxablePaise || 0)));
  const cgstPaise = Math.max(0, Math.round(Number(input.cgstPaise || 0)));
  const sgstPaise = Math.max(0, Math.round(Number(input.sgstPaise || 0)));
  const utgstPaise = Math.max(0, Math.round(Number(input.utgstPaise || 0)));
  const igstPaise = Math.max(0, Math.round(Number(input.igstPaise || 0)));
  const totalTaxPaise = cgstPaise + sgstPaise + utgstPaise + igstPaise;
  if (totalTaxPaise <= 0) {
    throw new CommandError(400, "ITC adjustment tax amount must be greater than zero");
  }
  const reason = text(input.reason, "adjustment reason", 5, 240);
  const needsPurchase = kind === "rule37_reversal" || kind === "rule37_reclaim";
  const purchaseId = needsPurchase ? identifier(input.purchaseId) : input.purchaseId ? identifier(input.purchaseId) : undefined;

  const entry = await withTransaction(async session => {
    if (!session) throw new CommandError(503, "ITC ledger requires transaction support");
    const recordedAt = new Date();
    await assertAccountingDateOpen({
      organizationId: scope.organizationId,
      locationId: scope.locationId,
      date: recordedAt,
      session,
      actorId: scope.actorId,
      reference: `itc:${kind}`,
    });

    let purchase: any = null;
    if (purchaseId) {
      purchase = await PharmacyPurchase.findOne({
        _id: purchaseId,
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        status: "posted",
      }).session(session).lean();
      if (!purchase) throw new CommandError(404, "Target posted supplier purchase not found");
    }

    if (kind === "rule37_reclaim" && purchase) {
      const priorRule37 = await PharmacyItcEntry.find({
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        relatedPurchaseId: purchase._id,
        entryKind: { $in: ["rule37_reversal", "rule37_reclaim"] },
      }).session(session).lean();
      let rev = 0;
      let rec = 0;
      for (const r of priorRule37 as any[]) {
        if (r.entryKind === "rule37_reversal") rev += r.totalTaxPaise || 0;
        else rec += r.totalTaxPaise || 0;
      }
      if (rec + totalTaxPaise > rev) {
        throw new CommandError(409, `Rule 37 reclaim (${rec + totalTaxPaise} paise) cannot exceed prior Rule 37 reversals (${rev} paise) on this purchase`);
      }
    }

    const defaultSecRef =
      kind === "rule37_reversal" ? "Rule 37 (Table 4(B)(2))" : kind === "rule37_reclaim" ? "Rule 37 (Table 4(D)(1))" : "Rule 42/43 (Table 4(B)(1))";
    const sectionRef = typeof input.sectionRef === "string" && input.sectionRef.trim() ? input.sectionRef.trim().slice(0, 40) : defaultSecRef;

    const created = await createWithSession(
      PharmacyItcEntry,
      {
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        entryKind: kind,
        direction: kind === "rule37_reclaim" ? "credit" : "reversal",
        sourceType: kind === "rule42_43_reversal" ? "manual_rule42_43" : "rule37_monitor",
        ...(purchase ? { relatedPurchaseId: purchase._id, sourceId: String(purchase._id), supplierId: purchase.supplierId, supplierGstin: purchase.supplierSnapshot?.gstin, invoiceNumber: purchase.supplierInvoiceNumber, invoiceDate: purchase.invoiceDate } : {}),
        taxablePaise,
        cgstPaise,
        sgstPaise,
        utgstPaise,
        igstPaise,
        totalTaxPaise,
        sectionRef,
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
        action: `PHARMACY_ITC_${kind.toUpperCase()}`,
        category: "BILLING",
        targetModel: "PharmacyItcEntry",
        targetId: created._id,
        details: { entryKind: kind, totalTaxPaise, sectionRef, purchaseId, reason },
      },
      session,
    );
    return created;
  });

  return {
    id: String(entry._id),
    entryKind: entry.entryKind,
    direction: entry.direction,
    totalTaxPaise: entry.totalTaxPaise,
    sectionRef: entry.sectionRef,
  };
}

export function itcLocationIdentifier(value: unknown) {
  return identifier(value);
}
