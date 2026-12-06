import type mongoose from "mongoose";
import { Invoice } from "../models/Invoice.ts";
import { InvoiceCollectionReceipt } from "../models/InvoiceCollectionReceipt.ts";
import { InvoiceCreditNote } from "../models/InvoiceCreditNote.ts";
import { PharmacyCashEvent } from "../models/PharmacyCashEvent.ts";
import { PharmacyFinancialNote } from "../models/PharmacyFinancialNote.ts";
import { CONVERTIBLE_CHALLAN_REASONS, PharmacyDeliveryChallan, type ChallanMovementReason } from "../models/PharmacyDeliveryChallan.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { invoiceBalancePaise } from "../services/InvoicePaymentService.ts";
import { getLocationTimezone, locationDateKey, locationDayRange } from "./locationTime.ts";

export const CUSTOMER_LEDGER_EVENT_KINDS = [
  "customer_refund",
  "customer_receipt",
  "customer_advance",
  "customer_advance_adjustment",
  "customer_credit_allocation",
  "customer_financial_credit",
  "customer_pdc",
  "customer_cheque_bounce",
] as const;

export const SUPPLIER_LEDGER_EVENT_KINDS = [
  "supplier_credit",
  "supplier_payment",
  "supplier_refund",
] as const;

export type AgingBucketKey = "current" | "1_30" | "31_60" | "61_90" | "90_plus";

function bounded(value: bigint): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new CommandError(409, "Customer ledger balance exceeds supported bounds");
  }
  return Number(value);
}

function dayDiff(fromKey: string, toKey: string): number {
  const fromMs = Date.parse(`${fromKey}T12:00:00Z`);
  const toMs = Date.parse(`${toKey}T12:00:00Z`);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return 0;
  return Math.floor((toMs - fromMs) / 86400000);
}

export function classifyInvoiceOverdue(
  creditDueAt: Date | string | null | undefined,
  balancePaise: number,
  todayKey: string,
  timezone: string,
  asOf: Date,
): { isOverdue: boolean; daysPastDue: number; agingBucket: AgingBucketKey } {
  if (balancePaise <= 0 || !creditDueAt) {
    return { isOverdue: false, daysPastDue: 0, agingBucket: "current" };
  }
  const due = creditDueAt instanceof Date ? creditDueAt : new Date(creditDueAt);
  if (!Number.isFinite(due.getTime())) {
    return { isOverdue: false, daysPastDue: 0, agingBucket: "current" };
  }
  const dueKey = locationDateKey(due, timezone);
  const diff = dayDiff(dueKey, todayKey);
  const isOverdue = due <= asOf || diff > 0;
  const daysPastDue = Math.max(0, diff);
  const agingBucket: AgingBucketKey =
    !isOverdue || daysPastDue <= 0
      ? "current"
      : daysPastDue <= 30
        ? "1_30"
        : daysPastDue <= 60
          ? "31_60"
          : daysPastDue <= 90
            ? "61_90"
            : "90_plus";
  return { isOverdue, daysPastDue, agingBucket };
}

export async function loadCustomerLedgerSnapshot(params: {
  organizationId: string;
  locationId: string;
  customerId: string;
  creditPolicy?: { limitPaise?: number | null; termsDays?: number | null; blockOverdue: boolean } | null;
  session: mongoose.ClientSession | null;
  asOf?: Date;
  startDate?: string;
  endDate?: string;
}) {
  const asOf = params.asOf ?? new Date();
  const timezone = await getLocationTimezone(params.locationId);
  const todayKey = locationDateKey(asOf, timezone);
  let periodRange: { startDate?: string; endDate?: string; startAt?: Date; endAt?: Date } | undefined;
  if (params.startDate || params.endDate) {
    if (params.startDate && params.endDate && params.startDate > params.endDate) {
      throw new CommandError(400, "Statement start date cannot be after end date");
    }
    const startAt = params.startDate ? locationDayRange(params.startDate, timezone).start : undefined;
    const endAt = params.endDate ? locationDayRange(params.endDate, timezone).end : undefined;
    periodRange = {
      ...(params.startDate ? { startDate: params.startDate } : {}),
      ...(params.endDate ? { endDate: params.endDate } : {}),
      ...(startAt ? { startAt } : {}),
      ...(endAt ? { endAt } : {}),
    };
  }

  // Branch invoices & ledger events stay isolated to locationId; org-wide open exposure informs credit limits.
  const [branchInvoices, orgOpenInvoices, cashEvents, openChallansRaw, financialNotesRaw] = await Promise.all([
    Invoice.find({
      kind: "pharmacy",
      organizationId: params.organizationId,
      locationId: params.locationId,
      "customerSnapshot.partyId": params.customerId,
      deletedAt: null,
    })
      .select("kind locationId invoiceNumber invoiceType documentVersion openingBalanceId financialNoteId issuedAt creditAtIssuePaise creditDueAt creditOverride status currency totalAmount amountPaid balanceDue creditedPaise creditAdjustedInPaise creditAdjustedOutPaise refundedPaise paymentRevision returnRevision payments deliveryChallanNumber eInvoice eWayBill dispatch")
      .sort({ issuedAt: -1, _id: -1 })
      .limit(1001)
      .session(params.session)
      .lean(),
    Invoice.find({
      kind: "pharmacy",
      organizationId: params.organizationId,
      "customerSnapshot.partyId": params.customerId,
      deletedAt: null,
      status: { $in: ["unpaid", "partially_paid"] },
    })
      .select("kind locationId currency totalAmount amountPaid balanceDue creditedPaise creditAdjustedInPaise creditAdjustedOutPaise refundedPaise payments.amount payments.operationKey creditDueAt")
      .limit(2001)
      .session(params.session)
      .lean(),
    PharmacyCashEvent.find({
      organizationId: params.organizationId,
      locationId: params.locationId,
      partyId: params.customerId,
      kind: { $in: [...CUSTOMER_LEDGER_EVENT_KINDS] },
    })
      .sort({ recordedAt: -1, _id: -1 })
      .limit(2001)
      .session(params.session)
      .lean(),
    PharmacyDeliveryChallan.find({
      organizationId: params.organizationId,
      locationId: params.locationId,
      buyerId: params.customerId,
      status: { $in: ["open", "dispatched", "partial"] },
    })
      .select("challanNumber movementReason status issuedAt totals.payablePaise calculation.totals.payablePaise lines eWayBill dispatch")
      .sort({ issuedAt: -1, _id: -1 })
      .limit(200)
      .session(params.session)
      .lean(),
    PharmacyFinancialNote.find({
      organizationId: params.organizationId,
      locationId: params.locationId,
      partyId: params.customerId,
      partyRole: "customer",
    })
      .sort({ issuedAt: -1, _id: -1 })
      .limit(501)
      .session(params.session)
      .lean(),
  ]);

  if (branchInvoices.length > 1000 || orgOpenInvoices.length > 2000 || cashEvents.length > 2000 || financialNotesRaw.length > 500) {
    throw new CommandError(409, "Customer ledger exceeds bounded statement capacity");
  }

  const branchInvoiceIds = branchInvoices.map(row => row._id);
  const [creditNotes, collectionReceipts] = branchInvoiceIds.length
    ? await Promise.all([
        InvoiceCreditNote.find({
          organizationId: params.organizationId,
          locationId: params.locationId,
          invoiceId: { $in: branchInvoiceIds },
        })
          .sort({ issuedAt: -1, _id: -1 })
          .limit(2001)
          .session(params.session)
          .lean(),
        InvoiceCollectionReceipt.find({
          organizationId: params.organizationId,
          locationId: params.locationId,
          invoiceId: { $in: branchInvoiceIds },
        })
          .sort({ paidAt: -1, _id: -1 })
          .limit(2001)
          .session(params.session)
          .lean(),
      ])
    : [[], []];

  const refundsByInvoice = new Map<string, bigint>();
  let advanceIn = 0n;
  let advanceUsed = 0n;
  const allocatedByCreditNote = new Map<string, bigint>();
  const allocatedByFinancialNote = new Map<string, bigint>();
  const pdcResolutions = new Map<string, { status: "cleared" | "bounced"; event: any }>();

  for (const event of cashEvents) {
    if (event.kind === "customer_refund" && event.invoiceId) {
      const id = String(event.invoiceId);
      refundsByInvoice.set(id, (refundsByInvoice.get(id) ?? 0n) + BigInt(event.amountPaise));
    } else if (event.kind === "customer_advance") {
      advanceIn += BigInt(event.amountPaise);
    } else if (event.kind === "customer_receipt") {
      advanceIn += BigInt(event.unallocatedAmountPaise ?? 0);
      if (event.resolvedPdcId) {
        pdcResolutions.set(String(event.resolvedPdcId), { status: "cleared", event });
      }
    } else if (event.kind === "customer_advance_adjustment") {
      advanceUsed += BigInt(event.amountPaise);
    } else if (event.kind === "customer_credit_allocation" && event.creditNoteId) {
      const cnId = String(event.creditNoteId);
      allocatedByCreditNote.set(cnId, (allocatedByCreditNote.get(cnId) ?? 0n) + BigInt(event.amountPaise));
    } else if (event.kind === "customer_credit_allocation" && event.financialNoteId) {
      const fnId = String(event.financialNoteId);
      allocatedByFinancialNote.set(fnId, (allocatedByFinancialNote.get(fnId) ?? 0n) + BigInt(event.amountPaise));
    } else if (event.kind === "customer_cheque_bounce" && event.resolvedPdcId) {
      pdcResolutions.set(String(event.resolvedPdcId), { status: "bounced", event });
    }
  }

  if (advanceUsed > advanceIn) {
    throw new CommandError(409, "Customer advance ledger does not reconcile");
  }
  const advanceBalancePaise = bounded(advanceIn - advanceUsed);

  let orgOutstanding = 0n;
  let orgOverdueCount = 0;
  let orgOverduePaise = 0n;
  for (const open of orgOpenInvoices) {
    if (open.currency !== "INR") {
      throw new CommandError(409, "Customer credit currency needs review");
    }
    const bal = invoiceBalancePaise(open, true).balancePaise;
    orgOutstanding += BigInt(bal);
    const { isOverdue } = classifyInvoiceOverdue(open.creditDueAt, bal, todayKey, timezone, asOf);
    if (bal > 0 && isOverdue) {
      orgOverdueCount++;
      orgOverduePaise += BigInt(bal);
    }
  }

  let currentPaise = 0n;
  let days1To30Paise = 0n;
  let days31To60Paise = 0n;
  let days61To90Paise = 0n;
  let daysOver90Paise = 0n;
  let branchOverduePaise = 0n;
  let branchOverdueCount = 0;

  const balanceByInvoiceId = new Map<string, ReturnType<typeof invoiceBalancePaise>>();
  const invoiceRows = branchInvoices.map(invoice => {
    const id = String(invoice._id);
    const balance = invoiceBalancePaise(invoice, true);
    balanceByInvoiceId.set(id, balance);
    const recordedRefund = refundsByInvoice.get(id) ?? 0n;
    if (recordedRefund !== BigInt(balance.refundedPaise)) {
      throw new CommandError(409, "Customer refund ledger needs review");
    }
    const { isOverdue, daysPastDue, agingBucket } = classifyInvoiceOverdue(invoice.creditDueAt, balance.balancePaise, todayKey, timezone, asOf);
    const amt = BigInt(balance.balancePaise);
    if (amt > 0n) {
      if (agingBucket === "current") currentPaise += amt;
      else if (agingBucket === "1_30") days1To30Paise += amt;
      else if (agingBucket === "31_60") days31To60Paise += amt;
      else if (agingBucket === "61_90") days61To90Paise += amt;
      else daysOver90Paise += amt;
    }
    if (balance.balancePaise > 0 && isOverdue) {
      branchOverdueCount++;
      branchOverduePaise += amt;
    }
    return {
      invoiceId: id,
      invoiceNumber: invoice.invoiceNumber,
      invoiceType: invoice.invoiceType || "B2C",
      documentVersion: invoice.documentVersion,
      isFinancialDebitNote: invoice.documentVersion === 5,
      issuedAt: invoice.issuedAt ? new Date(invoice.issuedAt).toISOString() : undefined,
      creditDueAt: invoice.creditDueAt ? new Date(invoice.creditDueAt).toISOString() : undefined,
      creditAtIssuePaise: invoice.creditAtIssuePaise,
      ...(invoice.openingBalanceId ? { openingBalanceId: String(invoice.openingBalanceId) } : {}),
      ...(invoice.financialNoteId ? { financialNoteId: String(invoice.financialNoteId) } : {}),
      ...(invoice.creditOverride ? { creditOverride: invoice.creditOverride } : {}),
      ...(invoice.deliveryChallanNumber ? { deliveryChallanNumber: invoice.deliveryChallanNumber } : {}),
      ...(invoice.eInvoice ? { eInvoice: invoice.eInvoice } : {}),
      ...(invoice.eWayBill ? { eWayBill: invoice.eWayBill } : {}),
      ...(invoice.dispatch ? { dispatch: invoice.dispatch } : {}),
      paymentRevision: invoice.paymentRevision ?? 0,
      returnRevision: invoice.returnRevision ?? 0,
      status: invoice.status,
      isOverdue,
      daysPastDue,
      agingBucket,
      ...balance,
    };
  });

  const creditNoteRows = creditNotes.map(note => {
    const noteId = String(note._id);
    const invoiceId = String(note.invoiceId);
    const sourceBal = balanceByInvoiceId.get(invoiceId);
    const allocatedOut = bounded(allocatedByCreditNote.get(noteId) ?? 0n);
    const remainingFromNote = Math.max(0, note.payablePaise - allocatedOut);
    const availableToAllocatePaise = Math.max(0, Math.min(remainingFromNote, sourceBal?.refundPayablePaise ?? 0));
    return {
      creditNoteId: noteId,
      returnId: String(note.returnId),
      sourceInvoiceId: invoiceId,
      sourceInvoiceNumber: note.sourceInvoiceNumber,
      creditNoteNumber: note.creditNoteNumber,
      noteKind: note.noteKind || "commercial_credit_note",
      taxAdjustment: note.taxAdjustment,
      issuedAt: new Date(note.issuedAt).toISOString(),
      reason: note.reason,
      baseAmountPaise: note.baseAmountPaise,
      cgstPaise: note.cgstPaise,
      sgstPaise: note.sgstPaise,
      utgstPaise: note.utgstPaise ?? 0,
      igstPaise: note.igstPaise ?? 0,
      payablePaise: note.payablePaise,
      allocatedOutPaise: allocatedOut,
      availableToAllocatePaise,
    };
  });

  const pdcRows = cashEvents
    .filter(event => event.kind === "customer_pdc")
    .map(pdc => {
      const resolution = pdcResolutions.get(String(pdc._id));
      const status = resolution ? resolution.status : ("pending_clearance" as const);
      return {
        eventId: String(pdc._id),
        referenceNumber: pdc.referenceNumber,
        chequeDate: pdc.chequeDate || "",
        bankName: pdc.bankName || "",
        amountPaise: pdc.amountPaise,
        unallocatedAmountPaise: pdc.unallocatedAmountPaise ?? 0,
        status,
        recordedAt: new Date(pdc.recordedAt).toISOString(),
        intendedAllocations: (pdc.allocations || []).map((a: any) => ({
          invoiceId: String(a.invoiceId),
          amountPaise: a.amountPaise,
        })),
        ...(resolution?.status === "cleared"
          ? {
              clearedAt: new Date(resolution.event.recordedAt).toISOString(),
              clearanceReference: resolution.event.clearanceReference || resolution.event.referenceNumber,
              clearanceEventId: String(resolution.event._id),
            }
          : {}),
        ...(resolution?.status === "bounced"
          ? {
              bouncedAt: new Date(resolution.event.recordedAt).toISOString(),
              bounceReason: resolution.event.bounceReason,
              bounceEventId: String(resolution.event._id),
            }
          : {}),
      };
    });

  const pendingPdcs = pdcRows.filter(row => row.status === "pending_clearance");
  const pendingPdcPaise = bounded(pendingPdcs.reduce((sum, row) => sum + BigInt(row.amountPaise), 0n));
  const bouncedPdcs = pdcRows.filter(row => row.status === "bounced");
  const bouncedPdcPaise = bounded(bouncedPdcs.reduce((sum, row) => sum + BigInt(row.amountPaise), 0n));
  const unabsorbedCreditNotePaise = bounded(
    invoiceRows.reduce((sum, row) => sum + BigInt(row.refundPayablePaise), 0n),
  );

  const invoiceNumberMap = new Map(invoiceRows.map(row => [row.invoiceId, row.invoiceNumber]));

  const receiptHistory = [
    ...collectionReceipts.map(receipt => ({
      id: `col:${receipt._id}`,
      source: "collection_receipt" as const,
      kind: "invoice_collection",
      recordedAt: new Date(receipt.paidAt).toISOString(),
      amountPaise: receipt.collectedPaise,
      unallocatedAmountPaise: 0,
      paymentMethod: receipt.entries.length === 1 ? receipt.entries[0].paymentMethod : "split",
      referenceNumber: receipt.entries.map((e: any) => e.referenceNumber).filter(Boolean).join(", ") || receipt.drawerCode || "Cash",
      status: receipt.status,
      drawerCode: receipt.drawerCode || "Bank / Office",
      allocations: [{ invoiceId: String(receipt.invoiceId), invoiceNumber: receipt.invoiceNumber, amountPaise: receipt.collectedPaise }],
    })),
    ...cashEvents.map(event => ({
      id: `evt:${event._id}`,
      eventId: String(event._id),
      source: "cash_event" as const,
      kind: event.kind,
      recordedAt: new Date(event.recordedAt).toISOString(),
      amountPaise: event.amountPaise,
      unallocatedAmountPaise: event.unallocatedAmountPaise ?? 0,
      paymentMethod: event.paymentMethod,
      referenceNumber: event.referenceNumber,
      chequeDate: event.chequeDate,
      bankName: event.bankName,
      instrumentStatus:
        event.kind === "customer_pdc" ? (pdcResolutions.get(String(event._id))?.status ?? "pending_clearance") : event.instrumentStatus,
      bounceReason: event.bounceReason,
      creditNoteId: event.creditNoteId ? String(event.creditNoteId) : undefined,
      allocations: (event.allocations || []).map((a: any) => ({
        invoiceId: String(a.invoiceId),
        invoiceNumber: invoiceNumberMap.get(String(a.invoiceId)) || String(a.invoiceId),
        amountPaise: a.amountPaise,
      })),
    })),
  ].sort((a, b) => new Date(b.recordedAt).getTime() - new Date(a.recordedAt).getTime());

  const limitPaise = params.creditPolicy?.limitPaise ?? null;
  const orgOutstandingNum = bounded(orgOutstanding);
  const availableCreditPaise = limitPaise !== null ? Math.max(0, limitPaise - orgOutstandingNum) : null;

  const creditOverrides = invoiceRows
    .filter(row => row.creditOverride)
    .map(row => ({
      invoiceId: row.invoiceId,
      invoiceNumber: row.invoiceNumber,
      issuedAt: row.issuedAt,
      payablePaise: row.totalPaise,
      creditAtIssuePaise: row.creditAtIssuePaise ?? 0,
      reference: row.creditOverride!.reference,
      reason: row.creditOverride!.reason || "",
      approvedBy: String(row.creditOverride!.approvedBy),
      approvedAt: new Date(row.creditOverride!.approvedAt).toISOString(),
    }));

  const sumField = (key: "totalPaise" | "paidPaise" | "creditedPaise" | "creditAdjustedInPaise" | "creditAdjustedOutPaise" | "balancePaise" | "refundedPaise" | "refundPayablePaise") =>
    bounded(invoiceRows.reduce((sum, row) => sum + BigInt(row[key]), 0n));

  const inRange = (isoOrDate: Date | string | undefined) => {
    if (!periodRange) return true;
    if (!isoOrDate) return false;
    const ms = new Date(isoOrDate).getTime();
    if (periodRange.startAt && ms < periodRange.startAt.getTime()) return false;
    if (periodRange.endAt && ms > periodRange.endAt.getTime()) return false;
    return true;
  };

  const beforeStart = (isoOrDate: Date | string | undefined) => {
    if (!periodRange?.startAt || !isoOrDate) return false;
    return new Date(isoOrDate).getTime() < periodRange.startAt.getTime();
  };

  const filteredInvoices = periodRange ? invoiceRows.filter(r => inRange(r.issuedAt)) : invoiceRows;
  const filteredCreditNotes = periodRange ? creditNoteRows.filter(r => inRange(r.issuedAt)) : creditNoteRows;
  const filteredPaymentHistory = periodRange ? receiptHistory.filter(r => inRange(r.recordedAt)) : receiptHistory;

  let openingDuePaise = 0;
  if (periodRange?.startAt) {
    const priorBilled = invoiceRows.filter(r => beforeStart(r.issuedAt)).reduce((s, r) => s + BigInt(r.totalPaise), 0n);
    const priorReturnCredited = creditNoteRows.filter(r => beforeStart(r.issuedAt)).reduce((s, r) => s + BigInt(r.payablePaise), 0n);
    const priorFinCredited = (financialNotesRaw as any[])
      .filter(n => n.noteKind === "credit_note" && beforeStart(n.issuedAt))
      .reduce((s: bigint, n: any) => s + BigInt(n.totalPaise || 0), 0n);
    const priorPaid = receiptHistory
      .filter(r => beforeStart(r.recordedAt) && ["invoice_collection", "customer_receipt", "customer_advance_adjustment"].includes(r.kind))
      .reduce((s, r) => s + BigInt(r.amountPaise - (r.unallocatedAmountPaise ?? 0)), 0n);
    const priorRefunds = receiptHistory
      .filter(r => beforeStart(r.recordedAt) && r.kind === "customer_refund")
      .reduce((s, r) => s + BigInt(r.amountPaise), 0n);
    const netOpen = priorBilled - priorReturnCredited - priorFinCredited - priorPaid + priorRefunds;
    openingDuePaise = bounded(netOpen > 0n ? netOpen : 0n);
  }
  const periodBilledPaise = bounded(filteredInvoices.reduce((s, r) => s + BigInt(r.totalPaise), 0n));
  const periodReturnCredited = creditNoteRows.filter(r => inRange(r.issuedAt)).reduce((s, r) => s + BigInt(r.payablePaise), 0n);
  const periodFinCredited = (financialNotesRaw as any[])
    .filter(n => n.noteKind === "credit_note" && inRange(n.issuedAt))
    .reduce((s: bigint, n: any) => s + BigInt(n.totalPaise || 0), 0n);
  const periodCreditedPaise = bounded(periodReturnCredited + periodFinCredited);
  const periodCollectedPaise = bounded(
    filteredPaymentHistory
      .filter(r => ["invoice_collection", "customer_receipt", "customer_advance_adjustment"].includes(r.kind))
      .reduce((s, r) => s + BigInt(r.amountPaise - (r.unallocatedAmountPaise ?? 0)), 0n),
  );
  const periodRefundedPaise = bounded(
    filteredPaymentHistory
      .filter(r => r.kind === "customer_refund")
      .reduce((s, r) => s + BigInt(r.amountPaise), 0n),
  );
  const netClosing =
    BigInt(openingDuePaise) +
    BigInt(periodBilledPaise) -
    BigInt(periodCreditedPaise) -
    BigInt(periodCollectedPaise) +
    BigInt(periodRefundedPaise);
  const periodSummary = {
    openingDuePaise,
    periodBilledPaise,
    periodCollectedPaise,
    periodCreditedPaise,
    periodRefundedPaise,
    closingDuePaise: bounded(netClosing > 0n ? netClosing : 0n),
  };

  const openChallans = openChallansRaw.map((ch: any) => {
    const rawPayable = ch.totals?.payablePaise ?? ch.calculation?.totals?.payablePaise ?? 0;
    const chLines = Array.isArray(ch.lines) ? ch.lines : [];
    const totalUnits = chLines.reduce((s: number, l: any) => s + Number(l.quantity || 0), 0);
    const remUnits = chLines.reduce(
      (s: number, l: any) => s + Math.max(0, Number(l.quantity || 0) - Number(l.convertedQuantity || 0) - Number(l.returnedQuantity || 0)),
      0,
    );
    const provisionalTotalPaise =
      ch.status === "partial" && totalUnits > 0 ? Math.round((rawPayable * remUnits) / totalUnits) : rawPayable;
    return {
      challanId: String(ch._id),
      challanNumber: ch.challanNumber,
      movementReason: ch.movementReason,
      status: ch.status,
      issuedAt: ch.issuedAt ? new Date(ch.issuedAt).toISOString() : undefined,
      provisionalTotalPaise,
      ...(ch.eWayBill ? { eWayBill: ch.eWayBill } : {}),
      ...(ch.dispatch ? { dispatch: ch.dispatch } : {}),
      convertible: CONVERTIBLE_CHALLAN_REASONS.has(ch.movementReason as ChallanMovementReason),
    };
  });

  const financialNotes = financialNotesRaw.map((note: any) => {
    const fnId = String(note._id);
    const allocatedOut = bounded(allocatedByFinancialNote.get(fnId) ?? 0n);
    const availableToAllocatePaise =
      note.noteKind === "credit_note" ? Math.max(0, Number(note.unallocatedPaise || 0) - allocatedOut) : 0;
    return {
      financialNoteId: fnId,
      noteNumber: note.noteNumber,
      noteKind: note.noteKind,
      taxTreatment: note.taxTreatment,
      reasonCategory: note.reasonCategory,
      issuedAt: new Date(note.issuedAt).toISOString(),
      sourceDate: note.sourceDate,
      ...(note.sourceInvoiceId ? { sourceInvoiceId: String(note.sourceInvoiceId), sourceInvoiceNumber: note.sourceInvoiceNumber } : {}),
      ...(note.receivableInvoiceId ? { receivableInvoiceId: String(note.receivableInvoiceId) } : {}),
      gstRate: note.gstRate,
      baseAmountPaise: note.baseAmountPaise,
      cgstPaise: note.cgstPaise ?? 0,
      sgstPaise: note.sgstPaise ?? 0,
      utgstPaise: note.utgstPaise ?? 0,
      igstPaise: note.igstPaise ?? 0,
      totalPaise: note.totalPaise,
      appliedPaise: (note.appliedPaise ?? 0) + allocatedOut,
      allocatedOutPaise: allocatedOut,
      availableToAllocatePaise,
      reason: note.reason,
      ...(note.referenceNumber ? { referenceNumber: note.referenceNumber } : {}),
    };
  });

  const financialCreditAvailablePaise = bounded(
    financialNotes.reduce((sum: bigint, n: any) => sum + BigInt(n.availableToAllocatePaise), 0n),
  );

  return {
    asOf: asOf.toISOString(),
    todayKey,
    timezone,
    ...(periodRange ? { period: { ...(periodRange.startDate ? { startDate: periodRange.startDate } : {}), ...(periodRange.endDate ? { endDate: periodRange.endDate } : {}) } } : {}),
    periodSummary,
    invoices: filteredInvoices,
    allInvoicesCount: invoiceRows.length,
    openChallans,
    financialNotes,
    totals: {
      totalPaise: sumField("totalPaise"),
      paidPaise: sumField("paidPaise"),
      creditedPaise: sumField("creditedPaise"),
      creditAdjustedInPaise: sumField("creditAdjustedInPaise"),
      creditAdjustedOutPaise: sumField("creditAdjustedOutPaise"),
      duePaise: sumField("balancePaise"),
      refundedPaise: sumField("refundedPaise"),
      refundPayablePaise: sumField("refundPayablePaise"),
      advanceBalancePaise,
      financialCreditAvailablePaise,
      netDueAfterAdvancePaise: Math.max(0, sumField("balancePaise") - advanceBalancePaise),
      advanceSurplusPaise: Math.max(0, advanceBalancePaise - sumField("balancePaise")),
      pendingPdcPaise,
    },
    creditSummary: {
      limitPaise,
      termsDays: params.creditPolicy?.termsDays ?? null,
      blockOverdue: Boolean(params.creditPolicy?.blockOverdue),
      branchOutstandingPaise: sumField("balancePaise"),
      orgOutstandingPaise: orgOutstandingNum,
      availableCreditPaise,
      overduePaise: bounded(branchOverduePaise),
      overdueInvoiceCount: branchOverdueCount,
      orgOverduePaise: bounded(orgOverduePaise),
      orgOverdueCount,
      advanceBalancePaise,
      financialCreditAvailablePaise,
      unabsorbedCreditNotePaise,
      pendingPdcPaise,
      pendingPdcCount: pendingPdcs.length,
      bouncedPdcPaise,
      bouncedPdcCount: bouncedPdcs.length,
    },
    ageing: {
      asOf: asOf.toISOString(),
      currentPaise: bounded(currentPaise),
      days1To30Paise: bounded(days1To30Paise),
      days31To60Paise: bounded(days31To60Paise),
      days61To90Paise: bounded(days61To90Paise),
      daysOver90Paise: bounded(daysOver90Paise),
      totalOutstandingPaise: sumField("balancePaise"),
    },
    creditNotes: filteredCreditNotes,
    pdcs: pdcRows,
    pendingPdcs,
    paymentHistory: filteredPaymentHistory,
    creditOverrides,
  };
}
