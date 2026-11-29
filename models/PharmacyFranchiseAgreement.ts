import mongoose, { Schema, type Document } from "mongoose";

export interface IPharmacyFranchiseAgreement extends Document {
  hqOrganizationId: mongoose.Types.ObjectId;
  hqLocationId: mongoose.Types.ObjectId;
  franchiseeOrganizationId: mongoose.Types.ObjectId;
  franchiseeLocationId: mongoose.Types.ObjectId;
  agreementCode: string;
  royaltyBps: number;
  pooledRebateBps: number;
  catalogLocked: boolean;
  approvedCatalogItems: Array<{
    genericName: string;
    normalizedGenericName: string;
    maxPricePaise?: number;
    allowPriceOverride: boolean;
  }>;
  reconciliationHistory: Array<{
    periodLabel: string;
    turnoverPaise: number;
    royaltyPaise: number;
    pooledRebatePaise: number;
    reference: string;
    reconciledAt: Date;
  }>;
  status: "active" | "suspended";
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IPharmacyFranchiseAgreement>(
  {
    hqOrganizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
    hqLocationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
    franchiseeOrganizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
    franchiseeLocationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
    agreementCode: { type: String, required: true, trim: true, maxlength: 80 },
    royaltyBps: { type: Number, required: true, min: 0, max: 5000, validate: Number.isSafeInteger },
    pooledRebateBps: { type: Number, required: true, min: 0, max: 5000, validate: Number.isSafeInteger },
    catalogLocked: { type: Boolean, default: true, required: true },
    approvedCatalogItems: {
      type: [
        new Schema(
          {
            genericName: { type: String, required: true, trim: true, maxlength: 200 },
            normalizedGenericName: { type: String, required: true, trim: true, lowercase: true, maxlength: 200 },
            maxPricePaise: { type: Number, min: 0, validate: Number.isSafeInteger },
            allowPriceOverride: { type: Boolean, default: false },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    reconciliationHistory: {
      type: [
        new Schema(
          {
            periodLabel: { type: String, required: true, trim: true, maxlength: 40 },
            turnoverPaise: { type: Number, required: true, min: 0 },
            royaltyPaise: { type: Number, required: true, min: 0 },
            pooledRebatePaise: { type: Number, required: true, min: 0 },
            reference: { type: String, required: true, trim: true, maxlength: 120 },
            reconciledAt: { type: Date, required: true },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    status: { type: String, enum: ["active", "suspended"], default: "active", required: true },
  },
  { timestamps: true },
);

schema.index({ hqOrganizationId: 1, franchiseeLocationId: 1 }, { unique: true });

export const PharmacyFranchiseAgreement = mongoose.model<IPharmacyFranchiseAgreement>(
  "PharmacyFranchiseAgreement",
  schema,
);
