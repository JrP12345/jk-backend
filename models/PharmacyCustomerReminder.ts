import mongoose, { Schema } from "mongoose";
const schema = new Schema({
  organizationId: { type: Schema.Types.ObjectId, required: true }, locationId: { type: Schema.Types.ObjectId, required: true }, partyId: { type: Schema.Types.ObjectId, required: true },
  kind: { type: String, enum: ["refill", "dues"], required: true }, channel: { type: String, enum: ["email", "whatsapp"], default: "email", required: true }, invoiceId: Schema.Types.ObjectId,
  dueAt: { type: Date, required: true }, consentReference: { type: String, required: true, maxlength: 200 }, recipientHash: { type: String, required: true, select: false },
  status: { type: String, enum: ["scheduled", "queued", "cancelled", "suppressed"], required: true },
  createdBy: { type: Schema.Types.ObjectId, required: true }, revision: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
  messageId: Schema.Types.ObjectId, suppressionReason: String,
}, { timestamps: true });
schema.index({ status: 1, dueAt: 1, _id: 1 });
schema.index({ organizationId: 1, locationId: 1, partyId: 1, _id: -1 });
export const PharmacyCustomerReminder = mongoose.model("PharmacyCustomerReminder", schema);
