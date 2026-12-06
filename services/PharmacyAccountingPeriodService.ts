import crypto from "crypto";
import mongoose from "mongoose";
import { AuditLog } from "../models/AuditLog.ts";
import { CashierShift } from "../models/CashierShift.ts";
import { Invoice } from "../models/Invoice.ts";
import { InvoiceCollectionReceipt } from "../models/InvoiceCollectionReceipt.ts";
import { InvoiceCreditNote } from "../models/InvoiceCreditNote.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { PharmacyAccountingPeriod } from "../models/PharmacyAccountingPeriod.ts";
import { PharmacyCashEvent } from "../models/PharmacyCashEvent.ts";
import { PharmacyDeliveryChallan } from "../models/PharmacyDeliveryChallan.ts";
import { PharmacyFinancialNote } from "../models/PharmacyFinancialNote.ts";
import { PharmacyItcEntry } from "../models/PharmacyItcEntry.ts";
import { PharmacyOpeningBalance } from "../models/PharmacyOpeningBalance.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyPaymentIntent } from "../models/PharmacyPaymentIntent.ts";
import { PharmacyPurchase } from "../models/PharmacyPurchase.ts";
import { PharmacyPurchaseReturn } from "../models/PharmacyPurchaseReturn.ts";
import { PharmacyPurchaseReturnCompliance } from "../models/PharmacyPurchaseReturnCompliance.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { User } from "../models/User.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { invoiceBalancePaise } from "./InvoicePaymentService.ts";
import { supplierOpeningBalance, supplierPurchaseBalance } from "./PharmacySettlementService.ts";
import { loadPeriodGstSources } from "./PharmacyWholesaleReportService.ts";
import { buildGstr1Payload } from "../utilities/pharmacyGstr1.ts";
import {
  buildGstr3bPreparationPayload,
  type Gstr3bInwardPurchaseSource,
  type Gstr3bItcSourceItem,
  type TaxHeadsPaise,
} from "../utilities/pharmacyGstr3b.ts";
import { evaluateCompliancePolicy } from "../utilities/pharmacyCompliance.ts";
import { getLocationTimezone, locationDateKey, locationDayRange } from "../utilities/locationTime.ts";
import { indiaFinancialYear } from "../utilities/invoiceNumber.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";

export interface AccountingScope {
  organizationId: string;
  locationId: string;
  actorId: string;
}

const MONTH_PERIOD_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const FY_PERIOD_RE = /^(\d{4})-(\d{2})$/;
const CALENDAR_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function zeroHeads(): TaxHeadsPaise {
  return { igstPaise: 0, cgstPaise: 0, sgstPaise: 0, utgstPaise: 0, cessPaise: 0 };
}

function toHeadBreakdown(h: Partial<TaxHeadsPaise> | undefined) {
  const igstPaise = Math.max(0, Math.round(Number(h?.igstPaise || 0)));
  const cgstPaise = Math.max(0, Math.round(Number(h?.cgstPaise || 0)));
  const sgstPaise = Math.max(0, Math.round(Number(h?.sgstPaise || 0)));
  const utgstPaise = Math.max(0, Math.round(Number(h?.utgstPaise || 0)));
  return {
    igstPaise,
    cgstPaise,
    sgstPaise,
    utgstPaise,
    totalPaise: igstPaise + cgstPaise + sgstPaise + utgstPaise,
  };
}

function shaDigest(value: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 64);
}

export function parseMonthPeriod(periodKey: string) {
  const m = MONTH_PERIOD_RE.exec(String(periodKey || "").trim());
  if (!m) throw new CommandError(400, "Period key must use YYYY-MM format (e.g. 2025-10)");
  const year = Number(m[1]);
  const month = Number(m[2]);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const startDate = `${m[1]}-${m[2]}-01`;
  const endDate = `${m[1]}-${m[2]}-${String(lastDay).padStart(2, "0")}`;
  const midInstant = new Date(Date.UTC(year, month - 1, 15, 6, 0, 0));
  const fy = indiaFinancialYear(midInstant);
  return { periodKey: `${m[1]}-${m[2]}`, startDate, endDate, financialYear: fy.label };
}

export function parseFyPeriod(fyKey: string) {
  const m = FY_PERIOD_RE.exec(String(fyKey || "").trim());
  if (!m) throw new CommandError(400, "Financial year must use YYYY-YY format (e.g. 2025-26)");
  const startYear = Number(m[1]);
  const endSuffix = Number(m[2]);
  if ((startYear + 1) % 100 !== endSuffix) {
    throw new CommandError(400, `Invalid Indian financial year ${fyKey}`);
  }
  const endYear = startYear + 1;
  return {
    periodKey: `${startYear}-${String(endSuffix).padStart(2, "0")}`,
    financialYear: `${startYear}-${String(endSuffix).padStart(2, "0")}`,
    startYear,
    endYear,
    startDate: `${startYear}-04-01`,
    endDate: `${endYear}-03-31`,
    nextFinancialYear: `${endYear}-${String((endYear + 1) % 100).padStart(2, "0")}`,
  };
}

function previousMonthKey(monthKey: string): string {
  const m = MONTH_PERIOD_RE.exec(monthKey);
  if (!m) return monthKey;
  let y = Number(m[1]);
  let mo = Number(m[2]) - 1;
  if (mo < 1) {
    mo = 12;
    y -= 1;
  }
  return `${y}-${String(mo).padStart(2, "0")}`;
}

export async function assertAccountingDateOpen(params: {
  organizationId: string;
  locationId: string;
  date: Date;
  session?: mongoose.ClientSession | null;
  actorId?: string;
  reference?: string;
}) {
  if (!(params.date instanceof Date) || !Number.isFinite(params.date.getTime())) {
    throw new CommandError(400, "Invalid accounting date");
  }
  const timezone = await getLocationTimezone(params.locationId);
  const dayKey = locationDateKey(params.date, timezone);
  const monthKey = dayKey.slice(0, 7);
  const fyKey = indiaFinancialYear(params.date).label;

  const periods = await PharmacyAccountingPeriod.find({
    organizationId: params.organizationId,
    locationId: params.locationId,
    $or: [
      { periodType: "gst_month", periodKey: monthKey },
      { periodType: "financial_year", periodKey: fyKey },
    ],
  })
    .session(params.session ?? null)
    .exec();

  for (const period of periods) {
    if (period.status === "closed") {
      const label = period.periodType === "financial_year" ? "Financial Year" : "GST month";
      throw new CommandError(
        409,
        `Accounting period ${period.periodKey} (${label}) is closed. Request authorized reopening before posting backdated entries.`,
      );
    }
    if (period.status === "reopened") {
      if (period.reopenHistory?.length) {
        const last = period.reopenHistory[period.reopenHistory.length - 1];
        last.postCloseAdjustmentsCount = (last.postCloseAdjustmentsCount || 0) + 1;
      }
      period.revision = (period.revision || 0) + 1;
      await period.save({ session: params.session ?? undefined });
      if (params.actorId) {
        await createWithSession(
          AuditLog,
          {
            organizationId: params.organizationId,
            userId: params.actorId,
            action: "PHARMACY_POST_CLOSE_ADJUSTMENT",
            category: "BILLING",
            targetModel: "PharmacyAccountingPeriod",
            targetId: period._id,
            details: {
              periodKey: period.periodKey,
              periodType: period.periodType,
              transactionDate: dayKey,
              reference: params.reference,
            },
          },
          params.session ?? null,
        );
      }
    }
  }
}

async function resolveOpeningCreditLedger(params: {
  organizationId: string;
  locationId: string;
  periodKey?: string;
  startDate: string;
  financialYear: string;
  session: mongoose.ClientSession | null;
}): Promise<{ creditLedger: TaxHeadsPaise; sourceLabel: string }> {
  if (params.periodKey && MONTH_PERIOD_RE.test(params.periodKey)) {
    const prevKey = previousMonthKey(params.periodKey);
    const prevMonth = await PharmacyAccountingPeriod.findOne({
      organizationId: params.organizationId,
      locationId: params.locationId,
      periodType: "gst_month",
      periodKey: prevKey,
      status: { $in: ["closed", "reopened"] },
    })
      .select("periodKey closingSnapshot.closingCreditLedger")
      .session(params.session)
      .lean();
    if (prevMonth?.closingSnapshot?.closingCreditLedger) {
      const c = prevMonth.closingSnapshot.closingCreditLedger;
      return {
        creditLedger: {
          igstPaise: c.igstPaise || 0,
          cgstPaise: c.cgstPaise || 0,
          sgstPaise: c.sgstPaise || 0,
          utgstPaise: c.utgstPaise || 0,
          cessPaise: 0,
        },
        sourceLabel: `Closing credit ledger of ${prevKey}`,
      };
    }
  }

  const fyDoc = await PharmacyAccountingPeriod.findOne({
    organizationId: params.organizationId,
    locationId: params.locationId,
    periodType: "financial_year",
    periodKey: params.financialYear,
  })
    .select("periodKey fyOpeningLedger")
    .session(params.session)
    .lean();
  if (fyDoc?.fyOpeningLedger?.openingCreditLedger) {
    const o = fyDoc.fyOpeningLedger.openingCreditLedger;
    return {
      creditLedger: {
        igstPaise: o.igstPaise || 0,
        cgstPaise: o.cgstPaise || 0,
        sgstPaise: o.sgstPaise || 0,
        utgstPaise: o.utgstPaise || 0,
        cessPaise: 0,
      },
      sourceLabel: `Opening ledger carried forward from FY ${fyDoc.fyOpeningLedger.broughtForwardFromFy}`,
    };
  }

  return { creditLedger: zeroHeads(), sourceLabel: "Zero opening balance (no prior closed period)" };
}

function resolveBatchUnitValuePaise(batch: any, med: any): number {
  const qty = Number(batch.quantity || 0);
  if (qty <= 0) return 0;
  if (
    batch.costBasis &&
    Number.isSafeInteger(batch.costBasis.totalPaise) &&
    Number.isSafeInteger(batch.costBasis.receivedBaseUnits) &&
    batch.costBasis.receivedBaseUnits > 0
  ) {
    return Math.round((batch.costBasis.totalPaise * qty) / batch.costBasis.receivedBaseUnits);
  }
  const unitRupees = typeof batch.purchaseCost === "number" && batch.purchaseCost > 0
    ? batch.purchaseCost
    : typeof med?.costPrice === "number" && med.costPrice > 0
      ? med.costPrice
      : 0;
  return Math.round(unitRupees * 100 * qty);
}

async function resolveWindow(
  scope: { organizationId: string; locationId: string },
  query: { periodKey?: string; startDate?: string; endDate?: string },
) {
  const tz = await getLocationTimezone(scope.locationId);
  let periodKey: string | undefined;
  let startDate: string;
  let endDate: string;
  let financialYear: string;

  if (query.periodKey) {
    const parsed = parseMonthPeriod(query.periodKey);
    periodKey = parsed.periodKey;
    startDate = parsed.startDate;
    endDate = parsed.endDate;
    financialYear = parsed.financialYear;
  } else if (query.startDate && query.endDate) {
    if (!CALENDAR_DATE_RE.test(query.startDate) || !CALENDAR_DATE_RE.test(query.endDate) || query.startDate > query.endDate) {
      throw new CommandError(400, "Specify a valid YYYY-MM-DD startDate and endDate");
    }
    startDate = query.startDate;
    endDate = query.endDate;
    if (startDate.slice(0, 7) === endDate.slice(0, 7)) {
      const m = parseMonthPeriod(startDate.slice(0, 7));
      if (startDate === m.startDate && endDate === m.endDate) {
        periodKey = m.periodKey;
      }
    }
    financialYear = indiaFinancialYear(new Date(`${endDate}T12:00:00Z`)).label;
  } else {
    const today = locationDateKey(new Date(), tz);
    const parsed = parseMonthPeriod(today.slice(0, 7));
    periodKey = parsed.periodKey;
    startDate = parsed.startDate;
    endDate = parsed.endDate;
    financialYear = parsed.financialYear;
  }

  const start = locationDayRange(startDate, tz).start;
  const end = locationDayRange(endDate, tz).end;
  return { tz, periodKey, startDate, endDate, financialYear, start, end };
}

async function computePeriodDataset(
  scope: { organizationId: string; locationId: string },
  window: { tz: string; periodKey?: string; startDate: string; endDate: string; financialYear: string; start: Date; end: Date },
  session: mongoose.ClientSession | null,
) {
  const owner = { organizationId: scope.organizationId, locationId: scope.locationId };
  const gstSources = await loadPeriodGstSources({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
    start: window.start,
    end: window.end,
    session,
    requireTaxProfile: true,
  });
  const itcRows = await PharmacyItcEntry.find({
    ...owner,
    createdAt: { $gte: window.start, $lte: window.end },
  })
    .sort({ _id: 1 })
    .limit(25001)
    .maxTimeMS(10000)
    .session(session)
    .lean();
  const purchases = await PharmacyPurchase.find({
    ...owner,
    status: "posted",
    "posting.postedAt": { $gte: window.start, $lte: window.end },
  })
    .select("supplierId supplierInvoiceNumber invoiceDate supplierSnapshot reverseCharge tdsSection tdsPaise posting")
    .sort({ _id: 1 })
    .limit(25001)
    .maxTimeMS(10000)
    .session(session)
    .lean();
  const openingCredit = await resolveOpeningCreditLedger({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
    periodKey: window.periodKey,
    startDate: window.startDate,
    financialYear: window.financialYear,
    session,
  });
  const existingPeriod = window.periodKey
    ? await PharmacyAccountingPeriod.findOne({ ...owner, periodType: "gst_month", periodKey: window.periodKey })
        .session(session)
        .lean()
    : null;

  if (itcRows.length > 25000 || purchases.length > 25000) {
    throw new CommandError(409, "Accounting dataset exceeds period bound; narrow the date range");
  }

  const profile = gstSources.profile!;
  const mappedItc: Gstr3bItcSourceItem[] = (itcRows as any[]).map(row => ({
    id: String(row._id),
    entryKind: row.entryKind || "eligible_purchase",
    direction: row.direction || "credit",
    taxablePaise: row.taxablePaise || 0,
    igstPaise: row.igstPaise || 0,
    cgstPaise: row.cgstPaise || 0,
    sgstPaise: row.sgstPaise || 0,
    utgstPaise: row.utgstPaise || 0,
    totalTaxPaise: row.totalTaxPaise || 0,
    reverseCharge: Boolean(row.reverseCharge),
    gstr2bStatus: row.gstr2bStatus,
    sectionRef: row.sectionRef,
  }));

  const mappedPurchases: Gstr3bInwardPurchaseSource[] = (purchases as any[]).map(p => {
    const totals = p.posting?.calculation?.totals || {};
    const lines = p.posting?.calculation?.lines || [];
    let exemptNilNonGstPaise = 0;
    for (const line of lines) {
      if (["exempt", "nil_rated", "non_gst"].includes(line.taxTreatment)) {
        exemptNilNonGstPaise += line.baseAmountPaise ?? line.grossAmountPaise ?? 0;
      }
    }
    return {
      id: String(p._id),
      supplierGstin: p.supplierSnapshot?.gstin,
      supplierStateCode: p.supplierSnapshot?.stateCode,
      recipientStateCode: profile.stateCode,
      supplierRegistration: p.supplierSnapshot?.gstRegistration,
      reverseCharge: Boolean(p.reverseCharge),
      taxablePaise: totals.baseAmountPaise ?? totals.taxablePaise ?? 0,
      igstPaise: totals.igstPaise ?? 0,
      cgstPaise: totals.cgstPaise ?? 0,
      sgstPaise: totals.sgstPaise ?? 0,
      utgstPaise: totals.utgstPaise ?? 0,
      exemptNilNonGstPaise,
    };
  });

  const gstr1 = buildGstr1Payload({
    sellerGstin: profile.gstin,
    sellerStateCode: profile.stateCode,
    sellerRegistration: profile.registration,
    timezone: window.tz,
    startDate: window.startDate,
    endDate: window.endDate,
    invoices: gstSources.gstr1Invoices,
    creditNotes: gstSources.allNotesForGstr1,
    challans: gstSources.challans.map((c: any) => ({ challanNumber: c.challanNumber, series: c.series, status: c.status })),
  });

  const gstr3b =
    profile.registration === "regular"
      ? buildGstr3bPreparationPayload({
          gstin: profile.gstin || "",
          sellerStateCode: profile.stateCode,
          sellerRegistration: profile.registration,
          startDate: window.startDate,
          endDate: window.endDate,
          outwardInvoices: gstSources.gstr1Invoices,
          outwardCreditDebitNotes: gstSources.allNotesForGstr1,
          itcEntries: mappedItc,
          purchases: mappedPurchases,
          openingCreditLedger: openingCredit.creditLedger,
        })
      : null;

  return {
    profile,
    gstSources,
    itcRows: itcRows as any[],
    purchases: purchases as any[],
    openingCredit,
    existingPeriod: existingPeriod as any,
    gstr1,
    gstr3b,
  };
}

export async function getGstr3bPreparation(
  scope: { organizationId: string; locationId: string },
  query: { periodKey?: string; startDate?: string; endDate?: string },
) {
  const window = await resolveWindow(scope, query);
  return withTransaction(
    async session => {
      const data = await computePeriodDataset(scope, window, session);
      if (!data.gstr3b) {
        throw new CommandError(409, "GSTR-3B preparation is applicable to Regular GST registered branches only");
      }
      return {
        periodKey: window.periodKey,
        financialYear: window.financialYear,
        startDate: window.startDate,
        endDate: window.endDate,
        periodStatus: data.existingPeriod?.status || "open",
        statutoryFilingStatus: data.existingPeriod?.statutoryFilingStatus || "preparation_only",
        filingAckNo: data.existingPeriod?.filingAckNo,
        filedAt: data.existingPeriod?.filedAt,
        filingNotes: data.existingPeriod?.filingNotes,
        disclaimer:
          "Preparation & reconciliation worksheet only — this software does NOT directly submit GSTR-3B to GSTN. Verify auto-populated GSTR-1/1A/2B figures and file on the official GST portal.",
        openingCreditSource: data.openingCredit.sourceLabel,
        openingCreditLedger: data.openingCredit.creditLedger,
        gstr3b: data.gstr3b,
      };
    },
    { readConcern: { level: "snapshot" } },
  );
}

export async function exportGstr3bPreparationJson(
  scope: { organizationId: string; locationId: string },
  query: { periodKey?: string; startDate?: string; endDate?: string },
) {
  const prep = await getGstr3bPreparation(scope, query);
  const retPeriod = prep.gstr3b.fp || prep.endDate;
  return {
    filename: `GSTR3B_PREP_${prep.gstr3b.gstin || scope.locationId}_${retPeriod}.json`,
    data: {
      ...prep.gstr3b.officialWorksheetJson,
      preparationMeta: {
        disclaimer: prep.disclaimer,
        periodStatus: prep.periodStatus,
        statutoryFilingStatus: prep.statutoryFilingStatus,
        openingCreditSource: prep.openingCreditSource,
        exportedAt: new Date().toISOString(),
      },
    },
  };
}

export async function getGstAndFinanceReconciliation(
  scope: { organizationId: string; locationId: string },
  query: { periodKey?: string; startDate?: string; endDate?: string },
) {
  const window = await resolveWindow(scope, query);
  return withTransaction(
    async session => {
      const data = await computePeriodDataset(scope, window, session);
      const owner = { organizationId: scope.organizationId, locationId: scope.locationId };
      const dates = { $gte: window.start, $lte: window.end };

      const allPeriodChallans = await PharmacyDeliveryChallan.find({
        ...owner,
        status: { $in: ["open", "dispatched", "partial"] },
        movementReason: { $in: ["sale_on_approval", "quantity_unknown"] },
      })
        .select("challanNumber issuedAt customerSnapshot.name totalValuePaise")
        .limit(500)
        .session(session)
        .lean();
      const rule37Purchases = await PharmacyPurchase.find({
        ...owner,
        status: "posted",
        "posting.postedAt": { $lte: new Date(Date.now() - 180 * 86_400_000) },
      })
        .select("_id supplierId status currency supplierInvoiceNumber invoiceDate posting.postedAt posting.payablePaise posting.calculation.totals settlementRevision")
        .limit(500)
        .session(session)
        .lean();
      const periodDrawers = await CashierShift.find({
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        kind: "drawer",
        startedAt: { $lte: window.end },
        $or: [{ endedAt: { $gte: window.start } }, { status: "active" }],
      })
        .select("drawerCode status startedAt endedAt drawerTotals countedCashPaise cashVariancePaise varianceResolutionStatus")
        .limit(200)
        .session(session)
        .lean();
      const openPeriodDrawers = await CashierShift.countDocuments({
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        kind: "drawer",
        status: "active",
        startedAt: { $gte: window.start, $lte: window.end },
      }).session(session);
      const unresolvedVarianceDrawers = await CashierShift.find({
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        kind: "drawer",
        varianceResolutionStatus: "pending_supervisor",
      })
        .select("drawerCode cashVariancePaise")
        .limit(100)
        .session(session)
        .lean();
      const periodReceipts = await InvoiceCollectionReceipt.find({ ...owner, paidAt: dates })
        .select("collectedPaise entries")
        .limit(5000)
        .session(session)
        .lean();
      const periodCashEvents = await PharmacyCashEvent.find({ ...owner, domain: "pharmacy", recordedAt: dates })
        .select("kind direction paymentMethod amountPaise")
        .limit(5000)
        .session(session)
        .lean();
      const pendingGatewayIntents = await PharmacyPaymentIntent.countDocuments({
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        state: { $in: ["unknown", "captured", "review"] },
      }).session(session);

      // 1. Outward books vs GSTR-1 / 3B + Cancelled/Commercial counts
      const activeInvoices = data.gstSources.rawInvoices.filter(
        inv => inv.status !== "cancelled" && inv.eInvoice?.status !== "cancelled",
      );
      const cancelledCount = data.gstSources.rawInvoices.length - activeInvoices.length;
      const missingIrnNumbers: string[] = [];
      const pendingEwbNumbers: string[] = [];

      let bookOutwardTaxablePaise = 0;
      let bookOutwardTaxPaise = 0;
      for (const inv of data.gstSources.gstr1Invoices) {
        if (inv.status === "cancelled" || inv.eInvoiceStatus === "cancelled") continue;
        bookOutwardTaxablePaise += inv.baseAmountPaise;
        bookOutwardTaxPaise += inv.cgstPaise + inv.sgstPaise + inv.utgstPaise + inv.igstPaise;
      }
      let gstNotesNetTaxableDelta = 0;
      let gstNotesNetTaxDelta = 0;
      let commercialNotesTotalPaise = 0;
      let commercialNotesCount = 0;
      for (const n of data.gstSources.allNotesForGstr1) {
        if (n.eInvoiceStatus === "cancelled") continue;
        if (n.noteKind === "commercial_credit_note" || n.noteKind === "commercial_debit_note") {
          commercialNotesCount++;
          commercialNotesTotalPaise += n.payablePaise;
          continue;
        }
        const sign = n.noteKind === "gst_debit_note" ? 1 : -1;
        gstNotesNetTaxableDelta += sign * n.baseAmountPaise;
        gstNotesNetTaxDelta += sign * (n.cgstPaise + n.sgstPaise + n.utgstPaise + n.igstPaise);
      }

      for (const inv of activeInvoices) {
        const evalRes = evaluateCompliancePolicy({
          sellerProfile: data.profile,
          documentKind: "tax_invoice",
          invoiceType: inv.invoiceType,
          buyerGstRegistration: inv.customerGstin ? "registered" : "unregistered",
          buyerGstin: inv.customerGstin,
          isInterstate: Boolean(inv.isInterstate),
          physicalMovement: true,
          lines: [{ taxTreatment: "taxable", grossAmountPaise: inv.calculation?.totals?.payablePaise || 0 }],
          roundOffPaise: inv.calculation?.totals?.roundOffPaise || 0,
        });
        const irn = inv.eInvoice?.irn || inv.eInvoiceIrn;
        if (evalRes.eInvoiceApplicable && !irn) {
          missingIrnNumbers.push(inv.invoiceNumber);
        }
      }

      const prPendingEwb = await PharmacyPurchaseReturnCompliance.find({
        ...owner,
        createdAt: dates,
        "eWayBill.applicable": true,
        "eWayBill.status": { $in: ["pending", "failed"] },
      })
        .select("documentNumber")
        .limit(50)
        .session(session)
        .lean();
      for (const p of prPendingEwb as any[]) pendingEwbNumbers.push(p.documentNumber);

      // 2. Purchase vs GSTR-2B & Rule 37 overdue unpaid purchases (>180 days from invoiceDate)
      let purchaseTaxablePaise = 0;
      let purchaseTaxPaise = 0;
      for (const p of data.purchases) {
        const t = p.posting?.calculation?.totals;
        purchaseTaxablePaise += t?.baseAmountPaise ?? t?.taxablePaise ?? 0;
        purchaseTaxPaise += (t?.igstPaise ?? 0) + (t?.cgstPaise ?? 0) + (t?.sgstPaise ?? 0) + (t?.utgstPaise ?? 0);
      }

      let rule37AtRiskCount = 0;
      let rule37AtRiskPayablePaise = 0;
      if (rule37Purchases.length) {
        const purIds = rule37Purchases.map((p: any) => p._id);
        const events = await PharmacyCashEvent.find({
          ...owner,
          "allocations.purchaseId": { $in: purIds },
        })
          .select("kind allocations")
          .limit(5000)
          .session(session)
          .lean();
        const existingReversals = await PharmacyItcEntry.find({
          ...owner,
          $or: [
            { relatedPurchaseId: { $in: purIds } },
            { sourceId: { $in: purIds.map(String) } },
          ],
          entryKind: { $in: ["eligible_purchase", "rule37_reversal", "rule37_reclaim"] },
        })
          .select("relatedPurchaseId sourceId entryKind igstPaise cgstPaise sgstPaise utgstPaise totalTaxPaise")
          .limit(3000)
          .session(session)
          .lean();
        const itcByPur = new Map<string, any[]>();
        for (const r of existingReversals as any[]) {
          const pid = String(r.relatedPurchaseId || r.sourceId || "");
          if (!pid) continue;
          const list = itcByPur.get(pid) || [];
          list.push(r);
          itcByPur.set(pid, list);
        }

        const asOfCutoff = new Date(Date.now() - 180 * 86_400_000);
        for (const p of rule37Purchases as any[]) {
          const invDate = p.invoiceDate ? new Date(`${p.invoiceDate}T00:00:00Z`) : p.posting?.postedAt;
          if (!invDate || invDate > asOfCutoff) continue;
          const rel = (events as any[]).filter(e => e.allocations?.some((a: any) => String(a.purchaseId) === String(p._id)));
          const bal = await supplierPurchaseBalance(p, { organizationId: scope.organizationId, locationId: scope.locationId } as any, session, {
            events: rel,
            returns: [],
          });
          if (bal.duePaise <= 0 || bal.payablePaise <= 0) continue;

          const relatedItc = itcByPur.get(String(p._id)) || [];
          const origEntry = relatedItc.find(e => e.entryKind === "eligible_purchase");
          const totals = p.posting?.calculation?.totals || {};
          const origIgst = origEntry?.igstPaise ?? totals.igstPaise ?? 0;
          const origCgst = origEntry?.cgstPaise ?? totals.cgstPaise ?? 0;
          const origSgst = origEntry?.sgstPaise ?? totals.sgstPaise ?? 0;
          const origUtgst = origEntry?.utgstPaise ?? totals.utgstPaise ?? 0;
          if (origIgst + origCgst + origSgst + origUtgst <= 0) continue;

          const ratio = bal.duePaise / bal.payablePaise;
          const proratedDueItc =
            Math.round(origIgst * ratio) +
            Math.round(origCgst * ratio) +
            Math.round(origSgst * ratio) +
            Math.round(origUtgst * ratio);
          let revPaise = 0;
          let recPaise = 0;
          for (const e of relatedItc) {
            if (e.entryKind === "rule37_reversal") revPaise += e.totalTaxPaise || 0;
            else if (e.entryKind === "rule37_reclaim") recPaise += e.totalTaxPaise || 0;
          }
          const netReversedPaise = Math.max(0, revPaise - recPaise);
          if (proratedDueItc - netReversedPaise > 0) {
            rule37AtRiskCount++;
            rule37AtRiskPayablePaise += bal.duePaise;
          }
        }
      }

      // 3. Sec 31(7) Approval challans open > 180 days
      const sec31Cutoff = new Date(Date.now() - 180 * 86_400_000);
      const sec31OverdueChallans = (allPeriodChallans as any[]).filter(c => new Date(c.issuedAt) <= sec31Cutoff);

      // 4. Collections summary by tender method
      const tenderTotals: Record<string, number> = { cash: 0, upi: 0, card: 0, bank: 0, neft_rtgs: 0, cheque: 0, insurance: 0 };
      let counterCollectedPaise = 0;
      for (const rec of periodReceipts as any[]) {
        counterCollectedPaise += rec.collectedPaise || 0;
        for (const entry of rec.entries || []) {
          tenderTotals[entry.paymentMethod] = (tenderTotals[entry.paymentMethod] || 0) + (entry.amountPaise || 0);
        }
      }
      let settlementInflowPaise = 0;
      let settlementOutflowPaise = 0;
      for (const ev of periodCashEvents as any[]) {
        if (ev.direction === "in") settlementInflowPaise += ev.amountPaise || 0;
        else if (ev.direction === "out") settlementOutflowPaise += ev.amountPaise || 0;
      }

      const gstr3bSummary = data.gstr3b
        ? {
            outwardTaxablePaise:
              data.gstr3b.table3_1.a_outwardTaxable.taxablePaise +
              data.gstr3b.table3_1.b_outwardZeroRated.taxablePaise +
              data.gstr3b.table3_1.c_outwardNilExempt.taxablePaise,
            outwardTaxPaise:
              data.gstr3b.table3_1.a_outwardTaxable.igstPaise +
              data.gstr3b.table3_1.a_outwardTaxable.cgstPaise +
              data.gstr3b.table3_1.a_outwardTaxable.sgstPaise +
              data.gstr3b.table3_1.a_outwardTaxable.utgstPaise,
            rcmTaxPaise:
              data.gstr3b.table3_1.d_inwardRcm.igstPaise +
              data.gstr3b.table3_1.d_inwardRcm.cgstPaise +
              data.gstr3b.table3_1.d_inwardRcm.sgstPaise +
              data.gstr3b.table3_1.d_inwardRcm.utgstPaise,
            netItcPaise:
              data.gstr3b.table4.c_netItcAvailable.igstPaise +
              data.gstr3b.table4.c_netItcAvailable.cgstPaise +
              data.gstr3b.table4.c_netItcAvailable.sgstPaise +
              data.gstr3b.table4.c_netItcAvailable.utgstPaise,
            cashPayableTotalPaise:
              data.gstr3b.table6_1.cashPayableTotal.igstPaise +
              data.gstr3b.table6_1.cashPayableTotal.cgstPaise +
              data.gstr3b.table6_1.cashPayableTotal.sgstPaise +
              data.gstr3b.table6_1.cashPayableTotal.utgstPaise,
            matched2bTaxPaise: data.gstr3b.table4.gstr2bCoverage.matched2bTaxPaise,
            mismatched2bTaxPaise: data.gstr3b.table4.gstr2bCoverage.mismatched2bTaxPaise,
            pending2bTaxPaise: data.gstr3b.table4.gstr2bCoverage.pending2bTaxPaise,
          }
        : null;

      const readinessIssues: Array<{ severity: "blocker" | "warning"; code: string; title: string; detail: string; count?: number }> = [];
      if ((unresolvedVarianceDrawers as any[]).length > 0) {
        readinessIssues.push({
          severity: "blocker",
          code: "UNRESOLVED_CASH_VARIANCE",
          title: "Unresolved drawer cash variances",
          detail: `${unresolvedVarianceDrawers.length} closed till drawer(s) have cash variance awaiting supervisor resolution.`,
          count: unresolvedVarianceDrawers.length,
        });
      }
      if (openPeriodDrawers > 0) {
        readinessIssues.push({
          severity: "warning",
          code: "OPEN_TILL_DRAWERS",
          title: "Active cash drawers remain open",
          detail: `${openPeriodDrawers} cashier drawer(s) started inside this period are still active.`,
          count: openPeriodDrawers,
        });
      }
      if (missingIrnNumbers.length > 0) {
        readinessIssues.push({
          severity: "warning",
          code: "MISSING_IRN",
          title: "E-Invoice IRN pending on B2B documents",
          detail: `${missingIrnNumbers.length} eligible B2B tax invoice(s) do not have a generated IRN (${missingIrnNumbers.slice(0, 5).join(", ")}).`,
          count: missingIrnNumbers.length,
        });
      }
      if (pendingEwbNumbers.length > 0) {
        readinessIssues.push({
          severity: "warning",
          code: "PENDING_EWB",
          title: "Mandatory E-Way Bills pending",
          detail: `${pendingEwbNumbers.length} return movement(s) require EWB (${pendingEwbNumbers.slice(0, 5).join(", ")}).`,
          count: pendingEwbNumbers.length,
        });
      }
      if (gstr3bSummary && gstr3bSummary.mismatched2bTaxPaise > 0) {
        readinessIssues.push({
          severity: "warning",
          code: "GSTR2B_MISMATCH",
          title: "GSTR-2B tax or head mismatches present",
          detail: "Review ITC Register 2B mismatches (amount/head/supplier status) before GSTR-3B submission.",
        });
      }
      if (rule37AtRiskCount > 0) {
        readinessIssues.push({
          severity: "warning",
          code: "RULE37_OVERDUE",
          title: "Rule 37: Unpaid supplier bills past 180 days",
          detail: `${rule37AtRiskCount} supplier bill(s) remain unpaid past 180 days without ITC reversal.`,
          count: rule37AtRiskCount,
        });
      }
      if (sec31OverdueChallans.length > 0) {
        readinessIssues.push({
          severity: "warning",
          code: "SEC31_7_CHALLANS",
          title: "Sec 31(7): Sale-on-approval challans past 180 days",
          detail: `${sec31OverdueChallans.length} open approval/consignment challan(s) exceed 180 days and must be invoiced or returned.`,
          count: sec31OverdueChallans.length,
        });
      }
      if (pendingGatewayIntents > 0) {
        readinessIssues.push({
          severity: "warning",
          code: "UNRECONCILED_GATEWAY_PAYMENTS",
          title: "Gateway UPI/Card payment intents need review",
          detail: `${pendingGatewayIntents} online payment intent(s) are in unknown, captured, or review state.`,
          count: pendingGatewayIntents,
        });
      }

      return {
        periodKey: window.periodKey,
        financialYear: window.financialYear,
        startDate: window.startDate,
        endDate: window.endDate,
        periodStatus: data.existingPeriod?.status || "open",
        statutoryFilingStatus: data.existingPeriod?.statutoryFilingStatus || "preparation_only",
        outwardCrossCheck: {
          activeInvoicesCount: activeInvoices.length,
          cancelledInvoicesCount: cancelledCount,
          optionAReturnSuppliesCount: data.gstSources.optionAReturnInvoices.length,
          grossSalesTaxablePaise: bookOutwardTaxablePaise,
          grossSalesTaxPaise: bookOutwardTaxPaise,
          gstNotesNetTaxableDeltaPaise: gstNotesNetTaxableDelta,
          gstNotesNetTaxDeltaPaise: gstNotesNetTaxDelta,
          netBookOutwardTaxablePaise: bookOutwardTaxablePaise + gstNotesNetTaxableDelta,
          netBookOutwardTaxPaise: bookOutwardTaxPaise + gstNotesNetTaxDelta,
          gstr1Summary: data.gstr1.reconciliation,
          gstr3bSummary,
          commercialNotesCount,
          commercialNotesTotalPaise,
        },
        inwardCrossCheck: {
          postedPurchasesCount: data.purchases.length,
          purchaseTaxablePaise,
          purchaseTaxPaise,
          itcEntriesCount: data.itcRows.length,
          rule37AtRiskCount,
          rule37AtRiskPayablePaise,
        },
        collectionsAndTillCheck: {
          counterCollectedPaise,
          tenderTotals,
          settlementInflowPaise,
          settlementOutflowPaise,
          periodDrawersCount: periodDrawers.length,
          openPeriodDrawersCount: openPeriodDrawers,
          unresolvedVarianceDrawersCount: (unresolvedVarianceDrawers as any[]).length,
          pendingGatewayIntentsCount: pendingGatewayIntents,
        },
        complianceExceptions: {
          missingIrnNumbers,
          pendingEwbNumbers,
          sec31OverdueChallansCount: sec31OverdueChallans.length,
          sec31OverdueChallanNumbers: sec31OverdueChallans.map((c: any) => c.challanNumber).slice(0, 20),
        },
        readinessIssues,
      };
    },
    { readConcern: { level: "snapshot" } },
  );
}

export async function listAccountingPeriods(scope: { organizationId: string; locationId: string }) {
  const rows = await PharmacyAccountingPeriod.find({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
  })
    .sort({ startDate: -1, periodType: -1 })
    .limit(200)
    .lean();
  return rows.map((r: any) => ({
    ...r,
    id: String(r._id),
    _id: undefined,
  }));
}

async function computePointInTimeFinancialSnapshot(
  scope: { organizationId: string; locationId: string },
  asOfEnd: Date,
  session: mongoose.ClientSession | null,
) {
  const owner = { organizationId: scope.organizationId, locationId: scope.locationId };
  const openInvoices = await Invoice.find({
    ...owner,
    kind: "pharmacy",
    deletedAt: null,
    status: { $in: ["unpaid", "partially_paid"] },
    issuedAt: { $lte: asOfEnd },
  })
    .select("customerSnapshot currency totalAmount amountPaid balanceDue creditedPaise creditAdjustedInPaise creditAdjustedOutPaise refundedPaise payments")
    .limit(10000)
    .session(session)
    .lean();
  const customerCashEvents = await PharmacyCashEvent.find({
    ...owner,
    domain: "pharmacy",
    recordedAt: { $lte: asOfEnd },
    kind: { $in: ["customer_advance", "customer_receipt", "customer_advance_adjustment"] },
  })
    .select("partyId kind amountPaise unallocatedAmountPaise")
    .limit(10000)
    .session(session)
    .lean();
  const openCustomerCNs = await InvoiceCreditNote.find({ ...owner, issuedAt: { $lte: asOfEnd } })
    .select("invoiceId partyId payablePaise creditAdjustedPaise")
    .limit(10000)
    .session(session)
    .lean();
  const openCustomerFinancialNotes = await PharmacyFinancialNote.find({ ...owner, partyRole: "customer", noteKind: "credit_note", issuedAt: { $lte: asOfEnd } })
    .select("partyId totalPaise")
    .limit(5000)
    .session(session)
    .lean();
  const postedPurchases = await PharmacyPurchase.find({ ...owner, status: "posted", "posting.postedAt": { $lte: asOfEnd } })
    .select("supplierId supplierSnapshot supplierInvoiceNumber currency status posting.payablePaise settlementRevision")
    .limit(10000)
    .session(session)
    .lean();
  const supplierOpenings = await PharmacyOpeningBalance.find({ ...owner, kind: "supplier_due", recordedAt: { $lte: asOfEnd } })
    .select("partyId partySnapshot statementNumber sourceDate amountPaise kind settlementRevision")
    .limit(5000)
    .session(session)
    .lean();
  const allCashEvents = await PharmacyCashEvent.find({
    ...owner,
    domain: "pharmacy",
    recordedAt: { $lte: asOfEnd },
    kind: { $in: ["supplier_payment", "supplier_credit", "supplier_refund"] },
  })
    .select("partyId kind amountPaise allocations")
    .limit(10000)
    .session(session)
    .lean();
  const allReturns = await PharmacyPurchaseReturn.find({ ...owner, createdAt: { $lte: asOfEnd } })
    .select("purchaseId expectedCreditPaise")
    .limit(5000)
    .session(session)
    .lean();
  const allSupplierNotes = await PharmacyFinancialNote.find({ ...owner, partyRole: "supplier", noteKind: "credit_note", issuedAt: { $lte: asOfEnd } })
    .select("partyId totalPaise")
    .limit(5000)
    .session(session)
    .lean();
  const closedDrawers = await CashierShift.find({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
    kind: "drawer",
    status: "closed",
    endedAt: { $lte: asOfEnd },
  })
    .select("countedCashPaise drawerTotals.expectedCashPaise actualCashCounted")
    .limit(2000)
    .session(session)
    .lean();
  const activeBatches = await MedicineBatch.find({ ...owner, quantity: { $gt: 0 } })
    .select("medicineId quantity purchaseCost costBasis")
    .limit(25000)
    .session(session)
    .lean();

  const partyIds = new Set<string>();
  const custMap = new Map<string, { duePaise: number; advIn: number; advUsed: number; unabsorbedCreditPaise: number; partyName?: string; gstin?: string }>();
  const ensureCust = (pid: string, name?: string, gstin?: string) => {
    let entry = custMap.get(pid);
    if (!entry) {
      entry = { duePaise: 0, advIn: 0, advUsed: 0, unabsorbedCreditPaise: 0, partyName: name, gstin };
      custMap.set(pid, entry);
    }
    return entry;
  };

  for (const inv of openInvoices as any[]) {
    const pid = inv.customerSnapshot?.partyId ? String(inv.customerSnapshot.partyId) : "walk_in";
    if (pid !== "walk_in") partyIds.add(pid);
    const bal = invoiceBalancePaise(inv, true).balancePaise;
    if (bal > 0) {
      const entry = ensureCust(pid, inv.customerSnapshot?.name, inv.customerSnapshot?.gstin);
      entry.duePaise += bal;
    }
  }
  for (const ev of customerCashEvents as any[]) {
    if (!ev.partyId) continue;
    const pid = String(ev.partyId);
    partyIds.add(pid);
    const entry = ensureCust(pid);
    if (ev.kind === "customer_advance") entry.advIn += ev.amountPaise || 0;
    else if (ev.kind === "customer_receipt") entry.advIn += ev.unallocatedAmountPaise || 0;
    else if (ev.kind === "customer_advance_adjustment") entry.advUsed += ev.amountPaise || 0;
  }

  for (const cn of openCustomerCNs as any[]) {
    const pid = cn.partyId ? String(cn.partyId) : null;
    if (!pid) continue;
    partyIds.add(pid);
    const rem = Math.max(0, (cn.payablePaise || 0) - (cn.creditAdjustedPaise || 0));
    if (rem > 0) ensureCust(pid).unabsorbedCreditPaise += rem;
  }

  const supMap = new Map<string, { duePaise: number; pendingCreditPaise: number; partyName?: string; gstin?: string }>();
  const ensureSup = (pid: string, name?: string, gstin?: string) => {
    let entry = supMap.get(pid);
    if (!entry) {
      entry = { duePaise: 0, pendingCreditPaise: 0, partyName: name, gstin };
      supMap.set(pid, entry);
    }
    return entry;
  };

  for (const p of postedPurchases as any[]) {
    const pid = String(p.supplierId);
    partyIds.add(pid);
    const relEvents = (allCashEvents as any[]).filter(e => (e.allocations || []).some((a: any) => String(a.purchaseId) === String(p._id)));
    const relRets = (allReturns as any[]).filter(r => String(r.purchaseId) === String(p._id));
    const bal = await supplierPurchaseBalance(p, { organizationId: scope.organizationId, locationId: scope.locationId } as any, session, {
      events: relEvents,
      returns: relRets,
    });
    const entry = ensureSup(pid, p.supplierSnapshot?.name, p.supplierSnapshot?.gstin);
    entry.duePaise += bal.duePaise;
    entry.pendingCreditPaise += bal.pendingCreditPaise;
  }
  for (const ob of supplierOpenings as any[]) {
    const pid = String(ob.partyId);
    partyIds.add(pid);
    const relEvents = (allCashEvents as any[]).filter(e => (e.allocations || []).some((a: any) => String(a.openingBalanceId) === String(ob._id)));
    const bal = await supplierOpeningBalance(ob, { organizationId: scope.organizationId, locationId: scope.locationId } as any, session, relEvents);
    const entry = ensureSup(pid, ob.partySnapshot?.name);
    entry.duePaise += bal.duePaise;
    entry.pendingCreditPaise += bal.pendingCreditPaise;
  }
  for (const fn of allSupplierNotes as any[]) {
    partyIds.add(String(fn.partyId));
  }

  const realPartyIds = Array.from(partyIds).filter(id => mongoose.isValidObjectId(id));
  const partyDocs = realPartyIds.length
    ? await PharmacyParty.find({ _id: { $in: realPartyIds }, organizationId: scope.organizationId })
        .select("name gstin")
        .limit(10000)
        .session(session)
        .lean()
    : [];
  const partyDocMap = new Map((partyDocs as any[]).map(p => [String(p._id), p]));

  const medIds = Array.from(new Set((activeBatches as any[]).map(b => b.medicineId).filter(Boolean)));
  const meds = medIds.length
    ? await Medicine.find({ _id: { $in: medIds }, locationId: scope.locationId }).select("costPrice").limit(10000).session(session).lean()
    : [];
  const medMap = new Map((meds as any[]).map(m => [String(m._id), m]));

  let stockValuationPaise = 0;
  for (const b of activeBatches as any[]) {
    stockValuationPaise += resolveBatchUnitValuePaise(b, medMap.get(String(b.medicineId)));
  }

  let closingDrawerCashPaise = 0;
  for (const d of closedDrawers as any[]) {
    closingDrawerCashPaise += d.countedCashPaise ?? d.drawerTotals?.expectedCashPaise ?? Math.round((d.actualCashCounted || 0) * 100);
  }

  const customerBalances: Array<{ partyId: string; partyName: string; gstin?: string; duePaise: number; advancePaise: number; unabsorbedCreditPaise: number; pendingCreditPaise: number }> = [];
  let customerReceivablesPaise = 0;
  let customerAdvancesPaise = 0;
  let unabsorbedCreditsPaise = 0;
  for (const [pid, c] of custMap.entries()) {
    if (!mongoose.isValidObjectId(pid)) {
      customerReceivablesPaise += c.duePaise;
      continue;
    }
    const adv = Math.max(0, c.advIn - c.advUsed);
    customerReceivablesPaise += c.duePaise;
    customerAdvancesPaise += adv;
    unabsorbedCreditsPaise += c.unabsorbedCreditPaise;
    if (c.duePaise > 0 || adv > 0 || c.unabsorbedCreditPaise > 0) {
      const pdoc = partyDocMap.get(pid);
      customerBalances.push({
        partyId: pid,
        partyName: pdoc?.name || c.partyName || "Customer",
        ...(pdoc?.gstin || c.gstin ? { gstin: pdoc?.gstin || c.gstin } : {}),
        duePaise: c.duePaise,
        advancePaise: adv,
        unabsorbedCreditPaise: c.unabsorbedCreditPaise,
        pendingCreditPaise: 0,
      });
    }
  }

  const supplierBalances: Array<{ partyId: string; partyName: string; gstin?: string; duePaise: number; advancePaise: number; unabsorbedCreditPaise: number; pendingCreditPaise: number }> = [];
  let supplierPayablesPaise = 0;
  let supplierPendingCreditsPaise = 0;
  for (const [pid, s] of supMap.entries()) {
    supplierPayablesPaise += s.duePaise;
    supplierPendingCreditsPaise += s.pendingCreditPaise;
    if (s.duePaise > 0 || s.pendingCreditPaise > 0) {
      const pdoc = partyDocMap.get(pid);
      supplierBalances.push({
        partyId: pid,
        partyName: pdoc?.name || s.partyName || "Supplier",
        ...(pdoc?.gstin || s.gstin ? { gstin: pdoc?.gstin || s.gstin } : {}),
        duePaise: s.duePaise,
        advancePaise: 0,
        unabsorbedCreditPaise: 0,
        pendingCreditPaise: s.pendingCreditPaise,
      });
    }
  }

  return {
    customerReceivablesPaise,
    customerAdvancesPaise,
    unabsorbedCreditsPaise,
    supplierPayablesPaise,
    supplierPendingCreditsPaise,
    closingDrawerCashPaise,
    stockValuationPaise,
    customerBalances,
    supplierBalances,
    openCustomerFinancialNotesCount: (openCustomerFinancialNotes as any[]).length,
  };
}

export async function closeAccountingPeriod(
  scope: AccountingScope,
  input: { periodKey: string; notes?: string },
) {
  const parsed = parseMonthPeriod(input.periodKey);
  const window = await resolveWindow(scope, { periodKey: parsed.periodKey });

  return withTransaction(
    async session => {
      const existing = await PharmacyAccountingPeriod.findOne({
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        periodType: "gst_month",
        periodKey: parsed.periodKey,
      }).session(session);
      if (existing?.status === "closed") {
        throw new CommandError(409, `GST month ${parsed.periodKey} is already closed`);
      }

      const unresolvedCount = await CashierShift.countDocuments({
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        kind: "drawer",
        varianceResolutionStatus: "pending_supervisor",
      }).session(session);
      const openDrawerCount = await CashierShift.countDocuments({
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        kind: "drawer",
        status: "active",
        startedAt: { $gte: window.start, $lte: window.end },
      }).session(session);
      const actorDoc = await User.findById(scope.actorId).select("name").session(session).lean();
      const data = await computePeriodDataset(scope, window, session);
      const finSnapshot = await computePointInTimeFinancialSnapshot(scope, window.end, session);

      if (unresolvedCount > 0) {
        throw new CommandError(
          409,
          `${unresolvedCount} closed cash drawer(s) have unresolved supervisor variances; resolve till variances before closing ${parsed.periodKey}`,
        );
      }
      if (openDrawerCount > 0) {
        throw new CommandError(
          409,
          `${openDrawerCount} active cash drawer(s) from ${parsed.periodKey} must be closed before closing the GST period`,
        );
      }

      const t31 = data.gstr3b?.table3_1;
      const t4 = data.gstr3b?.table4;
      const t61 = data.gstr3b?.table6_1;
      const actorName = String((actorDoc as any)?.name || "Staff");
      const closedAt = new Date();

      const closingSnapshot = {
        outwardTaxablePaise: t31 ? t31.a_outwardTaxable.taxablePaise : 0,
        outwardTaxPaise: t31
          ? t31.a_outwardTaxable.igstPaise + t31.a_outwardTaxable.cgstPaise + t31.a_outwardTaxable.sgstPaise + t31.a_outwardTaxable.utgstPaise
          : 0,
        outwardZeroRatedPaise: t31 ? t31.b_outwardZeroRated.taxablePaise : 0,
        outwardNilExemptPaise: t31 ? t31.c_outwardNilExempt.taxablePaise : 0,
        rcmTaxPaise: t31
          ? t31.d_inwardRcm.igstPaise + t31.d_inwardRcm.cgstPaise + t31.d_inwardRcm.sgstPaise + t31.d_inwardRcm.utgstPaise
          : 0,
        itcEligiblePaise: t4
          ? t4.a_itcAvailable.total.igstPaise +
            t4.a_itcAvailable.total.cgstPaise +
            t4.a_itcAvailable.total.sgstPaise +
            t4.a_itcAvailable.total.utgstPaise
          : 0,
        itcReversedPermanentPaise: t4
          ? t4.b_itcReversed.b1_permanentSec17_5_Rule42_43.igstPaise +
            t4.b_itcReversed.b1_permanentSec17_5_Rule42_43.cgstPaise +
            t4.b_itcReversed.b1_permanentSec17_5_Rule42_43.sgstPaise +
            t4.b_itcReversed.b1_permanentSec17_5_Rule42_43.utgstPaise
          : 0,
        itcReversedTemporaryPaise: t4
          ? t4.b_itcReversed.b2_temporaryRule37_Mismatch.igstPaise +
            t4.b_itcReversed.b2_temporaryRule37_Mismatch.cgstPaise +
            t4.b_itcReversed.b2_temporaryRule37_Mismatch.sgstPaise +
            t4.b_itcReversed.b2_temporaryRule37_Mismatch.utgstPaise
          : 0,
        itcReclaimedPaise: t4
          ? t4.d_otherDetails.d1_reclaimedRule37.igstPaise +
            t4.d_otherDetails.d1_reclaimedRule37.cgstPaise +
            t4.d_otherDetails.d1_reclaimedRule37.sgstPaise +
            t4.d_otherDetails.d1_reclaimedRule37.utgstPaise
          : 0,
        netItcPaise: t4
          ? t4.c_netItcAvailable.igstPaise +
            t4.c_netItcAvailable.cgstPaise +
            t4.c_netItcAvailable.sgstPaise +
            t4.c_netItcAvailable.utgstPaise
          : 0,
        taxOffsetItc: toHeadBreakdown(
          t61
            ? {
                igstPaise: t61.itcUtilized.igstPaidByIgst + t61.itcUtilized.cgstPaidByIgst + t61.itcUtilized.sgstUtgstPaidByIgst,
                cgstPaise: t61.itcUtilized.cgstPaidByCgst + t61.itcUtilized.igstPaidByCgst,
                sgstPaise: t61.itcUtilized.sgstUtgstPaidBySgstUtgst + t61.itcUtilized.igstPaidBySgstUtgst,
                utgstPaise: 0,
              }
            : undefined,
        ),
        netCashTaxPayable: toHeadBreakdown(t61?.cashPayableTotal),
        closingCreditLedger: toHeadBreakdown(t61?.closingCreditLedger),
        customerReceivablesPaise: finSnapshot.customerReceivablesPaise,
        customerAdvancesPaise: finSnapshot.customerAdvancesPaise,
        unabsorbedCreditsPaise: finSnapshot.unabsorbedCreditsPaise,
        supplierPayablesPaise: finSnapshot.supplierPayablesPaise,
        supplierPendingCreditsPaise: finSnapshot.supplierPendingCreditsPaise,
        closingDrawerCashPaise: finSnapshot.closingDrawerCashPaise,
        stockValuationPaise: finSnapshot.stockValuationPaise,
        postCloseAdjustmentsCount: existing?.reopenHistory?.reduce((s: number, e: any) => s + (e.postCloseAdjustmentsCount || 0), 0) || 0,
      };

      const digests = {
        gstr1PreparedDigest: shaDigest(data.gstr1.reconciliation),
        gstr3bPreparedDigest: shaDigest(data.gstr3b?.table6_1 || { nonRegular: true }),
        reconciliationDigest: shaDigest(closingSnapshot),
      };

      let saved: any;
      if (existing) {
        existing.status = "closed";
        existing.revision = (existing.revision || 0) + 1;
        existing.closedAt = closedAt;
        existing.closedBy = new mongoose.Types.ObjectId(scope.actorId);
        existing.closedByName = actorName;
        existing.closingSnapshot = closingSnapshot as any;
        existing.digests = digests as any;
        if (existing.reopenHistory?.length) {
          const last = existing.reopenHistory[existing.reopenHistory.length - 1];
          if (!last.relockedAt) last.relockedAt = closedAt;
        }
        await existing.save({ session });
        saved = existing.toObject();
      } else {
        const [created] = await PharmacyAccountingPeriod.create(
          [
            {
              organizationId: scope.organizationId,
              locationId: scope.locationId,
              periodType: "gst_month",
              periodKey: parsed.periodKey,
              financialYear: parsed.financialYear,
              startDate: parsed.startDate,
              endDate: parsed.endDate,
              status: "closed",
              revision: 1,
              statutoryFilingStatus: "preparation_only",
              closedAt,
              closedBy: scope.actorId,
              closedByName: actorName,
              closingSnapshot,
              digests,
            },
          ],
          { session },
        );
        saved = created.toObject();
      }

      await createWithSession(
        AuditLog,
        {
          organizationId: scope.organizationId,
          userId: scope.actorId,
          action: "PHARMACY_ACCOUNTING_PERIOD_CLOSED",
          category: "BILLING",
          targetModel: "PharmacyAccountingPeriod",
          targetId: saved._id,
          details: {
            periodKey: parsed.periodKey,
            periodType: "gst_month",
            notes: input.notes,
            digests,
          },
        },
        session,
      );

      return { ...saved, id: String(saved._id), _id: undefined };
    },
    { writeConcern: { w: "majority" } },
  );
}

export async function reopenAccountingPeriod(
  scope: AccountingScope,
  input: {
    periodKey: string;
    periodType?: "gst_month" | "financial_year";
    authorizedBy: string;
    authorizationReference: string;
    reason: string;
  },
) {
  const periodType = input.periodType || "gst_month";
  const authorizedBy = String(input.authorizedBy || "").trim();
  const authorizationReference = String(input.authorizationReference || "").trim();
  const reason = String(input.reason || "").trim();
  if (authorizedBy.length < 2 || authorizationReference.length < 3 || reason.length < 8) {
    throw new CommandError(400, "Authorized approver name, authorization reference, and detailed reason (>=8 chars) are required to reopen a closed period");
  }

  return withTransaction(
    async session => {
      const period = await PharmacyAccountingPeriod.findOne({
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        periodType,
        periodKey: input.periodKey.trim(),
      }).session(session);
      if (!period) throw new CommandError(404, `Accounting period ${input.periodKey} not found`);
      if (period.status !== "closed") {
        throw new CommandError(409, `Accounting period ${input.periodKey} is currently ${period.status} (must be closed to reopen)`);
      }

      const actorDoc = await User.findById(scope.actorId).select("name").session(session).lean();
      const actorName = String((actorDoc as any)?.name || "Staff");
      period.status = "reopened";
      period.revision = (period.revision || 0) + 1;
      period.reopenHistory.push({
        reopenedAt: new Date(),
        reopenedBy: new mongoose.Types.ObjectId(scope.actorId),
        reopenedByName: actorName,
        authorizedBy,
        authorizationReference,
        reason,
        postCloseAdjustmentsCount: 0,
      });
      await period.save({ session });

      await createWithSession(
        AuditLog,
        {
          organizationId: scope.organizationId,
          userId: scope.actorId,
          action: "PHARMACY_ACCOUNTING_PERIOD_REOPENED",
          category: "BILLING",
          targetModel: "PharmacyAccountingPeriod",
          targetId: period._id,
          details: {
            periodKey: period.periodKey,
            periodType,
            authorizedBy,
            authorizationReference,
            reason,
          },
        },
        session,
      );

      const obj = period.toObject();
      return { ...obj, id: String(obj._id), _id: undefined };
    },
    { writeConcern: { w: "majority" } },
  );
}

export async function recordStatutoryFilingAcknowledgement(
  scope: AccountingScope,
  input: { periodKey: string; acknowledgementNumber: string; filedAt?: string; notes?: string },
) {
  const parsed = parseMonthPeriod(input.periodKey);
  const ack = String(input.acknowledgementNumber || "").trim();
  if (ack.length < 4 || ack.length > 80) {
    throw new CommandError(400, "Enter a valid GSTN portal ARN / acknowledgement reference");
  }

  return withTransaction(
    async session => {
      const filedAt = input.filedAt || new Date().toISOString();
      let doc = await PharmacyAccountingPeriod.findOne({
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        periodType: "gst_month",
        periodKey: parsed.periodKey,
      }).session(session);
      if (!doc) {
        const [created] = await PharmacyAccountingPeriod.create(
          [
            {
              organizationId: scope.organizationId,
              locationId: scope.locationId,
              periodType: "gst_month",
              periodKey: parsed.periodKey,
              financialYear: parsed.financialYear,
              startDate: parsed.startDate,
              endDate: parsed.endDate,
              status: "open",
              revision: 1,
              statutoryFilingStatus: "acknowledgement_recorded",
              filingAckNo: ack,
              filedAt,
              filedBy: scope.actorId,
              filingNotes: input.notes?.trim() || undefined,
            },
          ],
          { session },
        );
        doc = created;
      } else {
        doc.statutoryFilingStatus = "acknowledgement_recorded";
        doc.filingAckNo = ack;
        doc.filedAt = filedAt;
        doc.filedBy = new mongoose.Types.ObjectId(scope.actorId);
        if (input.notes) doc.filingNotes = input.notes.trim();
        doc.revision = (doc.revision || 0) + 1;
        await doc.save({ session });
      }

      await createWithSession(
        AuditLog,
        {
          organizationId: scope.organizationId,
          userId: scope.actorId,
          action: "PHARMACY_STATUTORY_ARN_RECORDED",
          category: "BILLING",
          targetModel: "PharmacyAccountingPeriod",
          targetId: doc._id,
          details: { periodKey: parsed.periodKey, acknowledgementNumber: ack, filedAt },
        },
        session,
      );
      const obj = doc.toObject();
      return { ...obj, id: String(obj._id), _id: undefined };
    },
    { writeConcern: { w: "majority" } },
  );
}

export async function closeFinancialYearAndCarryForward(
  scope: AccountingScope,
  input: { financialYear: string; nextFinancialYear?: string; dryRun?: boolean },
) {
  const fy = parseFyPeriod(input.financialYear);
  const nextFyKey = input.nextFinancialYear ? parseFyPeriod(input.nextFinancialYear).financialYear : fy.nextFinancialYear;
  if (nextFyKey !== fy.nextFinancialYear) {
    throw new CommandError(400, `Next financial year must immediately follow ${fy.financialYear} (${fy.nextFinancialYear})`);
  }
  const nextFy = parseFyPeriod(nextFyKey);
  const window = await resolveWindow(scope, { startDate: fy.startDate, endDate: fy.endDate });

  return withTransaction(
    async session => {
      const owner = { organizationId: scope.organizationId, locationId: scope.locationId };
      const existingClosingFy = await PharmacyAccountingPeriod.findOne({ ...owner, periodType: "financial_year", periodKey: fy.financialYear }).session(session);
      const marchPeriod = await PharmacyAccountingPeriod.findOne({ ...owner, periodType: "gst_month", periodKey: `${fy.endYear}-03` }).session(session).lean();
      const data = await computePeriodDataset(scope, window, session);
      const finSnapshot = await computePointInTimeFinancialSnapshot(scope, window.end, session);
      const actorDoc = await User.findById(scope.actorId).select("name").session(session).lean();

      if (!input.dryRun && existingClosingFy?.status === "closed") {
        throw new CommandError(409, `Financial year ${fy.financialYear} is already closed; authorize reopening before re-running FY close`);
      }

      // Closing Electronic Credit Ledger derives from March GST month closing if closed, else FY net computation
      const rawClosingCredit = (marchPeriod as any)?.closingSnapshot?.closingCreditLedger || data.gstr3b?.table6_1?.closingCreditLedger;
      const closingCreditLedger = toHeadBreakdown(rawClosingCredit);

      const t31 = data.gstr3b?.table3_1;
      const t4 = data.gstr3b?.table4;
      const t61 = data.gstr3b?.table6_1;
      const carryAt = new Date();

      const closingSnapshot = {
        outwardTaxablePaise: t31 ? t31.a_outwardTaxable.taxablePaise : 0,
        outwardTaxPaise: t31
          ? t31.a_outwardTaxable.igstPaise + t31.a_outwardTaxable.cgstPaise + t31.a_outwardTaxable.sgstPaise + t31.a_outwardTaxable.utgstPaise
          : 0,
        outwardZeroRatedPaise: t31 ? t31.b_outwardZeroRated.taxablePaise : 0,
        outwardNilExemptPaise: t31 ? t31.c_outwardNilExempt.taxablePaise : 0,
        rcmTaxPaise: t31
          ? t31.d_inwardRcm.igstPaise + t31.d_inwardRcm.cgstPaise + t31.d_inwardRcm.sgstPaise + t31.d_inwardRcm.utgstPaise
          : 0,
        itcEligiblePaise: t4
          ? t4.a_itcAvailable.total.igstPaise + t4.a_itcAvailable.total.cgstPaise + t4.a_itcAvailable.total.sgstPaise + t4.a_itcAvailable.total.utgstPaise
          : 0,
        itcReversedPermanentPaise: t4
          ? t4.b_itcReversed.b1_permanentSec17_5_Rule42_43.igstPaise +
            t4.b_itcReversed.b1_permanentSec17_5_Rule42_43.cgstPaise +
            t4.b_itcReversed.b1_permanentSec17_5_Rule42_43.sgstPaise +
            t4.b_itcReversed.b1_permanentSec17_5_Rule42_43.utgstPaise
          : 0,
        itcReversedTemporaryPaise: t4
          ? t4.b_itcReversed.b2_temporaryRule37_Mismatch.igstPaise +
            t4.b_itcReversed.b2_temporaryRule37_Mismatch.cgstPaise +
            t4.b_itcReversed.b2_temporaryRule37_Mismatch.sgstPaise +
            t4.b_itcReversed.b2_temporaryRule37_Mismatch.utgstPaise
          : 0,
        itcReclaimedPaise: t4
          ? t4.d_otherDetails.d1_reclaimedRule37.igstPaise +
            t4.d_otherDetails.d1_reclaimedRule37.cgstPaise +
            t4.d_otherDetails.d1_reclaimedRule37.sgstPaise +
            t4.d_otherDetails.d1_reclaimedRule37.utgstPaise
          : 0,
        netItcPaise: t4
          ? t4.c_netItcAvailable.igstPaise + t4.c_netItcAvailable.cgstPaise + t4.c_netItcAvailable.sgstPaise + t4.c_netItcAvailable.utgstPaise
          : 0,
        taxOffsetItc: toHeadBreakdown(
          t61
            ? {
                igstPaise: t61.itcUtilized.igstPaidByIgst + t61.itcUtilized.cgstPaidByIgst + t61.itcUtilized.sgstUtgstPaidByIgst,
                cgstPaise: t61.itcUtilized.cgstPaidByCgst + t61.itcUtilized.igstPaidByCgst,
                sgstPaise: t61.itcUtilized.sgstUtgstPaidBySgstUtgst + t61.itcUtilized.igstPaidBySgstUtgst,
                utgstPaise: 0,
              }
            : undefined,
        ),
        netCashTaxPayable: toHeadBreakdown(t61?.cashPayableTotal),
        closingCreditLedger,
        customerReceivablesPaise: finSnapshot.customerReceivablesPaise,
        customerAdvancesPaise: finSnapshot.customerAdvancesPaise,
        unabsorbedCreditsPaise: finSnapshot.unabsorbedCreditsPaise,
        supplierPayablesPaise: finSnapshot.supplierPayablesPaise,
        supplierPendingCreditsPaise: finSnapshot.supplierPendingCreditsPaise,
        closingDrawerCashPaise: finSnapshot.closingDrawerCashPaise,
        stockValuationPaise: finSnapshot.stockValuationPaise,
        postCloseAdjustmentsCount: 0,
        carriedForwardToFy: nextFy.financialYear,
        carryForwardExecutedAt: carryAt,
      };

      const fyOpeningLedger = {
        broughtForwardFromFy: fy.financialYear,
        openingDate: nextFy.startDate,
        openingCreditLedger: closingCreditLedger,
        customerReceivablesPaise: finSnapshot.customerReceivablesPaise,
        customerAdvancesPaise: finSnapshot.customerAdvancesPaise,
        unabsorbedCreditsPaise: finSnapshot.unabsorbedCreditsPaise,
        supplierPayablesPaise: finSnapshot.supplierPayablesPaise,
        closingDrawerCashPaise: finSnapshot.closingDrawerCashPaise,
        stockValuationPaise: finSnapshot.stockValuationPaise,
        customerBalances: finSnapshot.customerBalances,
        supplierBalances: finSnapshot.supplierBalances,
        carriedForwardAt: carryAt,
        carriedForwardBy: scope.actorId,
      };

      const preview = {
        dryRun: Boolean(input.dryRun),
        closingFinancialYear: fy.financialYear,
        openingFinancialYear: nextFy.financialYear,
        doubleCountingGuardNotice:
          "Open operational invoices, credit notes, and supplier purchases remain live across April 1 without duplicating opening balance bills; party ledger summaries display this brought-forward snapshot cleanly.",
        closingSnapshot,
        fyOpeningLedger,
      };

      if (input.dryRun) return preview;

      const unresolvedVariances = await CashierShift.countDocuments({
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        kind: "drawer",
        varianceResolutionStatus: "pending_supervisor",
      }).session(session);
      if (unresolvedVariances > 0) {
        throw new CommandError(409, `${unresolvedVariances} cash drawer variance(s) require supervisor resolution before closing FY ${fy.financialYear}`);
      }

      const actorName = String((actorDoc as any)?.name || "Staff");
      if (existingClosingFy) {
        existingClosingFy.status = "closed";
        existingClosingFy.revision = (existingClosingFy.revision || 0) + 1;
        existingClosingFy.closedAt = carryAt;
        existingClosingFy.closedBy = new mongoose.Types.ObjectId(scope.actorId);
        existingClosingFy.closedByName = actorName;
        existingClosingFy.closingSnapshot = closingSnapshot as any;
        if (existingClosingFy.reopenHistory?.length) {
          const last = existingClosingFy.reopenHistory[existingClosingFy.reopenHistory.length - 1];
          if (!last.relockedAt) last.relockedAt = carryAt;
        }
        await existingClosingFy.save({ session });
      } else {
        await PharmacyAccountingPeriod.create(
          [
            {
              ...owner,
              periodType: "financial_year",
              periodKey: fy.financialYear,
              financialYear: fy.financialYear,
              startDate: fy.startDate,
              endDate: fy.endDate,
              status: "closed",
              revision: 1,
              statutoryFilingStatus: "preparation_only",
              closedAt: carryAt,
              closedBy: scope.actorId,
              closedByName: actorName,
              closingSnapshot,
            },
          ],
          { session },
        );
      }

      await PharmacyAccountingPeriod.findOneAndUpdate(
        { ...owner, periodType: "financial_year", periodKey: nextFy.financialYear },
        {
          $setOnInsert: {
            ...owner,
            periodType: "financial_year",
            periodKey: nextFy.financialYear,
            financialYear: nextFy.financialYear,
            startDate: nextFy.startDate,
            endDate: nextFy.endDate,
            status: "open",
            statutoryFilingStatus: "preparation_only",
          },
          $set: { fyOpeningLedger },
          $inc: { revision: 1 },
        },
        { upsert: true, session, new: true },
      );

      await createWithSession(
        AuditLog,
        {
          organizationId: scope.organizationId,
          userId: scope.actorId,
          action: "PHARMACY_FY_CARRY_FORWARD",
          category: "BILLING",
          targetModel: "PharmacyAccountingPeriod",
          targetId: new mongoose.Types.ObjectId(),
          details: {
            closingFinancialYear: fy.financialYear,
            openingFinancialYear: nextFy.financialYear,
            closingCreditLedger,
            customerReceivablesPaise: finSnapshot.customerReceivablesPaise,
            supplierPayablesPaise: finSnapshot.supplierPayablesPaise,
            stockValuationPaise: finSnapshot.stockValuationPaise,
          },
        },
        session,
      );

      return preview;
    },
    { writeConcern: { w: "majority" } },
  );
}
