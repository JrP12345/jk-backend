import mongoose, { Schema, type Document } from "mongoose";

export type NdpsAuthorityMode =
  | "licensed_chemist"
  | "licensed_dealer"
  | "recognized_medical_institution";

export interface IPharmacyNdpsRecord extends Document {
  organizationId: mongoose.Types.ObjectId;
  locationId: mongoose.Types.ObjectId;
  channel: "retail" | "wholesale" | "clinical" | "hospital_ipd";
  medicineId: mongoose.Types.ObjectId;
  medicineName: string;
  genericName: string;
  batchId?: mongoose.Types.ObjectId;
  batchKey?: string;
  batchNumber: string;
  expiryDate?: Date;
  quantityDispensed: number;
  ndpsAuthorityMode: NdpsAuthorityMode;
  ndpsLicenceForm: "ndps_chemist" | "ndps_dealer" | "ndps_rmi";
  ndpsLicenceNumber: string;
  form3ERef?: string;
  consignmentNoteRef?: string;
  signedIndentRef?: string;
  buyerLicenceNumber?: string;
  buyerLicenceForm?: string;
  buyerLicenceStateCode?: string;
  invoiceId?: mongoose.Types.ObjectId;
  dispenseId?: mongoose.Types.ObjectId;
  challanId?: mongoose.Types.ObjectId;
  externalPrescriptionId?: mongoose.Types.ObjectId;
  externalPrescriptionRevision?: number;
  prescriptionId?: mongoose.Types.ObjectId;
  encounterId?: mongoose.Types.ObjectId;
  clinicalNoteId?: mongoose.Types.ObjectId;
  patientId?: mongoose.Types.ObjectId;
  patientName?: string;
  patientAddress?: string;
  prescriberName?: string;
  prescriberRegNo?: string;
  prescriberCouncil?: string;
  pharmacistId: mongoose.Types.ObjectId;
  pharmacistName: string;
  pharmacistRegNumber: string;
  pharmacistCouncil: string;
  pharmacistReviewReference: string;
  pharmacistReviewRevision: number;
  prescriptionCopyRef?: string;
  retainedRxAttachmentIds?: string[];
  vaultCustodyVerified: boolean;
  dispensedBy: mongoose.Types.ObjectId;
  dispensedAt: Date;
  retentionUntil: Date;
  createdAt: Date;
}

const schema = new Schema<IPharmacyNdpsRecord>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true, index: true },
    locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true, index: true },
    channel: { type: String, enum: ["retail", "wholesale", "clinical", "hospital_ipd"], required: true },
    medicineId: { type: Schema.Types.ObjectId, ref: "Medicine", required: true },
    medicineName: { type: String, required: true, trim: true, maxlength: 200 },
    genericName: { type: String, required: true, trim: true, maxlength: 200 },
    batchId: { type: Schema.Types.ObjectId, ref: "MedicineBatch" },
    batchKey: { type: String, trim: true, maxlength: 120 },
    batchNumber: { type: String, required: true, trim: true, maxlength: 80 },
    expiryDate: { type: Date },
    quantityDispensed: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    ndpsAuthorityMode: {
      type: String,
      enum: ["licensed_chemist", "licensed_dealer", "recognized_medical_institution"],
      required: true,
    },
    ndpsLicenceForm: { type: String, enum: ["ndps_chemist", "ndps_dealer", "ndps_rmi"], required: true },
    ndpsLicenceNumber: { type: String, required: true, trim: true, maxlength: 80 },
    form3ERef: { type: String, trim: true, maxlength: 120 },
    consignmentNoteRef: { type: String, trim: true, maxlength: 120 },
    signedIndentRef: { type: String, trim: true, maxlength: 120 },
    buyerLicenceNumber: { type: String, trim: true, maxlength: 80 },
    buyerLicenceForm: { type: String, trim: true, maxlength: 40 },
    buyerLicenceStateCode: { type: String, trim: true, maxlength: 4 },
    invoiceId: { type: Schema.Types.ObjectId, ref: "Invoice", index: true },
    dispenseId: { type: Schema.Types.ObjectId, ref: "PharmacyDispense" },
    challanId: { type: Schema.Types.ObjectId, ref: "PharmacyDeliveryChallan" },
    externalPrescriptionId: { type: Schema.Types.ObjectId, ref: "PharmacyExternalPrescription" },
    externalPrescriptionRevision: { type: Number, min: 0, validate: Number.isSafeInteger },
    prescriptionId: { type: Schema.Types.ObjectId, ref: "Prescription" },
    encounterId: { type: Schema.Types.ObjectId, ref: "Encounter" },
    clinicalNoteId: { type: Schema.Types.ObjectId, ref: "ClinicalNote" },
    patientId: { type: Schema.Types.ObjectId, ref: "Patient" },
    patientName: { type: String, trim: true, maxlength: 200 },
    patientAddress: { type: String, trim: true, maxlength: 300 },
    prescriberName: { type: String, trim: true, maxlength: 200 },
    prescriberRegNo: { type: String, trim: true, maxlength: 80 },
    prescriberCouncil: { type: String, trim: true, maxlength: 120 },
    pharmacistId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    pharmacistName: { type: String, required: true, trim: true, maxlength: 200 },
    pharmacistRegNumber: { type: String, required: true, trim: true, maxlength: 80 },
    pharmacistCouncil: { type: String, required: true, trim: true, maxlength: 120 },
    pharmacistReviewReference: { type: String, required: true, trim: true, maxlength: 500 },
    pharmacistReviewRevision: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    prescriptionCopyRef: { type: String, trim: true, maxlength: 120 },
    retainedRxAttachmentIds: { type: [String], default: undefined },
    vaultCustodyVerified: { type: Boolean, required: true },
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
    throw new Error("NDPS record requires verified vault custody");
  }
  const minRetainMs = this.dispensedAt.getTime() + 730 * 24 * 60 * 60 * 1000;
  if (!this.retentionUntil || this.retentionUntil.getTime() < minRetainMs) {
    throw new Error("NDPS register records require statutory minimum 2-year retention");
  }
  if (this.channel === "wholesale") {
    if (!this.signedIndentRef || !this.buyerLicenceNumber || !this.consignmentNoteRef) {
      throw new Error("Wholesale NDPS supply requires Rule 52D consignment note, signed indent, and buyer NDPS licence");
    }
  } else {
    if (!this.prescriberName || !this.prescriberRegNo || !this.patientName) {
      throw new Error("Retail/clinical NDPS supply requires prescriber and patient details");
    }
    const hasClinicalEvidence = Boolean(this.prescriptionId);
    const hasRetainedAttachment = Boolean(this.retainedRxAttachmentIds && this.retainedRxAttachmentIds.length > 0);
    const hasIpdEvidence = this.channel === "hospital_ipd" && Boolean(this.dispenseId && this.patientId && this.prescriptionCopyRef);
    if (!hasClinicalEvidence && !hasRetainedAttachment && !hasIpdEvidence) {
      throw new Error("Retail/external/clinical NDPS supply requires retained prescription attachment, sealed clinical prescription, or verified IPD issue evidence");
    }
  }
});

schema.pre("save", function () {
  if (!this.isNew) {
    throw new Error("NDPS register records are append-only and immutable");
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
    throw new Error("NDPS register records are append-only and cannot be modified or deleted");
  });
}

schema.pre("bulkWrite", function () {
  throw new Error("NDPS register records are append-only and cannot be bulk rewritten");
});

schema.pre("deleteOne", { document: true, query: false }, function () {
  throw new Error("NDPS register records are append-only and cannot be deleted");
});

export const PharmacyNdpsRecord = mongoose.model<IPharmacyNdpsRecord>(
  "PharmacyNdpsRecord",
  schema,
  "pharmacyndpsrecords",
);
