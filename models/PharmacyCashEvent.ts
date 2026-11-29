import mongoose, { Schema } from "mongoose";
const whole = { type: Number, required: true, min: 0, validate: Number.isSafeInteger };
const schema = new Schema({
  organizationId: { type: Schema.Types.ObjectId, required: true }, locationId: { type: Schema.Types.ObjectId, required: true }, partyId: { type: Schema.Types.ObjectId },
  invoiceId: { type: Schema.Types.ObjectId }, actorId: { type: Schema.Types.ObjectId, required: true }, shiftId: { type: Schema.Types.ObjectId }, drawerCode: String, drawerOwnerId: { type: Schema.Types.ObjectId },
  kind: {
    type: String,
    enum: [
      "supplier_credit",
      "supplier_payment",
      "supplier_refund",
      "customer_refund",
      "customer_receipt",
      "customer_advance",
      "customer_advance_adjustment",
      "customer_credit_allocation",
      "customer_financial_credit",
      "customer_pdc",
      "customer_cheque_bounce",
      "international_receipt",
      "international_refund",
      "cash_in",
      "cash_out",
    ],
    required: true,
  },
  domain: { type: String, enum: ["pharmacy", "billing"], required: true, default: "pharmacy" },
  direction: { type: String, enum: ["in", "out", "none"], required: true }, amountPaise: { ...whole, min: 1 },
  unallocatedAmountPaise: { ...whole, default: 0 },
  currency: { type: String, enum: ["INR", "USD", "CAD", "GBP", "AED", "EUR"], required: true },
  paymentMethod: { type: String, enum: ["none", "cash", "upi", "card", "bank", "neft_rtgs", "cheque", "advance", "credit_note"], required: true },
  instrumentStatus: { type: String, enum: ["cleared", "pending_clearance", "bounced"] },
  chequeDate: String,
  bankName: String,
  bounceReason: String,
  clearanceReference: String,
  resolvedPdcId: { type: Schema.Types.ObjectId },
  creditNoteId: { type: Schema.Types.ObjectId },
  financialNoteId: { type: Schema.Types.ObjectId },
  sourceInvoiceId: { type: Schema.Types.ObjectId },
  notes: String,
  referenceNumber: { type: String, required: true }, normalizedReference: { type: String, required: true }, financialYear: { type: String, required: true }, sourceDate: String,
  reviewReference: { type: String, required: true }, evidenceMode: { type: String, enum: ["staff_confirmed_manual"], required: true }, operationKey: { type: String, required: true },
  recordedAt: { type: Date, required: true, immutable: true },
  allocations: { type: [new Schema({ purchaseId: { type: Schema.Types.ObjectId }, purchaseReturnId: { type: Schema.Types.ObjectId }, financialNoteId: { type: Schema.Types.ObjectId }, openingBalanceId: { type: Schema.Types.ObjectId }, invoiceId: { type: Schema.Types.ObjectId }, amountPaise: { ...whole, min: 1 } }, { _id: false })], required: true },
});
schema.index({ organizationId: 1, locationId: 1, operationKey: 1 }, { unique: true });
schema.index({ organizationId: 1, kind: 1, partyId: 1, financialYear: 1, normalizedReference: 1 }, { unique: true });
schema.index({ organizationId: 1, resolvedPdcId: 1 }, { unique: true, partialFilterExpression: { resolvedPdcId: { $type: "objectId" } } });
schema.index({ organizationId: 1, locationId: 1, partyId: 1, recordedAt: 1 });
schema.index({ organizationId: 1, locationId: 1, "allocations.purchaseId": 1 });
schema.index({ organizationId: 1, locationId: 1, "allocations.openingBalanceId": 1 });
schema.index({ organizationId: 1, locationId: 1, "allocations.invoiceId": 1 });
schema.index({ organizationId: 1, locationId: 1, invoiceId: 1 });
schema.pre("validate", function () {
  const movement = ["cash_in", "cash_out"].includes(this.kind);
  const expectedDirection =
    ["supplier_credit", "customer_pdc", "customer_cheque_bounce", "customer_advance_adjustment", "customer_credit_allocation", "customer_financial_credit"].includes(this.kind)
      ? "none"
      : ["supplier_refund", "cash_in", "customer_receipt", "customer_advance", "international_receipt"].includes(this.kind)
        ? "in"
        : "out";
  const isSupplier = ["supplier_credit", "supplier_payment", "supplier_refund"].includes(this.kind);
  const isInternational = ["international_receipt", "international_refund"].includes(this.kind);
  const isCustomerLedger = ["customer_receipt", "customer_advance", "customer_advance_adjustment", "customer_credit_allocation", "customer_financial_credit", "customer_pdc", "customer_cheque_bounce"].includes(this.kind);
  const unallocated = this.unallocatedAmountPaise ?? 0;
  const sumAlloc = this.allocations.reduce((sum, row) => sum + BigInt(row.amountPaise), 0n);

  if (this.direction !== expectedDirection) throw new Error("Cash/document event direction does not reconcile");
  if (this.domain === "billing" && !movement) throw new Error("Billing cash events are limited to cash movements");
  if (this.allocations.length > 100) throw new Error("Allocation count exceeds limit");

  if (isInternational) {
    if (
      this.currency === "INR" ||
      !this.invoiceId ||
      this.allocations.length !== 1 ||
      String(this.allocations[0].invoiceId) !== String(this.invoiceId) ||
      sumAlloc !== BigInt(this.amountPaise) ||
      unallocated !== 0 ||
      !["cash", "card", "bank"].includes(this.paymentMethod)
    ) {
      throw new Error("International pharmacy cash event does not reconcile");
    }
    return;
  }

  if (movement) {
    if (this.allocations.length !== 0 || this.paymentMethod !== "cash" || !this.shiftId || !this.drawerCode || !this.drawerOwnerId) {
      throw new Error("Cash movement evidence does not reconcile");
    }
    return;
  }

  if (isSupplier || this.kind === "customer_refund") {
    const ids = this.allocations.map(row => row.openingBalanceId ? `opening:${row.openingBalanceId}` : row.financialNoteId && this.kind === "supplier_credit" ? `note:${row.financialNoteId}` : String(this.kind === "supplier_credit" ? row.purchaseReturnId : this.kind === "customer_refund" ? row.invoiceId : row.purchaseId));
    if ((this.kind === "supplier_credit") !== (this.paymentMethod === "none") ||
        !this.allocations.length || new Set(ids).size !== ids.length || ids.includes("undefined") ||
        this.allocations.some(row => row.openingBalanceId && (row.purchaseId || row.purchaseReturnId || row.financialNoteId || row.invoiceId)) ||
        sumAlloc !== BigInt(this.amountPaise) ||
        this.kind === "customer_refund" && (this.allocations.length !== 1 || !this.invoiceId || String(this.allocations[0].invoiceId) !== String(this.invoiceId)) ||
        this.kind !== "customer_refund" && !this.partyId ||
        this.kind !== "supplier_credit" && (!this.shiftId || !this.drawerCode || !this.drawerOwnerId)) {
      throw new Error("Cash/document event allocation does not reconcile");
    }
    return;
  }

  if (!isCustomerLedger || !this.partyId) throw new Error("Customer ledger event requires customer partyId");
  const invoiceIds = this.allocations.map(row => String(row.invoiceId));
  if (new Set(invoiceIds).size !== invoiceIds.length || invoiceIds.includes("undefined") || this.allocations.some(row => row.purchaseId || row.purchaseReturnId || row.openingBalanceId)) {
    throw new Error("Customer ledger allocations require distinct target invoices");
  }

  if (this.kind === "customer_advance") {
    if (this.allocations.length !== 0 || unallocated !== this.amountPaise || !["cash", "upi", "card", "bank", "neft_rtgs", "cheque"].includes(this.paymentMethod)) {
      throw new Error("Customer advance event does not reconcile");
    }
  } else if (this.kind === "customer_receipt") {
    if (sumAlloc + BigInt(unallocated) !== BigInt(this.amountPaise) || (!this.allocations.length && unallocated === 0) || !["cash", "upi", "card", "bank", "neft_rtgs", "cheque"].includes(this.paymentMethod)) {
      throw new Error("Customer receipt allocations do not reconcile");
    }
  } else if (this.kind === "customer_advance_adjustment") {
    if (this.paymentMethod !== "advance" || !this.allocations.length || unallocated !== 0 || sumAlloc !== BigInt(this.amountPaise)) {
      throw new Error("Customer advance adjustment does not reconcile");
    }
  } else if (this.kind === "customer_credit_allocation") {
    if (this.paymentMethod !== "credit_note" || (!this.creditNoteId && !this.financialNoteId) || (this.creditNoteId && !this.sourceInvoiceId) || !this.allocations.length || unallocated !== 0 || sumAlloc !== BigInt(this.amountPaise)) {
      throw new Error("Customer credit note allocation does not reconcile");
    }
  } else if (this.kind === "customer_financial_credit") {
    if (this.paymentMethod !== "credit_note" || !this.financialNoteId || sumAlloc + BigInt(unallocated) !== BigInt(this.amountPaise)) {
      throw new Error("Customer financial credit event does not reconcile");
    }
  } else if (this.kind === "customer_pdc") {
    if (this.paymentMethod !== "cheque" || this.instrumentStatus !== "pending_clearance" || !this.chequeDate || sumAlloc + BigInt(unallocated) !== BigInt(this.amountPaise)) {
      throw new Error("Post-dated cheque event does not reconcile");
    }
  } else if (this.kind === "customer_cheque_bounce") {
    if (this.paymentMethod !== "cheque" || this.instrumentStatus !== "bounced" || !this.resolvedPdcId || !this.bounceReason || this.allocations.length !== 0) {
      throw new Error("Bounced cheque event does not reconcile");
    }
  }

  if (this.paymentMethod === "cash" && this.direction === "in" && (!this.shiftId || !this.drawerCode || !this.drawerOwnerId)) {
    throw new Error("Cash customer receipts require an active drawer");
  }
});
schema.pre("save", function () { if (!this.isNew) throw new Error("Pharmacy cash events are append-only"); });
for (const op of ["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "findOneAndReplace", "deleteOne", "deleteMany", "findOneAndDelete"] as const) schema.pre(op, function () { throw new Error("Pharmacy cash events are append-only"); });
schema.pre("bulkWrite", function () { throw new Error("Pharmacy cash events are append-only"); });
schema.pre("deleteOne", { document: true, query: false }, function () { throw new Error("Pharmacy cash events are append-only"); });
export const PharmacyCashEvent = mongoose.model("PharmacyCashEvent", schema);
