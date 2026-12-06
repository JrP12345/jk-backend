import mongoose, { Schema, type Document } from "mongoose";

export interface IPharmacyBackorder extends Document {
  organizationId: mongoose.Types.ObjectId;
  locationId: mongoose.Types.ObjectId;
  sourceKind: "wholesale_quote" | "partner_order";
  sourceId: mongoose.Types.ObjectId;
  sourceNumber: string;
  customerId?: mongoose.Types.ObjectId;
  partyName: string;
  medicineId?: mongoose.Types.ObjectId;
  medicineName: string;
  requestedQuantity: number;
  fulfilledQuantity: number;
  shortageQuantity: number;
  status: "open" | "partially_fulfilled" | "fulfilled" | "cancelled";
  notes?: string;
  createdBy: mongoose.Types.ObjectId;
  updatedBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IPharmacyBackorder>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
    locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
    sourceKind: { type: String, enum: ["wholesale_quote", "partner_order"], required: true },
    sourceId: { type: Schema.Types.ObjectId, required: true },
    sourceNumber: { type: String, required: true, trim: true, maxlength: 80 },
    customerId: { type: Schema.Types.ObjectId, ref: "PharmacyParty" },
    partyName: { type: String, required: true, trim: true, maxlength: 200 },
    medicineId: { type: Schema.Types.ObjectId, ref: "Medicine" },
    medicineName: { type: String, required: true, trim: true, maxlength: 200 },
    requestedQuantity: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    fulfilledQuantity: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
    shortageQuantity: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    status: {
      type: String,
      enum: ["open", "partially_fulfilled", "fulfilled", "cancelled"],
      default: "open",
      required: true,
    },
    notes: { type: String, trim: true, maxlength: 500 },
    createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    updatedBy: { type: Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true },
);

schema.index({ organizationId: 1, locationId: 1, status: 1, createdAt: -1 });
schema.index({ sourceKind: 1, sourceId: 1 });

export const PharmacyBackorder =
  mongoose.models.PharmacyBackorder ||
  mongoose.model<IPharmacyBackorder>("PharmacyBackorder", schema);
