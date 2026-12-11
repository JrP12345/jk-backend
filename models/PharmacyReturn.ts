import mongoose, { Schema } from "mongoose";
const whole = { type: Number, required: true, min: 0, validate: Number.isSafeInteger };
const schema = new Schema({
  inventoryMode: { type: String, enum: ["tracked", "billing_only"], required: true, default: "tracked" },
  returnKind: { type: String, enum: ["invoice_linked", "unlinked_expiry"], required: true, default: "invoice_linked" },
  organizationId: { type: Schema.Types.ObjectId, required: true }, locationId: { type: Schema.Types.ObjectId, required: true },
  invoiceId: { type: Schema.Types.ObjectId },
  invoiceNumber: { type: String }, creditNoteId: { type: Schema.Types.ObjectId },
  partyId: { type: Schema.Types.ObjectId },
  customerName: { type: String },
  financialNoteId: { type: Schema.Types.ObjectId },
  referenceInvoiceNumbers: { type: [String], default: undefined },
  actorId: { type: Schema.Types.ObjectId, required: true }, approvedBy: { type: Schema.Types.ObjectId, required: true },
  operationKey: { type: String, required: true }, revision: { ...whole, default: 1 }, reason: { type: String, required: true }, reviewReference: { type: String, required: true }, createdAt: { type: Date, required: true, immutable: true },
  disposition: { type: String, enum: ["quarantined", "restocked", "mixed"], required: true },
  approvedCreditPaise: { type: Number, min: 0, validate: Number.isSafeInteger },
  lines: { type: [new Schema({ sourceLineId: { type: Schema.Types.ObjectId }, sourceBatchId: { type: Schema.Types.ObjectId }, medicineId: { type: Schema.Types.ObjectId, required: true },
    quarantineBatchId: { type: Schema.Types.ObjectId },
    restockBatchId: { type: Schema.Types.ObjectId },
    disposition: { type: String, enum: ["quarantined", "restock"] },
    description: { type: String, required: true }, batchNumber: { type: String }, nonLot: Boolean,
    expiryValue: { type: String },
    quantity: { ...whole, min: 1 },
    billedQuantity: { type: Number, min: 0, validate: Number.isSafeInteger },
    freeQuantity: { type: Number, min: 0, validate: Number.isSafeInteger },
    condition: { type: String, enum: ["unopened", "opened", "damaged", "expired", "unknown"], required: true },
    baseAmountPaise: whole, cgstPaise: whole, sgstPaise: whole, utgstPaise: { ...whole, default: 0 }, igstPaise: { ...whole, default: 0 }, grossAmountPaise: whole, payablePaise: whole, roundOffPaise: { type: Number, required: true, validate: Number.isSafeInteger },
  }, { _id: false })], required: true },
});
schema.index({ organizationId: 1, locationId: 1, operationKey: 1 }, { unique: true });
schema.index({ organizationId: 1, locationId: 1, invoiceId: 1, revision: 1 }, { unique: true, partialFilterExpression: { invoiceId: { $type: "objectId" } } });
schema.pre("validate", function () {
  const isUnlinked = this.returnKind === "unlinked_expiry";
  if (!this.lines.length || this.lines.length > 100) throw new Error("Return lines do not reconcile");
  if (this.lines.some(line => line.nonLot ? isUnlinked || this.inventoryMode !== "billing_only" || Boolean(line.batchNumber || line.expiryValue) : !line.batchNumber)) throw new Error("Return stock evidence is incomplete");
  if (isUnlinked) {
    const keys = this.lines.map(line => `${line.medicineId}:${line.batchNumber!.trim().toUpperCase()}`);
    if (new Set(keys).size !== keys.length || this.lines.some(line => line.condition !== "expired" || line.disposition !== "quarantined")) {
      throw new Error("Unlinked expiry returns require distinct medicine/batch expired lines with quarantine disposition");
    }
  } else {
    if (!this.invoiceId || !this.invoiceNumber || !this.creditNoteId ||
        this.lines.some(line => !line.sourceLineId || !line.sourceBatchId) ||
        new Set(this.lines.map(line => `${line.sourceLineId}:${line.sourceBatchId}`)).size !== this.lines.length) {
      throw new Error("Return lines do not reconcile");
    }
  }
  if (this.lines.some(line =>
        line.baseAmountPaise + line.cgstPaise + line.sgstPaise + (line.utgstPaise ?? 0) + (line.igstPaise ?? 0) !== line.grossAmountPaise ||
        line.grossAmountPaise + line.roundOffPaise !== line.payablePaise ||
        ((line.billedQuantity !== undefined || line.freeQuantity !== undefined) &&
          (!Number.isSafeInteger(line.billedQuantity) || line.billedQuantity! < 0 || !Number.isSafeInteger(line.freeQuantity) || line.freeQuantity! < 0 || line.billedQuantity! + line.freeQuantity! !== line.quantity)))) {
    throw new Error("Return lines do not reconcile");
  }
});
schema.pre("validate", function () {
  if (this.lines.some(line => {
    const restock = line.disposition === "restock";
    if (this.inventoryMode === "tracked") {
      return restock ? Boolean(line.quarantineBatchId) || !line.restockBatchId : !line.quarantineBatchId || Boolean(line.restockBatchId);
    }
    return Boolean(line.quarantineBatchId || line.restockBatchId);
  })) {
    throw new Error("Return inventory evidence does not match the original sale mode or line disposition");
  }
});
schema.pre("save", function () { if (!this.isNew) throw new Error("Pharmacy returns are append-only"); });
for (const op of ["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "findOneAndReplace", "deleteOne", "deleteMany", "findOneAndDelete"] as const) schema.pre(op, function () { throw new Error("Pharmacy returns are append-only"); });
schema.pre("bulkWrite", function () { throw new Error("Pharmacy returns are append-only"); });
schema.pre("deleteOne", { document: true, query: false }, function () { throw new Error("Pharmacy returns are append-only"); });
export const PharmacyReturn = mongoose.model("PharmacyReturn", schema);
