import mongoose, { Schema, type Document } from "mongoose";

export interface IPharmacyCrashCart extends Document {
  organizationId: mongoose.Types.ObjectId;
  locationId: mongoose.Types.ObjectId;
  cartCode: string;
  wardOrOtName: string;
  sealNumber?: string;
  status: "sealed" | "opened" | "replenishment_due";
  items: Array<{
    medicineId: mongoose.Types.ObjectId;
    medicineName: string;
    parLevelQty: number;
    currentQty: number;
    batchNumber?: string;
    expiryDate?: Date;
  }>;
  lastCheckedAt?: Date;
  lastCheckedBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const itemSchema = new Schema(
  {
    medicineId: { type: Schema.Types.ObjectId, ref: "Medicine", required: true },
    medicineName: { type: String, required: true, trim: true, maxlength: 200 },
    parLevelQty: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    currentQty: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
    batchNumber: { type: String, trim: true, maxlength: 60 },
    expiryDate: { type: Date },
  },
  { _id: false },
);

const schema = new Schema<IPharmacyCrashCart>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
    locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
    cartCode: { type: String, required: true, trim: true, maxlength: 60 },
    wardOrOtName: { type: String, required: true, trim: true, maxlength: 100 },
    sealNumber: { type: String, trim: true, maxlength: 60 },
    status: {
      type: String,
      enum: ["sealed", "opened", "replenishment_due"],
      default: "sealed",
      required: true,
    },
    items: { type: [itemSchema], required: true },
    lastCheckedAt: { type: Date },
    lastCheckedBy: { type: Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true },
);

schema.index({ organizationId: 1, locationId: 1, cartCode: 1 }, { unique: true });

export const PharmacyCrashCart = mongoose.model<IPharmacyCrashCart>(
  "PharmacyCrashCart",
  schema,
);
