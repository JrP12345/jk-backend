import mongoose, { Schema } from "mongoose";

export const FINANCIAL_NOTE_PARTY_ROLES = ["customer", "supplier"] as const;
export const FINANCIAL_NOTE_KINDS = ["credit_note", "debit_note"] as const;
export const FINANCIAL_NOTE_TAX_TREATMENTS = ["commercial_no_gst", "gst_adjusted"] as const;
export const FINANCIAL_NOTE_REASONS = [
  "rate_difference",
  "post_sale_discount",
  "shortage_damage_claim",
  "scheme_rebate",
  "other",
] as const;

export type FinancialNotePartyRole = (typeof FINANCIAL_NOTE_PARTY_ROLES)[number];
export type FinancialNoteKind = (typeof FINANCIAL_NOTE_KINDS)[number];
export type FinancialNoteTaxTreatment = (typeof FINANCIAL_NOTE_TAX_TREATMENTS)[number];
export type FinancialNoteReasonCategory = (typeof FINANCIAL_NOTE_REASONS)[number];

const whole = { type: Number, required: true, min: 0, validate: Number.isSafeInteger };

const schema = new Schema({
  organizationId: { type: Schema.Types.ObjectId, required: true },
  locationId: { type: Schema.Types.ObjectId, required: true },
  partyId: { type: Schema.Types.ObjectId, required: true },
  actorId: { type: Schema.Types.ObjectId, required: true },
  partyRole: { type: String, enum: [...FINANCIAL_NOTE_PARTY_ROLES], required: true },
  noteKind: { type: String, enum: [...FINANCIAL_NOTE_KINDS], required: true },
  taxTreatment: { type: String, enum: [...FINANCIAL_NOTE_TAX_TREATMENTS], required: true },
  reasonCategory: { type: String, enum: [...FINANCIAL_NOTE_REASONS], required: true },
  noteNumber: { type: String, required: true },
  financialYear: { type: String, required: true },
  noteSeries: { type: String, required: true },
  issuedAt: { type: Date, required: true, immutable: true },
  sourceDate: { type: String, required: true },
  currency: { type: String, enum: ["INR"], required: true, default: "INR" },
  sourceInvoiceId: { type: Schema.Types.ObjectId },
  sourceInvoiceNumber: { type: String },
  sourcePurchaseId: { type: Schema.Types.ObjectId },
  sourceSupplierInvoiceNumber: { type: String },
  receivableInvoiceId: { type: Schema.Types.ObjectId },
  cashEventId: { type: Schema.Types.ObjectId },
  appliedPaise: { ...whole, default: 0 },
  unallocatedPaise: { ...whole, default: 0 },
  taxMode: { type: String, enum: ["cgst_sgst", "cgst_utgst", "igst", "exempt"], required: true, default: "exempt" },
  gstRate: { type: Number, required: true, default: 0, min: 0 },
  baseAmountPaise: { ...whole, min: 1 },
  cgstPaise: { ...whole, default: 0 },
  sgstPaise: { ...whole, default: 0 },
  utgstPaise: { ...whole, default: 0 },
  igstPaise: { ...whole, default: 0 },
  totalPaise: { ...whole, min: 1 },
  partySnapshot: {
    name: { type: String, required: true },
    gstin: { type: String },
    stateCode: { type: String },
  },
  reason: { type: String, required: true },
  referenceNumber: { type: String },
  reviewReference: { type: String, required: true },
  operationKey: { type: String, required: true },
});

schema.index({ organizationId: 1, locationId: 1, operationKey: 1 }, { unique: true });
schema.index({ organizationId: 1, locationId: 1, noteNumber: 1 }, { unique: true });
schema.index({ organizationId: 1, locationId: 1, partyId: 1, partyRole: 1, issuedAt: -1 });
schema.index({ organizationId: 1, locationId: 1, sourceInvoiceId: 1 });
schema.index({ organizationId: 1, locationId: 1, sourcePurchaseId: 1 });

schema.pre("validate", function () {
  if (this.baseAmountPaise + this.cgstPaise + this.sgstPaise + this.utgstPaise + this.igstPaise !== this.totalPaise) {
    throw new Error("Financial note tax split does not equal totalPaise");
  }
  if (this.taxTreatment === "commercial_no_gst") {
    if (this.gstRate !== 0 || this.cgstPaise !== 0 || this.sgstPaise !== 0 || this.utgstPaise !== 0 || this.igstPaise !== 0) {
      throw new Error("Commercial financial notes without GST must carry zero tax");
    }
  }
  if (this.partyRole === "customer" && this.sourcePurchaseId) {
    throw new Error("Customer financial notes cannot reference supplier purchases");
  }
  if (this.partyRole === "supplier" && this.sourceInvoiceId) {
    throw new Error("Supplier financial notes cannot reference customer invoices");
  }
});

schema.pre("save", function () {
  if (!this.isNew) throw new Error("Pharmacy financial notes are append-only");
});
for (const op of [
  "updateOne",
  "updateMany",
  "findOneAndUpdate",
  "replaceOne",
  "findOneAndReplace",
  "deleteOne",
  "deleteMany",
  "findOneAndDelete",
] as const) {
  schema.pre(op, function () {
    throw new Error("Pharmacy financial notes are append-only");
  });
}
schema.pre("bulkWrite", function () {
  throw new Error("Pharmacy financial notes are append-only");
});
schema.pre("deleteOne", { document: true, query: false }, function () {
  throw new Error("Pharmacy financial notes are append-only");
});

export const PharmacyFinancialNote = mongoose.model("PharmacyFinancialNote", schema);
