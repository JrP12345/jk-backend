import mongoose, { Schema, type Document } from "mongoose";

export interface IPharmacyLtcCycle extends Document {
  organizationId: mongoose.Types.ObjectId;
  locationId: mongoose.Types.ObjectId;
  residentName: string;
  residentCode: string;
  cycleNumber: number;
  cycleDays: number;
  medicineId: mongoose.Types.ObjectId;
  medicineName: string;
  quantity: number;
  dispensedAt: Date;
  actorId: mongoose.Types.ObjectId;
}

const schema = new Schema<IPharmacyLtcCycle>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
    locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
    residentName: { type: String, required: true, trim: true, maxlength: 160 },
    residentCode: { type: String, required: true, trim: true, maxlength: 60 },
    cycleNumber: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    cycleDays: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    medicineId: { type: Schema.Types.ObjectId, ref: "Medicine", required: true },
    medicineName: { type: String, required: true, trim: true, maxlength: 200 },
    quantity: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    dispensedAt: { type: Date, required: true },
    actorId: { type: Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true },
);

schema.index({ organizationId: 1, locationId: 1, residentCode: 1, cycleNumber: -1 });

export const PharmacyLtcCycle = mongoose.model<IPharmacyLtcCycle>("PharmacyLtcCycle", schema);
