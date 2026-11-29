import mongoose, { Schema, type Document } from "mongoose";

export interface IPharmacyCompoundingFormula extends Document {
  organizationId: mongoose.Types.ObjectId;
  locationId: mongoose.Types.ObjectId;
  formulaName: string;
  finishedMedicineId: mongoose.Types.ObjectId;
  beyondUseHours: number;
  ingredients: Array<{
    medicineId: mongoose.Types.ObjectId;
    medicineName: string;
    qtyPerBatch: number;
  }>;
  professionalValidation: {
    validated: boolean;
    validatedByRef?: string;
    validatedAt?: Date;
  };
  productionHistory: Array<{
    batchNumber: string;
    producedQty: number;
    rawLotAllocations: Array<{ medicineId: mongoose.Types.ObjectId; batchId: mongoose.Types.ObjectId; quantity: number }>;
    producedAt: Date;
    producedBy: mongoose.Types.ObjectId;
  }>;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IPharmacyCompoundingFormula>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
    locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
    formulaName: { type: String, required: true, trim: true, maxlength: 160 },
    finishedMedicineId: { type: Schema.Types.ObjectId, ref: "Medicine", required: true },
    beyondUseHours: { type: Number, required: true, min: 1 },
    ingredients: {
      type: [
        new Schema(
          {
            medicineId: { type: Schema.Types.ObjectId, ref: "Medicine", required: true },
            medicineName: { type: String, required: true, trim: true, maxlength: 200 },
            qtyPerBatch: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
          },
          { _id: false },
        ),
      ],
      required: true,
    },
    professionalValidation: {
      validated: { type: Boolean, default: false, required: true },
      validatedByRef: { type: String, trim: true, maxlength: 120 },
      validatedAt: { type: Date },
    },
    productionHistory: {
      type: [
        new Schema(
          {
            batchNumber: { type: String, required: true, trim: true, maxlength: 60 },
            producedQty: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
            rawLotAllocations: {
              type: [
                new Schema(
                  {
                    medicineId: { type: Schema.Types.ObjectId, required: true },
                    batchId: { type: Schema.Types.ObjectId, required: true },
                    quantity: { type: Number, required: true, min: 1 },
                  },
                  { _id: false },
                ),
              ],
              default: [],
            },
            producedAt: { type: Date, required: true },
            producedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
  },
  { timestamps: true },
);

schema.index({ organizationId: 1, locationId: 1, createdAt: -1 });

export const PharmacyCompoundingFormula = mongoose.model<IPharmacyCompoundingFormula>(
  "PharmacyCompoundingFormula",
  schema,
);
