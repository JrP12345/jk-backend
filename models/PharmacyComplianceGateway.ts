import mongoose, { Schema } from "mongoose";

const schema = new Schema({
  organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
  locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
  providerType: { type: String, enum: ["generic_gsp_rest", "nic_irp_v1", "cleartax_compatible"], required: true },
  environment: { type: String, enum: ["sandbox", "production"], required: true },
  baseUrl: { type: String, required: true, trim: true },
  gstin: { type: String, required: true, trim: true },
  clientId: { type: String, required: true, trim: true },
  username: { type: String, required: true, trim: true },
  clientSecretCiphertext: { type: String, required: true, select: false },
  passwordCiphertext: { type: String, required: true, select: false },
  enabled: { type: Boolean, default: false, required: true },
  revision: { type: Number, default: 1, min: 1, required: true, validate: Number.isSafeInteger },
  confirmedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  lastVerifiedAt: { type: Date },
  lastAuthError: { type: String, maxlength: 500 },
  lastAuthFailedAt: { type: Date },
  authFailureCount: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
}, { timestamps: true });

schema.index({ organizationId: 1, locationId: 1 }, { unique: true });

export const PharmacyComplianceGateway = mongoose.model("PharmacyComplianceGateway", schema);
