import mongoose, { Schema, type Document } from "mongoose";

export interface IPharmacyIpdRequisition extends Document {
  organizationId: mongoose.Types.ObjectId;
  locationId: mongoose.Types.ObjectId;
  patientId?: mongoose.Types.ObjectId;
  encounterId?: mongoose.Types.ObjectId;
  prescriberDoctorId?: mongoose.Types.ObjectId;
  admissionRef: string;
  wardName: string;
  bedNumber?: string;
  status: "requested" | "issued" | "partially_returned" | "returned" | "cancelled";
  dischargeReconciled: boolean;
  dischargeInvoiceId?: mongoose.Types.ObjectId;
  dischargedAt?: Date;
  lines: Array<{
    lineId: string;
    medicineId: mongoose.Types.ObjectId;
    medicineName: string;
    requestedQty: number;
    issuedQty: number;
    returnedQty: number;
    batchAllocations: Array<{ batchId: mongoose.Types.ObjectId; quantity: number; returnedQuantity?: number }>;
    marEntries: Array<{
      administeredAt: Date;
      administeredBy: mongoose.Types.ObjectId;
      doseQty: number;
      notes?: string;
    }>;
  }>;
  requestedBy: mongoose.Types.ObjectId;
  issuedBy?: mongoose.Types.ObjectId;
  issuedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const marSchema = new Schema(
  {
    administeredAt: { type: Date, required: true },
    administeredBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    doseQty: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    notes: { type: String, trim: true, maxlength: 240 },
  },
  { _id: false },
);

const lineSchema = new Schema(
  {
    lineId: { type: String, required: true },
    medicineId: { type: Schema.Types.ObjectId, ref: "Medicine", required: true },
    medicineName: { type: String, required: true, trim: true, maxlength: 200 },
    requestedQty: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    issuedQty: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
    returnedQty: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
    batchAllocations: {
      type: [new Schema({ batchId: { type: Schema.Types.ObjectId, required: true }, quantity: { type: Number, required: true, min: 1 }, returnedQuantity: { type: Number, default: 0, min: 0 } }, { _id: false })],
      default: [],
    },
    marEntries: { type: [marSchema], default: [] },
  },
  { _id: false },
);

const schema = new Schema<IPharmacyIpdRequisition>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
    locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
    patientId: { type: Schema.Types.ObjectId, ref: "Patient" },
    encounterId: { type: Schema.Types.ObjectId, ref: "Encounter" },
    prescriberDoctorId: { type: Schema.Types.ObjectId, ref: "User" },
    admissionRef: { type: String, required: true, trim: true, maxlength: 80 },
    wardName: { type: String, required: true, trim: true, maxlength: 100 },
    bedNumber: { type: String, trim: true, maxlength: 40 },
    status: {
      type: String,
      enum: ["requested", "issued", "partially_returned", "returned", "cancelled"],
      default: "requested",
      required: true,
    },
    dischargeReconciled: { type: Boolean, default: false, required: true },
    dischargeInvoiceId: { type: Schema.Types.ObjectId, ref: "Invoice" },
    dischargedAt: { type: Date },
    lines: { type: [lineSchema], required: true },
    requestedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    issuedBy: { type: Schema.Types.ObjectId, ref: "User" },
    issuedAt: { type: Date },
  },
  { timestamps: true },
);

schema.index({ organizationId: 1, locationId: 1, createdAt: -1 });
schema.index({ organizationId: 1, locationId: 1, admissionRef: 1 });

export const PharmacyIpdRequisition = mongoose.model<IPharmacyIpdRequisition>(
  "PharmacyIpdRequisition",
  schema,
);
