import mongoose, { Schema, type Document } from "mongoose";

export type PharmacyItcEntryKind =
  | "eligible_purchase"
  | "write_off_reversal"
  | "supplier_return_reversal"
  | "sample_reversal"
  | "supplier_note_credit"
  | "supplier_note_reversal"
  | "rule37_reversal"
  | "rule37_reclaim"
  | "rule42_43_reversal";

export type PharmacyItcDirection = "credit" | "reversal";
export type PharmacyGstr2bStatus = "pending" | "matched" | "mismatch" | "not_applicable";

export interface IPharmacyItcEntry extends Document {
  organizationId: mongoose.Types.ObjectId;
  locationId: mongoose.Types.ObjectId;
  entryKind: PharmacyItcEntryKind;
  direction: PharmacyItcDirection;
  sourceType: "purchase" | "stock_adjustment" | "purchase_return" | "manual_sample" | "financial_note" | "rule37_monitor" | "manual_rule42_43";
  sourceId?: string;
  relatedPurchaseId?: mongoose.Types.ObjectId;
  supplierId?: mongoose.Types.ObjectId;
  supplierGstin?: string;
  invoiceNumber?: string;
  invoiceDate?: string;
  reverseCharge?: boolean;
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  utgstPaise: number;
  igstPaise: number;
  totalTaxPaise: number;
  sectionRef: string;
  reason?: string;
  gstr2bStatus: PharmacyGstr2bStatus;
  gstr2bMatchedAt?: Date;
  gstr2bDiffPaise?: number;
  gstr2bPeriod?: string;
  gstr2bSection?: "b2b" | "b2ba" | "cdn" | "isd";
  gstr2bReason?: string;
  headMismatch?: boolean;
  actorId: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const pharmacyItcEntrySchema = new Schema<IPharmacyItcEntry>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
    locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
    entryKind: {
      type: String,
      enum: [
        "eligible_purchase",
        "write_off_reversal",
        "supplier_return_reversal",
        "sample_reversal",
        "supplier_note_credit",
        "supplier_note_reversal",
        "rule37_reversal",
        "rule37_reclaim",
        "rule42_43_reversal",
      ],
      required: true,
    },
    direction: { type: String, enum: ["credit", "reversal"], required: true },
    sourceType: {
      type: String,
      enum: ["purchase", "stock_adjustment", "purchase_return", "manual_sample", "financial_note", "rule37_monitor", "manual_rule42_43"],
      required: true,
    },
    sourceId: { type: String, trim: true, maxlength: 100 },
    relatedPurchaseId: { type: Schema.Types.ObjectId, ref: "PharmacyPurchase" },
    supplierId: { type: Schema.Types.ObjectId, ref: "PharmacyParty" },
    supplierGstin: { type: String, trim: true, uppercase: true, maxlength: 20 },
    invoiceNumber: { type: String, trim: true, maxlength: 80 },
    invoiceDate: { type: String, trim: true, maxlength: 20 },
    reverseCharge: { type: Boolean, default: false },
    taxablePaise: { type: Number, required: true, min: 0 },
    cgstPaise: { type: Number, required: true, min: 0 },
    sgstPaise: { type: Number, required: true, min: 0 },
    utgstPaise: { type: Number, default: 0, min: 0 },
    igstPaise: { type: Number, required: true, min: 0 },
    totalTaxPaise: { type: Number, required: true, min: 0 },
    sectionRef: { type: String, required: true, trim: true, maxlength: 40 },
    reason: { type: String, trim: true, maxlength: 240 },
    gstr2bStatus: {
      type: String,
      enum: ["pending", "matched", "mismatch", "not_applicable"],
      default: "pending",
      required: true,
    },
    gstr2bMatchedAt: { type: Date },
    gstr2bDiffPaise: { type: Number },
    gstr2bPeriod: { type: String, trim: true, maxlength: 10 },
    gstr2bSection: { type: String, enum: ["b2b", "b2ba", "cdn", "isd"] },
    gstr2bReason: { type: String, trim: true, maxlength: 240 },
    headMismatch: { type: Boolean, default: false },
    actorId: { type: Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true },
);

pharmacyItcEntrySchema.index({ organizationId: 1, locationId: 1, createdAt: -1 });
pharmacyItcEntrySchema.index({ organizationId: 1, locationId: 1, supplierGstin: 1, invoiceNumber: 1 });
pharmacyItcEntrySchema.index(
  { organizationId: 1, locationId: 1, sourceType: 1, sourceId: 1, entryKind: 1 },
  { unique: true, partialFilterExpression: { sourceId: { $type: "string" } } },
);

export const PharmacyItcEntry = mongoose.model<IPharmacyItcEntry>("PharmacyItcEntry", pharmacyItcEntrySchema);
