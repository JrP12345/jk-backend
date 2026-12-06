import mongoose, { Schema, type Document } from "mongoose";

export interface IPharmacyStockReservation extends Document {
  organizationId: mongoose.Types.ObjectId;
  locationId: mongoose.Types.ObjectId;
  sourceKind: "wholesale_quote" | "partner_order";
  sourceId: mongoose.Types.ObjectId;
  sourceNumber: string;
  medicineId: mongoose.Types.ObjectId;
  batchId: mongoose.Types.ObjectId;
  quantity: number;
  expiresAt: Date;
  status: "active" | "fulfilled" | "released";
  releasedAt?: Date;
  createdBy: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IPharmacyStockReservation>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
    locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
    sourceKind: { type: String, enum: ["wholesale_quote", "partner_order"], required: true },
    sourceId: { type: Schema.Types.ObjectId, required: true },
    sourceNumber: { type: String, required: true, trim: true, maxlength: 80 },
    medicineId: { type: Schema.Types.ObjectId, ref: "Medicine", required: true },
    batchId: { type: Schema.Types.ObjectId, ref: "MedicineBatch", required: true },
    quantity: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    expiresAt: { type: Date, required: true },
    status: { type: String, enum: ["active", "fulfilled", "released"], default: "active", required: true },
    releasedAt: { type: Date },
    createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true },
);

schema.index({ organizationId: 1, locationId: 1, medicineId: 1, status: 1, expiresAt: 1 });
schema.index({ sourceKind: 1, sourceId: 1, status: 1 });

export const PharmacyStockReservation =
  mongoose.models.PharmacyStockReservation ||
  mongoose.model<IPharmacyStockReservation>("PharmacyStockReservation", schema);
