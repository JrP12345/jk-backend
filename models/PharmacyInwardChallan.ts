import mongoose, { Schema } from "mongoose";
import { pharmacyPartySnapshotSchema } from "./PharmacyParty.ts";

const int = { type: Number, required: true, min: 0, validate: Number.isSafeInteger };

const challanLineSchema = new Schema(
  {
    lineId: { type: String, required: true },
    medicineId: { type: Schema.Types.ObjectId, ref: "Medicine", required: true },
    medicineSnapshot: { name: { type: String, required: true }, genericName: String, strength: String },
    unitSnapshot: {
      version: { type: Number, required: true },
      baseUnit: { type: String, required: true },
      packUnit: { type: String, required: true },
      unitsPerPack: { type: Number, required: true },
      outerPackUnit: String,
      packsPerOuter: Number,
    },
    batchId: { type: Schema.Types.ObjectId, ref: "MedicineBatch", required: true },
    batchNumber: { type: String, required: true },
    expiryPrecision: { type: String, enum: ["day", "month"], required: true },
    expiryValue: { type: String, required: true },
    gs1Scan: { type: new Schema({ rawQr: { type: String, required: true }, gtin: String, serial: String }, { _id: false }), default: undefined },
    packs: int,
    looseUnits: int,
    baseQuantity: { ...int, min: 1 },
    costTotalPaise: int,
    sellingPricePaise: int,
    mrpPaise: { type: Number, min: 0, validate: Number.isSafeInteger },
    hsnCode: { type: String, required: true },
    gstRate: { type: Number, required: true, min: 0 },
  },
  { _id: false },
);

const schema = new Schema(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
    locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
    supplierId: { type: Schema.Types.ObjectId, ref: "PharmacyParty", required: true },
    supplierSnapshot: { type: pharmacyPartySnapshotSchema, required: true },
    challanNumber: { type: String, required: true, trim: true, maxlength: 60 },
    normalizedChallanNumber: { type: String, required: true },
    challanDate: { type: String, required: true },
    currency: { type: String, enum: ["INR"], default: "INR", required: true },
    status: { type: String, enum: ["open", "reconciled"], default: "open", required: true },
    linkedPurchaseId: { type: Schema.Types.ObjectId, ref: "PharmacyPurchase" },
    linkedPurchaseInvoiceNumber: { type: String },
    reconciledAt: { type: Date },
    reconciledBy: { type: Schema.Types.ObjectId, ref: "User" },
    operationKey: { type: String, required: true },
    notes: { type: String, default: "", maxlength: 500 },
    revision: { ...int, default: 0 },
    lines: { type: [challanLineSchema], required: true },
    createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true },
);

schema.index({ organizationId: 1, locationId: 1, operationKey: 1 }, { unique: true });
schema.index({ organizationId: 1, supplierId: 1, normalizedChallanNumber: 1 }, { unique: true });
schema.index({ organizationId: 1, locationId: 1, status: 1, _id: -1 });

export const PharmacyInwardChallan = mongoose.model("PharmacyInwardChallan", schema);
