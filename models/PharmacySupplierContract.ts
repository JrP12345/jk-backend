import mongoose, { Schema } from "mongoose";

export const SUPPLIER_CONTRACT_PRICE_BASES = ["contract_rate", "pts", "ptr", "net_cost"] as const;
export type SupplierContractPriceBasis = (typeof SUPPLIER_CONTRACT_PRICE_BASES)[number];

const whole = { type: Number, min: 0, validate: Number.isSafeInteger };

const supplierContractSchema = new Schema(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true, index: true },
    locationId: { type: Schema.Types.ObjectId, ref: "Location", default: null, index: true },
    supplierId: { type: Schema.Types.ObjectId, ref: "PharmacyParty", required: true, index: true },
    medicineId: { type: Schema.Types.ObjectId, ref: "Medicine", required: true, index: true },
    contractReference: { type: String, trim: true, maxlength: 80 },
    priceBasis: { type: String, enum: SUPPLIER_CONTRACT_PRICE_BASES, default: "contract_rate", required: true },
    unitRatePaise: { ...whole, required: true },
    unitVersion: { type: Number, min: 1, validate: Number.isSafeInteger, required: true },
    toleranceBps: { type: Number, min: 0, max: 10000, validate: Number.isSafeInteger, default: 0, required: true },
    tolerancePaise: { ...whole, default: 0, required: true },
    blockOverTolerance: { type: Boolean, default: true, required: true },
    validFrom: { type: String, required: true, maxlength: 10 },
    validUntil: { type: String, maxlength: 10 },
    active: { type: Boolean, default: true, required: true },
    revision: { ...whole, default: 0, required: true },
    updatedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true },
);

supplierContractSchema.index(
  { organizationId: 1, locationId: 1, supplierId: 1, medicineId: 1 },
  { unique: true },
);

export const PharmacySupplierContract = mongoose.model("PharmacySupplierContract", supplierContractSchema);
