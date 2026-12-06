import mongoose, { Schema } from "mongoose";
const whole = { type: Number, required: true, min: 0, validate: Number.isSafeInteger };
const schema = new Schema({
  organizationId: { type: Schema.Types.ObjectId, required: true }, locationId: { type: Schema.Types.ObjectId, required: true },
  invoiceId: { type: Schema.Types.ObjectId, required: true }, invoiceNumber: { type: String, required: true },
  actorId: { type: Schema.Types.ObjectId, required: true }, currency: { type: String, enum: ["INR", "USD", "CAD", "GBP", "AED", "EUR"], required: true },
  shiftId: { type: Schema.Types.ObjectId }, drawerCode: { type: String },
  operationKey: { type: String, required: true }, paidAt: { type: Date, required: true },
  collectedPaise: whole, paidPaise: whole, balancePaise: whole, revision: whole,
  creditedPaise: { ...whole, default: 0 },
  cashTenderedPaise: whole, cashChangePaise: whole,
  status: { type: String, enum: ["paid", "partially_paid"], required: true },
  evidenceMode: { type: String, enum: ["staff_confirmed_manual", "provider_verified"], required: true },
  providerEvidence: { type: new Schema({ intentId: { type: Schema.Types.ObjectId, required: true }, paymentId: { type: String, required: true }, capturedAt: { type: Date, required: true } }, { _id: false }), default: undefined },
  entries: { type: [new Schema({ componentId: { type: String, required: true }, amountPaise: { ...whole, min: 1 },
    paymentMethod: { type: String, enum: ["cash", "upi", "card", "bank", "neft_rtgs", "cheque", "insurance"], required: true }, referenceNumber: String,
    chequeDate: String, bankName: String,
  }, { _id: false })], required: true },
}, { timestamps: true });
schema.index({ organizationId: 1, locationId: 1, operationKey: 1 }, { unique: true });
schema.index({ organizationId: 1, locationId: 1, invoiceId: 1, _id: 1 });
schema.pre("validate", function () {
  const nonDrawerOnly = this.entries.length > 0 && this.entries.every(entry => ["bank", "neft_rtgs", "cheque", "insurance"].includes(entry.paymentMethod));
  if (!nonDrawerOnly && (!this.shiftId || !this.drawerCode)) throw new Error("Cash/counter collection receipts require an active drawer shift");
  if ((this.evidenceMode === "provider_verified") !== Boolean(this.providerEvidence) || this.providerEvidence && (this.entries.length !== 1 || this.entries[0].paymentMethod === "cash" || this.entries[0].referenceNumber !== this.providerEvidence.paymentId || !/^pay_[a-zA-Z0-9]+$/.test(this.providerEvidence.paymentId))) throw new Error("Provider receipt evidence does not match the payment");
  const amount = this.entries.reduce((sum, entry) => sum + BigInt(entry.amountPaise), 0n);
  const cash = this.entries.filter(entry => entry.paymentMethod === "cash").reduce((sum, entry) => sum + BigInt(entry.amountPaise), 0n);
  if (!this.entries.length || this.entries.length > 10 || new Set(this.entries.map(entry => entry.componentId)).size !== this.entries.length ||
      amount !== BigInt(this.collectedPaise) || this.collectedPaise <= 0 || this.collectedPaise > this.paidPaise ||
      BigInt(this.cashTenderedPaise) - cash !== BigInt(this.cashChangePaise) || (this.status === "paid") !== (this.balancePaise === 0) ||
      this.entries.some(entry => entry.paymentMethod !== "cash" && !entry.referenceNumber)) throw new Error("Collection receipt amounts and evidence do not reconcile");
});
schema.pre("save", function () { if (!this.isNew) throw new Error("Collection receipts are append-only"); });
for (const operation of ["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "findOneAndReplace", "deleteOne", "deleteMany", "findOneAndDelete"] as const) schema.pre(operation, function () { throw new Error("Collection receipts are append-only"); });
schema.pre("bulkWrite", function () { throw new Error("Collection receipts are append-only"); });
schema.pre("deleteOne", { document: true, query: false }, function () { throw new Error("Collection receipts are append-only"); });
export const InvoiceCollectionReceipt = mongoose.model("InvoiceCollectionReceipt", schema);
