import mongoose, { Schema } from "mongoose";

const schema = new Schema({
  organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
  locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
  gstin: { type: String, required: true, trim: true, uppercase: true, maxlength: 15 },
  providerType: {
    type: String,
    enum: ["generic_gsp_rest", "nic_irp_v1", "taxpro_gsp", "cleartax_compatible", "sandbox_co_in"],
    required: true,
  },
  environment: { type: String, enum: ["sandbox", "production"], required: true },
  operation: {
    type: String,
    enum: [
      "connection_test",
      "irn_generate",
      "irn_lookup",
      "irn_cancel",
      "ewb_generate",
      "ewb_by_irn",
      "ewb_lookup",
      "ewb_part_b",
      "ewb_extend",
      "ewb_cancel",
    ],
    required: true,
  },
  targetKind: {
    type: String,
    enum: ["gateway", "invoice", "credit_note", "financial_note", "challan", "purchase_return"],
    required: true,
  },
  targetId: { type: String, trim: true, maxlength: 80 },
  documentNumber: { type: String, trim: true, maxlength: 60 },
  correlationId: { type: String, required: true, trim: true, maxlength: 80 },
  requestKey: { type: String, trim: true, maxlength: 120 },
  httpMethod: { type: String, trim: true, maxlength: 12 },
  endpointHost: { type: String, trim: true, maxlength: 160 },
  endpointPath: { type: String, trim: true, maxlength: 200 },
  httpStatus: { type: Number, validate: Number.isSafeInteger },
  outcome: {
    type: String,
    enum: [
      "success",
      "duplicate_recovered",
      "reconciliation_required",
      "auth_failed",
      "rate_limited",
      "validation_failed",
      "upstream_error",
      "not_found",
    ],
    required: true,
  },
  errorCode: { type: String, trim: true, maxlength: 40 },
  remediationHint: { type: String, trim: true, maxlength: 400 },
  sanitizedMessage: { type: String, trim: true, maxlength: 500 },
  latencyMs: { type: Number, min: 0, validate: Number.isSafeInteger },
  tokenRefreshed: { type: Boolean, default: false },
  createdAt: { type: Date, default: Date.now, required: true },
});

schema.index({ organizationId: 1, locationId: 1, createdAt: -1 });
schema.index({ correlationId: 1 });
schema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 86400 });

export const PharmacyComplianceCallLog = mongoose.model("PharmacyComplianceCallLog", schema);
