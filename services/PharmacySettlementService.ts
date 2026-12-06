import mongoose from "mongoose";
import type { FastifyRequest } from "fastify";
import { PharmacyCashEvent } from "../models/PharmacyCashEvent.ts";
import { PharmacyPurchaseReturn } from "../models/PharmacyPurchaseReturn.ts";
import { PharmacyPurchaseReturnCompliance } from "../models/PharmacyPurchaseReturnCompliance.ts";
import { PharmacyPurchase } from "../models/PharmacyPurchase.ts";
import { PharmacyFinancialNote } from "../models/PharmacyFinancialNote.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyOpeningBalance } from "../models/PharmacyOpeningBalance.ts";
import { Invoice } from "../models/Invoice.ts";
import { OperationReceipt } from "../models/OperationReceipt.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { InvoiceCreditNote } from "../models/InvoiceCreditNote.ts";
import { invoiceBalancePaise, appendInvoiceCollection } from "./InvoicePaymentService.ts";
import {
  CUSTOMER_LEDGER_EVENT_KINDS,
  SUPPLIER_LEDGER_EVENT_KINDS,
  loadCustomerLedgerSnapshot,
} from "../utilities/pharmacyCustomerLedger.ts";
import { pdcResolutionInput, settlementInput, type SettlementKind } from "../schemas/pharmacySettlements.ts";
import { calendarDate, identifier, object } from "../schemas/pharmacyPurchases.ts";
import { buildCustomerStatementPdf } from "../utilities/b2bInvoicePdf.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { pharmacyRequestAllows } from "./PharmacyCapabilityService.ts";
import { CommandError, executeRecordedCommand } from "./CommandReceiptService.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { requireStockTransaction } from "../utilities/pharmacyInventory.ts";
import { pinPharmacyContinuityLocation } from "../utilities/pharmacyCapability.ts";
import { indiaFinancialYear } from "../utilities/invoiceNumber.ts";
import { decryptField } from "../utilities/cryptoEnvelope.ts";
import { locationDateKey, getLocationTimezone } from "../utilities/locationTime.ts";
import { claimCashierDrawer, drawerLedger } from "./CashierDrawerService.ts";
import { assertAccountingDateOpen } from "./PharmacyAccountingPeriodService.ts";

type Scope = Awaited<ReturnType<typeof purchaseScope>>;
const operationScope = (scope: Scope) => `pharmacy-cash-event:${scope.organizationId}:${scope.locationId}`;
function bounded(value: bigint) { if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) throw new CommandError(409, "Settlement amounts need review"); return Number(value); }
function supplierAmounts(total: number, expectedCredit: bigint | null, events: any[], partyId: string, sourceId: string, sourceField: "purchaseId" | "openingBalanceId") {
  let credit = 0n, payment = 0n, refunded = 0n;
  for (const event of events) {
    if (String(event.partyId) !== partyId) throw new CommandError(409, "Supplier event ownership needs review");
    for (const row of event.allocations.filter((row: any) => String(row[sourceField]) === sourceId)) {
      if (event.kind === "supplier_credit") credit += BigInt(row.amountPaise);
      else if (event.kind === "supplier_payment") payment += BigInt(row.amountPaise);
      else if (event.kind === "supplier_refund") refunded += BigInt(row.amountPaise);
      else throw new CommandError(409, "Unexpected supplier settlement evidence");
    }
  }
  const gross = BigInt(total), expected = expectedCredit ?? credit;
  if (credit > expected || credit > gross || refunded > credit + payment || payment > gross) throw new CommandError(409, "Supplier credit/payment evidence does not reconcile");
  const signed = gross - credit - payment + refunded;
  return { payablePaise: bounded(gross), confirmedCreditPaise: bounded(credit), expectedCreditPaise: bounded(expected), pendingCreditPaise: bounded(expected - credit), paidPaise: bounded(payment), supplierRefundedPaise: bounded(refunded), duePaise: bounded(signed > 0n ? signed : 0n), supplierRefundReceivablePaise: bounded(signed < 0n ? -signed : 0n) };
}
export async function supplierPurchaseBalance(purchase: any, scope: Scope, session: mongoose.ClientSession | null, existing?: { events: any[]; returns: any[]; financialNotes?: any[] }) {
  if (purchase.status !== "posted" || !purchase.posting || purchase.currency !== "INR") throw new CommandError(409, "Supplier source is not a posted INR payable");
  const events = existing?.events || await PharmacyCashEvent.find({ organizationId: scope.organizationId, locationId: scope.locationId, "allocations.purchaseId": purchase._id }).limit(1001).session(session).lean();
  const returns = existing?.returns || await PharmacyPurchaseReturn.find({ organizationId: scope.organizationId, locationId: scope.locationId, purchaseId: purchase._id }).limit(1001).session(session).lean();
  const financialNotes = existing?.financialNotes || await PharmacyFinancialNote.find({ organizationId: scope.organizationId, locationId: scope.locationId, partyRole: "supplier", sourcePurchaseId: purchase._id }).limit(1001).session(session).lean();
  if (events.length > 1000 || returns.length > 1000 || financialNotes.length > 1000) throw new CommandError(409, "Supplier settlement history exceeds its review bound");
  const linkedReturnIds = new Set(returns.map((r: any) => String(r._id)));
  const linkedNoteIds = new Set(financialNotes.map((n: any) => String(n._id)));
  let unlinkedConfirmedExpected = 0n;
  for (const event of events) {
    if (event.kind !== "supplier_credit") continue;
    for (const row of event.allocations || []) {
      if (String(row.purchaseId) !== String(purchase._id)) continue;
      if ((row.financialNoteId && !linkedNoteIds.has(String(row.financialNoteId))) || (row.purchaseReturnId && !linkedReturnIds.has(String(row.purchaseReturnId)))) {
        unlinkedConfirmedExpected += BigInt(row.amountPaise || 0);
      }
    }
  }
  const expected =
    returns.reduce((sum: bigint, row: any) => sum + BigInt(row.expectedCreditPaise), 0n) +
    financialNotes.reduce((sum: bigint, row: any) => sum + BigInt(row.totalPaise), 0n) +
    unlinkedConfirmedExpected;
  return { purchaseId: String(purchase._id), supplierInvoiceNumber: purchase.supplierInvoiceNumber, ...supplierAmounts(purchase.posting.payablePaise, expected, events, String(purchase.supplierId), String(purchase._id), "purchaseId"), settlementRevision: purchase.settlementRevision };
}
export async function supplierOpeningBalance(opening: any, scope: Scope, session: mongoose.ClientSession | null, existing?: any[]) {
  const events = existing || await PharmacyCashEvent.find({ organizationId: scope.organizationId, locationId: scope.locationId, "allocations.openingBalanceId": opening._id }).limit(1001).session(session).lean();
  if (opening.kind !== "supplier_due" || events.length > 1000) throw new CommandError(409, "Supplier opening balance source/history needs review");
  return { openingBalanceId: String(opening._id), statementNumber: opening.statementNumber, sourceDate: opening.sourceDate, ...supplierAmounts(opening.amountPaise, null, events, String(opening.partyId), String(opening._id), "openingBalanceId"), settlementRevision: opening.settlementRevision };
}
export async function refundableInvoice(scope: Scope, id: string, session: mongoose.ClientSession | null) {
  const invoice = await Invoice.findOne({ _id: id, kind: "pharmacy", organizationId: scope.organizationId, locationId: scope.locationId, deletedAt: null }).session(session);
  if (!invoice || invoice.currency !== "INR") throw new CommandError(404, "Counter invoice not found");
  const balance = invoiceBalancePaise(invoice, true), refunds = await PharmacyCashEvent.find({ organizationId: scope.organizationId, locationId: scope.locationId, invoiceId: invoice._id, kind: "customer_refund" }).limit(501).session(session).lean();
  if (refunds.length > 500 || refunds.reduce((sum, row) => sum + BigInt(row.amountPaise), 0n) !== BigInt(balance.refundedPaise)) throw new CommandError(409, "Confirmed refund ledger needs review");
  return { invoice, balance, refunds };
}
export async function readInvoiceRefundSource(req: FastifyRequest, rawId: string, locationId: unknown) {
  const scope = await purchaseScope(req, locationId), id = identifier(rawId);
  return withTransaction(async session => {
    const source = await refundableInvoice(scope, id, session);
    return { invoiceId: id, invoiceNumber: source.invoice.invoiceNumber, locationId: scope.locationId, customerName: source.invoice.taxDocument?.recipient?.name || source.invoice.customerSnapshot?.name || "Recorded customer", currency: "INR", paymentRevision: source.invoice.paymentRevision, ...source.balance,
      refunds: source.refunds.map(({ _id, amountPaise, referenceNumber, paymentMethod, recordedAt }) => ({ id: String(_id), amountPaise, referenceNumber, paymentMethod, recordedAt })) };
  }, { readConcern: { level: "snapshot" } });
}
export async function readSupplierStatement(req: FastifyRequest, rawId: string, locationId: unknown) {
  const scope = await purchaseScope(req, locationId), supplierId = identifier(rawId);
  return withTransaction(async session => {
    const party = await PharmacyParty.findOne({ _id: supplierId, organizationId: scope.organizationId, locationIds: scope.locationId, kinds: "supplier" }).session(session);
    if (!party) throw new CommandError(404, "Supplier not found");
    const purchases = await PharmacyPurchase.find({ organizationId: scope.organizationId, locationId: scope.locationId, supplierId, status: "posted" }).limit(1001).session(session);
    // Keep supplier events strictly isolated from customer receivable/receipt events even on dual supplier+customer parties.
    const events = await PharmacyCashEvent.find({ organizationId: scope.organizationId, locationId: scope.locationId, partyId: supplierId, kind: { $in: [...SUPPLIER_LEDGER_EVENT_KINDS] } }).limit(10001).session(session).lean();
    const returns = await PharmacyPurchaseReturn.find({ organizationId: scope.organizationId, locationId: scope.locationId, supplierId }).limit(10001).session(session).lean();
    const returnComplianceRows = returns.length
      ? await PharmacyPurchaseReturnCompliance.find({
          organizationId: scope.organizationId,
          locationId: scope.locationId,
          purchaseReturnId: { $in: returns.map(r => r._id) },
        }).session(session).lean()
      : [];
    const complianceByReturnId = new Map(returnComplianceRows.map((c: any) => [String(c.purchaseReturnId), c]));
    const financialNotes = await PharmacyFinancialNote.find({ organizationId: scope.organizationId, locationId: scope.locationId, partyId: supplierId, partyRole: "supplier" }).sort({ issuedAt: -1, _id: -1 }).limit(1001).session(session).lean();
    const openings = await PharmacyOpeningBalance.find({ organizationId: scope.organizationId, locationId: scope.locationId, partyId: supplierId, kind: "supplier_due" }).limit(1001).session(session);
    if (purchases.length > 1000 || events.length > 10000 || returns.length > 10000 || openings.length > 1000 || financialNotes.length > 1000) throw new CommandError(409, "Supplier statement exceeds its review bound; use a bounded report");
    const rows: any[] = [];
    for (const purchase of purchases) rows.push(await supplierPurchaseBalance(purchase, scope, session, {
      events: events.filter(event => event.allocations.some(row => String(row.purchaseId) === String(purchase._id))),
      returns: returns.filter(row => String(row.purchaseId) === String(purchase._id)),
      financialNotes: financialNotes.filter(note => String(note.sourcePurchaseId || "") === String(purchase._id)),
    }));
    const openingRows: any[] = [];
    for (const opening of openings) openingRows.push(await supplierOpeningBalance(opening, scope, session, events.filter(event => event.allocations.some(row => String(row.openingBalanceId) === String(opening._id)))));
    const sum = (key: string) => bounded([...rows, ...openingRows].reduce((sum, row) => sum + BigInt(row[key]), 0n));
    return { supplierId, supplierName: party.name, locationId: scope.locationId, currency: "INR", purchases: rows, openingBalances: openingRows, returns: returns.map(({ _id, purchaseId, returnKind, circularMode, circularDocumentNumber, expectedCreditPaise, createdAt }) => {
      const comp: any = complianceByReturnId.get(String(_id));
      return {
        id: String(_id),
        ...(purchaseId ? { purchaseId: String(purchaseId) } : {}),
        returnKind: returnKind || "purchase_linked",
        circularMode: circularMode || "standard_return",
        ...(circularDocumentNumber ? { circularDocumentNumber } : {}),
        expectedCreditPaise,
        createdAt,
        confirmedCreditPaise: bounded(events.filter(event => event.kind === "supplier_credit").flatMap(event => event.allocations).filter(row => String(row.purchaseReturnId) === String(_id)).reduce((sum, row) => sum + BigInt(row.amountPaise), 0n)),
        ...(comp ? { compliance: { documentNumber: comp.documentNumber, eWayBill: comp.eWayBill, dispatch: comp.dispatch } } : {}),
      };
    }),
      financialNotes: financialNotes.map(note => {
        const confirmed = bounded(
          events
            .filter(event => event.kind === "supplier_credit")
            .flatMap(event => event.allocations)
            .filter(row => String(row.financialNoteId || "") === String(note._id))
            .reduce((s, row) => s + BigInt(row.amountPaise), 0n),
        );
        return {
          id: String(note._id),
          noteNumber: note.noteNumber,
          noteKind: note.noteKind,
          taxTreatment: note.taxTreatment,
          reasonCategory: note.reasonCategory,
          sourcePurchaseId: note.sourcePurchaseId ? String(note.sourcePurchaseId) : undefined,
          sourceSupplierInvoiceNumber: note.sourceSupplierInvoiceNumber,
          sourceDate: note.sourceDate,
          gstRate: note.gstRate,
          baseAmountPaise: note.baseAmountPaise,
          totalPaise: note.totalPaise,
          confirmedCreditPaise: confirmed,
          remainingClaimPaise: Math.max(0, note.totalPaise - confirmed),
          reason: note.reason,
          referenceNumber: note.referenceNumber,
          issuedAt: note.issuedAt,
        };
      }),
      totals: { openingDuePaise: bounded(openingRows.reduce((sum, row) => sum + BigInt(row.payablePaise), 0n)), payablePaise: sum("payablePaise"), confirmedCreditPaise: sum("confirmedCreditPaise"), pendingCreditPaise: sum("pendingCreditPaise"), paidPaise: sum("paidPaise"), supplierRefundedPaise: sum("supplierRefundedPaise"), duePaise: sum("duePaise"), supplierRefundReceivablePaise: sum("supplierRefundReceivablePaise") } };
  }, { readConcern: { level: "snapshot" } });
}
export async function readCustomerStatement(
  req: FastifyRequest,
  rawId: string,
  locationIdOrOpts: unknown,
) {
  const opts =
    locationIdOrOpts && typeof locationIdOrOpts === "object"
      ? (locationIdOrOpts as { locationId?: unknown; startDate?: unknown; endDate?: unknown })
      : { locationId: locationIdOrOpts };
  const scope = await purchaseScope(req, opts.locationId), customerId = identifier(rawId);
  const startDate = opts.startDate !== undefined && String(opts.startDate).trim() ? calendarDate(opts.startDate) : undefined;
  const endDate = opts.endDate !== undefined && String(opts.endDate).trim() ? calendarDate(opts.endDate) : undefined;
  return withTransaction(async session => {
    const party = await PharmacyParty.findOne({ _id: customerId, organizationId: scope.organizationId, locationIds: scope.locationId, kinds: "customer" }).session(session);
    if (!party) throw new CommandError(404, "Customer not found");
    const ledger = await loadCustomerLedgerSnapshot({
      organizationId: scope.organizationId,
      locationId: scope.locationId,
      customerId,
      creditPolicy: party.creditPolicy,
      session,
      ...(startDate ? { startDate } : {}),
      ...(endDate ? { endDate } : {}),
    });
    return {
      customerId,
      customerName: party.name,
      customerType: party.customerType || "retail",
      partyRevision: party.revision,
      gstin: party.gstin,
      stateCode: party.stateCode,
      licence: party.licence,
      locationId: scope.locationId,
      currency: "INR",
      gstStatementNotice: "Statement of Account only — not a consolidated GST tax invoice (CGST Rule 46 requires individual tax invoices per supply).",
      ...ledger,
    };
  }, { readConcern: { level: "snapshot" } });
}

export async function getCustomerStatementPdfData(req: FastifyRequest, rawId: string) {
  const q = (req.query || {}) as { locationId?: unknown; startDate?: unknown; endDate?: unknown };
  const statement = await readCustomerStatement(req, rawId, q);
  const safeName = String(statement.customerName || "CUSTOMER").replace(/[^A-Za-z0-9._-]+/g, "_");
  return {
    filename: `${safeName}_statement.pdf`,
    buffer: buildCustomerStatementPdf(statement),
  };
}
export async function recoverSettlement(req: FastifyRequest, locationId: unknown, key: string) {
  const scope = await purchaseScope(req, locationId);
  if (!/^[a-zA-Z0-9_-]{8,100}$/.test(key)) throw new CommandError(400, "Invalid settlement reference");
  const record = await OperationReceipt.findOne({ scope: operationScope(scope), key }).select("+responseCiphertext").lean();
  if (!record?.resultId || !record.responseCiphertext) throw new CommandError(404, "No committed settlement is visible. Keep the same reference.");
  let saved: any; try { saved = JSON.parse(decryptField(record.responseCiphertext)); } catch { throw new CommandError(409, "Settlement result needs review"); }
  if (saved.actorId !== scope.actorId) throw new CommandError(404, "No settlement is visible for this operator");
  if (saved.version !== 1 || saved.data?.eventId !== String(record.resultId)) throw new CommandError(409, "Settlement evidence needs review");
  const isSupplier = ["supplier_credit", "supplier_payment", "supplier_refund"].includes(saved.data.kind);
  const isRefund = saved.data.kind === "customer_refund";
  const allowed = isSupplier
    ? await pharmacyRequestAllows(req, "viewPurchases")
    : isRefund
      ? await pharmacyRequestAllows(req, "viewReturns")
      : (await pharmacyRequestAllows(req, "viewSettlements")) ||
        (await pharmacyRequestAllows(req, "viewReturns")) ||
        (await pharmacyRequestAllows(req, "sellWholesale")) ||
        (await pharmacyRequestAllows(req, "viewWholesale"));
  if (!allowed) throw new CommandError(403, "Settlement history permission is required");
  if (!await PharmacyCashEvent.exists({ _id: record.resultId, organizationId: scope.organizationId, locationId: scope.locationId })) throw new CommandError(409, "Settlement source needs review");
  return saved.data;
}
export async function recordSettlement(req: FastifyRequest, kind: SettlementKind) {
  const input = settlementInput(req.body, kind), scope = await purchaseScope(req, input.locationId), key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) throw new CommandError(428, "A stable Idempotency-Key is required for settlement");
  const isCustomerLedger = ["customer_receipt", "customer_advance", "customer_advance_adjustment", "customer_credit_allocation", "customer_pdc"].includes(kind);
  const command = await executeRecordedCommand(operationScope(scope), key, { actorId: scope.actorId, kind, ...input }, () => withTransaction(async session => {
    requireStockTransaction(session);
    const needsDrawer = ["supplier_payment", "supplier_refund", "customer_refund"].includes(kind) || (["customer_receipt", "customer_advance"].includes(kind) && input.paymentMethod === "cash");
    const optionalDrawer = ["customer_receipt", "customer_advance"].includes(kind);
    const drawer = needsDrawer ? await claimCashierDrawer(scope, "INR", session, true) : optionalDrawer ? await claimCashierDrawer(scope, "INR", session, false) : null;
    const eventId = new mongoose.Types.ObjectId(), recordedAt = new Date(), allocations: Array<{ purchaseId?: string; purchaseReturnId?: string; openingBalanceId?: string; invoiceId?: string; amountPaise: number }> = [];
    await assertAccountingDateOpen({ organizationId: scope.organizationId, locationId: scope.locationId, date: recordedAt, session, actorId: scope.actorId, reference: kind });
    if (input.sourceDate) {
      await assertAccountingDateOpen({ organizationId: scope.organizationId, locationId: scope.locationId, date: new Date(`${input.sourceDate}T12:00:00Z`), session, actorId: scope.actorId, reference: `${kind}:${input.sourceDate}` });
    }
    let partyId: string | undefined = input.supplierId ?? input.customerId, after: any;
    let sourceInvoiceId: mongoose.Types.ObjectId | undefined;
    let creditNoteId: mongoose.Types.ObjectId | undefined;
    let financialNoteId: mongoose.Types.ObjectId | undefined;
    let unallocatedAmountPaise = 0;
    let instrumentStatus: "cleared" | "pending_clearance" | undefined;

    if (kind === "customer_refund") {
      const source = await refundableInvoice(scope, input.invoiceId!, session), invoice = source.invoice;
      if (invoice.paymentRevision !== input.expectedPaymentRevision || source.balance.refundPayablePaise !== input.expectedRefundPayablePaise || input.amountPaise > source.balance.refundPayablePaise) throw new CommandError(409, "Refund payable or revision changed; review the original invoice");
      invoice.refundedPaise += input.amountPaise; invoice.paymentRevision++;
      await invoice.save({ session }); allocations.push({ invoiceId: String(invoice._id), amountPaise: input.amountPaise }); partyId = invoice.customerSnapshot?.partyId ? String(invoice.customerSnapshot.partyId) : undefined;
      after = { invoiceId: String(invoice._id), refundPayablePaise: source.balance.refundPayablePaise - input.amountPaise, refundedPaise: invoice.refundedPaise, paymentRevision: invoice.paymentRevision };
    } else if (isCustomerLedger) {
      const party = await PharmacyParty.findOneAndUpdate(
        { _id: input.customerId, organizationId: scope.organizationId, locationIds: scope.locationId, kinds: "customer" },
        { $inc: { __v: 1 } },
        { session, returnDocument: "after", timestamps: false },
      );
      if (!party) throw new CommandError(404, "Customer not found");
      partyId = String(party._id);

      if (kind === "customer_advance") {
        unallocatedAmountPaise = input.amountPaise;
        instrumentStatus = "cleared";
        after = { advanceCreditedPaise: input.amountPaise };
      } else if (kind === "customer_pdc") {
        instrumentStatus = "pending_clearance";
        let allocatedSum = 0n;
        const validatedRows: Array<{ invoiceId: string; invoiceNumber: string; amountPaise: number }> = [];
        for (const row of input.allocations) {
          const invoice = await Invoice.findOne({ _id: row.invoiceId, kind: "pharmacy", organizationId: scope.organizationId, locationId: scope.locationId, "customerSnapshot.partyId": party._id, deletedAt: null }).session(session);
          if (!invoice || invoice.currency !== "INR") throw new CommandError(404, "Customer invoice not found");
          const bal = invoiceBalancePaise(invoice, true).balancePaise;
          if (row.amountPaise > bal) throw new CommandError(409, `PDC allocation exceeds remaining due on ${invoice.invoiceNumber}`);
          allocations.push({ invoiceId: String(invoice._id), amountPaise: row.amountPaise });
          allocatedSum += BigInt(row.amountPaise);
          validatedRows.push({ invoiceId: String(invoice._id), invoiceNumber: invoice.invoiceNumber, amountPaise: row.amountPaise });
        }
        unallocatedAmountPaise = Number(BigInt(input.amountPaise) - allocatedSum);
        after = { status: "pending_clearance", intendedInvoices: validatedRows, unallocatedAmountPaise };
      } else if (kind === "customer_receipt" || kind === "customer_advance_adjustment") {
        if (kind === "customer_advance_adjustment") {
          const snap = await loadCustomerLedgerSnapshot({
            organizationId: scope.organizationId,
            locationId: scope.locationId,
            customerId: partyId,
            creditPolicy: party.creditPolicy,
            session,
            asOf: recordedAt,
          });
          if (input.amountPaise > snap.creditSummary.advanceBalancePaise) {
            throw new CommandError(409, `Insufficient customer advance balance (available ${snap.creditSummary.advanceBalancePaise} paise)`);
          }
        } else {
          instrumentStatus = "cleared";
        }
        let allocatedSum = 0n;
        const settledInvoices: Array<{ invoiceId: string; invoiceNumber: string; balancePaise: number; paymentRevision: number }> = [];
        for (const row of input.allocations) {
          const invoice = await Invoice.findOne({ _id: row.invoiceId, kind: "pharmacy", organizationId: scope.organizationId, locationId: scope.locationId, "customerSnapshot.partyId": party._id, deletedAt: null }).session(session);
          if (!invoice || invoice.currency !== "INR") throw new CommandError(404, "Customer invoice not found");
          if ((invoice.paymentRevision ?? 0) !== row.expectedSettlementRevision) {
            throw new CommandError(409, `Invoice ${invoice.invoiceNumber} balance changed; refresh customer statement before settling`);
          }
          const result = appendInvoiceCollection(
            invoice,
            [{ componentId: `${key}_${row.invoiceId}`, amountPaise: row.amountPaise, paymentMethod: input.paymentMethod, referenceNumber: input.referenceNumber, notes: input.reviewReference }],
            { key: `${key}:${invoice._id}`, actorId: scope.actorId, cashEventId: eventId, paidAt: recordedAt, strictLedger: true },
          );
          invoice.paymentRevision = (invoice.paymentRevision ?? 0) + 1;
          await invoice.save({ session });
          allocations.push({ invoiceId: String(invoice._id), amountPaise: row.amountPaise });
          allocatedSum += BigInt(row.amountPaise);
          settledInvoices.push({ invoiceId: String(invoice._id), invoiceNumber: invoice.invoiceNumber, balancePaise: result.balancePaise, paymentRevision: invoice.paymentRevision });
        }
        if (kind === "customer_advance_adjustment" && allocatedSum !== BigInt(input.amountPaise)) {
          throw new CommandError(400, "Customer advance adjustment must be allocated in full across open invoices");
        }
        unallocatedAmountPaise = Number(BigInt(input.amountPaise) - allocatedSum);
        after = { invoices: settledInvoices, unallocatedAmountPaise };
      } else if (kind === "customer_credit_allocation") {
        if (input.creditNoteId) {
          const creditNote = await InvoiceCreditNote.findOne({ _id: input.creditNoteId, organizationId: scope.organizationId, locationId: scope.locationId }).session(session);
          if (!creditNote) throw new CommandError(404, "Credit note not found");
          const srcInvoice = await Invoice.findOne({ _id: creditNote.invoiceId, kind: "pharmacy", organizationId: scope.organizationId, locationId: scope.locationId, "customerSnapshot.partyId": party._id, deletedAt: null }).session(session);
          if (!srcInvoice || srcInvoice.currency !== "INR") throw new CommandError(404, "Credit note source invoice not found for this customer");
          const priorNoteAllocations = await PharmacyCashEvent.find({ organizationId: scope.organizationId, locationId: scope.locationId, kind: "customer_credit_allocation", creditNoteId: creditNote._id }).limit(1001).session(session).lean();
          const usedFromNote = priorNoteAllocations.reduce((s, e) => s + BigInt(e.amountPaise), 0n);
          const srcBalance = invoiceBalancePaise(srcInvoice, true);
          const maxFromNote = Math.max(0, creditNote.payablePaise - Number(usedFromNote));
          const maxTransferable = Math.min(maxFromNote, srcBalance.refundPayablePaise);
          if (input.amountPaise > maxTransferable) {
            throw new CommandError(409, `Credit note available balance (${maxTransferable} paise) is smaller than requested allocation`);
          }
          srcInvoice.creditAdjustedOutPaise = (srcInvoice.creditAdjustedOutPaise ?? 0) + input.amountPaise;
          srcInvoice.paymentRevision = (srcInvoice.paymentRevision ?? 0) + 1;
          await srcInvoice.save({ session });
          sourceInvoiceId = srcInvoice._id;
          creditNoteId = creditNote._id;

          const targetSummaries: Array<{ invoiceId: string; invoiceNumber: string; balancePaise: number; paymentRevision: number }> = [];
          for (const row of input.allocations) {
            if (row.invoiceId === String(srcInvoice._id)) {
              throw new CommandError(400, "Cannot allocate an invoice's own credit note back onto the same source invoice");
            }
            const target = await Invoice.findOne({ _id: row.invoiceId, kind: "pharmacy", organizationId: scope.organizationId, locationId: scope.locationId, "customerSnapshot.partyId": party._id, deletedAt: null }).session(session);
            if (!target || target.currency !== "INR") throw new CommandError(404, "Target customer invoice not found");
            if ((target.paymentRevision ?? 0) !== row.expectedSettlementRevision) {
              throw new CommandError(409, `Invoice ${target.invoiceNumber} balance changed; refresh before allocating credit note`);
            }
            const targetBal = invoiceBalancePaise(target, true);
            if (row.amountPaise > targetBal.balancePaise) {
              throw new CommandError(409, `Credit allocation exceeds remaining balance on ${target.invoiceNumber}`);
            }
            target.creditAdjustedInPaise = (target.creditAdjustedInPaise ?? 0) + row.amountPaise;
            target.paymentRevision = (target.paymentRevision ?? 0) + 1;
            const nextBal = targetBal.balancePaise - row.amountPaise;
            target.balanceDue = nextBal / 100;
            target.status = nextBal === 0 ? "paid" : target.amountPaid > 0 ? "partially_paid" : "unpaid";
            await target.save({ session });
            allocations.push({ invoiceId: String(target._id), amountPaise: row.amountPaise });
            targetSummaries.push({ invoiceId: String(target._id), invoiceNumber: target.invoiceNumber, balancePaise: nextBal, paymentRevision: target.paymentRevision });
          }
          after = { creditNoteNumber: creditNote.creditNoteNumber, sourceInvoiceId: String(srcInvoice._id), sourceRefundPayablePaise: srcBalance.refundPayablePaise - input.amountPaise, targetInvoices: targetSummaries };
        } else {
          const finNote = await PharmacyFinancialNote.findOne({
            _id: input.financialNoteId,
            organizationId: scope.organizationId,
            locationId: scope.locationId,
            partyId: party._id,
            partyRole: "customer",
            noteKind: "credit_note",
          }).session(session);
          if (!finNote) throw new CommandError(404, "Financial credit note not found for this customer");
          const priorNoteAllocations = await PharmacyCashEvent.find({
            organizationId: scope.organizationId,
            locationId: scope.locationId,
            kind: "customer_credit_allocation",
            financialNoteId: finNote._id,
          }).limit(1001).session(session).lean();
          const usedFromNote = priorNoteAllocations.reduce((s, e) => s + BigInt(e.amountPaise), 0n);
          const available = Math.max(0, finNote.unallocatedPaise - Number(usedFromNote));
          if (input.amountPaise > available) {
            throw new CommandError(409, `Financial credit note available balance (${available} paise) is smaller than requested allocation`);
          }
          financialNoteId = finNote._id;
          sourceInvoiceId = finNote.sourceInvoiceId ?? undefined;
          const targetSummaries: Array<{ invoiceId: string; invoiceNumber: string; balancePaise: number; paymentRevision: number }> = [];
          for (const row of input.allocations) {
            const target = await Invoice.findOne({ _id: row.invoiceId, kind: "pharmacy", organizationId: scope.organizationId, locationId: scope.locationId, "customerSnapshot.partyId": party._id, deletedAt: null }).session(session);
            if (!target || target.currency !== "INR") throw new CommandError(404, "Target customer invoice not found");
            if ((target.paymentRevision ?? 0) !== row.expectedSettlementRevision) {
              throw new CommandError(409, `Invoice ${target.invoiceNumber} balance changed; refresh before allocating financial credit note`);
            }
            const targetBal = invoiceBalancePaise(target, true);
            if (row.amountPaise > targetBal.balancePaise) {
              throw new CommandError(409, `Credit allocation exceeds remaining balance on ${target.invoiceNumber}`);
            }
            target.creditAdjustedInPaise = (target.creditAdjustedInPaise ?? 0) + row.amountPaise;
            target.paymentRevision = (target.paymentRevision ?? 0) + 1;
            const nextBal = targetBal.balancePaise - row.amountPaise;
            target.balanceDue = nextBal / 100;
            target.status = nextBal === 0 ? "paid" : target.amountPaid > 0 ? "partially_paid" : "unpaid";
            await target.save({ session });
            allocations.push({ invoiceId: String(target._id), amountPaise: row.amountPaise });
            targetSummaries.push({ invoiceId: String(target._id), invoiceNumber: target.invoiceNumber, balancePaise: nextBal, paymentRevision: target.paymentRevision });
          }
          after = { financialNoteNumber: finNote.noteNumber, remainingUnallocatedPaise: available - input.amountPaise, targetInvoices: targetSummaries };
        }
      }
    } else {
      if (!await PharmacyParty.exists({ _id: input.supplierId, organizationId: scope.organizationId, locationIds: scope.locationId, kinds: "supplier" }).session(session)) throw new CommandError(404, "Supplier not found");
      if (input.sourceDate && input.sourceDate > locationDateKey(recordedAt, await getLocationTimezone(scope.locationId))) throw new CommandError(400, "Supplier credit evidence cannot be dated in the future");
      const purchases = new Map<string, { purchase: any; opening: boolean; expected: number; allocated: number }>();
      for (const row of input.allocations) {
        let purchaseId = row.purchaseId;
        if (row.openingBalanceId) {
          const opening = await PharmacyOpeningBalance.findOne({ _id: row.openingBalanceId, organizationId: scope.organizationId, locationId: scope.locationId, partyId: input.supplierId, kind: "supplier_due" }).session(session);
          if (!opening) throw new CommandError(404, "Supplier opening balance source not found");
          const mapKey = `opening:${opening._id}`;
          let state = purchases.get(mapKey);
          if (!state) { state = { purchase: opening, opening: true, expected: row.expectedSettlementRevision, allocated: 0 }; purchases.set(mapKey, state); }
          if (state.expected !== row.expectedSettlementRevision || opening.settlementRevision !== row.expectedSettlementRevision) throw new CommandError(409, "Supplier opening settlement changed; refresh the statement");
          state.allocated += row.amountPaise; allocations.push({ openingBalanceId: String(opening._id), amountPaise: row.amountPaise }); continue;
        }
        if (kind === "supplier_credit") {
          if (row.financialNoteId) {
            const note = await PharmacyFinancialNote.findOne({
              _id: row.financialNoteId,
              organizationId: scope.organizationId,
              locationId: scope.locationId,
              partyId: input.supplierId,
              partyRole: "supplier",
            }).session(session);
            if (!note) throw new CommandError(404, "Supplier financial note source not found");
            purchaseId = note.sourcePurchaseId ? String(note.sourcePurchaseId) : row.purchaseId;
            if (!purchaseId) {
              throw new CommandError(400, "Select a target posted supplier bill to apply this unlinked supplier financial note");
            }
            const prior = await PharmacyCashEvent.find({ organizationId: scope.organizationId, locationId: scope.locationId, kind: "supplier_credit", "allocations.financialNoteId": note._id }).limit(1001).session(session).lean();
            const confirmed = prior.flatMap(event => event.allocations).filter(allocation => String(allocation.financialNoteId) === String(note._id)).reduce((sum, allocation) => sum + BigInt(allocation.amountPaise), 0n);
            if (prior.length > 1000 || confirmed + BigInt(row.amountPaise) > BigInt(note.totalPaise)) throw new CommandError(409, "Supplier credit exceeds the remaining financial note claim");
          } else {
            const returned = await PharmacyPurchaseReturn.findOne({ _id: row.purchaseReturnId, organizationId: scope.organizationId, locationId: scope.locationId, supplierId: input.supplierId }).session(session);
            if (!returned) throw new CommandError(404, "Supplier return source not found");
            purchaseId = returned.purchaseId ? String(returned.purchaseId) : row.purchaseId;
            if (!purchaseId) {
              throw new CommandError(400, "Select a target posted supplier bill to apply this unlinked expiry return");
            }
            const prior = await PharmacyCashEvent.find({ organizationId: scope.organizationId, locationId: scope.locationId, kind: "supplier_credit", "allocations.purchaseReturnId": returned._id }).limit(1001).session(session).lean();
            const confirmed = prior.flatMap(event => event.allocations).filter(allocation => String(allocation.purchaseReturnId) === String(returned._id)).reduce((sum, allocation) => sum + BigInt(allocation.amountPaise), 0n);
            if (prior.length > 1000 || confirmed + BigInt(row.amountPaise) > BigInt(returned.expectedCreditPaise)) throw new CommandError(409, "Supplier credit exceeds the remaining expected return credit");
          }
        }
        let state = purchases.get(purchaseId!);
        if (!state) {
          const purchase = await PharmacyPurchase.findOne({ _id: purchaseId, organizationId: scope.organizationId, locationId: scope.locationId, supplierId: input.supplierId, status: "posted" }).session(session);
          if (!purchase) throw new CommandError(404, "Supplier payable not found");
          state = { purchase, opening: false, expected: row.expectedSettlementRevision, allocated: 0 }; purchases.set(purchaseId!, state);
        }
        if (state.expected !== row.expectedSettlementRevision || state.purchase.settlementRevision !== row.expectedSettlementRevision) throw new CommandError(409, "Supplier settlement changed; refresh the statement");
        state.allocated += row.amountPaise;
        allocations.push({
          purchaseId,
          ...(kind === "supplier_credit"
            ? row.financialNoteId
              ? { financialNoteId: row.financialNoteId }
              : { purchaseReturnId: row.purchaseReturnId }
            : {}),
          amountPaise: row.amountPaise,
        });
      }
      for (const state of purchases.values()) {
        const balance = state.opening ? await supplierOpeningBalance(state.purchase, scope, session) : await supplierPurchaseBalance(state.purchase, scope, session);
        if (kind === "supplier_payment" && state.allocated > balance.duePaise || kind === "supplier_refund" && state.allocated > balance.supplierRefundReceivablePaise || kind === "supplier_credit" && state.allocated > balance.payablePaise - balance.confirmedCreditPaise) throw new CommandError(409, "Supplier allocation exceeds its exact payable, credit basis or refund receivable");
        state.purchase.settlementRevision++; await state.purchase.save({ session });
      }
      after = { purchases: [...purchases.values()].map(state => ({ ...(state.opening ? { openingBalanceId: String(state.purchase._id) } : { purchaseId: String(state.purchase._id) }), settlementRevision: state.purchase.settlementRevision })) };
    }
    const financialYear = indiaFinancialYear(input.sourceDate ? new Date(`${input.sourceDate}T12:00:00Z`) : recordedAt).label;
    const direction =
      ["supplier_credit", "customer_pdc", "customer_advance_adjustment", "customer_credit_allocation"].includes(kind)
        ? "none"
        : ["supplier_refund", "customer_receipt", "customer_advance"].includes(kind)
          ? "in"
          : "out";
    await createWithSession(PharmacyCashEvent, {
      _id: eventId,
      organizationId: scope.organizationId,
      locationId: scope.locationId,
      partyId,
      invoiceId: input.invoiceId,
      sourceInvoiceId,
      creditNoteId,
      ...(financialNoteId ? { financialNoteId } : {}),
      actorId: scope.actorId,
      kind,
      ...(drawer ? { shiftId: drawer._id, drawerCode: drawer.drawerCode, drawerOwnerId: drawer.cashierId } : {}),
      direction,
      amountPaise: input.amountPaise,
      unallocatedAmountPaise,
      paymentMethod: input.paymentMethod,
      ...(instrumentStatus ? { instrumentStatus } : {}),
      ...(input.chequeDate ? { chequeDate: input.chequeDate } : {}),
      ...(input.bankName ? { bankName: input.bankName } : {}),
      currency: "INR",
      referenceNumber: input.referenceNumber,
      normalizedReference: input.normalizedReference,
      financialYear,
      sourceDate: input.sourceDate,
      reviewReference: input.reviewReference,
      evidenceMode: "staff_confirmed_manual",
      operationKey: key,
      recordedAt,
      allocations,
    }, session);
    if (drawer) await drawerLedger(drawer, session);
    await createWithSession(AuditLog, { organizationId: scope.organizationId, userId: scope.actorId, action: "PHARMACY_SETTLEMENT_RECORDED", category: "BILLING", targetModel: "PharmacyCashEvent", targetId: eventId, details: { kind, amountPaise: input.amountPaise, unallocatedAmountPaise, partyId, allocations, referenceNumber: input.referenceNumber, shiftId: drawer?._id } }, session);
    await pinPharmacyContinuityLocation(scope.locationId, session);
    const data = { eventId: String(eventId), locationId: scope.locationId, partyId, invoiceId: input.invoiceId, kind, shiftId: drawer ? String(drawer._id) : undefined, drawerCode: drawer?.drawerCode, amountPaise: input.amountPaise, unallocatedAmountPaise, instrumentStatus, chequeDate: input.chequeDate, bankName: input.bankName, currency: "INR", paymentMethod: input.paymentMethod, referenceNumber: input.referenceNumber, sourceDate: input.sourceDate, recordedAt, allocations, after, requestKey: key };
    const saved = await OperationReceipt.updateOne({ scope: operationScope(scope), key }, { $set: { responseCiphertext: JSON.stringify({ version: 1, actorId: scope.actorId, data }) } }).session(session);
    if (saved.matchedCount !== 1) throw new CommandError(409, "Settlement reservation changed; keep the same reference");
    return String(eventId);
  }), { writeConcern: { w: "majority" } });
  return { ...await recoverSettlement(req, input.locationId, key), replayed: command.replayed };
}

export async function resolveCustomerPdc(req: FastifyRequest, rawCustomerId: string, rawPdcId: string, action: "clear" | "bounce") {
  const input = pdcResolutionInput(req.body, action), scope = await purchaseScope(req, input.locationId);
  const customerId = identifier(rawCustomerId), pdcId = identifier(rawPdcId);
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) {
    throw new CommandError(428, "A stable Idempotency-Key is required to update cheque status");
  }

  const command = await executeRecordedCommand(operationScope(scope), key, { actorId: scope.actorId, customerId, pdcId, action, ...input }, () => withTransaction(async session => {
    requireStockTransaction(session);
    const party = await PharmacyParty.findOneAndUpdate(
      { _id: customerId, organizationId: scope.organizationId, locationIds: scope.locationId, kinds: "customer" },
      { $inc: { __v: 1 } },
      { session, returnDocument: "after", timestamps: false },
    );
    if (!party) throw new CommandError(404, "Customer not found");

    const pdc = await PharmacyCashEvent.findOne({
      _id: pdcId,
      organizationId: scope.organizationId,
      locationId: scope.locationId,
      partyId: customerId,
      kind: "customer_pdc",
    }).session(session);
    if (!pdc) throw new CommandError(404, "Post-dated cheque record not found");

    const existingResolution = await PharmacyCashEvent.findOne({
      organizationId: scope.organizationId,
      resolvedPdcId: pdc._id,
    }).session(session).lean();
    if (existingResolution) {
      throw new CommandError(409, `Cheque ${pdc.referenceNumber} has already been marked ${existingResolution.instrumentStatus}`);
    }

    const eventId = new mongoose.Types.ObjectId(), recordedAt = new Date();
    await assertAccountingDateOpen({ organizationId: scope.organizationId, locationId: scope.locationId, date: recordedAt, session, actorId: scope.actorId, reference: `pdc_${action}:${pdcId}` });
    const financialYear = indiaFinancialYear(recordedAt).label;

    if (action === "bounce") {
      await createWithSession(PharmacyCashEvent, {
        _id: eventId,
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        partyId: customerId,
        actorId: scope.actorId,
        kind: "customer_cheque_bounce",
        resolvedPdcId: pdc._id,
        direction: "none",
        amountPaise: pdc.amountPaise,
        unallocatedAmountPaise: 0,
        paymentMethod: "cheque",
        instrumentStatus: "bounced",
        chequeDate: pdc.chequeDate,
        bankName: pdc.bankName,
        bounceReason: input.bounceReason,
        currency: "INR",
        referenceNumber: pdc.referenceNumber,
        normalizedReference: pdc.normalizedReference,
        financialYear,
        reviewReference: input.reviewReference,
        evidenceMode: "staff_confirmed_manual",
        operationKey: key,
        recordedAt,
        allocations: [],
      }, session);
      await createWithSession(AuditLog, {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_SETTLEMENT_RECORDED",
        category: "BILLING",
        targetModel: "PharmacyCashEvent",
        targetId: eventId,
        details: { kind: "customer_cheque_bounce", resolvedPdcId: String(pdc._id), partyId: customerId, amountPaise: pdc.amountPaise, bounceReason: input.bounceReason },
      }, session);
      await pinPharmacyContinuityLocation(scope.locationId, session);
      const data = { eventId: String(eventId), locationId: scope.locationId, partyId: customerId, kind: "customer_cheque_bounce", resolvedPdcId: String(pdc._id), amountPaise: pdc.amountPaise, paymentMethod: "cheque", instrumentStatus: "bounced", bounceReason: input.bounceReason, referenceNumber: pdc.referenceNumber, recordedAt, currency: "INR", allocations: [], requestKey: key };
      const saved = await OperationReceipt.updateOne({ scope: operationScope(scope), key }, { $set: { responseCiphertext: JSON.stringify({ version: 1, actorId: scope.actorId, data }) } }).session(session);
      if (saved.matchedCount !== 1) throw new CommandError(409, "PDC resolution reservation changed");
      return String(eventId);
    }

    const clearInput = input as Exclude<typeof input, { bounceReason: string }>;
    const drawer = await claimCashierDrawer(scope, "INR", session, false);
    const requestedAllocations: Array<{ invoiceId: string; amountPaise: number; expectedPaymentRevision?: number }> =
      clearInput.allocations ?? (pdc.allocations || []).map((row: any) => ({ invoiceId: String(row.invoiceId), amountPaise: Number(row.amountPaise) }));
    const allocTotal = requestedAllocations.reduce((s, r) => s + BigInt(r.amountPaise), 0n);
    if (allocTotal > BigInt(pdc.amountPaise)) {
      throw new CommandError(400, "PDC clearance allocations exceed cheque amount");
    }

    const appliedAllocations: Array<{ invoiceId: string; amountPaise: number }> = [];
    const settledInvoices: Array<{ invoiceId: string; invoiceNumber: string; balancePaise: number; paymentRevision: number }> = [];
    let appliedSum = 0n;

    for (const row of requestedAllocations) {
      const invoice = await Invoice.findOne({ _id: row.invoiceId, kind: "pharmacy", organizationId: scope.organizationId, locationId: scope.locationId, "customerSnapshot.partyId": party._id, deletedAt: null }).session(session);
      if (!invoice || invoice.currency !== "INR") throw new CommandError(404, "Target invoice for PDC clearance not found");
      if (row.expectedPaymentRevision !== undefined && (invoice.paymentRevision ?? 0) !== row.expectedPaymentRevision) {
        throw new CommandError(409, `Invoice ${invoice.invoiceNumber} changed; review PDC allocations before clearing`);
      }
      const bal = invoiceBalancePaise(invoice, true).balancePaise;
      const toApply = clearInput.excessToAdvance ? Math.min(row.amountPaise, bal) : row.amountPaise;
      if (toApply > bal) {
        throw new CommandError(409, `Cheque allocation (${row.amountPaise} paise) exceeds remaining balance on ${invoice.invoiceNumber}`);
      }
      if (toApply > 0) {
        const res = appendInvoiceCollection(
          invoice,
          [{ componentId: `${key}_${row.invoiceId}`, amountPaise: toApply, paymentMethod: "cheque", referenceNumber: `${pdc.referenceNumber} / ${clearInput.clearanceReference}`, notes: clearInput.reviewReference }],
          { key: `${key}:${invoice._id}`, actorId: scope.actorId, cashEventId: eventId, paidAt: recordedAt, strictLedger: true },
        );
        invoice.paymentRevision = (invoice.paymentRevision ?? 0) + 1;
        await invoice.save({ session });
        appliedAllocations.push({ invoiceId: String(invoice._id), amountPaise: toApply });
        appliedSum += BigInt(toApply);
        settledInvoices.push({ invoiceId: String(invoice._id), invoiceNumber: invoice.invoiceNumber, balancePaise: res.balancePaise, paymentRevision: invoice.paymentRevision });
      }
    }

    const unallocatedAmountPaise = Number(BigInt(pdc.amountPaise) - appliedSum);
    await createWithSession(PharmacyCashEvent, {
      _id: eventId,
      organizationId: scope.organizationId,
      locationId: scope.locationId,
      partyId: customerId,
      actorId: scope.actorId,
      kind: "customer_receipt",
      resolvedPdcId: pdc._id,
      ...(drawer ? { shiftId: drawer._id, drawerCode: drawer.drawerCode, drawerOwnerId: drawer.cashierId } : {}),
      direction: "in",
      amountPaise: pdc.amountPaise,
      unallocatedAmountPaise,
      paymentMethod: "cheque",
      instrumentStatus: "cleared",
      chequeDate: pdc.chequeDate,
      bankName: pdc.bankName,
      clearanceReference: clearInput.clearanceReference,
      currency: "INR",
      referenceNumber: pdc.referenceNumber,
      normalizedReference: pdc.normalizedReference,
      financialYear,
      reviewReference: clearInput.reviewReference,
      evidenceMode: "staff_confirmed_manual",
      operationKey: key,
      recordedAt,
      allocations: appliedAllocations,
    }, session);
    if (drawer) await drawerLedger(drawer, session);
    await createWithSession(AuditLog, {
      organizationId: scope.organizationId,
      userId: scope.actorId,
      action: "PHARMACY_SETTLEMENT_RECORDED",
      category: "BILLING",
      targetModel: "PharmacyCashEvent",
      targetId: eventId,
      details: { kind: "customer_receipt", resolvedPdcId: String(pdc._id), partyId: customerId, amountPaise: pdc.amountPaise, unallocatedAmountPaise, allocations: appliedAllocations, clearanceReference: clearInput.clearanceReference },
    }, session);
    await pinPharmacyContinuityLocation(scope.locationId, session);
    const data = { eventId: String(eventId), locationId: scope.locationId, partyId: customerId, kind: "customer_receipt", resolvedPdcId: String(pdc._id), shiftId: drawer ? String(drawer._id) : undefined, drawerCode: drawer?.drawerCode, amountPaise: pdc.amountPaise, unallocatedAmountPaise, paymentMethod: "cheque", instrumentStatus: "cleared", clearanceReference: clearInput.clearanceReference, referenceNumber: pdc.referenceNumber, recordedAt, currency: "INR", allocations: appliedAllocations, after: { invoices: settledInvoices, unallocatedAmountPaise }, requestKey: key };
    const saved = await OperationReceipt.updateOne({ scope: operationScope(scope), key }, { $set: { responseCiphertext: JSON.stringify({ version: 1, actorId: scope.actorId, data }) } }).session(session);
    if (saved.matchedCount !== 1) throw new CommandError(409, "PDC clearance reservation changed");
    return String(eventId);
  }), { writeConcern: { w: "majority" } });

  return { ...await recoverSettlement(req, input.locationId, key), replayed: command.replayed };
}

export async function recordBeatCollection(req: FastifyRequest) {
  const raw = object(req.body, ["locationId", "routeBeat", "paymentMethod", "reviewReference", "entries"]);
  if (!await pharmacyRequestAllows(req, "collect") && !await pharmacyRequestAllows(req, "settle")) throw new CommandError(403, "Collection permission is required for beat collection");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new CommandError(400, "Beat collection payload is required");
  }
  const locationId = identifier(raw.locationId);
  const scope = await purchaseScope(req, locationId);
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) {
    throw new CommandError(428, "A stable Idempotency-Key is required for beat collection");
  }
  const paymentMethod = String(raw.paymentMethod || "cash") as "cash" | "upi" | "card" | "bank" | "neft_rtgs" | "cheque";
  if (!["cash", "upi", "card", "bank", "neft_rtgs"].includes(paymentMethod)) {
    throw new CommandError(400, "Use the customer PDC workflow for cheques; beat collections require confirmed cash or bank receipts");
  }
  const reviewReference = typeof raw.reviewReference === "string" ? raw.reviewReference.trim() : "";
  if (reviewReference.length < 3 || reviewReference.length > 200) {
    throw new CommandError(400, "Beat collection review reference must be 3 to 200 characters");
  }
  const routeBeat = typeof raw.routeBeat === "string" && raw.routeBeat.trim() ? raw.routeBeat.trim().slice(0, 100) : undefined;
  const rawEntries = Array.isArray(raw.entries) ? raw.entries : [];
  if (!rawEntries.length || rawEntries.length > 50) {
    throw new CommandError(400, "Beat collection requires 1 to 50 customer entries");
  }
  const entries = rawEntries.map((entry: any, idx: number) => {
    object(entry, ["customerId", "amountPaise", "referenceNumber"]);
    const customerId = identifier(entry?.customerId);
    const amountPaise = entry?.amountPaise;
    const referenceNumber = typeof entry?.referenceNumber === "string" ? entry.referenceNumber.trim() : "";
    if (!Number.isSafeInteger(amountPaise) || amountPaise < 1 || amountPaise > 100_000_000) {
      throw new CommandError(400, `Beat entry ${idx + 1} requires a positive paise amount`);
    }
    if (referenceNumber.length < 2 || referenceNumber.length > 100) {
      throw new CommandError(400, `Beat entry ${idx + 1} requires a payment/receipt reference`);
    }
    return { customerId, amountPaise, referenceNumber };
  });

  const command = await executeRecordedCommand(
    `pharmacy-beat:${scope.organizationId}:${scope.locationId}`,
    key,
    { actorId: scope.actorId, locationId, routeBeat, paymentMethod, reviewReference, entries },
    () =>
      withTransaction(async session => {
        requireStockTransaction(session);
        const recordedAt = new Date();
        const financialYear = indiaFinancialYear(recordedAt).label;
        const drawer = await claimCashierDrawer(scope, "INR", session, paymentMethod === "cash");

        let totalCollectedPaise = 0;
        const results: Array<{ customerId: string; customerName: string; eventId: string; amountPaise: number; unallocatedAmountPaise: number }> = [];

        for (let i = 0; i < entries.length; i++) {
          const item = entries[i];
          const party = await PharmacyParty.findOneAndUpdate(
            { _id: item.customerId, organizationId: scope.organizationId, locationIds: scope.locationId, kinds: "customer", archived: false },
            { $inc: { __v: 1 } },
            { session, returnDocument: "after", timestamps: false },
          );
          if (!party) throw new CommandError(404, "Beat customer not found at this branch");
          const normalizedRef = item.referenceNumber.normalize("NFKC").toUpperCase().replace(/\s+/g, "");
          if (await PharmacyCashEvent.exists({ organizationId: scope.organizationId, partyId: party._id, kind: "customer_receipt", financialYear, normalizedReference: normalizedRef }).session(session)) throw new CommandError(409, "This customer receipt reference is already recorded; recover the original collection");

          const openInvoices = await Invoice.find({
            organizationId: scope.organizationId,
            locationId: scope.locationId,
            kind: "pharmacy",
            "customerSnapshot.partyId": party._id,
            deletedAt: null,
            status: { $in: ["unpaid", "partially_paid"] },
          })
            .sort({ issuedAt: 1, _id: 1 })
            .limit(201)
            .session(session);
          if (openInvoices.length > 200) throw new CommandError(409, "Customer has more than 200 open invoices; settle from the customer statement before using FIFO collection");

          let remaining = item.amountPaise;
          const eventId = new mongoose.Types.ObjectId();
          const allocations: Array<{ invoiceId: mongoose.Types.ObjectId; amountPaise: number }> = [];

          for (const inv of openInvoices) {
            if (remaining <= 0) break;
            const bal = invoiceBalancePaise(inv, true).balancePaise;
            const toApply = Math.min(remaining, bal);
            if (toApply > 0) {
              appendInvoiceCollection(
                inv,
                [{ componentId: `${key}_${i}_${inv._id}`, amountPaise: toApply, paymentMethod, referenceNumber: item.referenceNumber, notes: routeBeat ? `Beat ${routeBeat}: ${reviewReference}` : reviewReference }],
                { key: `${key}:${i}:${inv._id}`, actorId: scope.actorId, cashEventId: eventId, paidAt: recordedAt, strictLedger: true },
              );
              inv.paymentRevision = (inv.paymentRevision ?? 0) + 1;
              await inv.save({ session });
              allocations.push({ invoiceId: inv._id, amountPaise: toApply });
              remaining -= toApply;
            }
          }

          await createWithSession(
            PharmacyCashEvent,
            {
              _id: eventId,
              organizationId: scope.organizationId,
              locationId: scope.locationId,
              partyId: party._id,
              actorId: scope.actorId,
              ...(drawer ? { shiftId: drawer._id, drawerCode: drawer.drawerCode } : {}),
              kind: "customer_receipt",
              direction: "in",
              amountPaise: item.amountPaise,
              unallocatedAmountPaise: remaining,
              paymentMethod,
              instrumentStatus: "cleared",
              currency: "INR",
              referenceNumber: item.referenceNumber,
              normalizedReference: normalizedRef,
              financialYear,
              reviewReference,
              evidenceMode: "staff_confirmed_manual",
              operationKey: `${key}:${i}`,
              recordedAt,
              notes: routeBeat ? `Beat collection (${routeBeat})` : "Beat bulk collection",
              allocations,
            },
            session,
          );
          totalCollectedPaise += item.amountPaise;
          results.push({
            customerId: String(party._id),
            customerName: party.name,
            eventId: String(eventId),
            amountPaise: item.amountPaise,
            unallocatedAmountPaise: remaining,
          });
        }

        if (drawer) await drawerLedger(drawer, session);
        await createWithSession(
          AuditLog,
          {
            organizationId: scope.organizationId,
            userId: scope.actorId,
            action: "PHARMACY_BEAT_COLLECTION_RECORDED",
            category: "BILLING",
            targetModel: "PharmacyCashEvent",
            targetId: scope.locationId,
            details: { routeBeat, paymentMethod, count: results.length, totalCollectedPaise, reviewReference },
          },
          session,
        );
        await pinPharmacyContinuityLocation(scope.locationId, session);
        return String(scope.locationId);
      }),
    { writeConcern: { w: "majority" } },
  );

  return {
    locationId: scope.locationId,
    routeBeat,
    paymentMethod,
    count: entries.length,
    totalCollectedPaise: entries.reduce((sum, e) => sum + e.amountPaise, 0),
    requestKey: key,
    replayed: command.replayed,
  };
}
