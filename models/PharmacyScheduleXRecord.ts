import mongoose, { Schema, type Document } from "mongoose";

export interface IPharmacyScheduleXRecord extends Document {
  organizationId: mongoose.Types.ObjectId;
  locationId: mongoose.Types.ObjectId;
  medicineId: mongoose.Types.ObjectId;
  medicineName: string;
  genericName: string;
  manufacturer?: string;
  batchId?: mongoose.Types.ObjectId;
  batchKey?: string;
  batchNumber: string;
  expiryDate?: Date;
  scheduleType: "schedule_x";
  channel: "retail" | "wholesale" | "clinical" | "hospital_ipd";
  sellerLicenceForm: "20F" | "20G";
  sellerLicenceNumber: string;
  quantityDispensed: number;
  vaultCustodyVerified: boolean;
  prescriptionCopyRef?: string;
  retainedRxAttachmentIds?: string[];
  patientId?: mongoose.Types.ObjectId;
  patientName?: string;
  patientAddress?: string;
  prescriberName?: string;
  prescriberRegNo?: string;
  prescriberCouncil?: string;
  prescriberAddress?: string;
  pharmacistId: mongoose.Types.ObjectId;
  pharmacistName: string;
  pharmacistRegNumber: string;
  pharmacistCouncil: string;
  pharmacistReviewReference: string;
  pharmacistReviewRevision: number;
  signedIndentRef?: string;
  buyerLicenceNumber?: string;
  buyerLicenceForm?: string;
  invoiceId?: mongoose.Types.ObjectId;
  dispenseId?: mongoose.Types.ObjectId;
  challanId?: mongoose.Types.ObjectId;
  externalPrescriptionId?: mongoose.Types.ObjectId;
  externalPrescriptionRevision?: number;
  prescriptionId?: mongoose.Types.ObjectId;
  encounterId?: mongoose.Types.ObjectId;
  clinicalNoteId?: mongoose.Types.ObjectId;
  dispensedBy: mongoose.Types.ObjectId;
  dispensedAt: Date;
  retentionUntil: Date;
  createdAt: Date;
}

const schema = new Schema<IPharmacyScheduleXRecord>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true, index: true },
    locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true, index: true },
    medicineId: { type: Schema.Types.ObjectId, ref: "Medicine", required: true },
    medicineName: { type: String, required: true, trim: true, maxlength: 200 },
    genericName: { type: String, required: true, trim: true, maxlength: 200 },
    manufacturer: { type: String, trim: true, maxlength: 200 },
    batchId: { type: Schema.Types.ObjectId, ref: "MedicineBatch" },
    batchKey: { type: String, trim: true, maxlength: 120 },
    batchNumber: { type: String, required: true, trim: true, maxlength: 80 },
    expiryDate: { type: Date },
    scheduleType: { type: String, enum: ["schedule_x"], default: "schedule_x", required: true },
    channel: { type: String, enum: ["retail", "wholesale", "clinical", "hospital_ipd"], required: true },
    sellerLicenceForm: { type: String, enum: ["20F", "20G"], required: true },
    sellerLicenceNumber: { type: String, required: true, trim: true, maxlength: 80 },
    quantityDispensed: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    vaultCustodyVerified: { type: Boolean, required: true },
    prescriptionCopyRef: { type: String, trim: true, maxlength: 120 },
    retainedRxAttachmentIds: { type: [String], default: undefined },
    patientId: { type: Schema.Types.ObjectId, ref: "Patient" },
    patientName: { type: String, trim: true, maxlength: 200 },
    patientAddress: { type: String, trim: true, maxlength: 300 },
    prescriberName: { type: String, trim: true, maxlength: 200 },
    prescriberRegNo: { type: String, trim: true, maxlength: 80 },
    prescriberCouncil: { type: String, trim: true, maxlength: 120 },
    prescriberAddress: { type: String, trim: true, maxlength: 300 },
    pharmacistId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    pharmacistName: { type: String, required: true, trim: true, maxlength: 200 },
    pharmacistRegNumber: { type: String, required: true, trim: true, maxlength: 80 },
    pharmacistCouncil: { type: String, required: true, trim: true, maxlength: 120 },
    pharmacistReviewReference: { type: String, required: true, trim: true, maxlength: 500 },
    pharmacistReviewRevision: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    signedIndentRef: { type: String, trim: true, maxlength: 120 },
    buyerLicenceNumber: { type: String, trim: true, maxlength: 80 },
    buyerLicenceForm: { type: String, trim: true, maxlength: 40 },
    invoiceId: { type: Schema.Types.ObjectId, ref: "Invoice", index: true },
    dispenseId: { type: Schema.Types.ObjectId, ref: "PharmacyDispense" },
    challanId: { type: Schema.Types.ObjectId, ref: "PharmacyDeliveryChallan" },
    externalPrescriptionId: { type: Schema.Types.ObjectId, ref: "PharmacyExternalPrescription" },
    externalPrescriptionRevision: { type: Number, min: 0, validate: Number.isSafeInteger },
    prescriptionId: { type: Schema.Types.ObjectId, ref: "Prescription" },
    encounterId: { type: Schema.Types.ObjectId, ref: "Encounter" },
    clinicalNoteId: { type: Schema.Types.ObjectId, ref: "ClinicalNote" },
    dispensedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    dispensedAt: { type: Date, required: true, default: Date.now },
    retentionUntil: { type: Date, required: true },
  },
  { timestamps: true },
);

schema.index({ organizationId: 1, locationId: 1, dispensedAt: -1, _id: -1 });
schema.index({ medicineId: 1, dispensedAt: -1 });

schema.pre("validate", function () {
  if (!this.vaultCustodyVerified) {
    throw new Error("Schedule X record requires verified double-lock custody");
  }
  const minRetainMs = this.dispensedAt.getTime() + 730 * 24 * 60 * 60 * 1000;
  if (!this.retentionUntil || this.retentionUntil.getTime() < minRetainMs) {
    throw new Error("Schedule X Rule 65(9) register records require at least 2 years retention");
  }
  if (this.channel === "wholesale") {
    if (!this.signedIndentRef || !this.buyerLicenceNumber || this.sellerLicenceForm !== "20G") {
      throw new Error("Wholesale Schedule X supply requires Form 20G, signed indent, and buyer Form 20F/20G licence");
    }
  } else {
    if (this.sellerLicenceForm !== "20F") {
      throw new Error("Retail/clinical Schedule X supply requires Seller Form 20F licence");
    }
    if (!this.prescriberName || !this.prescriberRegNo || !this.patientName) {
      throw new Error("Schedule X dispensing requires prescriber details and patient name");
    }
    const hasClinicalEvidence = Boolean(this.prescriptionId);
    const hasRetainedAttachment = Boolean(this.retainedRxAttachmentIds && this.retainedRxAttachmentIds.length > 0);
    const hasIpdEvidence = this.channel === "hospital_ipd" && Boolean(this.dispenseId && this.patientId && this.prescriptionCopyRef);
    if (!hasClinicalEvidence && !hasRetainedAttachment && !hasIpdEvidence) {
      throw new Error("Schedule X dispensing requires a retained duplicate prescription copy attachment, sealed clinical prescription, or verified IPD issue evidence");
    }
  }
});

schema.pre("save", function () {
  if (!this.isNew) {
    throw new Error("Schedule X register records are append-only and immutable");
  }
});

for (const operation of [
  "updateOne",
  "updateMany",
  "findOneAndUpdate",
  "replaceOne",
  "findOneAndReplace",
  "deleteOne",
  "deleteMany",
  "findOneAndDelete",
] as const) {
  schema.pre(operation, function () {
    throw new Error("Schedule X register records are append-only and cannot be modified or deleted");
  });
}

schema.pre("bulkWrite", function () {
  throw new Error("Schedule X register records are append-only and cannot be bulk rewritten");
});

schema.pre("deleteOne", { document: true, query: false }, function () {
  throw new Error("Schedule X register records are append-only and cannot be deleted");
});

export const PharmacyScheduleXRecord = mongoose.model<IPharmacyScheduleXRecord>(
  "PharmacyScheduleXRecord",
  schema,
  "pharmacyschedulexrecords",
);
