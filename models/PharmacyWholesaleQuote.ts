import mongoose, { Schema, type Document } from "mongoose";

export interface IPharmacyWholesaleQuote extends Document {
  organizationId: mongoose.Types.ObjectId;
  locationId: mongoose.Types.ObjectId;
  customerId: mongoose.Types.ObjectId;
  customerName: string;
  quoteNumber: string;
  status: "open" | "converted" | "expired" | "cancelled";
  revision: number;
  expiresAt: Date;
  supplyNature: "ordinary_delivery" | "counter_pickup" | "bill_to_ship_to";
  priceBasis: "ptr" | "pts" | "wholesale_default" | "manual";
  quoteHash: string;
  payloadSnapshot: string;
  convertedInvoiceId?: mongoose.Types.ObjectId;
  convertedChallanId?: mongoose.Types.ObjectId;
  convertedAt?: Date;
  cancelledAt?: Date;
  cancelledBy?: mongoose.Types.ObjectId;
  cancellationReason?: string;
  lines: Array<{
    lineId: string;
    medicineId: mongoose.Types.ObjectId;
    medicineName: string;
    requestedQuantity: number;
    quotedQuantity: number;
    shortageQuantity: number;
    priceBasis: string;
    unitRateNumeratorPaise: number;
    unitRateDenominatorUnits: number;
    lineTotalPaise: number;
  }>;
  totals: {
    baseAmountPaise: number;
    cgstPaise: number;
    sgstPaise: number;
    utgstPaise: number;
    igstPaise: number;
    payablePaise: number;
  };
  notes?: string;
  createdBy: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const lineSchema = new Schema(
  {
    lineId: { type: String, required: true },
    medicineId: { type: Schema.Types.ObjectId, ref: "Medicine", required: true },
    medicineName: { type: String, required: true, trim: true, maxlength: 200 },
    requestedQuantity: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    quotedQuantity: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
    shortageQuantity: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
    priceBasis: { type: String, required: true, trim: true, maxlength: 40 },
    unitRateNumeratorPaise: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
    unitRateDenominatorUnits: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    lineTotalPaise: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
  },
  { _id: false },
);

const schema = new Schema<IPharmacyWholesaleQuote>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
    locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
    customerId: { type: Schema.Types.ObjectId, ref: "PharmacyParty", required: true },
    customerName: { type: String, required: true, trim: true, maxlength: 200 },
    quoteNumber: { type: String, required: true, trim: true, maxlength: 80 },
    status: {
      type: String,
      enum: ["open", "converted", "expired", "cancelled"],
      default: "open",
      required: true,
    },
    revision: { type: Number, default: 1, min: 1, validate: Number.isSafeInteger },
    expiresAt: { type: Date, required: true },
    supplyNature: {
      type: String,
      enum: ["ordinary_delivery", "counter_pickup", "bill_to_ship_to"],
      default: "ordinary_delivery",
      required: true,
    },
    priceBasis: {
      type: String,
      enum: ["ptr", "pts", "wholesale_default", "manual"],
      default: "ptr",
      required: true,
    },
    quoteHash: { type: String, required: true },
    payloadSnapshot: { type: String, required: true },
    convertedInvoiceId: { type: Schema.Types.ObjectId, ref: "Invoice" },
    convertedChallanId: { type: Schema.Types.ObjectId, ref: "PharmacyDeliveryChallan" },
    convertedAt: { type: Date },
    cancelledAt: { type: Date },
    cancelledBy: { type: Schema.Types.ObjectId, ref: "User" },
    cancellationReason: { type: String, trim: true, maxlength: 300 },
    lines: { type: [lineSchema], required: true },
    totals: {
      baseAmountPaise: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
      cgstPaise: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
      sgstPaise: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
      utgstPaise: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
      igstPaise: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
      payablePaise: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
    },
    notes: { type: String, trim: true, maxlength: 500 },
    createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true },
);

schema.index({ organizationId: 1, locationId: 1, createdAt: -1 });
schema.index({ organizationId: 1, quoteNumber: 1 }, { unique: true });

export const PharmacyWholesaleQuote =
  mongoose.models.PharmacyWholesaleQuote ||
  mongoose.model<IPharmacyWholesaleQuote>("PharmacyWholesaleQuote", schema);
