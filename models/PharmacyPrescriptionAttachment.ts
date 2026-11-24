import mongoose, { Schema } from "mongoose";
const schema = new Schema({
  sourceKind: { type: String, enum: ["outside", "clinic"], required: true, immutable: true },
  organizationId: { type: Schema.Types.ObjectId, required: true, immutable: true }, locationId: { type: Schema.Types.ObjectId, required: true, immutable: true },
  prescriptionId: { type: Schema.Types.ObjectId, required: true, immutable: true }, actorId: { type: Schema.Types.ObjectId, required: true, immutable: true },
  requestKey: { type: String, required: true, immutable: true, select: false }, requestHash: { type: String, required: true, immutable: true, select: false },
  nameCiphertext: { type: String, required: true, immutable: true, select: false }, objectKeyCiphertext: { type: String, required: true, immutable: true, select: false },
  sha256: { type: String, required: true, immutable: true }, contentType: { type: String, enum: ["application/pdf", "image/png", "image/jpeg", "image/webp"], required: true, immutable: true },
  size: { type: Number, required: true, min: 1, max: 4 * 1024 * 1024, validate: Number.isSafeInteger, immutable: true },
  state: { type: String, enum: ["pending", "attached"], required: true, default: "pending" }, attachedAt: Date,
}, { timestamps: true });
schema.index({ organizationId: 1, locationId: 1, sourceKind: 1, prescriptionId: 1, actorId: 1, requestKey: 1 }, { unique: true });
schema.index({ organizationId: 1, locationId: 1, sourceKind: 1, prescriptionId: 1, _id: 1 });
schema.index({ organizationId: 1, locationId: 1, _id: -1 });
schema.pre("validate", function () {
  if (this.state === "attached" ? !this.attachedAt || !Number.isFinite(this.attachedAt.getTime()) : Boolean(this.attachedAt)) throw new Error("Prescription file state requires matching attachment evidence");
});
schema.pre("save", async function () {
  if (!this.isNew && this.isModified() && await mongoose.model("PharmacyPrescriptionAttachment").exists({ _id: this._id, state: "attached" }).session(this.$session())) throw new Error("Retained prescription file evidence is immutable");
});
for (const operation of ["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "findOneAndReplace", "deleteOne", "deleteMany", "findOneAndDelete"] as const) schema.pre(operation, function () { throw new Error("Prescription file evidence must be retained through the audited attachment workflow"); });
schema.pre("deleteOne", { document: true, query: false }, function () { throw new Error("Retained prescription file evidence cannot be deleted"); });
schema.pre("bulkWrite", function () { throw new Error("Prescription file evidence cannot be bulk rewritten"); });
// No TTL: original clinical evidence and unresolved storage outcomes must survive.
export const PharmacyPrescriptionAttachment = mongoose.model("PharmacyPrescriptionAttachment", schema);
