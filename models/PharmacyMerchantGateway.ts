import mongoose, { Schema } from "mongoose";
const schema = new Schema({
  organizationId: { type: Schema.Types.ObjectId, required: true, unique: true }, enabled: { type: Boolean, required: true }, keyId: { type: String, required: true },
  secretCiphertext: { type: String, required: true, select: false }, webhookCiphertext: { type: String, required: true, select: false },
  revision: { type: Number, required: true, min: 1, validate: Number.isSafeInteger }, updatedBy: { type: Schema.Types.ObjectId, required: true },
}, { timestamps: true });
export const PharmacyMerchantGateway = mongoose.model("PharmacyMerchantGateway", schema);
