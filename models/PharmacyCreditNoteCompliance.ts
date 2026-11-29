import mongoose, { Schema } from "mongoose";

const schema = new Schema({
  organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
  locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
  creditNoteId: { type: Schema.Types.ObjectId, ref: "InvoiceCreditNote", required: true, unique: true },
  invoiceId: { type: Schema.Types.ObjectId, ref: "Invoice", required: true },
  creditNoteNumber: { type: String, required: true },
  applicable: { type: Boolean, default: false, required: true },
  status: {
    type: String,
    enum: ["not_applicable", "pending_irp", "pending_manual", "irn_generated", "failed", "cancelled"],
    default: "not_applicable",
    required: true,
  },
  providerMode: { type: String, enum: ["blocked", "manual_portal", "gsp_api"] },
  irn: { type: String, trim: true },
  ackNo: { type: String, trim: true },
  ackDt: { type: String, trim: true },
  signedQrCode: { type: String, trim: true },
  requestKey: { type: String, trim: true },
  retryCount: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
  lastAttemptAt: { type: Date },
  errorMessage: { type: String, maxlength: 500 },
  cancelReasonCode: { type: String, enum: ["1", "2", "3", "4"] },
  cancelRemarks: { type: String, maxlength: 200 },
  cancelledAt: { type: Date },
  updatedBy: { type: Schema.Types.ObjectId, ref: "User" },
}, { timestamps: true });

schema.index({ organizationId: 1, locationId: 1, invoiceId: 1 });

export const PharmacyCreditNoteCompliance = mongoose.model("PharmacyCreditNoteCompliance", schema);
