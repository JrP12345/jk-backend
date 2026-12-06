import mongoose from "mongoose";
import type { FastifyRequest } from "fastify";
import { PharmacyPurchase } from "../models/PharmacyPurchase.ts";
import { PharmacyPurchaseReceipt } from "../models/PharmacyPurchaseReceipt.ts";
import { PharmacyPurchaseReturn } from "../models/PharmacyPurchaseReturn.ts";
import { PharmacyPurchaseReturnCompliance } from "../models/PharmacyPurchaseReturnCompliance.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { Medicine } from "../models/Medicine.ts";
import { PharmacyRecall } from "../models/PharmacyRecall.ts";
import { OperationReceipt } from "../models/OperationReceipt.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { purchaseReturnInput, unlinkedSupplierReturnInput } from "../schemas/pharmacyPurchaseReturns.ts";
import { identifier } from "../schemas/pharmacyPurchases.ts";
import { allocateDeliveryChallanNumber } from "../utilities/invoiceNumber.ts";
import { evaluateCompliancePolicy } from "../utilities/pharmacyCompliance.ts";
import { resolveWholesaleTaxContext } from "../utilities/pharmacyWholesaleGst.ts";
import { assertAccountingDateOpen } from "./PharmacyAccountingPeriodService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { allocateSourceCredit } from "./InvoiceCalculationService.ts";
import { CommandError, executeRecordedCommand } from "./CommandReceiptService.ts";
import { appendStockMovement } from "./PharmacyStockMovementService.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { requireStockTransaction, stockRevisionFilter } from "../utilities/pharmacyInventory.ts";
import { validateCapturedLot } from "../utilities/pharmacyLot.ts";
import { pinPharmacyContinuityLocation } from "../utilities/pharmacyCapability.ts";
import { decryptField } from "../utilities/cryptoEnvelope.ts";
import { recordSupplierReturnItcReversalInTransaction } from "./PharmacyItcService.ts";

type Scope = Awaited<ReturnType<typeof purchaseScope>>;
const operationScope = (scope: Scope) => `pharmacy-purchase-return:${scope.organizationId}:${scope.locationId}`;
export async function purchaseReturnSource(scope: Scope, purchaseId: string, session: mongoose.ClientSession | null, budget?: { rows: number; deadline: number }) {
  const consume = (rows = 0) => { if (budget && ((budget.rows -= rows) < 0 || Date.now() > budget.deadline)) throw new CommandError(409, "Expiry preparation exceeds its source read budget; narrow the window"); };
  consume();
  const purchase = await PharmacyPurchase.findOne({ _id: purchaseId, organizationId: scope.organizationId, locationId: scope.locationId, status: "posted" }).maxTimeMS(5000).session(session);
  if (!purchase?.posting) throw new CommandError(404, "Posted supplier purchase not found");
  const receipts = await PharmacyPurchaseReceipt.find({ purchaseId, organizationId: scope.organizationId, locationId: scope.locationId }).sort({ revision: 1 }).limit(101).maxTimeMS(5000).session(session).lean();
  const returns = await PharmacyPurchaseReturn.find({ purchaseId, organizationId: scope.organizationId, locationId: scope.locationId }).limit(1001).maxTimeMS(5000).session(session).lean();
  if (receipts.length > 100 || receipts.length !== purchase.receiptCount || returns.length > 1000) throw new CommandError(409, "Supplier receipt/return history exceeds its review bound");
  consume(purchase.lines.length + receipts.length + returns.length + returns.reduce((sum, row) => sum + row.lines.length, 0));
  const allocations = allocateSourceCredit(purchase.lines.map(line => {
    const captured = purchase.posting!.calculation.lines.find(row => row.lineId === line.lineId), quantity = line.billedBaseUnits + line.freeBaseUnits;
    if (!captured || !quantity) throw new CommandError(409, "Supplier calculation/source units need review");
    return { lineId: line.lineId, quantity, baseAmountPaise: captured.grossAmountPaise, cgstPaise: 0, sgstPaise: 0, lots: [{ batchId: line.lineId, quantity, unitPricePaise: 1 }] };
  }), purchase.posting.payablePaise);
  const offsets = new Map<string, number>(), rows: any[] = [];
  for (const receipt of receipts) for (const received of receipt.lines) {
    consume(1);
    const line = purchase.lines.find(line => line.lineId === received.purchaseLineId), basis = allocations.find(row => row.lineId === received.purchaseLineId);
    if (!line || !basis || !line.unitSnapshot) throw new CommandError(409, "Received supplier source is incomplete");
    const quantity = received.billedBaseUnits + received.freeBaseUnits, offset = offsets.get(line.lineId) || 0;
    if (!Number.isSafeInteger(quantity) || quantity <= 0 || offset + quantity > basis.quantity) throw new CommandError(409, "Supplier received quantities do not reconcile");
    offsets.set(line.lineId, offset + quantity);
    const batch = await MedicineBatch.findOne({ _id: received.batchId, medicineId: received.medicineId, organizationId: scope.organizationId, locationId: scope.locationId, lotVersion: 1, receiptKind: "receipt", "purchaseSource.purchaseId": purchaseId, "purchaseSource.receiptId": receipt._id, "purchaseSource.purchaseLineId": line.lineId }).maxTimeMS(5000).session(session);
    const medicine = await Medicine.findOne({ _id: received.medicineId, locationId: scope.locationId }).maxTimeMS(5000).session(session);
    if (!batch || !medicine?.unitDefinition || batch.receivedQuantity !== quantity) throw new CommandError(409, "Owned received lot evidence needs review");
    validateCapturedLot(batch, line.unitSnapshot, scope.organizationId); validateCapturedLot(batch, medicine.unitDefinition, scope.organizationId);
    const returned = returns.flatMap(row => row.lines).filter(row => String(row.receiptId) === String(receipt._id) && row.receiptLineId === received.lineId).reduce((sum, row) => sum + row.quantity, 0);
    if (!Number.isSafeInteger(returned) || returned > quantity) throw new CommandError(409, "Supplier returned quantities need review");
    const budget = BigInt(basis.payablePaise) * BigInt(offset + quantity) / BigInt(basis.quantity) - BigInt(basis.payablePaise) * BigInt(offset) / BigInt(basis.quantity);
    rows.push({ receiptId: String(receipt._id), receiptLineId: received.lineId, purchaseLineId: line.lineId, batchId: String(batch._id), medicineId: String(medicine._id), description: line.medicineSnapshot?.name || "Captured product", batchNumber: batch.batchNumber,
      unitSnapshot: line.unitSnapshot, expiryValue: batch.expirySnapshot!.value, receivedQuantity: quantity, returnedQuantity: returned, onHandQuantity: batch.quantity, remainingQuantity: Math.min(quantity - returned, batch.quantity), expectedStockRevision: medicine.stockRevision, creditBudgetPaise: Number(budget) });
  }
  if (rows.length > 1000 || purchase.lines.some(line => { const progress = purchase.receiptProgress?.find(row => row.lineId === line.lineId); return !progress || (offsets.get(line.lineId) || 0) !== progress.billedBaseUnits + progress.freeBaseUnits; })) throw new CommandError(409, "Supplier receipt progress needs review");
  return { purchase, rows, returns };
}
export async function readPurchaseReturnSource(req: FastifyRequest, id: string, locationId: unknown) {
  const scope = await purchaseScope(req, locationId), purchaseId = identifier(id);
  return withTransaction(async session => {
    const source = await purchaseReturnSource(scope, purchaseId, session);
    return { purchaseId, locationId: scope.locationId, supplierId: String(source.purchase.supplierId), supplierName: source.purchase.supplierSnapshot.name, supplierInvoiceNumber: source.purchase.supplierInvoiceNumber, currency: "INR", purchaseRevision: source.purchase.revision, settlementRevision: source.purchase.settlementRevision, payablePaise: source.purchase.posting!.payablePaise,
      lines: source.rows, returns: source.returns.map(({ _id, ...row }) => ({ ...row, id: String(_id) })) };
  }, { readConcern: { level: "snapshot" } });
}
async function prepare(scope: Scope, purchaseId: string, input: ReturnType<typeof purchaseReturnInput>, session: mongoose.ClientSession | null) {
  const source = await purchaseReturnSource(scope, purchaseId, session);
  const lines = input.lines.map(line => {
    const row = source.rows.find(row => row.receiptId === line.receiptId && row.receiptLineId === line.receiptLineId);
    if (!row || line.quantity > row.remainingQuantity) throw new CommandError(409, "Supplier return exceeds original received or remaining on-hand source quantity");
    const budget = BigInt(row.creditBudgetPaise), before = BigInt(row.returnedQuantity), quantity = BigInt(line.quantity), received = BigInt(row.receivedQuantity);
    return { receiptId: row.receiptId, receiptLineId: row.receiptLineId, purchaseLineId: row.purchaseLineId, medicineId: row.medicineId, batchId: row.batchId, batchNumber: row.batchNumber, quantity: line.quantity, expectedStockRevision: row.expectedStockRevision,
      expectedCreditPaise: Number(budget * (before + quantity) / received - budget * before / received) };
  });
  const expected = lines.reduce((sum, line) => sum + BigInt(line.expectedCreditPaise), 0n);
  if (expected > BigInt(Number.MAX_SAFE_INTEGER)) throw new CommandError(409, "Expected supplier credit exceeds supported bounds");
  return { source, lines, expectedCreditPaise: Number(expected) };
}
export async function quotePurchaseReturn(req: FastifyRequest, rawId: string) {
  const input = purchaseReturnInput(req.body), scope = await purchaseScope(req, input.locationId), purchaseId = identifier(rawId);
  return withTransaction(async session => {
    const prepared = await prepare(scope, purchaseId, input, session);
    return { purchaseId, locationId: scope.locationId, currency: "INR", expectedCreditPaise: prepared.expectedCreditPaise, lines: prepared.lines,
      issueInput: { ...input, expectedPurchaseRevision: prepared.source.purchase.revision, expectedSettlementRevision: prepared.source.purchase.settlementRevision, expectedCreditPaise: prepared.expectedCreditPaise,
        lines: prepared.lines.map(({ receiptId, receiptLineId, quantity, expectedStockRevision }) => ({ receiptId, receiptLineId, quantity, expectedStockRevision })) } };
  }, { readConcern: { level: "snapshot" } });
}
async function createPurchaseReturnComplianceInTx(params: {
  scope: Scope;
  returnId: mongoose.Types.ObjectId;
  purchaseId?: string;
  supplierId: mongoose.Types.ObjectId;
  returnKind: "purchase_linked" | "unlinked_expiry";
  circularMode: "standard_return" | "circular_72_option_a_tax_invoice" | "circular_72_option_b_challan";
  documentNumber: string;
  expectedCreditPaise: number;
  lines?: Array<{ gstRate?: number; taxTreatment?: string; grossAmountPaise?: number }>;
  session: mongoose.ClientSession;
}) {
  const [sellerProfile, supplierParty] = await Promise.all([
    PharmacyTaxProfile.findOne({ organizationId: params.scope.organizationId, locationId: params.scope.locationId }).session(params.session).lean(),
    PharmacyParty.findOne({ _id: params.supplierId, organizationId: params.scope.organizationId }).session(params.session).lean(),
  ]);
  const supplierState = String(supplierParty?.stateCode || supplierParty?.licence?.stateCode || sellerProfile?.stateCode || "").trim();
  const isInterstate = Boolean(sellerProfile?.stateCode && supplierState && sellerProfile.stateCode !== supplierState);
  let optionATaxFields: Record<string, unknown> = {};
  if (params.circularMode === "circular_72_option_a_tax_invoice" && sellerProfile) {
    const taxMode = resolveWholesaleTaxContext({
      sellerStateCode: sellerProfile.stateCode,
      sellerRegistration: sellerProfile.registration,
      buyerBillingStateCode: supplierState || sellerProfile.stateCode,
    }).taxMode;
    let taxablePaise = 0, cgstPaise = 0, sgstPaise = 0, utgstPaise = 0, igstPaise = 0, dominantRate = 0;
    const srcLines = params.lines?.length ? params.lines : [{ taxTreatment: "taxable", grossAmountPaise: params.expectedCreditPaise, gstRate: 0 }];
    for (const l of srcLines) {
      const gross = Math.max(0, Math.round(Number(l.grossAmountPaise || 0)));
      const rate = l.taxTreatment === "taxable" ? Math.max(0, Number(l.gstRate || 0)) : 0;
      if (rate > dominantRate) dominantRate = rate;
      if (rate === 0 || gross === 0) {
        taxablePaise += gross;
        continue;
      }
      const rateBps = BigInt(Math.round(rate * 100));
      const base = Number((BigInt(gross) * 10000n + (10000n + rateBps) / 2n) / (10000n + rateBps));
      const tax = Math.max(0, gross - base);
      taxablePaise += base;
      if (taxMode === "igst") igstPaise += tax;
      else if (taxMode === "utgst") {
        const half = Math.floor(tax / 2);
        cgstPaise += tax - half;
        utgstPaise += half;
      } else {
        const half = Math.floor(tax / 2);
        cgstPaise += tax - half;
        sgstPaise += half;
      }
    }
    optionATaxFields = {
      taxablePaise,
      cgstPaise,
      sgstPaise,
      utgstPaise,
      igstPaise,
      gstRate: dominantRate,
      supplyType: isInterstate ? "inter_state" : taxMode === "utgst" ? "intra_ut" : "intra_state",
    };
  }
  const policyEval = sellerProfile
    ? evaluateCompliancePolicy({
        sellerProfile,
        documentKind: params.circularMode === "circular_72_option_a_tax_invoice" ? "tax_invoice" : "purchase_return",
        invoiceType: "B2B",
        buyerGstRegistration: supplierParty?.gstRegistration,
        buyerGstin: supplierParty?.gstin || undefined,
        isInterstate,
        physicalMovement: true,
        lines: params.lines?.length ? params.lines : [{ taxTreatment: "taxable", grossAmountPaise: params.expectedCreditPaise }],
        roundOffPaise: 0,
      })
    : null;
  const eWayBillState = {
    applicable: Boolean(policyEval?.eWayBillApplicable),
    ...(policyEval?.eWayBillReason ? { mandatoryReason: policyEval.eWayBillReason } : {}),
    ...(policyEval?.eWayBillThresholdPaise !== undefined ? { thresholdPaise: policyEval.eWayBillThresholdPaise } : {}),
    status: policyEval?.eWayBillApplicable ? ("pending" as const) : ("not_applicable" as const),
    providerMode: policyEval?.eWayBillApplicable ? policyEval.eWayBillMode : ("none" as const),
  };
  const dispatchState = {
    mode: "delivery" as const,
    status: "not_dispatched" as const,
    revision: 0,
    ...(supplierParty?.address ? { shippingAddress: supplierParty.address } : {}),
    ...(supplierParty?.city ? { shippingCity: supplierParty.city } : {}),
    ...(supplierState ? { shippingStateCode: supplierState } : {}),
    ...(supplierParty?.pincode ? { shippingPinCode: supplierParty.pincode } : {}),
  };
  await createWithSession(
    PharmacyPurchaseReturnCompliance,
    {
      organizationId: params.scope.organizationId,
      locationId: params.scope.locationId,
      purchaseReturnId: params.returnId,
      ...(params.purchaseId ? { purchaseId: params.purchaseId } : {}),
      supplierId: params.supplierId,
      returnKind: params.returnKind,
      circularMode: params.circularMode,
      documentNumber: params.documentNumber,
      ...optionATaxFields,
      eWayBill: eWayBillState,
      dispatch: dispatchState,
      updatedBy: params.scope.actorId,
    },
    params.session,
  );
  return { documentNumber: params.documentNumber, eWayBill: eWayBillState, dispatch: dispatchState };
}

export async function readPurchaseReturnCompliance(req: FastifyRequest, rawId: string) {
  const scope = await purchaseScope(req, (req.query as { locationId?: string })?.locationId);
  const id = identifier(rawId);
  const comp = await PharmacyPurchaseReturnCompliance.findOne({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
    $or: [{ purchaseReturnId: id }, { _id: id }],
  }).lean();
  if (!comp) throw new CommandError(404, "Supplier return compliance record not found");
  return comp;
}

export async function recoverPurchaseReturn(req: FastifyRequest, locationId: unknown, key: string) {
  const scope = await purchaseScope(req, locationId);
  if (!/^[a-zA-Z0-9_-]{8,100}$/.test(key)) throw new CommandError(400, "Invalid supplier return reference");
  const saved = await OperationReceipt.findOne({ scope: operationScope(scope), key }).select("+responseCiphertext").lean();
  if (!saved?.resultId || !saved.responseCiphertext) throw new CommandError(404, "No committed supplier return is visible. Keep the same reference.");
  let captured: any; try { captured = JSON.parse(decryptField(saved.responseCiphertext)); } catch { throw new CommandError(409, "Supplier return evidence needs review"); }
  if (captured.actorId !== scope.actorId) throw new CommandError(404, "No supplier return is visible for this operator");
  if (captured.version !== 1 || captured.data?.returnId !== String(saved.resultId) || !await PharmacyPurchaseReturn.exists({ _id: saved.resultId, organizationId: scope.organizationId, locationId: scope.locationId })) throw new CommandError(409, "Supplier return result needs review");
  return captured.data;
}
export async function commitPurchaseReturn(req: FastifyRequest, rawId: string) {
  const input = purchaseReturnInput(req.body, true), scope = await purchaseScope(req, input.locationId), purchaseId = identifier(rawId), key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) throw new CommandError(428, "A stable Idempotency-Key is required for supplier return");
  const command = await executeRecordedCommand(operationScope(scope), key, { actorId: scope.actorId, purchaseId, ...input }, () => withTransaction(async session => {
    requireStockTransaction(session);
    const prepared = await prepare(scope, purchaseId, input, session), purchase = prepared.source.purchase;
    if (purchase.revision !== input.expectedPurchaseRevision || purchase.settlementRevision !== input.expectedSettlementRevision || prepared.expectedCreditPaise !== input.expectedCreditPaise || input.lines.some(line => prepared.lines.find(row => row.receiptId === line.receiptId && row.receiptLineId === line.receiptLineId)!.expectedStockRevision !== line.expectedStockRevision)) throw new CommandError(409, "Supplier source, stock or settlement changed; refresh the return review");
    let activeRecall: any = null;
    if ((input as any).recallId) {
      activeRecall = await PharmacyRecall.findOne({ _id: (input as any).recallId, organizationId: scope.organizationId, status: { $ne: "closed" } }).session(session);
      if (!activeRecall) throw new CommandError(409, "Active open recall record is required to return quarantined recall lots");
    }
    const allowedBatchStatuses = activeRecall ? ["active", "expired", "depleted", "quarantined"] : ["active", "expired", "depleted"];
    const returnId = new mongoose.Types.ObjectId(), lines: any[] = [], complianceLines: Array<{ gstRate?: number; taxTreatment?: string; grossAmountPaise: number }> = [];
    for (const line of prepared.lines) {
      const medicine = await Medicine.findOne({ _id: line.medicineId, locationId: scope.locationId }).session(session), batch = await MedicineBatch.findOne({ _id: line.batchId, organizationId: scope.organizationId, locationId: scope.locationId }).session(session);
      if (!medicine?.unitDefinition || !batch || !allowedBatchStatuses.includes(batch.status) || batch.quantity < line.quantity) throw new CommandError(409, "Received supplier stock needs review");
      if (batch.status === "quarantined" && activeRecall) {
        const recallMatches = activeRecall.branchScopes?.some((b: any) => String(b.locationId) === scope.locationId && (b.batchIds?.some((bid: any) => String(bid) === String(batch._id)) || (activeRecall.batchNumber && batch.batchNumber === activeRecall.batchNumber)));
        if (!recallMatches) throw new CommandError(409, "Quarantined batch is not part of the referenced recall");
      }
      complianceLines.push({
        gstRate: typeof medicine.gstRate === "number" ? medicine.gstRate : typeof batch.gstRate === "number" ? batch.gstRate : 0,
        taxTreatment: medicine.taxClassification?.treatment || "taxable",
        grossAmountPaise: line.expectedCreditPaise,
      });
      const inventory = await MedicineBatch.find({ medicineId: medicine._id }).limit(5001).session(session);
      if (inventory.length > 5000 || inventory.some(lot => lot.lotVersion !== 1 || String(lot.locationId) !== scope.locationId)) throw new CommandError(409, "Supplier lot history needs inventory review");
      for (const lot of inventory) validateCapturedLot(lot, medicine.unitDefinition, scope.organizationId);
      if (inventory.reduce((sum, lot) => sum + BigInt(lot.quantity), 0n) !== BigInt(medicine.stockQuantity)) throw new CommandError(409, "Supplier lots and physical aggregate do not reconcile");
      const quantity = batch.quantity - line.quantity, changed = await MedicineBatch.findOneAndUpdate({ _id: batch._id, quantity: batch.quantity }, { $set: { quantity, status: quantity === 0 ? "depleted" : batch.status } }, { session });
      if (!changed) throw new CommandError(409, "Supplier batch changed; refresh the return review");
      const updated = await Medicine.findOneAndUpdate({ _id: medicine._id, locationId: scope.locationId, stockQuantity: medicine.stockQuantity, ...stockRevisionFilter(medicine.stockRevision) }, { $inc: { stockQuantity: -line.quantity, stockRevision: 1 } }, { session, returnDocument: "after" });
      if (!updated) throw new CommandError(409, "Supplier stock changed; refresh the return review");
      const movement = await appendStockMovement(medicine, "purchase_return", updated.stockQuantity, [{ batchId: batch._id, beforeQuantity: batch.quantity, afterQuantity: quantity, quantityDelta: -line.quantity }], session,
        { actorId: scope.actorId, clientRequestId: key, returnId: String(returnId), notes: input.reason, purchaseSource: { purchaseId, purchaseLineId: line.purchaseLineId, receiptId: line.receiptId } });
      const { expectedStockRevision: _stock, ...captured } = line; lines.push({ ...captured, movementId: movement._id });
    }
    purchase.settlementRevision++; await purchase.save({ session });
    if (activeRecall) {
      const returnedQty = lines.reduce((sum, l) => sum + Number(l.quantity || 0), 0);
      await PharmacyRecall.updateOne(
        { _id: activeRecall._id, organizationId: scope.organizationId },
        { $inc: { "summary.supplierReturnedUnits": returnedQty, revision: 1 } },
        { session },
      );
    }
    const issuedAt = new Date();
    await assertAccountingDateOpen({ organizationId: scope.organizationId, locationId: scope.locationId, date: issuedAt, session, actorId: scope.actorId, reference: purchase.supplierInvoiceNumber });
    const circularDocumentNumber =
      input.circularDocumentNumber ||
      (input.circularMode === "circular_72_option_b_challan"
        ? (await allocateDeliveryChallanNumber(scope.locationId, issuedAt)).challanNumber
        : undefined);
    await createWithSession(
      PharmacyPurchaseReturn,
      {
        _id: returnId,
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        returnKind: "purchase_linked",
        purchaseId,
        supplierId: purchase.supplierId,
        supplierInvoiceNumber: purchase.supplierInvoiceNumber,
        actorId: scope.actorId,
        operationKey: key,
        settlementRevision: purchase.settlementRevision,
        circularMode: input.circularMode,
        ...(circularDocumentNumber ? { circularDocumentNumber } : {}),
        createdAt: issuedAt,
        reason: input.reason,
        reviewReference: input.reviewReference,
        expectedCreditPaise: prepared.expectedCreditPaise,
        lines,
      },
      session,
    );
    await createWithSession(AuditLog, { organizationId: scope.organizationId, userId: scope.actorId, action: "PHARMACY_PURCHASE_RETURN", category: "BILLING", targetModel: "PharmacyPurchaseReturn", targetId: returnId, details: { purchaseId, expectedCreditPaise: prepared.expectedCreditPaise, circularMode: input.circularMode, circularDocumentNumber, settlementRevision: purchase.settlementRevision, supplierCreditConfirmed: false } }, session);
    const calcTotals = (purchase.posting as any)?.calculation?.totals;
    if (input.circularMode !== "circular_72_option_a_tax_invoice" && prepared.expectedCreditPaise > 0 && calcTotals && calcTotals.payablePaise > 0 &&
        purchase.supplierSnapshot?.gstRegistration === "registered") {
      const ratio = prepared.expectedCreditPaise / calcTotals.payablePaise;
      await recordSupplierReturnItcReversalInTransaction({
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        actorId: scope.actorId,
        returnId: String(returnId),
        supplierId: purchase.supplierId,
        supplierGstin: purchase.supplierSnapshot?.gstin || undefined,
        invoiceNumber: purchase.supplierInvoiceNumber,
        taxablePaise: Math.round((calcTotals.baseAmountPaise ?? calcTotals.taxablePaise ?? 0) * ratio),
        cgstPaise: Math.round((calcTotals.cgstPaise || 0) * ratio),
        sgstPaise: Math.round((calcTotals.sgstPaise || 0) * ratio),
        utgstPaise: Math.round((calcTotals.utgstPaise || 0) * ratio),
        igstPaise: Math.round((calcTotals.igstPaise || 0) * ratio),
        reason: input.reason,
      }, session);
    }
    const complianceDocNumber = (circularDocumentNumber || `PR-${String(returnId).slice(-10).toUpperCase()}`).slice(0, 16);
    const prCompliance = await createPurchaseReturnComplianceInTx({
      scope,
      returnId,
      purchaseId,
      supplierId: purchase.supplierId,
      returnKind: "purchase_linked",
      circularMode: input.circularMode,
      documentNumber: complianceDocNumber,
      expectedCreditPaise: prepared.expectedCreditPaise,
      lines: complianceLines,
      session,
    });
    await pinPharmacyContinuityLocation(scope.locationId, session);
    const data = { returnId: String(returnId), purchaseId, locationId: scope.locationId, expectedCreditPaise: prepared.expectedCreditPaise, circularMode: input.circularMode, ...(circularDocumentNumber ? { circularDocumentNumber } : {}), supplierCreditConfirmed: false, settlementRevision: purchase.settlementRevision, eWayBill: prCompliance.eWayBill, dispatch: prCompliance.dispatch, documentNumber: prCompliance.documentNumber, requestKey: key };
    const saved = await OperationReceipt.updateOne({ scope: operationScope(scope), key }, { $set: { responseCiphertext: JSON.stringify({ version: 1, actorId: scope.actorId, data }) } }).session(session);
    if (saved.matchedCount !== 1) throw new CommandError(409, "Supplier return reservation changed; keep the same reference");
    return String(returnId);
  }), { writeConcern: { w: "majority" } });
  return { ...await recoverPurchaseReturn(req, input.locationId, key), replayed: command.replayed };
}

export async function commitUnlinkedSupplierReturn(req: FastifyRequest) {
  const input = unlinkedSupplierReturnInput(req.body);
  const scope = await purchaseScope(req, input.locationId);
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) {
    throw new CommandError(428, "A stable Idempotency-Key is required for supplier expiry return");
  }

  const command = await executeRecordedCommand(
    operationScope(scope),
    key,
    { actorId: scope.actorId, returnKind: "unlinked_expiry", ...input },
    () =>
      withTransaction(async session => {
        requireStockTransaction(session);
        const party = await PharmacyParty.findOne({
          _id: input.supplierId,
          organizationId: scope.organizationId,
          locationIds: scope.locationId,
          kinds: "supplier",
          archived: false,
        }).session(session);
        if (!party) throw new CommandError(404, "Target supplier was not found at this branch");

        const returnId = new mongoose.Types.ObjectId();
        const issuedAt = new Date();
        let activeRecall: any = null;
        if ((input as any).recallId) {
          activeRecall = await PharmacyRecall.findOne({ _id: (input as any).recallId, organizationId: scope.organizationId, status: { $ne: "closed" } }).session(session);
          if (!activeRecall) throw new CommandError(409, "Active open recall record is required to return quarantined recall lots");
        }
        const allowedUnlinkedStatuses = activeRecall ? ["active", "expired", "quarantined"] : ["active", "expired"];
        await assertAccountingDateOpen({ organizationId: scope.organizationId, locationId: scope.locationId, date: issuedAt, session, actorId: scope.actorId, reference: "unlinked_purchase_return" });
        const lines: any[] = [];
        const lineTaxMeta: Array<{ gstRate: number; taxTreatment: string }> = [];

        for (const reqLot of input.lots) {
          const batch = await MedicineBatch.findOne({
            _id: reqLot.batchId,
            organizationId: scope.organizationId,
            locationId: scope.locationId,
          }).session(session);
          if (!batch || batch.lotVersion !== 1 || !allowedUnlinkedStatuses.includes(batch.status) || batch.quantity < reqLot.quantity) {
            throw new CommandError(409, "Unlinked return lot unavailable, insufficient quantity, or requires review");
          }
          if (batch.status === "quarantined" && activeRecall) {
            const recallMatches = activeRecall.branchScopes?.some((b: any) => String(b.locationId) === scope.locationId && (b.batchIds?.some((bid: any) => String(bid) === String(batch._id)) || (activeRecall.batchNumber && batch.batchNumber === activeRecall.batchNumber)));
            if (!recallMatches) throw new CommandError(409, "Quarantined batch is not part of the referenced recall");
          }
          const medicine = await Medicine.findOne({
            _id: batch.medicineId,
            locationId: scope.locationId,
          }).session(session);
          if (!medicine?.unitDefinition || medicine.stockRevision !== reqLot.expectedStockRevision) {
            throw new CommandError(409, "Product stock changed; refresh expiry preparation before returning");
          }
          const inventory = await MedicineBatch.find({ medicineId: medicine._id }).limit(5001).session(session);
          if (inventory.length > 5000 || inventory.some(lot => lot.lotVersion !== 1 || String(lot.locationId) !== scope.locationId)) {
            throw new CommandError(409, "Supplier lot history needs inventory review");
          }
          for (const lot of inventory) validateCapturedLot(lot, medicine.unitDefinition, scope.organizationId);
          if (inventory.reduce((sum, lot) => sum + BigInt(lot.quantity), 0n) !== BigInt(medicine.stockQuantity)) {
            throw new CommandError(409, "Supplier lots and physical aggregate do not reconcile");
          }
          const nextBatchQty = batch.quantity - reqLot.quantity;
          const changed = await MedicineBatch.findOneAndUpdate(
            { _id: batch._id, quantity: batch.quantity },
            { $set: { quantity: nextBatchQty, status: nextBatchQty === 0 ? "depleted" : batch.status } },
            { session },
          );
          if (!changed) throw new CommandError(409, "Supplier batch changed; refresh expiry preparation");
          const updated = await Medicine.findOneAndUpdate(
            { _id: medicine._id, locationId: scope.locationId, stockQuantity: medicine.stockQuantity, ...stockRevisionFilter(medicine.stockRevision) },
            { $inc: { stockQuantity: -reqLot.quantity, stockRevision: 1 }, $set: { stockLedgerStartedAt: medicine.stockLedgerStartedAt || issuedAt } },
            { session, returnDocument: "after" },
          );
          if (!updated) throw new CommandError(409, "Product stock changed; refresh expiry preparation");
          const movement = await appendStockMovement(
            medicine,
            "purchase_return",
            updated.stockQuantity,
            [{ batchId: batch._id, beforeQuantity: batch.quantity, afterQuantity: nextBatchQty, quantityDelta: -reqLot.quantity }],
            session,
            {
              actorId: scope.actorId,
              clientRequestId: key,
              returnId: String(returnId),
              notes: `${input.circularMode}: ${input.reason}`,
            },
          );
          lines.push({
            batchId: batch._id,
            medicineId: medicine._id,
            batchNumber: batch.batchNumber,
            quantity: reqLot.quantity,
            expectedCreditPaise: reqLot.expectedCreditPaise,
            movementId: movement._id,
          });
          lineTaxMeta.push({
            gstRate: typeof medicine.gstRate === "number" ? medicine.gstRate : typeof batch.gstRate === "number" ? batch.gstRate : 0,
            taxTreatment: medicine.taxClassification?.treatment || "taxable",
          });
        }
        if (activeRecall) {
          const returnedQty = input.lots.reduce((sum, l) => sum + Number(l.quantity || 0), 0);
          await PharmacyRecall.updateOne(
            { _id: activeRecall._id, organizationId: scope.organizationId },
            { $inc: { "summary.supplierReturnedUnits": returnedQty, revision: 1 } },
            { session },
          );
        }

        const totalLineExpected = lines.reduce((sum, l) => sum + l.expectedCreditPaise, 0);
        if (input.expectedCreditPaise !== totalLineExpected && lines.length === 1) {
          lines[0].expectedCreditPaise = input.expectedCreditPaise;
        }
        const reconciledExpected = lines.reduce((sum, l) => sum + l.expectedCreditPaise, 0);
        const circularDocumentNumber =
          input.circularDocumentNumber ||
          (input.circularMode === "circular_72_option_b_challan"
            ? (await allocateDeliveryChallanNumber(scope.locationId, issuedAt)).challanNumber
            : undefined);

        await createWithSession(
          PharmacyPurchaseReturn,
          {
            _id: returnId,
            organizationId: scope.organizationId,
            locationId: scope.locationId,
            returnKind: "unlinked_expiry",
            supplierId: party._id,
            actorId: scope.actorId,
            operationKey: key,
            settlementRevision: 0,
            circularMode: input.circularMode,
            ...(circularDocumentNumber ? { circularDocumentNumber } : {}),
            createdAt: issuedAt,
            reason: input.reason,
            reviewReference: input.reviewReference,
            expectedCreditPaise: reconciledExpected,
            lines,
          },
          session,
        );

        await createWithSession(
          AuditLog,
          {
            organizationId: scope.organizationId,
            userId: scope.actorId,
            action: "PHARMACY_PURCHASE_RETURN",
            category: "BILLING",
            targetModel: "PharmacyPurchaseReturn",
            targetId: returnId,
            details: {
              returnKind: "unlinked_expiry",
              supplierId: party._id,
              circularMode: input.circularMode,
              circularDocumentNumber,
              expectedCreditPaise: reconciledExpected,
            },
          },
          session,
        );
        const complianceLines = lines.map((l, idx) => ({
          gstRate: lineTaxMeta[idx]?.gstRate ?? 0,
          taxTreatment: lineTaxMeta[idx]?.taxTreatment || "taxable",
          grossAmountPaise: l.expectedCreditPaise,
        }));
        const unlinkedDocNumber = (circularDocumentNumber || `PR-${String(returnId).slice(-10).toUpperCase()}`).slice(0, 16);
        await createPurchaseReturnComplianceInTx({
          scope,
          returnId,
          supplierId: party._id,
          returnKind: "unlinked_expiry",
          circularMode: input.circularMode,
          documentNumber: unlinkedDocNumber,
          expectedCreditPaise: reconciledExpected,
          lines: complianceLines,
          session,
        });
        if (input.circularMode !== "circular_72_option_a_tax_invoice" && reconciledExpected > 0 && party.gstRegistration === "registered") {
          const sellerProfile = await PharmacyTaxProfile.findOne({ organizationId: scope.organizationId, locationId: scope.locationId }).session(session).lean();
          if (sellerProfile?.registration === "regular") {
            const supplierState = String(party.stateCode || party.licence?.stateCode || sellerProfile.stateCode || "").trim();
            const taxMode = resolveWholesaleTaxContext({
              sellerStateCode: sellerProfile.stateCode,
              sellerRegistration: sellerProfile.registration,
              buyerBillingStateCode: supplierState || sellerProfile.stateCode,
            }).taxMode;
            let taxablePaise = 0, cgstPaise = 0, sgstPaise = 0, utgstPaise = 0, igstPaise = 0;
            for (const cl of complianceLines) {
              const gross = Math.max(0, Math.round(Number(cl.grossAmountPaise || 0)));
              const rate = cl.taxTreatment === "taxable" ? Math.max(0, Number(cl.gstRate || 0)) : 0;
              if (rate === 0 || gross === 0) {
                taxablePaise += gross;
                continue;
              }
              const rateBps = BigInt(Math.round(rate * 100));
              const base = Number((BigInt(gross) * 10000n + (10000n + rateBps) / 2n) / (10000n + rateBps));
              const tax = Math.max(0, gross - base);
              taxablePaise += base;
              if (taxMode === "igst") igstPaise += tax;
              else if (taxMode === "utgst") {
                const half = Math.floor(tax / 2);
                cgstPaise += tax - half;
                utgstPaise += half;
              } else {
                const half = Math.floor(tax / 2);
                cgstPaise += tax - half;
                sgstPaise += half;
              }
            }
            if (cgstPaise + sgstPaise + utgstPaise + igstPaise > 0) {
              await recordSupplierReturnItcReversalInTransaction({
                organizationId: scope.organizationId,
                locationId: scope.locationId,
                actorId: scope.actorId,
                returnId: String(returnId),
                supplierId: party._id,
                supplierGstin: party.gstin || undefined,
                invoiceNumber: unlinkedDocNumber,
                taxablePaise,
                cgstPaise,
                sgstPaise,
                utgstPaise,
                igstPaise,
                reason: input.reason,
              }, session);
            }
          }
        }
        await pinPharmacyContinuityLocation(scope.locationId, session);
        return String(returnId);
      }),
    { writeConcern: { w: "majority" } },
  );

  const [saved, compSaved] = await Promise.all([
    PharmacyPurchaseReturn.findOne({
      _id: command.resultId,
      organizationId: scope.organizationId,
      locationId: scope.locationId,
    }).lean(),
    PharmacyPurchaseReturnCompliance.findOne({
      purchaseReturnId: command.resultId,
      organizationId: scope.organizationId,
      locationId: scope.locationId,
    }).lean(),
  ]);
  if (!saved) throw new CommandError(409, "Committed unlinked supplier return is not visible");
  return {
    returnId: String(saved._id),
    returnKind: saved.returnKind,
    supplierId: String(saved.supplierId),
    locationId: String(saved.locationId),
    circularMode: saved.circularMode,
    ...(saved.circularDocumentNumber ? { circularDocumentNumber: saved.circularDocumentNumber } : {}),
    expectedCreditPaise: saved.expectedCreditPaise,
    createdAt: saved.createdAt,
    ...(compSaved ? { documentNumber: compSaved.documentNumber, eWayBill: compSaved.eWayBill, dispatch: compSaved.dispatch } : {}),
    replayed: command.replayed,
  };
}
