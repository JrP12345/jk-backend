import mongoose, { Schema } from "mongoose";

export const CONTRACT_PRICE_BASES = ["contract_rate", "ptr", "pts", "wholesale_default"] as const;
export type ContractPriceBasis = (typeof CONTRACT_PRICE_BASES)[number];

const whole = { type: Number, min: 0, validate: Number.isSafeInteger };

const schema = new Schema(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
    locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
    partyId: { type: Schema.Types.ObjectId, ref: "PharmacyParty", required: true },
    medicineId: { type: Schema.Types.ObjectId, ref: "Medicine", required: true },
    tenderReference: { type: String, trim: true, maxlength: 100 },
    priceBasis: { type: String, enum: [...CONTRACT_PRICE_BASES], default: "contract_rate", required: true },
    unitRatePaise: { ...whole, default: undefined },
    tradeDiscountBps: { type: Number, default: 0, min: 0, max: 10000, validate: Number.isSafeInteger },
    validFrom: { type: String, trim: true },
    validUntil: { type: String, trim: true },
    maxBaseUnits: { type: Number, min: 1, validate: Number.isSafeInteger, default: undefined },
    suppliedBaseUnits: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
    active: { type: Boolean, default: true, required: true },
    revision: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
    updatedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true },
);

schema.index({ organizationId: 1, locationId: 1, partyId: 1, medicineId: 1 }, { unique: true });
schema.index({ organizationId: 1, locationId: 1, partyId: 1, active: 1 });

export const PharmacyRateContract = mongoose.model("PharmacyRateContract", schema);
