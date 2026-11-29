import mongoose, { Schema, type Document } from "mongoose";

export interface IPharmacyConsignmentLedger extends Document {
  organizationId: mongoose.Types.ObjectId;
  locationId: mongoose.Types.ObjectId;
  principalPartyId: mongoose.Types.ObjectId;
  principalName: string;
  medicineId: mongoose.Types.ObjectId;
  medicineName: string;
  batchId?: mongoose.Types.ObjectId;
  batchNumber: string;
  eventType: "inward" | "outward" | "return" | "commission_settlement";
  quantityDelta: number;
  principalAuthorisedInvoiceRef?: string;
  grossValuePaise: number;
  commissionBps: number;
  commissionPaise: number;
  settledPaise: number;
  notes?: string;
  actorId: mongoose.Types.ObjectId;
  createdAt: Date;
}

const schema = new Schema<IPharmacyConsignmentLedger>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
    locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
    principalPartyId: { type: Schema.Types.ObjectId, ref: "PharmacyParty", required: true },
    principalName: { type: String, required: true, trim: true, maxlength: 200 },
    medicineId: { type: Schema.Types.ObjectId, ref: "Medicine", required: true },
    medicineName: { type: String, required: true, trim: true, maxlength: 200 },
    batchId: { type: Schema.Types.ObjectId, ref: "MedicineBatch" },
    batchNumber: { type: String, required: true, trim: true, maxlength: 60 },
    eventType: {
      type: String,
      enum: ["inward", "outward", "return", "commission_settlement"],
      required: true,
    },
    quantityDelta: { type: Number, required: true, validate: Number.isSafeInteger },
    principalAuthorisedInvoiceRef: { type: String, trim: true, maxlength: 120 },
    grossValuePaise: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
    commissionBps: { type: Number, default: 0, min: 0, max: 5000, validate: Number.isSafeInteger },
    commissionPaise: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
    settledPaise: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
    notes: { type: String, trim: true, maxlength: 240 },
    actorId: { type: Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true },
);

schema.index({ organizationId: 1, locationId: 1, principalPartyId: 1, createdAt: -1 });

export const PharmacyConsignmentLedger = mongoose.model<IPharmacyConsignmentLedger>(
  "PharmacyConsignmentLedger",
  schema,
);
