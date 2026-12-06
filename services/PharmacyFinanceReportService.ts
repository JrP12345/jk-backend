import { Invoice } from "../models/Invoice.ts";
import { InvoiceCollectionReceipt } from "../models/InvoiceCollectionReceipt.ts";
import { InvoiceCreditNote } from "../models/InvoiceCreditNote.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyPurchase } from "../models/PharmacyPurchase.ts";
import { PharmacyPurchaseReturn } from "../models/PharmacyPurchaseReturn.ts";
import { PharmacyPurchaseReturnCompliance } from "../models/PharmacyPurchaseReturnCompliance.ts";
import { PharmacyFinancialNote } from "../models/PharmacyFinancialNote.ts";
import { PharmacyOpeningBalance } from "../models/PharmacyOpeningBalance.ts";
import { PharmacyCashEvent } from "../models/PharmacyCashEvent.ts";
import { StockMovement } from "../models/StockMovement.ts";
import { Medicine } from "../models/Medicine.ts";
import { invoiceBalancePaise } from "./InvoicePaymentService.ts";
import { supplierOpeningBalance, supplierPurchaseBalance } from "./PharmacySettlementService.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { reportColumns, reportDate, requireReportBound, sourcePage, type ReportContext, type ReportResult, type ReportRow } from "./PharmacyReportTypes.ts";
import { getLocationTimezone, locationDateKey } from "../utilities/locationTime.ts";
import { classifyInvoiceOverdue } from "../utilities/pharmacyCustomerLedger.ts";

function channelDocFilter(channel?: string, includeOpening = false) {
  if (channel === "wholesale") return 4;
  if (channel === "retail") return { $in: includeOpening ? [1, 2, 3] : [1, 2] };
  return { $in: includeOpening ? [1, 2, 3, 4] : [1, 2, 4] };
}

function invoiceChannelLabel(invoice: { documentVersion?: number }) {
  return invoice.documentVersion === 4 ? "B2B" : invoice.documentVersion === 3 ? "Opening" : "B2C";
}

export async function financeReport(ctx: ReportContext): Promise<ReportResult> {
  const { input, scope, session, start, end } = ctx;
  const owner = { organizationId: scope.organizationId, locationId: scope.locationId }, after = input.cursor ? { _id: { $gt: input.cursor } } : {};
  const dates = { $gte: start, $lte: end }, query = async (model: any, filter: object, select: string): Promise<any[]> => model.find(filter).select(select).sort({ _id: 1 }).limit(input.limit + 1).maxTimeMS(5000).session(session).lean();

  if (["sales", "customer_dues", "tax"].includes(input.kind)) {
    const docVersionFilter = channelDocFilter(input.channel, input.kind === "customer_dues");
    const sources = await query(
      Invoice,
      {
        ...owner,
        kind: "pharmacy",
        deletedAt: null,
        status: { $ne: "cancelled" },
        ...(input.kind === "customer_dues"
          ? (input.channel ? { documentVersion: docVersionFilter } : {})
          : { issuedAt: dates, documentVersion: docVersionFilter }),
        ...(input.customerId ? { "customerSnapshot.partyId": input.customerId } : {}),
        ...after,
      },
      "kind invoiceNumber currency documentVersion invoiceType issuedAt creditDueAt totalAmount amountPaid balanceDue creditedPaise creditAdjustedInPaise creditAdjustedOutPaise refundedPaise customerGstin placeOfSupply customerSnapshot payments.amount payments.operationKey calculation.totals calculation.policy taxDocument.kind taxDocument.recipient.name taxDocument.recipient.gstin items.quantity items.billedQuantity items.freeQuantity items.gstRate items.scheme.label",
    );
    const { page, nextCursor } = sourcePage(sources, input); requireReportBound(page.flatMap((row: any) => row.payments || []));
    const refunds = await PharmacyCashEvent.find({ ...owner, kind: "customer_refund", domain: "pharmacy", invoiceId: { $in: page.map(row => row._id) } }).select("invoiceId amountPaise currency").limit(2001).maxTimeMS(5000).session(session).lean(); requireReportBound(refunds);
    const timezone = input.kind === "customer_dues" ? await getLocationTimezone(scope.locationId) : "";
    const todayKey = input.kind === "customer_dues" ? locationDateKey(ctx.asOf, timezone) : "";

    const rows: ReportRow[] = page.map((invoice: any) => {
      if (invoice.currency !== "INR") throw new CommandError(409, "Invoice report currency requires review");
      const balance = invoiceBalancePaise(invoice, true);
      const payouts = refunds.filter(row => String(row.invoiceId) === String(invoice._id));
      if (payouts.some(row => row.currency !== "INR") || payouts.reduce((sum, row) => sum + BigInt(row.amountPaise), 0n) !== BigInt(balance.refundedPaise)) throw new CommandError(409, "Invoice refund projection differs from confirmed payout evidence");
      const items = Array.isArray(invoice.items) ? invoice.items : [];
      const billedUnits = invoice.documentVersion === 3 ? null : items.reduce((s: number, it: any) => s + (it.billedQuantity ?? it.quantity ?? 0), 0);
      const freeUnits = invoice.documentVersion === 3 ? null : items.reduce((s: number, it: any) => s + (it.freeQuantity ?? 0), 0);
      const schemes = Array.from(new Set(items.map((it: any) => it.scheme?.label || (it.freeQuantity ? `+${it.freeQuantity} free` : "")).filter(Boolean))).join(", ");
      const channel = invoiceChannelLabel(invoice);
      const customer = invoice.customerSnapshot?.anonymous ? "Walk-in customer" : (invoice.taxDocument?.recipient?.name || invoice.customerSnapshot?.name || "Recorded customer");
      const gstin = String(invoice.customerGstin || invoice.taxDocument?.recipient?.gstin || "");
      const placeOfSupply = String(invoice.placeOfSupply || "");

      const base: ReportRow = {
        id: String(invoice._id),
        number: invoice.invoiceNumber,
        channel,
        customer,
        gstin,
        issuedAt: reportDate(invoice.issuedAt),
        document: invoice.documentVersion === 3 ? "Opening debt statement" : invoice.taxDocument?.kind || "Unclassified supply",
        ...(input.kind === "sales" ? { billedUnits, freeUnits, schemes } : {}),
        ...(input.kind === "customer_dues"
          ? (() => {
              const ov = classifyInvoiceOverdue(invoice.creditDueAt, balance.balancePaise, todayKey, timezone, ctx.asOf);
              return {
                creditDueAt: reportDate(invoice.creditDueAt),
                daysPastDue: ov.daysPastDue,
              };
            })()
          : {}),
        totalPaise: balance.totalPaise,
        paidPaise: balance.paidPaise,
        creditedPaise: balance.creditedPaise,
        duePaise: balance.balancePaise,
        refundedPaise: balance.refundedPaise,
        refundPayablePaise: balance.refundPayablePaise,
      };
      if (input.kind === "tax") {
        if (input.gstRateBps !== undefined && !items.some((it: any) => Math.round((it.gstRate ?? 0) * 100) === input.gstRateBps)) {
          return null;
        }
        const amounts = invoice.calculation?.totals, keys = ["baseAmountPaise", "cgstPaise", "sgstPaise", "utgstPaise", "igstPaise", "unallocatedTaxPaise", "payablePaise", "roundOffPaise"];
        const known = amounts && invoice.calculation.policy && keys.every(key => Number.isSafeInteger(amounts[key])) && amounts.payablePaise === balance.totalPaise;
        const taxRow: ReportRow = {
          id: base.id,
          number: base.number,
          channel,
          customer,
          gstin,
          placeOfSupply,
          issuedAt: base.issuedAt,
          document: base.document,
          ...Object.fromEntries(keys.map(key => [key, known ? amounts[key] : null])),
          review: known ? "Captured supply; credit adjustments and filing need separate review" : "Captured calculation evidence unavailable; do not reprice",
        };
        return taxRow;
      }
      return base;
    }).filter((row): row is ReportRow => {
      if (!row) return false;
      if (input.kind !== "customer_dues") return true;
      return Number(row.duePaise) > 0 || Number(row.refundPayablePaise) > 0;
    });

    const columns = input.kind === "tax"
      ? reportColumns([["number", "Supply document"], ["channel", "Channel"], ["customer", "Customer"], ["gstin", "Buyer GSTIN"], ["placeOfSupply", "POS"], ["issuedAt", "Issued", "date"], ["document", "Document kind"], ["baseAmountPaise", "Captured base (INR)", "paise"], ["cgstPaise", "CGST (INR)", "paise"], ["sgstPaise", "SGST (INR)", "paise"], ["utgstPaise", "UTGST (INR)", "paise"], ["igstPaise", "IGST (INR)", "paise"], ["unallocatedTaxPaise", "Unallocated tax (INR)", "paise"], ["roundOffPaise", "Round-off (INR)", "paise"], ["payablePaise", "Original payable (INR)", "paise"], ["review", "Review"]])
      : input.kind === "sales"
        ? reportColumns([["number", "Document"], ["channel", "Channel"], ["customer", "Customer"], ["gstin", "Buyer GSTIN"], ["issuedAt", "Issued", "date"], ["document", "Document kind"], ["billedUnits", "Billed units", "integer"], ["freeUnits", "Free units", "integer"], ["schemes", "Trade schemes"], ["totalPaise", "Original payable (INR)", "paise"], ["paidPaise", "Gross received to date (INR)", "paise"], ["creditedPaise", "Credit to date (INR)", "paise"], ["duePaise", "Current due (INR)", "paise"], ["refundedPaise", "Refunded to date (INR)", "paise"], ["refundPayablePaise", "Current refund payable (INR)", "paise"]])
        : reportColumns([["number", "Document"], ["channel", "Channel"], ["customer", "Customer"], ["gstin", "Buyer GSTIN"], ["issuedAt", "Issued", "date"], ["creditDueAt", "Credit due", "date"], ["daysPastDue", "Days overdue", "integer"], ["document", "Document kind"], ["totalPaise", "Original payable (INR)", "paise"], ["paidPaise", "Gross received to date (INR)", "paise"], ["creditedPaise", "Credit to date (INR)", "paise"], ["duePaise", "Current due (INR)", "paise"], ["refundedPaise", "Refunded to date (INR)", "paise"], ["refundPayablePaise", "Current refund payable (INR)", "paise"]]);
    return { rows, nextCursor, scanned: page.length, columns, basis: input.kind === "customer_dues" ? "Current outstanding pharmacy invoice and opening-debt balances, independent of issue date. Paid/refund totals are lifetime-to-read, not collections in the selected period." : input.kind === "tax" ? "Captured original supply amounts by issue time; opening debts are excluded. Commercial credit notes remain a separate report and require professional review before tax adjustment. This is not a GST return or filing." : "Original pharmacy supplies issued in the selected local-date interval; opening debts are excluded. Received, credited, due and refunded columns show current lifetime balances, not period cash flows." };
  }

  if (input.kind === "collections") {
    const sources = await query(InvoiceCollectionReceipt, { ...owner, paidAt: dates, ...after }, "invoiceId invoiceNumber actorId shiftId drawerCode paidAt entries collectedPaise cashTenderedPaise cashChangePaise currency operationKey");
    const { page, nextCursor } = sourcePage(sources, input), rows: ReportRow[] = [];
    const invoices = await Invoice.find({ ...owner, kind: "pharmacy", _id: { $in: page.map(row => row.invoiceId) } }).select("invoiceNumber documentVersion customerGstin customerSnapshot taxDocument.recipient.name currency payments totalAmount amountPaid balanceDue creditedPaise creditAdjustedInPaise creditAdjustedOutPaise refundedPaise kind").limit(26).maxTimeMS(5000).session(session).lean();
    requireReportBound(invoices.flatMap((invoice: any) => invoice.payments || []));
    for (const receipt of page as any[]) {
      const bankOnlyEntries = Array.isArray(receipt.entries) && receipt.entries.length > 0 && receipt.entries.every((row: any) => ["bank", "neft_rtgs", "cheque", "insurance"].includes(row.paymentMethod));
      if (receipt.currency !== "INR" || (!bankOnlyEntries && !receipt.shiftId) || !receipt.entries?.length || new Set(receipt.entries.map((row: any) => row.componentId)).size !== receipt.entries.length || receipt.entries.reduce((sum: number, row: any) => sum + row.amountPaise, 0) !== receipt.collectedPaise) throw new CommandError(409, "Collection receipt report evidence needs review");
      const invoice: any = invoices.find(row => String(row._id) === String(receipt.invoiceId));
      if (!invoice || invoice.currency !== "INR" || invoice.invoiceNumber !== receipt.invoiceNumber) throw new CommandError(409, "Collection invoice source needs review");
      invoiceBalancePaise(invoice, true);
      const payments = invoice.payments.filter((payment: any) => String(payment.receiptId) === String(receipt._id));
      if (payments.length !== receipt.entries.length || receipt.entries.some((entry: any) => !payments.some((payment: any) => payment.componentId === entry.componentId && payment.operationKey === (receipt.entries.length === 1 ? receipt.operationKey : `${receipt.operationKey}:${entry.componentId}`) && Math.round(payment.amount * 100) === entry.amountPaise && payment.paymentMethod === entry.paymentMethod && (payment.referenceNumber || "") === (entry.referenceNumber || "") && String(payment.shiftId || "") === String(receipt.shiftId || "") && String(payment.actorId) === String(receipt.actorId) && payment.paidAt.getTime() === receipt.paidAt.getTime()))) throw new CommandError(409, "Collection components differ from their saved invoice ledger");
      if (input.channel === "wholesale" && invoice.documentVersion !== 4) continue;
      if (input.channel === "retail" && ![1, 2, 3].includes(invoice.documentVersion)) continue;
      if (input.customerId && String(invoice.customerSnapshot?.partyId || "") !== input.customerId) continue;

      const channel = invoiceChannelLabel(invoice);
      const customer = invoice.customerSnapshot?.anonymous ? "Walk-in customer" : (invoice.taxDocument?.recipient?.name || invoice.customerSnapshot?.name || "Recorded customer");
      const gstin = String(invoice.customerGstin || "");
      for (const entry of receipt.entries) {
        rows.push({
          id: `${receipt._id}:${entry.componentId}`,
          receiptId: String(receipt._id),
          number: receipt.invoiceNumber,
          channel,
          customer,
          gstin,
          collectedAt: reportDate(receipt.paidAt),
          method: entry.paymentMethod,
          receivedPaise: entry.amountPaise,
          reference: entry.referenceNumber || "",
          drawer: receipt.drawerCode || "Bank / Office",
          actorId: String(receipt.actorId),
        });
      }
    }
    return { rows, nextCursor, scanned: page.length, columns: reportColumns([["receiptId", "Receipt"], ["number", "Document"], ["channel", "Channel"], ["customer", "Customer"], ["collectedAt", "Collected", "date"], ["method", "Actual method"], ["receivedPaise", "Net amount received (INR)", "paise"], ["reference", "Actual payment reference"], ["drawer", "Drawer"], ["actorId", "Operator"]]), basis: "Confirmed pharmacy receipt components by actual collection time, including opening-debt collections. Cash is net of change. Original supply turnover, multi-invoice customer settlement receipts (see cash_events), and refunds remain separate." };
  }

  if (input.kind === "receivables_ageing") {
    const partyCursor = input.cursor ? { _id: { $gt: input.cursor } } : {};
    const parties = await PharmacyParty.find({
      organizationId: scope.organizationId,
      locationIds: scope.locationId,
      kinds: "customer",
      archived: false,
      ...(input.customerId ? { _id: input.customerId } : {}),
      ...(input.channel === "wholesale"
        ? { customerType: { $in: ["distributor", "stockist", "chemist", "institution"] } }
        : input.channel === "retail"
          ? { $or: [{ customerType: "retail" }, { customerType: { $exists: false } }] }
          : {}),
      ...partyCursor,
    })
      .select("name customerType gstin creditPolicy")
      .sort({ _id: 1 })
      .limit(input.limit + 1)
      .maxTimeMS(5000)
      .session(session)
      .lean();
    const { page, nextCursor } = sourcePage(parties, input);
    const partyIds = page.map(p => p._id);
    const timezone = await getLocationTimezone(scope.locationId);
    const todayKey = locationDateKey(ctx.asOf, timezone);
    const [openInvoices, ledgerEvents] = partyIds.length
      ? await Promise.all([
          Invoice.find({
            ...owner,
            kind: "pharmacy",
            "customerSnapshot.partyId": { $in: partyIds },
            ...(input.channel === "wholesale" ? { documentVersion: 4 } : input.channel === "retail" ? { documentVersion: { $in: [1, 2, 3] } } : {}),
            deletedAt: null,
            status: { $in: ["unpaid", "partially_paid"] },
          })
            .select("kind customerSnapshot.partyId currency totalAmount amountPaid balanceDue creditedPaise creditAdjustedInPaise creditAdjustedOutPaise refundedPaise payments.amount payments.operationKey creditDueAt")
            .limit(2001)
            .maxTimeMS(5000)
            .session(session)
            .lean(),
          PharmacyCashEvent.find({
            ...owner,
            partyId: { $in: partyIds },
            kind: { $in: ["customer_advance", "customer_receipt", "customer_advance_adjustment", "customer_pdc", "customer_cheque_bounce"] },
          })
            .select("partyId kind amountPaise unallocatedAmountPaise resolvedPdcId currency")
            .limit(2001)
            .maxTimeMS(5000)
            .session(session)
            .lean(),
        ])
      : [[], []];
    requireReportBound(openInvoices);
    requireReportBound(ledgerEvents);
    const rows: ReportRow[] = [];
    for (const party of page as any[]) {
      const pid = String(party._id);
      const custInvoices = openInvoices.filter((inv: any) => String(inv.customerSnapshot?.partyId) === pid);
      const custEvents = ledgerEvents.filter((evt: any) => String(evt.partyId) === pid);
      let currentPaise = 0, days1To30Paise = 0, days31To60Paise = 0, days61To90Paise = 0, daysOver90Paise = 0, overdueInvoiceCount = 0;
      for (const inv of custInvoices) {
        if (inv.currency !== "INR") throw new CommandError(409, "Customer receivable report currency requires review");
        const bal = invoiceBalancePaise(inv, true).balancePaise;
        if (bal <= 0) continue;
        const { isOverdue, agingBucket } = classifyInvoiceOverdue(inv.creditDueAt, bal, todayKey, timezone, ctx.asOf);
        if (isOverdue) overdueInvoiceCount++;
        if (agingBucket === "current") currentPaise += bal;
        else if (agingBucket === "1_30") days1To30Paise += bal;
        else if (agingBucket === "31_60") days31To60Paise += bal;
        else if (agingBucket === "61_90") days61To90Paise += bal;
        else daysOver90Paise += bal;
      }
      const totalDuePaise = currentPaise + days1To30Paise + days31To60Paise + days61To90Paise + daysOver90Paise;
      const resolvedPdcIds = new Set(custEvents.filter((e: any) => e.resolvedPdcId).map((e: any) => String(e.resolvedPdcId)));
      let advIn = 0, advUsed = 0, pendingPdcPaise = 0;
      for (const e of custEvents) {
        if (e.currency !== "INR") throw new CommandError(409, "Customer advance currency requires review");
        if (e.kind === "customer_advance") advIn += e.amountPaise;
        else if (e.kind === "customer_receipt") advIn += e.unallocatedAmountPaise ?? 0;
        else if (e.kind === "customer_advance_adjustment") advUsed += e.amountPaise;
        else if (e.kind === "customer_pdc" && !resolvedPdcIds.has(String(e._id))) pendingPdcPaise += e.amountPaise;
      }
      const advanceBalancePaise = Math.max(0, advIn - advUsed);
      if (totalDuePaise === 0 && advanceBalancePaise === 0 && pendingPdcPaise === 0) continue;
      rows.push({
        id: pid,
        customer: party.name,
        customerType: party.customerType || "customer",
        gstin: party.gstin || "",
        creditLimitPaise: party.creditPolicy?.limitPaise ?? null,
        openInvoices: custInvoices.filter((inv: any) => invoiceBalancePaise(inv, true).balancePaise > 0).length,
        overdueInvoices: overdueInvoiceCount,
        currentPaise,
        days1To30Paise,
        days31To60Paise,
        days61To90Paise,
        daysOver90Paise,
        totalDuePaise,
        advanceBalancePaise,
        pendingPdcPaise,
        netReceivablePaise: Math.max(0, totalDuePaise - advanceBalancePaise),
      });
    }
    return {
      rows,
      nextCursor,
      scanned: page.length,
      columns: reportColumns([
        ["customer", "Customer"],
        ["customerType", "Type"],
        ["gstin", "GSTIN"],
        ["creditLimitPaise", "Credit limit (INR)", "paise"],
        ["openInvoices", "Open bills", "integer"],
        ["overdueInvoices", "Overdue", "integer"],
        ["currentPaise", "Not due (INR)", "paise"],
        ["days1To30Paise", "1-30d past due (INR)", "paise"],
        ["days31To60Paise", "31-60d past due (INR)", "paise"],
        ["days61To90Paise", "61-90d past due (INR)", "paise"],
        ["daysOver90Paise", "90+d past due (INR)", "paise"],
        ["totalDuePaise", "Total due (INR)", "paise"],
        ["advanceBalancePaise", "Unallocated advance (INR)", "paise"],
        ["pendingPdcPaise", "Pending PDC (INR)", "paise"],
        ["netReceivablePaise", "Net receivable (INR)", "paise"],
      ]),
      basis: "Current customer receivables aged by credit due date at branch level, alongside credit limits, unallocated advances and pending post-dated cheques. Supplier payables stay separate.",
    };
  }

  if (input.kind === "supplier_dues") {
    const opening = input.cursor?.startsWith("o:"), rawCursor = input.cursor?.slice(2), position = rawCursor && rawCursor !== "start" ? { _id: { $gt: rawCursor } } : {};
    const sources = opening ? await query(PharmacyOpeningBalance, { ...owner, kind: "supplier_due", ...position }, "partyId statementNumber sourceDate amountPaise kind settlementRevision") : await query(PharmacyPurchase, { ...owner, status: "posted", ...position }, "supplierId supplierInvoiceNumber currency status posting.payablePaise settlementRevision");
    const { page, nextCursor: more } = sourcePage(sources, input), ids = page.map(row => row._id), field = opening ? "allocations.openingBalanceId" : "allocations.purchaseId";
    const events = await PharmacyCashEvent.find({ ...owner, [field]: { $in: ids } }).select("partyId kind allocations").limit(2001).maxTimeMS(5000).session(session).lean(); requireReportBound(events);
    const returns = opening ? [] : await PharmacyPurchaseReturn.find({ ...owner, purchaseId: { $in: ids } }).select("purchaseId expectedCreditPaise").limit(2001).maxTimeMS(5000).session(session).lean(); requireReportBound(returns);
    const financialNotes = opening ? [] : await PharmacyFinancialNote.find({ ...owner, partyRole: "supplier", sourcePurchaseId: { $in: ids } }).select("sourcePurchaseId totalPaise").limit(2001).maxTimeMS(5000).session(session).lean(); requireReportBound(financialNotes);
    const rows: ReportRow[] = [];
    for (const source of page as any[]) {
      const related = events.filter(event => event.allocations.some(row => String(opening ? row.openingBalanceId : row.purchaseId) === String(source._id)));
      const balance = opening
        ? await supplierOpeningBalance(source, scope, session, related)
        : await supplierPurchaseBalance(source, scope, session, {
            events: related,
            returns: returns.filter(row => String(row.purchaseId) === String(source._id)),
            financialNotes: (financialNotes as any[]).filter(row => String(row.sourcePurchaseId) === String(source._id)),
          });
      if (!balance.duePaise && !balance.supplierRefundReceivablePaise && !balance.pendingCreditPaise) continue;
      rows.push({ id: String(source._id), number: opening ? source.statementNumber : source.supplierInvoiceNumber, supplierId: String(opening ? source.partyId : source.supplierId), source: opening ? "Opening due" : "Posted bill", payablePaise: balance.payablePaise, confirmedCreditPaise: balance.confirmedCreditPaise, pendingCreditPaise: balance.pendingCreditPaise, paidPaise: balance.paidPaise, duePaise: balance.duePaise, receivablePaise: balance.supplierRefundReceivablePaise });
    }
    const nextCursor = more ? `${opening ? "o" : "p"}:${more}` : !opening && await PharmacyOpeningBalance.exists({ ...owner, kind: "supplier_due" }).session(session).maxTimeMS(5000) ? "o:start" : null;
    return { rows, nextCursor, scanned: page.length, columns: reportColumns([["number", "Source document"], ["supplierId", "Supplier ID"], ["source", "Source kind"], ["payablePaise", "Original payable (INR)", "paise"], ["confirmedCreditPaise", "Confirmed credit (INR)", "paise"], ["pendingCreditPaise", "Pending expected credit (INR)", "paise"], ["paidPaise", "Paid to date (INR)", "paise"], ["duePaise", "Current due (INR)", "paise"], ["receivablePaise", "Refund receivable (INR)", "paise"]]), basis: "Current obligations and lifetime settlements, independent of invoice date. Posted bills are paged first, then reviewed supplier opening dues. Expected credits remain pending and do not reduce due until confirmed." };
  }

  if (input.kind === "movements") {
    const sources = await query(StockMovement, { ...owner, createdAt: dates, ...after }, "medicineId kind stockMode beforeQuantity afterQuantity quantityDelta revision disposition notes wholesaleSupply createdAt actorId"), { page, nextCursor } = sourcePage(sources, input);
    const medicines = await Medicine.find({ _id: { $in: page.map(row => row.medicineId) }, locationId: scope.locationId }).select("name").limit(26).maxTimeMS(5000).session(session).lean();
    return { rows: page.map((row: any) => ({ id: String(row._id), product: medicines.find(m => String(m._id) === String(row.medicineId))?.name || "Unavailable product", medicineId: String(row.medicineId), kind: row.kind, before: row.beforeQuantity, delta: row.quantityDelta, after: row.afterQuantity, revision: row.revision, disposition: row.disposition, details: row.notes || (row.wholesaleSupply ? `${row.wholesaleSupply.billedQuantity} billed + ${row.wholesaleSupply.freeQuantity} free` : ""), recordedAt: reportDate(row.createdAt) })), nextCursor, scanned: page.length, columns: reportColumns([["product", "Product"], ["medicineId", "Product ID"], ["kind", "Movement"], ["before", "Before", "integer"], ["delta", "Change", "integer"], ["after", "After", "integer"], ["revision", "Stock revision", "integer"], ["disposition", "Disposition"], ["details", "Details"], ["recordedAt", "Recorded", "date"]]), basis: "Append-only physical movements by recorded time. Quantities retain their source product basis; unlike product units are not summed. Use source stock revisions to reconcile consecutive movements." };
  }

  if (input.kind === "sales_returns") {
    const sources = await query(InvoiceCreditNote, { ...owner, issuedAt: dates, ...after }, "invoiceId creditNoteNumber noteKind sourceInvoiceNumber issuedAt payablePaise baseAmountPaise cgstPaise sgstPaise utgstPaise igstPaise roundOffPaise taxAdjustment");
    const { page, nextCursor } = sourcePage(sources, input);
    const invs = page.length
      ? await Invoice.find({ ...owner, _id: { $in: page.map((r: any) => r.invoiceId) }, kind: "pharmacy" }).select("documentVersion customerGstin placeOfSupply customerSnapshot taxDocument.recipient.name").limit(26).maxTimeMS(5000).session(session).lean()
      : [];
    const invMap = new Map(invs.map(i => [String(i._id), i]));
    const rows: ReportRow[] = [];
    for (const row of page as any[]) {
      const inv: any = invMap.get(String(row.invoiceId));
      if (input.channel === "wholesale" && inv?.documentVersion !== 4) continue;
      if (input.channel === "retail" && ![1, 2].includes(inv?.documentVersion)) continue;
      if (input.customerId && String(inv?.customerSnapshot?.partyId || "") !== input.customerId) continue;
      rows.push({
        id: String(row._id),
        number: row.creditNoteNumber,
        channel: inv ? invoiceChannelLabel(inv) : "B2C",
        customer: inv?.taxDocument?.recipient?.name || inv?.customerSnapshot?.name || "Customer",
        gstin: String(inv?.customerGstin || ""),
        placeOfSupply: String(inv?.placeOfSupply || ""),
        noteKind: row.noteKind || "gst_credit_note",
        invoice: row.sourceInvoiceNumber,
        recordedAt: reportDate(row.issuedAt),
        basePaise: row.baseAmountPaise,
        cgstPaise: row.cgstPaise,
        sgstPaise: row.sgstPaise,
        utgstPaise: row.utgstPaise ?? 0,
        igstPaise: row.igstPaise ?? 0,
        roundOffPaise: row.roundOffPaise,
        creditPaise: row.payablePaise,
        taxAdjustment: row.taxAdjustment,
      });
    }
    return {
      rows,
      nextCursor,
      scanned: page.length,
      columns: reportColumns([["number", "Credit note"], ["channel", "Channel"], ["customer", "Customer"], ["gstin", "Buyer GSTIN"], ["noteKind", "Note kind"], ["invoice", "Original invoice"], ["recordedAt", "Credit issued", "date"], ["basePaise", "Source base (INR)", "paise"], ["cgstPaise", "Source CGST (INR)", "paise"], ["sgstPaise", "Source SGST (INR)", "paise"], ["utgstPaise", "Source UTGST (INR)", "paise"], ["igstPaise", "Source IGST (INR)", "paise"], ["roundOffPaise", "Source rounding (INR)", "paise"], ["creditPaise", "Credit note value (INR)", "paise"], ["taxAdjustment", "Tax review"]]),
      basis: "GST and commercial source-bound credit notes by issue time. Quarantined or restocked goods, refunds, and credit transfers remain tracked separately.",
    };
  }

  const config = input.kind === "purchases"
    ? { model: PharmacyPurchase, filter: { status: "posted", "posting.postedAt": dates }, select: "supplierInvoiceNumber invoiceDate supplierSnapshot.name supplierSnapshot.gstin posting.postedAt posting.payablePaise posting.calculation.totals currency" }
    : input.kind === "purchase_returns"
      ? { model: PharmacyPurchaseReturn, filter: { createdAt: dates }, select: "supplierId supplierInvoiceNumber purchaseId circularMode circularDocumentNumber createdAt expectedCreditPaise" }
      : {
          model: PharmacyCashEvent,
          filter: {
            recordedAt: dates,
            kind: { $in: ctx.cashKinds },
            domain: "pharmacy",
            ...(input.customerId ? { partyId: input.customerId } : {}),
          },
          select: "kind direction partyId amountPaise paymentMethod instrumentStatus referenceNumber recordedAt actorId drawerCode currency allocations",
        };
  const sources = await query(config.model, { ...owner, ...config.filter, ...after }, config.select), { page, nextCursor } = sourcePage(sources, input);
  let columns: ReportResult["columns"], rows: ReportRow[], basis: string;
  if (input.kind === "purchases") {
    columns = reportColumns([["number", "Supplier bill"], ["supplier", "Supplier"], ["gstin", "Supplier GSTIN"], ["invoiceDate", "Source invoice date"], ["postedAt", "Posted", "date"], ["baseAmountPaise", "Taxable base (INR)", "paise"], ["cgstPaise", "CGST (INR)", "paise"], ["sgstPaise", "SGST (INR)", "paise"], ["utgstPaise", "UTGST (INR)", "paise"], ["igstPaise", "IGST (INR)", "paise"], ["roundOffPaise", "Round-off (INR)", "paise"], ["payablePaise", "Original payable (INR)", "paise"]]);
    rows = page.map((row: any) => ({ id: String(row._id), number: row.supplierInvoiceNumber, supplier: row.supplierSnapshot?.name || "", gstin: row.supplierSnapshot?.gstin || "", invoiceDate: row.invoiceDate, postedAt: reportDate(row.posting?.postedAt), ...Object.fromEntries(["baseAmountPaise", "cgstPaise", "sgstPaise", "utgstPaise", "igstPaise", "roundOffPaise"].map(key => [key, row.posting?.calculation?.totals?.[key] ?? null])), payablePaise: row.posting?.payablePaise ?? null })); basis = "Immutable posted supplier obligations by posting time; these are not stock receipts or supplier payments.";
  } else if (input.kind === "purchase_returns") {
    const supIds = Array.from(new Set(page.map((r: any) => r.supplierId).filter(Boolean)));
    const prIds = page.map((r: any) => r._id);
    const [parties, comps] = page.length
      ? await Promise.all([
          supIds.length ? PharmacyParty.find({ _id: { $in: supIds }, organizationId: scope.organizationId }).select("name gstin").limit(26).maxTimeMS(5000).session(session).lean() : [],
          PharmacyPurchaseReturnCompliance.find({ ...owner, purchaseReturnId: { $in: prIds } }).select("purchaseReturnId documentNumber taxablePaise cgstPaise sgstPaise utgstPaise igstPaise").limit(26).maxTimeMS(5000).session(session).lean(),
        ])
      : [[], []];
    const supMap = new Map((parties as any[]).map(p => [String(p._id), p]));
    const compMap = new Map((comps as any[]).map(c => [String(c.purchaseReturnId), c]));
    columns = reportColumns([
      ["number", "Original supplier bill"],
      ["documentNumber", "Return document"],
      ["supplier", "Supplier"],
      ["gstin", "Supplier GSTIN"],
      ["circularMode", "Compliance mode"],
      ["purchaseId", "Purchase ID"],
      ["recordedAt", "Goods returned", "date"],
      ["taxablePaise", "Taxable value (INR)", "paise"],
      ["cgstPaise", "CGST (INR)", "paise"],
      ["sgstPaise", "SGST (INR)", "paise"],
      ["utgstPaise", "UTGST (INR)", "paise"],
      ["igstPaise", "IGST (INR)", "paise"],
      ["expectedCreditPaise", "Expected credit (INR)", "paise"],
    ]);
    rows = page.map((row: any) => {
      const sup = row.supplierId ? supMap.get(String(row.supplierId)) : null;
      const comp = compMap.get(String(row._id));
      return {
        id: String(row._id),
        number: row.supplierInvoiceNumber || "Unlinked",
        documentNumber: comp?.documentNumber || row.circularDocumentNumber || `PR-${String(row._id).slice(-8).toUpperCase()}`,
        supplier: sup?.name || "",
        gstin: sup?.gstin || "",
        circularMode: row.circularMode || "standard_return",
        purchaseId: row.purchaseId ? String(row.purchaseId) : "",
        recordedAt: reportDate(row.createdAt),
        taxablePaise: comp?.taxablePaise ?? 0,
        cgstPaise: comp?.cgstPaise ?? 0,
        sgstPaise: comp?.sgstPaise ?? 0,
        utgstPaise: comp?.utgstPaise ?? 0,
        igstPaise: comp?.igstPaise ?? 0,
        expectedCreditPaise: row.expectedCreditPaise,
      };
    });
    basis = "Physical supplier returns (linked and unlinked Circular 72) and expected credit by return time.";
  } else {
    const partyIds = Array.from(new Set(page.map((r: any) => r.partyId).filter(Boolean)));
    const invIds = Array.from(new Set(page.flatMap((r: any) => (r.allocations || []).map((a: any) => a.invoiceId).filter(Boolean))));
    const [parties, allocInvs] = page.length
      ? await Promise.all([
          partyIds.length ? PharmacyParty.find({ _id: { $in: partyIds }, organizationId: scope.organizationId }).select("name customerType gstin").limit(26).maxTimeMS(5000).session(session).lean() : [],
          invIds.length ? Invoice.find({ _id: { $in: invIds }, ...owner }).select("invoiceNumber documentVersion").limit(200).maxTimeMS(5000).session(session).lean() : [],
        ])
      : [[], []];
    const partyMap = new Map(parties.map((p: any) => [String(p._id), p]));
    const invMap = new Map(allocInvs.map((i: any) => [String(i._id), i]));

    columns = reportColumns([["kind", "Event"], ["customer", "Party"], ["gstin", "GSTIN"], ["direction", "Money direction"], ["method", "Method"], ["amountPaise", "Document/event amount (INR)", "paise"], ["inPaise", "Actual inflow (INR)", "paise"], ["outPaise", "Actual outflow (INR)", "paise"], ["reference", "Actual reference"], ["billAllocations", "Bill allocations"], ["drawer", "Drawer"], ["recordedAt", "Recorded", "date"]]);
    rows = [];
    for (const row of page as any[]) {
      if (row.currency !== "INR") throw new CommandError(409, "Cash-event currency needs review");
      const party: any = row.partyId ? partyMap.get(String(row.partyId)) : null;
      const isCustomerEv = String(row.kind || "").startsWith("customer_");
      const isB2bParty = Boolean(party && ["distributor", "stockist", "chemist", "institution"].includes(party.customerType)) ||
        (row.allocations || []).some((a: any) => invMap.get(String(a.invoiceId))?.documentVersion === 4);
      if (input.channel === "wholesale" && (!isCustomerEv || !isB2bParty)) continue;
      if (input.channel === "retail" && isB2bParty) continue;
      const allocSummary = (row.allocations || [])
        .map((a: any) => {
          const invNum = a.invoiceId ? invMap.get(String(a.invoiceId))?.invoiceNumber : "";
          return invNum ? `${invNum}:${a.amountPaise}` : "";
        })
        .filter(Boolean)
        .join("; ");
      rows.push({
        id: String(row._id),
        kind: row.kind,
        customer: party?.name || "",
        gstin: party?.gstin || "",
        direction: row.direction,
        method: row.paymentMethod,
        amountPaise: row.amountPaise,
        inPaise: row.direction === "in" ? row.amountPaise : 0,
        outPaise: row.direction === "out" ? row.amountPaise : 0,
        reference: row.referenceNumber,
        billAllocations: allocSummary,
        drawer: row.drawerCode || (row.instrumentStatus === "pending_clearance" ? "PDC Pending" : "Document only"),
        recordedAt: reportDate(row.recordedAt),
      });
    }
    basis = "Actual supplier/customer money movements and cash/bank settlement documents by recording time. Uncleared PDCs and credit documents have direction none and zero cash flow. Customer counter collections stay in collections report.";
  }
  return { rows, columns, nextCursor, scanned: page.length, basis };
}
