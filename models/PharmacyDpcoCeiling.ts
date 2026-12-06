import mongoose, { Schema, type Document } from "mongoose";

export interface IPharmacyDpcoCeiling extends Document {
  organizationId?: mongoose.Types.ObjectId | null;
  genericName: string;
  normalizedGenericName: string;
  strength?: string;
  normalizedStrength?: string;
  dosageForm?: string;
  normalizedDosageForm?: string;
  ceilingPricePaise: number;
  gstRatePercent: number;
  notificationRef: string;
  effectiveFrom: string;
  active: boolean;
  deactivatedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IPharmacyDpcoCeiling>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", default: null },
    genericName: { type: String, required: true, trim: true, maxlength: 200 },
    normalizedGenericName: { type: String, required: true, trim: true, lowercase: true, maxlength: 200 },
    strength: { type: String, trim: true, maxlength: 80 },
    normalizedStrength: { type: String, trim: true, lowercase: true, maxlength: 80 },
    dosageForm: { type: String, trim: true, maxlength: 80 },
    normalizedDosageForm: { type: String, trim: true, lowercase: true, maxlength: 80 },
    ceilingPricePaise: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    gstRatePercent: { type: Number, required: true, min: 0, max: 28, default: 5 },
    notificationRef: { type: String, required: true, trim: true, maxlength: 120 },
    effectiveFrom: { type: String, required: true, trim: true, maxlength: 20 },
    active: { type: Boolean, default: true, required: true },
    deactivatedAt: { type: Date },
  },
  { timestamps: true },
);

schema.index({ normalizedGenericName: 1, active: 1, organizationId: 1 });
schema.index({ normalizedGenericName: 1, normalizedStrength: 1, active: 1, effectiveFrom: -1 });

export const PharmacyDpcoCeiling = mongoose.model<IPharmacyDpcoCeiling>("PharmacyDpcoCeiling", schema);
