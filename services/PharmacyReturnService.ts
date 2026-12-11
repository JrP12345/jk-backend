import mongoose from "mongoose";
import crypto from "node:crypto";
import type { FastifyRequest } from "fastify";
import { Invoice } from "../models/Invoice.ts";
import { PharmacyDispense } from "../models/PharmacyDispense.ts";
import { PharmacyReturn } from "../models/PharmacyReturn.ts";
import { InvoiceCreditNote } from "../models/InvoiceCreditNote.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { OperationReceipt } from "../models/OperationReceipt.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { Location } from "../models/Location.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyFinancialNote } from "../models/PharmacyFinancialNote.ts";
import { PharmacyCashEvent } from "../models/PharmacyCashEvent.ts";
import { PharmacyCreditNoteCompliance } from "../models/PharmacyCreditNoteCompliance.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { identifier } from "../schemas/pharmacyPurchases.ts";
import { evaluateCompliancePolicy, GSTIN_REGEX } from "../utilities/pharmacyCompliance.ts";
import { enqueueEinvoiceOutboxJob } from "./PharmacyComplianceService.ts";
import { pharmacyReturnInput, unlinkedExpiryReturnInput } from "../schemas/pharmacyReturns.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { allocateSourceCredit, cumulativeSourceCredit } from "./InvoiceCalculationService.ts";
import { allocateWholesaleSourceCredit, cumulativeWholesaleSourceCredit } from "../utilities/pharmacyReturnCredit.ts";
import { invoiceBalancePaise } from "./InvoicePaymentService.ts";
import { CommandError, executeRecordedCommand } from "./CommandReceiptService.ts";
import { appendStockMovement } from "./PharmacyStockMovementService.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { assertAccountingDateOpen } from "./PharmacyAccountingPeriodService.ts";
import { requireStockTransaction, stockRevisionFilter } from "../utilities/pharmacyInventory.ts";
import { lotExpiry, validateCapturedLot } from "../utilities/pharmacyLot.ts";
import { normalizeUnitDefinition } from "../utilities/medicineCatalogue.ts";
import { getLocationTimezone, locationDateKey } from "../utilities/locationTime.ts";
import { allocateCreditNoteNumber, allocateFinancialNoteNumber, indiaFinancialYear, sec34CreditNoteDeadline } from "../utilities/invoiceNumber.ts";
import { decryptField } from "../utilities/cryptoEnvelope.ts";
import { pinPharmacyContinuityLocation } from "../utilities/pharmacyCapability.ts";
import { toPaise } from "../utilities/pharmacyTax.ts";
import { saleBlocked } from "../utilities/pharmacySaleControl.ts";

type Scope = Awaited<ReturnType<typeof purchaseScope>>;
type ReturnInput = ReturnType<typeof pharmacyReturnInput>;
const operationScope = (scope: Scope) => `pharmacy-return:${scope.organizationId}:${scope.locationId}`;
async function returnSource(scope: Scope, invoiceId: string, session: mongoose.ClientSession | null) {
  const invoice = await Invoice.findOne({ _id: invoiceId, organizationId: scope.organizationId, locationId: scope.locationId, kind: "pharmacy", documentVersion: { $in: [2, 4] }, deletedAt: null }).session(session);
  if (!invoice) throw new CommandError(404, "Returnable pharmacy invoice not found");
  if (invoice.isInterBranchTransfer) throw new CommandError(409, "Record transfer custody through Transfers and review any financial adjustment separately; a counter return would receive this stock twice");
  if (["cancelled", "refunded"].includes(invoice.status)) throw new CommandError(409, "Invoice needs a reviewed correction workflow");
  const isWholesale = invoice.documentVersion === 4;
  const source = await PharmacyDispense.findOne({ invoiceId, organizationId: scope.organizationId, locationId: scope.locationId, kind: "pharmacy" }).session(session);
  if (!source || source.lines.length !== invoice.items.length) throw new CommandError(409, "Original sold source evidence needs review");
  const billingOnly = source.inventoryMode === "billing_only";
  const history = await PharmacyReturn.find({ invoiceId, organizationId: scope.organizationId, locationId: scope.locationId }).sort({ revision: 1 }).limit(1001).session(session).lean();
  if (history.length > 1000 || history.length !== invoice.returnRevision || history.some((row, index) => row.revision !== index + 1)) throw new CommandError(409, "Return ledger revision needs review");
  const credits = await InvoiceCreditNote.find({ invoiceId, organizationId: scope.organizationId, locationId: scope.locationId }).limit(1001).session(session).lean();
  if (credits.length !== history.length || credits.reduce((sum, row) => sum + BigInt(row.payablePaise), 0n) !== BigInt(invoice.creditedPaise ?? 0) || history.some(row => !credits.some(credit => String(credit._id) === String(row.creditNoteId) && String(credit.returnId) === String(row._id)))) throw new CommandError(409, "Credit ledger needs review");
  const basis = isWholesale
    ? allocateWholesaleSourceCredit(source.lines.map(line => {
        const item = invoice.items.find((item: any) => String(item.pharmacyDispenseLineId) === String(line._id));
        if (!item || !line.unitSnapshot?.version || !line.pricingAllocations.length || line.quantity !== item.quantity || ["baseAmountPaise", "cgstPaise", "sgstPaise", "utgstPaise", "igstPaise", "grossAmountPaise"].some(field => ((line as any)[field] ?? 0) !== ((item as any)[field] ?? 0))) throw new CommandError(409, "Original invoice/source amounts need review");
        return {
          lineId: String(line._id),
          quantity: line.quantity,
          billedQuantity: line.billedQuantity ?? line.quantity,
          freeQuantity: line.freeQuantity ?? 0,
          baseAmountPaise: line.baseAmountPaise!,
          cgstPaise: line.cgstPaise!,
          sgstPaise: line.sgstPaise!,
          utgstPaise: line.utgstPaise ?? 0,
          igstPaise: line.igstPaise ?? 0,
          lots: line.pricingAllocations.map(lot => {
            if (!billingOnly && !lot.batchId || billingOnly && (lot.batchId || line.pricingAllocations.length !== 1)) throw new CommandError(409, "Original lot identity missing");
            return {
              batchId: String(billingOnly ? line._id : lot.batchId),
              quantity: lot.quantity,
              billedQuantity: lot.billedQuantity ?? lot.quantity,
              freeQuantity: lot.freeQuantity ?? 0,
              unitPricePaise: Number.isSafeInteger(lot.unitRatePaise) ? lot.unitRatePaise! : toPaise(lot.unitPrice),
            };
          }),
        };
      }), invoice.calculation!.totals!.payablePaise!)
    : allocateSourceCredit(source.lines.map(line => {
        const item = invoice.items.find((item: any) => String(item.pharmacyDispenseLineId) === String(line._id));
        if (!item || !line.unitSnapshot?.version || !line.pricingAllocations.length || line.quantity !== item.quantity || ["baseAmountPaise", "cgstPaise", "sgstPaise", "utgstPaise", "igstPaise", "grossAmountPaise"].some(field => ((line as any)[field] ?? 0) !== ((item as any)[field] ?? 0))) throw new CommandError(409, "Original invoice/source amounts need review");
        return { lineId: String(line._id), quantity: line.quantity, baseAmountPaise: line.baseAmountPaise!, cgstPaise: line.cgstPaise!, sgstPaise: line.sgstPaise!, utgstPaise: (line as any).utgstPaise ?? 0, igstPaise: (line as any).igstPaise ?? 0,
          lots: line.pricingAllocations.map(lot => { if (!billingOnly && !lot.batchId || billingOnly && (lot.batchId || line.pricingAllocations.length !== 1)) throw new CommandError(409, "Original lot identity missing"); return { batchId: String(billingOnly ? line._id : lot.batchId), quantity: lot.quantity, unitPricePaise: toPaise(lot.unitPrice) }; }) };
      }), invoice.calculation!.totals!.payablePaise!).map(row => ({ ...row, billedQuantity: row.quantity, freeQuantity: 0 }));
  if (basis.length > 1000) throw new CommandError(409, "Source lot count exceeds the return review bound");
  const balances = invoiceBalancePaise(invoice, true);
  const now = new Date();
  const medIds = Array.from(new Set(source.lines.map(l => String(l.medicineId))));
  const meds = medIds.length
    ? await Medicine.find({ _id: { $in: medIds }, locationId: scope.locationId }).select("saleControl").session(session).lean()
    : [];
  const medMap = new Map(meds.map(m => [String(m._id), m]));
  const rows: any[] = [];
  for (const part of basis) {
    const line = source.lines.find(line => String(line._id) === part.lineId)!, allocation = billingOnly ? line.pricingAllocations[0] : line.pricingAllocations.find(lot => String(lot.batchId) === part.batchId)!;
    const lot = billingOnly ? null : await MedicineBatch.findOne({ _id: part.batchId, medicineId: line.medicineId, locationId: scope.locationId, organizationId: scope.organizationId, lotVersion: 1 }).session(session);
    if (!billingOnly) {
      if (!lot || lot.receiptKind === "return") throw new CommandError(409, "Original owned lot evidence needs review");
      validateCapturedLot(lot, line.unitSnapshot, scope.organizationId);
    }
    const matchingHistory = history.flatMap(row => row.lines).filter(row => String(row.sourceLineId) === part.lineId && String(row.sourceBatchId) === part.batchId);
    const returned = matchingHistory.reduce((sum, row) => sum + row.quantity, 0);
    const returnedBilled = matchingHistory.reduce((sum, row) => sum + (row.billedQuantity ?? row.quantity), 0);
    const returnedFree = matchingHistory.reduce((sum, row) => sum + (row.freeQuantity ?? 0), 0);
    if (!Number.isSafeInteger(returned) || returned > part.quantity || returnedBilled > part.billedQuantity || returnedFree > part.freeQuantity || returnedBilled + returnedFree !== returned) throw new CommandError(409, "Returned source quantity needs review");
    const med = medMap.get(String(line.medicineId));
    const lotExpired = lot ? (lot.status === "expired" || lot.expiryDate <= now) : false;
    const lotBlocked = lot ? saleBlocked(lot, now) : true;
    const medBlocked = med ? saleBlocked(med, now) : true;
    const eligibleForRestock = !billingOnly && Boolean(lot) && !lotExpired && !lotBlocked && !medBlocked;
    rows.push({
      ...part,
      sourceLineId: part.lineId,
      sourceBatchId: part.batchId,
      medicineId: String(line.medicineId),
      description: line.description,
      batchNumber: allocation.batchNumber,
      ...(allocation.nonLot ? { nonLot: true as const } : {}),
      unitSnapshot: (line.unitSnapshot as any).toObject?.() || line.unitSnapshot,
      ...(line.scheme ? { scheme: (line.scheme as any).toObject?.() || line.scheme } : {}),
      soldQuantity: part.quantity,
      soldBilledQuantity: part.billedQuantity,
      soldFreeQuantity: part.freeQuantity,
      returnedQuantity: returned,
      returnedBilledQuantity: returnedBilled,
      returnedFreeQuantity: returnedFree,
      remainingQuantity: part.quantity - returned,
      remainingBilledQuantity: part.billedQuantity - returnedBilled,
      remainingFreeQuantity: part.freeQuantity - returnedFree,
      expiryValue: allocation.expiryValue,
      expiryPrecision: allocation.expiryPrecision,
      eligibleForRestock,
      stockStatus: lot?.status,
      lot,
    });
  }
  return { invoice, isWholesale, rows, balances, history, credits, inventoryMode: source.inventoryMode };
}
function sourceView(source: Awaited<ReturnType<typeof returnSource>>) {
  const totals = source.invoice.calculation?.totals;
  const totalTaxPaise = (totals?.cgstPaise ?? 0) + (totals?.sgstPaise ?? 0) + (totals?.utgstPaise ?? 0) + (totals?.igstPaise ?? 0);
  const sec34Status = sec34CreditNoteDeadline(source.invoice.issuedAt);
  return {
    invoiceId: String(source.invoice._id),
    invoiceNumber: source.invoice.invoiceNumber,
    invoiceType: source.invoice.invoiceType || "B2C",
    documentVersion: source.invoice.documentVersion,
    locationId: String(source.invoice.locationId),
    currency: "INR",
    customerName: source.invoice.taxDocument!.recipient!.name,
    taxMode: source.invoice.taxDocument?.taxMode || (source.invoice.isInterstate ? "igst" : "cgst_sgst"),
    isTaxableDocument: totalTaxPaise > 0,
    sec34GstDeadline: sec34Status.deadlineDate,
    sec34GstExpired: sec34Status.expired,
    returnRevision: source.invoice.returnRevision,
    inventoryMode: source.inventoryMode,
    paymentRevision: source.invoice.paymentRevision,
    ...source.balances,
    lines: source.rows.map(({ lot: _lot, ...row }) => row),
    credits: source.credits.map(({ _id, issuerSnapshot: _issuer, __v: _version, ...row }) => ({ ...row, id: String(_id) })),
  };
}
export async function getPharmacyReturnSource(req: FastifyRequest, locationId: unknown, rawId: string) {
  const scope = await purchaseScope(req, locationId), invoiceId = identifier(rawId);
  return withTransaction(async session => sourceView(await returnSource(scope, invoiceId, session)), { readConcern: { level: "snapshot" } });
}
type PreparedReturnLine = {
  sourceLineId: string;
  sourceBatchId: string;
  medicineId: any;
  description: string;
  batchNumber?: string;
  nonLot?: true;
  quantity: number;
  billedQuantity?: number;
  freeQuantity?: number;
  condition: ReturnInput["lines"][number]["condition"];
  disposition: "quarantined" | "restock";
  baseAmountPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  utgstPaise: number;
  igstPaise: number;
  grossAmountPaise: number;
  payablePaise: number;
  roundOffPaise: number;
};

function commercialCreditAmounts<T extends { baseAmountPaise: number }>(rawCredit: T, commercialZeroTax: boolean) {
  if (!commercialZeroTax) return rawCredit;
  return {
    baseAmountPaise: rawCredit.baseAmountPaise,
    cgstPaise: 0,
    sgstPaise: 0,
    utgstPaise: 0,
    igstPaise: 0,
    grossAmountPaise: rawCredit.baseAmountPaise,
    payablePaise: rawCredit.baseAmountPaise,
    roundOffPaise: 0,
  };
}

async function preparedReturn(scope: Scope, invoiceId: string, input: ReturnInput, session: mongoose.ClientSession | null) {
  const source = await returnSource(scope, invoiceId, session);
  const srcTotals = source.invoice.calculation?.totals;
  const totalTaxPaise = (srcTotals?.cgstPaise ?? 0) + (srcTotals?.sgstPaise ?? 0) + (srcTotals?.utgstPaise ?? 0) + (srcTotals?.igstPaise ?? 0);
  const sec34 = sec34CreditNoteDeadline(source.invoice.issuedAt);
  if (sec34.expired && totalTaxPaise > 0 && input.noteKind === "gst_credit_note") {
    throw new CommandError(
      409,
      `CGST Sec 34(2) deadline (${sec34.deadlineDate}) for FY ${sec34.financialYear} GST credit notes has elapsed; select a Commercial Credit Note without GST adjustment.`,
    );
  }
  if (!sec34.expired && !source.isWholesale && input.noteKind === "commercial_credit_note" && totalTaxPaise > 0) {
    throw new CommandError(400, "Commercial credit notes without GST adjustment apply only to wholesale invoices or post-deadline prior-FY returns");
  }
  const noteKind: "gst_credit_note" | "commercial_credit_note" =
    input.noteKind ??
    (totalTaxPaise === 0
      ? (source.isWholesale ? "commercial_credit_note" : "gst_credit_note")
      : sec34.expired
        ? "commercial_credit_note"
        : "gst_credit_note");
  const commercialZeroTax = noteKind === "commercial_credit_note" && totalTaxPaise > 0;
  const taxAdjustment: "professional_review_required" | "commercial_no_gst_adjustment" =
    noteKind === "commercial_credit_note"
      ? "commercial_no_gst_adjustment"
      : "professional_review_required";

  const lines: PreparedReturnLine[] = input.lines.map((requested): PreparedReturnLine => {
    const sold = source.rows.find(row => row.sourceLineId === requested.sourceLineId && row.sourceBatchId === requested.sourceBatchId);
    if (!sold) throw new CommandError(409, "Selected source lot was not sold on this invoice");
    const disposition: "quarantined" | "restock" = requested.disposition ?? "quarantined";
    if (disposition === "restock") {
      if (source.inventoryMode === "billing_only") {
        throw new CommandError(409, "Billing-only invoices without tracked batches cannot restock returned units");
      }
      if (requested.condition !== "unopened" || !sold.eligibleForRestock) {
        throw new CommandError(409, "Only unopened, unexpired, unblocked inventory can be restocked; damaged, expired or held lots must be quarantined");
      }
    }
    if (!source.isWholesale) {
      if (requested.freeQuantity && requested.freeQuantity > 0) {
        throw new CommandError(400, "Free scheme return splits apply only to wholesale invoices");
      }
      const rawRetail = cumulativeSourceCredit(sold, sold.returnedQuantity, requested.quantity);
      const credit = commercialCreditAmounts(rawRetail, commercialZeroTax);
      return { sourceLineId: requested.sourceLineId, sourceBatchId: requested.sourceBatchId, medicineId: sold.medicineId, description: sold.description, batchNumber: sold.batchNumber, ...(sold.nonLot ? { nonLot: true } : {}), quantity: requested.quantity, ...credit, condition: requested.condition, disposition };
    }
    let billedQuantity: number;
    let freeQuantity: number;
    if (requested.billedQuantity !== undefined && requested.freeQuantity !== undefined) {
      billedQuantity = requested.billedQuantity;
      freeQuantity = requested.freeQuantity;
    } else if (sold.soldFreeQuantity === 0) {
      billedQuantity = requested.quantity;
      freeQuantity = 0;
    } else {
      const priorTotal = sold.returnedQuantity;
      const nextTotal = priorTotal + requested.quantity;
      billedQuantity = Math.floor((nextTotal * sold.soldBilledQuantity) / sold.soldQuantity) - Math.floor((priorTotal * sold.soldBilledQuantity) / sold.soldQuantity);
      freeQuantity = requested.quantity - billedQuantity;
    }
    const rawCredit = cumulativeWholesaleSourceCredit(sold, sold.returnedBilledQuantity, sold.returnedFreeQuantity, billedQuantity, freeQuantity);
    const credit = commercialCreditAmounts(rawCredit, commercialZeroTax);
    return {
      sourceLineId: requested.sourceLineId,
      sourceBatchId: requested.sourceBatchId,
      medicineId: sold.medicineId,
      description: sold.description,
      batchNumber: sold.batchNumber,
      quantity: requested.quantity,
      billedQuantity,
      freeQuantity,
      condition: requested.condition,
      disposition,
      ...credit,
    };
  });

  if (source.isWholesale) {
    const affectedLineIds = new Set(lines.map(l => l.sourceLineId));
    for (const sourceLineId of affectedLineIds) {
      const lineRows = source.rows.filter(r => r.sourceLineId === sourceLineId);
      const lineSoldFree = lineRows.reduce((s, r) => s + BigInt(r.soldFreeQuantity), 0n);
      if (lineSoldFree > 0n) {
        const lineSoldBilled = lineRows.reduce((s, r) => s + BigInt(r.soldBilledQuantity), 0n);
        const lineBeforeBilled = lineRows.reduce((s, r) => s + BigInt(r.returnedBilledQuantity), 0n);
        const lineBeforeFree = lineRows.reduce((s, r) => s + BigInt(r.returnedFreeQuantity), 0n);
        const addBilled = lines.filter(l => l.sourceLineId === sourceLineId).reduce((s, l) => s + BigInt(l.billedQuantity ?? l.quantity), 0n);
        const addFree = lines.filter(l => l.sourceLineId === sourceLineId).reduce((s, l) => s + BigInt(l.freeQuantity ?? 0), 0n);
        if ((lineBeforeBilled + addBilled) * lineSoldFree > (lineBeforeFree + addFree) * lineSoldBilled) {
          throw new CommandError(409, "Returning scheme-billed units requires returning the proportional free units");
        }
      }
    }
  }

  const sum = (field: "baseAmountPaise" | "cgstPaise" | "sgstPaise" | "utgstPaise" | "igstPaise" | "grossAmountPaise" | "payablePaise" | "roundOffPaise") => { const value = lines.reduce((sum, line) => sum + BigInt(line[field]), 0n); if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < -BigInt(Number.MAX_SAFE_INTEGER)) throw new CommandError(409, "Credit exceeds supported bounds"); return Number(value); };
  const totals = { baseAmountPaise: sum("baseAmountPaise"), cgstPaise: sum("cgstPaise"), sgstPaise: sum("sgstPaise"), utgstPaise: sum("utgstPaise"), igstPaise: sum("igstPaise"), grossAmountPaise: sum("grossAmountPaise"), payablePaise: sum("payablePaise"), roundOffPaise: sum("roundOffPaise") };
  if (totals.payablePaise > source.balances.totalPaise - source.balances.creditedPaise) throw new CommandError(409, "Credit exceeds the original remaining value");
  const restockCount = lines.filter(l => l.disposition === "restock").length;
  const disposition: "quarantined" | "restocked" | "mixed" =
    restockCount === 0 ? "quarantined" : restockCount === lines.length ? "restocked" : "mixed";
  return { source, lines, totals, noteKind, taxAdjustment, disposition };
}
export async function previewPharmacyReturn(req: FastifyRequest, rawId: string) {
  const input = pharmacyReturnInput(req.body), scope = await purchaseScope(req, input.locationId), invoiceId = identifier(rawId);
  return withTransaction(async session => {
    const result = await preparedReturn(scope, invoiceId, input, session);
    return {
      invoiceId,
      invoiceNumber: result.source.invoice.invoiceNumber,
      locationId: scope.locationId,
      currency: "INR",
      disposition: result.disposition,
      noteKind: result.noteKind,
      policy: "source-credit-paise-v1",
      taxAdjustment: result.taxAdjustment,
      lines: result.lines,
      totals: result.totals,
      issueInput: {
        ...input,
        noteKind: result.noteKind,
        expectedReturnRevision: result.source.invoice.returnRevision,
        expectedPaymentRevision: result.source.invoice.paymentRevision,
        expectedCreditPaise: result.totals.payablePaise,
      },
    };
  }, { readConcern: { level: "snapshot" } });
}
export async function recoverPharmacyReturn(req: FastifyRequest, locationId: unknown, key: string) {
  const scope = await purchaseScope(req, locationId);
  if (!/^[a-zA-Z0-9_-]{8,100}$/.test(key)) throw new CommandError(400, "Invalid return reference");
  const saved = await OperationReceipt.findOne({ scope: operationScope(scope), key }).select("+responseCiphertext").lean();
  if (!saved?.resultId || !saved.responseCiphertext) throw new CommandError(404, "No committed return is visible. Keep the same reference and check again.");
  let result: any; try { result = JSON.parse(decryptField(saved.responseCiphertext)); } catch { throw new CommandError(409, "Return result needs review"); }
  if (result.actorId !== scope.actorId) throw new CommandError(404, "No committed return is visible for this operator");
  if (result.version !== 1 || result.data?.returnId !== String(saved.resultId) || !await PharmacyReturn.exists({ _id: saved.resultId, organizationId: scope.organizationId, locationId: scope.locationId })) throw new CommandError(409, "Return source/result needs review");
  return result.data;
}
export async function commitPharmacyReturn(req: FastifyRequest, rawId: string) {
  const input = pharmacyReturnInput(req.body, true), scope = await purchaseScope(req, input.locationId), invoiceId = identifier(rawId), key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) throw new CommandError(428, "A stable Idempotency-Key is required for return");
  const command = await executeRecordedCommand(operationScope(scope), key, { actorId: scope.actorId, invoiceId, ...input }, () => withTransaction(async session => {
    requireStockTransaction(session);
    const prepared = await preparedReturn(scope, invoiceId, input, session), invoice = prepared.source.invoice;
    if (invoice.returnRevision !== input.expectedReturnRevision || invoice.paymentRevision !== input.expectedPaymentRevision || prepared.totals.payablePaise !== input.expectedCreditPaise) throw new CommandError(409, "Return or payment changed; refresh the return review");
    const returnId = new mongoose.Types.ObjectId(), creditNoteId = new mongoose.Types.ObjectId(), issuedAt = new Date(), lines: any[] = [];
    await assertAccountingDateOpen({ organizationId: scope.organizationId, locationId: scope.locationId, date: issuedAt, session, actorId: scope.actorId, reference: invoice.invoiceNumber });
    for (const line of prepared.lines) {
      // Physically quarantine returned goods, but never invent an inventory receipt for an untracked sale.
      if (prepared.source.inventoryMode === "billing_only") { lines.push(line); continue; }
      const sold = prepared.source.rows.find(row => row.sourceLineId === line.sourceLineId && row.sourceBatchId === line.sourceBatchId)!, original = sold.lot;
      const medicine = await Medicine.findOne({ _id: line.medicineId, locationId: scope.locationId }).session(session);
      if (!medicine?.unitDefinition) throw new CommandError(409, "Source product/unit ownership needs review");
      const inventory = await MedicineBatch.find({ medicineId: medicine._id }).limit(5001).session(session);
      if (inventory.length > 5000 || inventory.some(lot => lot.lotVersion !== 1 || String(lot.locationId) !== scope.locationId)) throw new CommandError(409, "Source inventory requires review");
      for (const lot of inventory) validateCapturedLot(lot, medicine.unitDefinition, scope.organizationId);
      if (inventory.reduce((sum, lot) => sum + BigInt(lot.quantity), 0n) !== BigInt(medicine.stockQuantity) || !Number.isSafeInteger(medicine.stockQuantity + line.quantity)) throw new CommandError(409, "Source lot and aggregate stock do not reconcile");
      const isRestock = line.disposition === "restock";
      const batchId = new mongoose.Types.ObjectId();
      await createWithSession(
        MedicineBatch,
        {
          _id: batchId,
          organizationId: scope.organizationId,
          locationId: scope.locationId,
          medicineId: medicine._id,
          lotVersion: 1,
          receiptKind: "return",
          receiptLineId: crypto.randomUUID(),
          receivedAt: issuedAt,
          receivedQuantity: line.quantity,
          quantity: line.quantity,
          returnSource: { returnId, originalBatchId: original._id, invoiceId },
          returnDisposition: isRestock ? "restocked" : "quarantined",
          unitSnapshot: original.unitSnapshot.toObject?.() || original.unitSnapshot,
          costBasis: original.costBasis.toObject?.() || original.costBasis,
          expirySnapshot: original.expirySnapshot.toObject?.() || original.expirySnapshot,
          expiryDate: original.expiryDate,
          batchNumber: original.batchNumber,
          sellingPricePaise: original.sellingPricePaise,
          sellingPrice: original.sellingPrice,
          mrpPaise: original.mrpPaise,
          mrp: original.mrp,
          ...(original.ptrPaise !== undefined ? { ptrPaise: original.ptrPaise } : {}),
          ...(original.ptsPaise !== undefined ? { ptsPaise: original.ptsPaise } : {}),
          purchaseCost: original.purchaseCost,
          hsnCode: original.hsnCode,
          gstRate: original.gstRate,
          status: isRestock ? "active" : "quarantined",
        },
        session,
      );
      const updated = await Medicine.findOneAndUpdate(
        { _id: medicine._id, locationId: scope.locationId, stockQuantity: medicine.stockQuantity, ...stockRevisionFilter(medicine.stockRevision) },
        { $inc: { stockQuantity: line.quantity, stockRevision: 1 } },
        { session, returnDocument: "after" },
      );
      if (!updated) throw new CommandError(409, "Source stock changed; refresh return review");
      const returnNotes = line.freeQuantity !== undefined && line.freeQuantity > 0
        ? `${input.reason} (${isRestock ? "Restocked" : "Quarantined"}: ${line.billedQuantity} billed + ${line.freeQuantity} free returned)`
        : `${input.reason}${isRestock ? " (Restocked after inspection)" : ""}`;
      await appendStockMovement(
        medicine,
        "sales_return",
        updated.stockQuantity,
        [{ batchId, beforeQuantity: 0, afterQuantity: line.quantity, quantityDelta: line.quantity }],
        session,
        {
          actorId: scope.actorId,
          clientRequestId: key,
          returnId: String(returnId),
          notes: returnNotes,
          disposition: isRestock ? "restock_return" : "quarantine_return",
        },
      );
      lines.push({ ...line, ...(isRestock ? { restockBatchId: batchId } : { quarantineBatchId: batchId }) });
    }
    const revision = invoice.returnRevision + 1, creditNoteNumber = await allocateCreditNoteNumber(scope.locationId, issuedAt);
    await createWithSession(PharmacyReturn, { _id: returnId, inventoryMode: prepared.source.inventoryMode, organizationId: scope.organizationId, locationId: scope.locationId, invoiceId, invoiceNumber: invoice.invoiceNumber, creditNoteId, actorId: scope.actorId, approvedBy: scope.actorId, operationKey: key, revision, reason: input.reason, reviewReference: input.reviewReference, createdAt: issuedAt, disposition: prepared.disposition, lines }, session);
    const note = await createWithSession<InstanceType<typeof InvoiceCreditNote>>(InvoiceCreditNote, { _id: creditNoteId, organizationId: scope.organizationId, locationId: scope.locationId, invoiceId, returnId, creditNoteNumber, noteKind: prepared.noteKind, sourceInvoiceNumber: invoice.invoiceNumber, sourceIssuedAt: invoice.issuedAt, issuedAt, currency: "INR", policy: "source-credit-paise-v1", taxAdjustment: prepared.taxAdjustment, issuerSnapshot: invoice.taxDocument!.toObject(), actorId: scope.actorId, reason: input.reason, reviewReference: input.reviewReference, ...prepared.totals }, session);
    const sellerProfile = prepared.source.isWholesale || prepared.noteKind === "gst_credit_note"
      ? await PharmacyTaxProfile.findOne({ organizationId: scope.organizationId, locationId: scope.locationId }).session(session).lean()
      : null;
    const itemBySourceLineId = new Map<string, any>(
      (invoice.items || []).map((item: any) => [String(item.pharmacyDispenseLineId || ""), item]),
    );
    const returnEvalLines = prepared.lines.map(rl => {
      const srcItem = itemBySourceLineId.get(String(rl.sourceLineId));
      const taxPaise = rl.cgstPaise + rl.sgstPaise + rl.utgstPaise + rl.igstPaise;
      const gstRate = typeof srcItem?.gstRate === "number" ? srcItem.gstRate : taxPaise > 0 ? 12 : 0;
      const taxTreatment = srcItem?.taxTreatment || (gstRate > 0 ? "taxable" : "exempt");
      return { gstRate, taxTreatment, grossAmountPaise: rl.grossAmountPaise };
    });
    const buyerGstin = String(invoice.customerGstin || invoice.taxDocument?.recipient?.gstin || "").trim().toUpperCase();
    const buyerReg = (invoice.taxDocument?.recipient as any)?.gstRegistration || (GSTIN_REGEX.test(buyerGstin) ? "registered" : "unregistered");
    const physicalReturnEval = sellerProfile && prepared.source.isWholesale
      ? evaluateCompliancePolicy({
          sellerProfile,
          documentKind: "credit_note",
          invoiceType: invoice.invoiceType || "B2B",
          buyerGstRegistration: buyerReg,
          buyerGstin: buyerGstin || undefined,
          isInterstate: Boolean(invoice.isInterstate),
          physicalMovement: true,
          lines: returnEvalLines,
          roundOffPaise: prepared.totals.roundOffPaise,
        })
      : null;
    const returnEwbApplicable = Boolean(physicalReturnEval?.eWayBillApplicable) || Boolean(input.returnEwbNo);
    const returnEwbMode = input.returnEwbMode || (returnEwbApplicable ? "buyer_ewb" : "none");
    if (prepared.noteKind === "gst_credit_note") {
      const crnPolicy = sellerProfile
        ? evaluateCompliancePolicy({
            sellerProfile,
            documentKind: "credit_note",
            invoiceType: invoice.invoiceType || "B2B",
            buyerGstRegistration: buyerReg,
            buyerGstin: buyerGstin || undefined,
            isInterstate: Boolean(invoice.isInterstate),
            lines: returnEvalLines,
            roundOffPaise: prepared.totals.roundOffPaise,
          })
        : null;
      const crnApplicable = Boolean(crnPolicy?.eInvoiceApplicable);
      const crnMode = crnPolicy?.eInvoiceMode === "gsp_api" ? "gsp_api" : "manual_portal";
      await createWithSession(
        PharmacyCreditNoteCompliance,
        {
          organizationId: scope.organizationId,
          locationId: scope.locationId,
          creditNoteId,
          invoiceId: invoice._id,
          creditNoteNumber,
          applicable: crnApplicable,
          status: !crnApplicable ? "not_applicable" : crnMode === "gsp_api" ? "pending_irp" : "pending_manual",
          ...(crnApplicable ? { providerMode: crnMode } : {}),
          returnEwbApplicable,
          ...(physicalReturnEval?.eWayBillReason ? { returnEwbMandatoryReason: physicalReturnEval.eWayBillReason } : {}),
          returnEwbMode,
          ...(input.returnEwbNo ? { returnEwbNo: input.returnEwbNo } : {}),
          updatedBy: scope.actorId,
        },
        session,
      );
      if (crnApplicable && crnMode === "gsp_api") {
        await enqueueEinvoiceOutboxJob({
          organizationId: scope.organizationId,
          locationId: scope.locationId,
          targetKind: "credit_note",
          targetId: String(creditNoteId),
          actorId: scope.actorId,
          requestKey: key,
          session,
        });
      }
    } else {
      await createWithSession(
        PharmacyCreditNoteCompliance,
        {
          organizationId: scope.organizationId,
          locationId: scope.locationId,
          creditNoteId,
          invoiceId: invoice._id,
          creditNoteNumber,
          applicable: false,
          status: "not_applicable",
          returnEwbApplicable,
          ...(physicalReturnEval?.eWayBillReason ? { returnEwbMandatoryReason: physicalReturnEval.eWayBillReason } : {}),
          returnEwbMode,
          ...(input.returnEwbNo ? { returnEwbNo: input.returnEwbNo } : {}),
          updatedBy: scope.actorId,
        },
        session,
      );
    }
    invoice.creditedPaise += prepared.totals.payablePaise; invoice.returnRevision = revision; invoice.paymentRevision++;
    const due = Math.max(0, prepared.source.balances.totalPaise - prepared.source.balances.paidPaise - invoice.creditedPaise - (invoice.creditAdjustedInPaise ?? 0));
    invoice.balanceDue = due / 100; invoice.status = due === 0 ? "paid" : invoice.amountPaid > 0 ? "partially_paid" : "unpaid";
    await invoice.save({ session });
    const nextBalance = invoiceBalancePaise(invoice, true);
    await createWithSession(AuditLog, { organizationId: scope.organizationId, userId: scope.actorId, action: "PHARMACY_SALES_RETURN", category: "BILLING", targetModel: "PharmacyReturn", targetId: returnId,
      details: { invoiceId, creditNoteId, creditNoteNumber, noteKind: prepared.noteKind, payablePaise: prepared.totals.payablePaise, disposition: prepared.disposition, reviewReference: input.reviewReference, revision } }, session);
    await pinPharmacyContinuityLocation(scope.locationId, session);
    const data = { returnId: String(returnId), invoiceId, invoiceNumber: invoice.invoiceNumber, locationId: scope.locationId, creditNoteId: String(creditNoteId), creditNoteNumber, noteKind: prepared.noteKind, creditedPaise: prepared.totals.payablePaise, totalCreditedPaise: invoice.creditedPaise,
      balancePaise: nextBalance.balancePaise, refundPayablePaise: nextBalance.refundPayablePaise, disposition: prepared.disposition, revision, taxAdjustment: note.taxAdjustment, requestKey: key };
  const saved = await OperationReceipt.updateOne({ scope: operationScope(scope), key }, { $set: { responseCiphertext: JSON.stringify({ version: 1, actorId: scope.actorId, data }) } }).session(session);
    if (saved.matchedCount !== 1) throw new CommandError(409, "Return reservation changed; keep the same reference");
    return String(returnId);
  }), { writeConcern: { w: "majority" } });
  return { ...await recoverPharmacyReturn(req, input.locationId, key), replayed: command.replayed };
}

export async function commitUnlinkedExpiryReturn(req: FastifyRequest) {
  const input = unlinkedExpiryReturnInput(req.body);
  const scope = await purchaseScope(req, input.locationId);
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) {
    throw new CommandError(428, "A stable Idempotency-Key is required for expiry return");
  }

  const command = await executeRecordedCommand(
    operationScope(scope),
    key,
    { actorId: scope.actorId, returnKind: "unlinked_expiry", ...input },
    () =>
      withTransaction(async session => {
        requireStockTransaction(session);
        const location = await Location.findOne({ _id: scope.locationId, organizationId: scope.organizationId })
          .select("pharmacyCapability")
          .session(session)
          .lean();
        if (!location) throw new CommandError(404, "Branch not found");
        const inventoryMode = (location.pharmacyCapability?.inventoryMode || "tracked") as "tracked" | "billing_only";
        const issuedAt = new Date();
        await assertAccountingDateOpen({ organizationId: scope.organizationId, locationId: scope.locationId, date: issuedAt, session, actorId: scope.actorId, reference: "unlinked_customer_return" });
        const timezone = await getLocationTimezone(scope.locationId);

        let party: any = null;
        if (input.customerId) {
          party = await PharmacyParty.findOne({
            _id: input.customerId,
            organizationId: scope.organizationId,
            locationIds: scope.locationId,
            kinds: "customer",
            archived: false,
          }).session(session);
          if (!party) throw new CommandError(404, "Customer not found at this branch");
        }

        const returnId = new mongoose.Types.ObjectId();
        const lines: any[] = [];
        let totalCreditPaise = 0;

        for (const reqLine of input.lines) {
          const medicine = await Medicine.findOne({
            _id: reqLine.medicineId,
            locationId: scope.locationId,
            deletedAt: null,
          }).session(session);
          if (!medicine?.unitDefinition) {
            throw new CommandError(409, "Product unit configuration is required to record returned expired batches");
          }
          if (medicine.retailNonLot) {
            throw new CommandError(409, `${medicine.name} is billed as general merchandise without batch or expiry tracking`);
          }
          if ((medicine.stockRevision ?? 0) !== reqLine.expectedStockRevision) {
            throw new CommandError(409, `Stock changed for ${medicine.name}; refresh product list before returning`);
          }
          totalCreditPaise += reqLine.creditPaise;

          let quarantineBatchId: mongoose.Types.ObjectId | undefined;
          if (inventoryMode === "tracked") {
            const inventory = await MedicineBatch.find({ medicineId: medicine._id }).limit(5001).session(session);
            if (inventory.length > 5000 || inventory.some(lot => lot.lotVersion !== 1 || String(lot.locationId) !== scope.locationId)) {
              throw new CommandError(409, `Lot history for ${medicine.name} requires inventory review`);
            }
            for (const lot of inventory) validateCapturedLot(lot, medicine.unitDefinition, scope.organizationId);
            if (
              inventory.reduce((sum, lot) => sum + BigInt(lot.quantity), 0n) !== BigInt(medicine.stockQuantity) ||
              !Number.isSafeInteger(medicine.stockQuantity + reqLine.quantity)
            ) {
              throw new CommandError(409, `Stock reconciliation failed for ${medicine.name}`);
            }

            const unitSnapshot = normalizeUnitDefinition(medicine.unitDefinition, medicine.unitDefinition.version);
            const expirySnapshot = lotExpiry(reqLine.expiry, timezone);
            const unitCostPaise = Math.max(0, Math.round(Number(medicine.costPrice || 0) * 100));
            const costTotalPaise = unitCostPaise * reqLine.quantity;
            const sellingPricePaise = Math.max(0, Math.round(Number(medicine.price || 0) * 100));

            quarantineBatchId = new mongoose.Types.ObjectId();
            await createWithSession(
              MedicineBatch,
              {
                _id: quarantineBatchId,
                organizationId: scope.organizationId,
                locationId: scope.locationId,
                medicineId: medicine._id,
                lotVersion: 1,
                receiptKind: "return",
                receiptLineId: crypto.randomUUID(),
                receivedAt: issuedAt,
                receivedQuantity: reqLine.quantity,
                quantity: reqLine.quantity,
                returnSource: { returnId, unlinked: true },
                returnDisposition: "quarantined",
                unitSnapshot,
                costBasis: { totalPaise: costTotalPaise, receivedBaseUnits: reqLine.quantity, currency: "INR" },
                expirySnapshot,
                expiryDate: expirySnapshot.cutoff,
                batchNumber: reqLine.batchNumber,
                sellingPricePaise,
                sellingPrice: sellingPricePaise / 100,
                purchaseCost: costTotalPaise / reqLine.quantity / 100,
                hsnCode: medicine.taxClassification?.hsnCode || medicine.hsnCode || "3004",
                gstRate: medicine.taxClassification?.gstRate ?? medicine.gstRate ?? 0,
                status: "quarantined",
              },
              session,
            );

            const updated = await Medicine.findOneAndUpdate(
              { _id: medicine._id, locationId: scope.locationId, stockQuantity: medicine.stockQuantity, ...stockRevisionFilter(medicine.stockRevision) },
              { $inc: { stockQuantity: reqLine.quantity, stockRevision: 1 }, $set: { stockLedgerStartedAt: medicine.stockLedgerStartedAt || issuedAt } },
              { session, returnDocument: "after" },
            );
            if (!updated) throw new CommandError(409, `Stock changed for ${medicine.name}; refresh before returning`);

            await appendStockMovement(
              medicine,
              "sales_return",
              updated.stockQuantity,
              [{ batchId: quarantineBatchId, beforeQuantity: 0, afterQuantity: reqLine.quantity, quantityDelta: reqLine.quantity }],
              session,
              {
                actorId: scope.actorId,
                clientRequestId: key,
                returnId: String(returnId),
                notes: `Unlinked expiry quarantine (${reqLine.batchNumber}): ${input.reason}`,
                disposition: "quarantine_return",
              },
            );
          }

          lines.push({
            medicineId: medicine._id,
            ...(quarantineBatchId ? { quarantineBatchId } : {}),
            disposition: "quarantined",
            description: medicine.name,
            batchNumber: reqLine.batchNumber,
            expiryValue: reqLine.expiry.value,
            quantity: reqLine.quantity,
            condition: "expired",
            baseAmountPaise: reqLine.creditPaise,
            cgstPaise: 0,
            sgstPaise: 0,
            utgstPaise: 0,
            igstPaise: 0,
            grossAmountPaise: reqLine.creditPaise,
            payablePaise: reqLine.creditPaise,
            roundOffPaise: 0,
          });
        }

        let financialNoteId: mongoose.Types.ObjectId | undefined;
        let financialNoteNumber: string | undefined;
        if (party && totalCreditPaise > 0) {
          financialNoteId = new mongoose.Types.ObjectId();
          const numbering = await allocateFinancialNoteNumber(scope.locationId, "credit_note", issuedAt);
          financialNoteNumber = numbering.noteNumber;
          const sourceDate = locationDateKey(issuedAt, timezone);
          const cashEventId = new mongoose.Types.ObjectId();
          await createWithSession(
            PharmacyCashEvent,
            {
              _id: cashEventId,
              organizationId: scope.organizationId,
              locationId: scope.locationId,
              partyId: party._id,
              financialNoteId,
              actorId: scope.actorId,
              kind: "customer_financial_credit",
              direction: "none",
              amountPaise: totalCreditPaise,
              unallocatedAmountPaise: totalCreditPaise,
              paymentMethod: "credit_note",
              currency: "INR",
              referenceNumber: numbering.noteNumber,
              normalizedReference: numbering.noteNumber.toUpperCase().replace(/\s+/g, ""),
              financialYear: indiaFinancialYear(issuedAt).label,
              sourceDate,
              reviewReference: input.reviewReference,
              evidenceMode: "staff_confirmed_manual",
              operationKey: `${key}:unlinked-cr`,
              recordedAt: issuedAt,
              notes: `Unlinked expiry commercial credit: ${input.reason}`,
              allocations: [],
            },
            session,
          );
          await createWithSession(
            PharmacyFinancialNote,
            {
              _id: financialNoteId,
              organizationId: scope.organizationId,
              locationId: scope.locationId,
              partyId: party._id,
              actorId: scope.actorId,
              partyRole: "customer",
              noteKind: "credit_note",
              taxTreatment: "commercial_no_gst",
              reasonCategory: "other",
              noteNumber: numbering.noteNumber,
              financialYear: numbering.financialYear,
              noteSeries: numbering.noteSeries,
              issuedAt,
              sourceDate,
              currency: "INR",
              cashEventId,
              appliedPaise: 0,
              unallocatedPaise: totalCreditPaise,
              taxMode: "exempt",
              gstRate: 0,
              baseAmountPaise: totalCreditPaise,
              cgstPaise: 0,
              sgstPaise: 0,
              utgstPaise: 0,
              igstPaise: 0,
              totalPaise: totalCreditPaise,
              partySnapshot: { name: party.name, ...(party.gstin ? { gstin: party.gstin } : {}), ...(party.stateCode ? { stateCode: party.stateCode } : {}) },
              reason: `Unlinked customer expiry return (no GST adjustment): ${input.reason}`,
              ...(input.referenceInvoiceNumbers?.length ? { referenceNumber: input.referenceInvoiceNumbers.join(", ") } : {}),
              reviewReference: input.reviewReference,
              operationKey: `${key}:fin-note`,
            },
            session,
          );
        }

        await createWithSession(
          PharmacyReturn,
          {
            _id: returnId,
            inventoryMode,
            returnKind: "unlinked_expiry",
            organizationId: scope.organizationId,
            locationId: scope.locationId,
            ...(party ? { partyId: party._id, customerName: party.name } : input.customerName ? { customerName: input.customerName } : {}),
            ...(financialNoteId ? { financialNoteId } : {}),
            ...(input.referenceInvoiceNumbers?.length ? { referenceInvoiceNumbers: input.referenceInvoiceNumbers } : {}),
            actorId: scope.actorId,
            approvedBy: scope.actorId,
            operationKey: key,
            revision: 1,
            reason: input.reason,
            reviewReference: input.reviewReference,
            createdAt: issuedAt,
            disposition: "quarantined",
            approvedCreditPaise: totalCreditPaise,
            lines,
          },
          session,
        );

        await createWithSession(
          AuditLog,
          {
            organizationId: scope.organizationId,
            userId: scope.actorId,
            action: "PHARMACY_SALES_RETURN",
            category: "BILLING",
            targetModel: "PharmacyReturn",
            targetId: returnId,
            details: {
              returnKind: "unlinked_expiry",
              inventoryMode,
              partyId: party?._id,
              financialNoteId,
              financialNoteNumber,
              approvedCreditPaise: totalCreditPaise,
              referenceInvoiceNumbers: input.referenceInvoiceNumbers,
            },
          },
          session,
        );
        await pinPharmacyContinuityLocation(scope.locationId, session);
        return String(returnId);
      }),
    { writeConcern: { w: "majority" } },
  );

  const saved = await PharmacyReturn.findOne({
    _id: command.resultId,
    organizationId: scope.organizationId,
    locationId: scope.locationId,
  }).lean();
  if (!saved) throw new CommandError(409, "Committed unlinked expiry return is not visible");
  let financialNoteNumber: string | undefined;
  if (saved.financialNoteId) {
    const fn = await PharmacyFinancialNote.findById(saved.financialNoteId).select("noteNumber").lean();
    financialNoteNumber = fn?.noteNumber;
  }
  return {
    returnId: String(saved._id),
    returnKind: saved.returnKind,
    inventoryMode: saved.inventoryMode,
    disposition: saved.disposition,
    approvedCreditPaise: saved.approvedCreditPaise ?? 0,
    ...(saved.financialNoteId ? { financialNoteId: String(saved.financialNoteId), financialNoteNumber } : {}),
    ...(saved.referenceInvoiceNumbers?.length ? { referenceInvoiceNumbers: saved.referenceInvoiceNumbers } : {}),
    lines: saved.lines,
    replayed: command.replayed,
  };
}
