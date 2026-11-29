import mongoose, { Schema, type Document } from "mongoose";

export interface IPharmacyScheduleXRecord extends Document {
  organizationId: mongoose.Types.ObjectId;
  locationId: mongoose.Types.ObjectId;
  channel: "retail" | "wholesale";
  sourceDocumentId: mongoose.Types.ObjectId;
  medicineId: mongoose.Types.ObjectId;
  medicineName: string;
  scheduleType: "schedule_x" | "narcotic";
  quantity: number;
  vaultCustodyVerified: boolean;
  prescriptionCopyRef?: string;
  prescriberName?: string;
  prescriberRegNo?: string;
  signedIndentRef?: string;
  buyerLicenceNumber?: string;
  serialNumber: string;
  retentionUntil: Date;
  actorId: mongoose.Types.ObjectId;
  createdAt: Date;
}

const schema = new Schema<IPharmacyScheduleXRecord>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
    locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
    channel: { type: String, enum: ["retail", "wholesale"], required: true },
    sourceDocumentId: { type: Schema.Types.ObjectId, required: true },
    medicineId: { type: Schema.Types.ObjectId, ref: "Medicine", required: true },
    medicineName: { type: String, required: true, trim: true, maxlength: 200 },
    scheduleType: { type: String, enum: ["schedule_x", "narcotic"], required: true },
    quantity: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    vaultCustodyVerified: { type: Boolean, required: true },
    prescriptionCopyRef: { type: String, trim: true, maxlength: 240 },
    prescriberName: { type: String, trim: true, maxlength: 160 },
    prescriberRegNo: { type: String, trim: true, maxlength: 80 },
    signedIndentRef: { type: String, trim: true, maxlength: 160 },
    buyerLicenceNumber: { type: String, trim: true, maxlength: 80 },
    serialNumber: { type: String, required: true, trim: true, maxlength: 80 },
    retentionUntil: { type: Date, required: true },
    actorId: { type: Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true },
);

schema.index({ organizationId: 1, locationId: 1, createdAt: -1 });
schema.index({ organizationId: 1, locationId: 1, serialNumber: 1 }, { unique: true });

// Rule 65(9): Schedule X prescription/indent records must be retained >= 2 years and never altered or deleted early.
schema.pre("save", function () {
  if (!this.isNew) throw new Error("Schedule X register records are immutable");
});

export const PharmacyScheduleXRecord = mongoose.model<IPharmacyScheduleXRecord>(
  "PharmacyScheduleXRecord",
  schema,
);
