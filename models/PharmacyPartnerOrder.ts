import mongoose, { Schema, type Document } from "mongoose";

export interface IPharmacyPartnerOrder extends Document {
  buyerOrganizationId: mongoose.Types.ObjectId;
  buyerLocationId: mongoose.Types.ObjectId;
  buyerPartyName: string;
  buyerGstin?: string;
  buyerOrderId: mongoose.Types.ObjectId;
  buyerOrderNumber: string;
  supplierOrganizationId: mongoose.Types.ObjectId;
  supplierLocationId: mongoose.Types.ObjectId;
  supplierPartyId: mongoose.Types.ObjectId;
  status: "received" | "accepted" | "rejected" | "converted";
  lines: Array<{
    lineId: string;
    medicineName: string;
    genericName?: string;
    strength?: string;
    quantity: number;
    unitLabel: string;
    hsnCode?: string;
  }>;
  convertedSaleId?: mongoose.Types.ObjectId;
  convertedInvoiceId?: mongoose.Types.ObjectId;
  rejectionReason?: string;
  acceptedAt?: Date;
  rejectedAt?: Date;
  convertedAt?: Date;
  updatedBy?: mongoose.Types.ObjectId;
  notes?: string;
  createdAt: Date;
  updatedAt: Date;
}

const lineSchema = new Schema(
  {
    lineId: { type: String, required: true },
    medicineName: { type: String, required: true, trim: true, maxlength: 200 },
    genericName: { type: String, trim: true, maxlength: 200 },
    strength: { type: String, trim: true, maxlength: 80 },
    quantity: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    unitLabel: { type: String, required: true, trim: true, maxlength: 40 },
    hsnCode: { type: String, trim: true, maxlength: 16 },
  },
  { _id: false },
);

const schema = new Schema<IPharmacyPartnerOrder>(
  {
    buyerOrganizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
    buyerLocationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
    buyerPartyName: { type: String, required: true, trim: true, maxlength: 200 },
    buyerGstin: { type: String, trim: true, uppercase: true, maxlength: 20 },
    buyerOrderId: { type: Schema.Types.ObjectId, ref: "PharmacyPurchaseOrder", required: true },
    buyerOrderNumber: { type: String, required: true, trim: true, maxlength: 80 },
    supplierOrganizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
    supplierLocationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
    supplierPartyId: { type: Schema.Types.ObjectId, ref: "PharmacyParty", required: true },
    status: {
      type: String,
      enum: ["received", "accepted", "rejected", "converted"],
      default: "received",
      required: true,
    },
    lines: { type: [lineSchema], required: true },
    convertedSaleId: { type: Schema.Types.ObjectId, ref: "Invoice" },
    convertedInvoiceId: { type: Schema.Types.ObjectId, ref: "Invoice" },
    rejectionReason: { type: String, trim: true, maxlength: 300 },
    acceptedAt: { type: Date },
    rejectedAt: { type: Date },
    convertedAt: { type: Date },
    updatedBy: { type: Schema.Types.ObjectId, ref: "User" },
    notes: { type: String, trim: true, maxlength: 500 },
  },
  { timestamps: true },
);

schema.index({ buyerOrganizationId: 1, buyerOrderId: 1 }, { unique: true });
schema.index({ supplierOrganizationId: 1, supplierLocationId: 1, status: 1, createdAt: -1 });

export const PharmacyPartnerOrder = mongoose.model<IPharmacyPartnerOrder>("PharmacyPartnerOrder", schema);
