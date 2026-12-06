import mongoose, { Schema } from "mongoose";

const schema = new Schema({
  organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
  locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
  providerType: {
    type: String,
    enum: ["generic_gsp_rest", "nic_irp_v1", "taxpro_gsp", "cleartax_compatible", "sandbox_co_in"],
    required: true,
  },
  environment: { type: String, enum: ["sandbox", "production"], required: true },
  baseUrl: { type: String, required: true, trim: true },
  ewbBaseUrl: { type: String, trim: true },
  irpPreference: { type: String, enum: ["auto", "1", "2"], default: "auto" },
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
  lastConnectionTest: {
    type: new Schema({
      testedAt: { type: Date, required: true },
      testedEnvironment: { type: String, enum: ["sandbox", "production"], required: true },
      ok: { type: Boolean, required: true },
      latencyMs: { type: Number, min: 0, validate: Number.isSafeInteger },
      correlationId: { type: String, maxlength: 80 },
      diagnosticCode: { type: String, maxlength: 40 },
      endpointTested: { type: String, maxlength: 200 },
      message: { type: String, maxlength: 500 },
      operationsChecked: { type: [String], default: undefined },
    }, { _id: false }),
    default: undefined,
  },
}, { timestamps: true });

schema.index({ organizationId: 1, locationId: 1 }, { unique: true });

export const PharmacyComplianceGateway = mongoose.model("PharmacyComplianceGateway", schema);
