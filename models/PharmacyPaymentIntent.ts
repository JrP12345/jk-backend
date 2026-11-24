import mongoose, { Schema } from "mongoose";
const schema = new Schema({
  organizationId: { type: Schema.Types.ObjectId, required: true }, locationId: { type: Schema.Types.ObjectId, required: true }, invoiceId: { type: Schema.Types.ObjectId, required: true }, actorId: { type: Schema.Types.ObjectId, required: true },
  amountPaise: { type: Number, required: true, min: 1, validate: Number.isSafeInteger }, currency: { type: String, enum: ["INR"], required: true }, paymentRevision: { type: Number, required: true },
  keyId: { type: String, required: true }, secretCiphertext: { type: String, required: true, select: false }, webhookCiphertext: { type: String, required: true, select: false },
  orderId: String, paymentId: String, method: { type: String, enum: ["upi", "card"] }, providerCapturedAt: Date,
  state: { type: String, enum: ["creating", "ready", "unknown", "captured", "posted", "review"], required: true }, collectionReceiptId: Schema.Types.ObjectId,
  nextCheckAt: Date, reviewReason: String, requestKey: { type: String, required: true },
}, { timestamps: true });
schema.index({ organizationId: 1, invoiceId: 1 }, { unique: true });
schema.index({ keyId: 1, paymentId: 1 }, { unique: true, partialFilterExpression: { paymentId: { $type: "string" } } });
schema.index({ state: 1, nextCheckAt: 1 });
export const PharmacyPaymentIntent = mongoose.model("PharmacyPaymentIntent", schema);
