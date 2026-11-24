import mongoose, { Schema } from "mongoose";
const schema = new Schema({
  organizationId: { type: Schema.Types.ObjectId, required: true }, locationId: { type: Schema.Types.ObjectId, required: true }, supplierId: { type: Schema.Types.ObjectId, required: true }, actorId: { type: Schema.Types.ObjectId, required: true },
  requestKey: { type: String, required: true }, fileSha256: { type: String, required: true }, fileName: { type: String, required: true },
  status: { type: String, enum: ["submitting", "processing", "succeeded", "failed", "unknown"], required: true }, operationCiphertext: { type: String, select: false },
  extracted: { type: Schema.Types.Mixed, select: false }, failureReason: String,
}, { timestamps: true });
schema.index({ organizationId: 1, locationId: 1, actorId: 1, requestKey: 1 }, { unique: true });
export const PharmacyInvoiceExtraction = mongoose.model("PharmacyInvoiceExtraction", schema);
