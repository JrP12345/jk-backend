import mongoose, { Schema } from "mongoose";
const schema = new Schema({
  organizationId: { type: Schema.Types.ObjectId, required: true, immutable: true }, locationId: { type: Schema.Types.ObjectId, required: true, immutable: true },
  fileId: { type: Schema.Types.ObjectId, required: true, immutable: true, unique: true }, revision: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
  state: { type: String, enum: ["retained", "purging", "purged"], required: true }, retainUntil: { type: Date, default: null }, legalHold: { type: Boolean, required: true },
  policyCiphertext: { type: String, select: false }, reviewCiphertext: { type: String, select: false }, holdCiphertext: { type: String, select: false },
  uploadLeases: { type: [new Schema({ token: { type: String, required: true }, startedAt: { type: Date, required: true } }, { _id: false })], default: [] },
  purgeKey: { type: String, select: false }, purgeHash: { type: String, select: false }, purgeActorId: { type: Schema.Types.ObjectId, select: false }, purgeInputCiphertext: { type: String, select: false }, purgedAt: Date,
}, { timestamps: true, optimisticConcurrency: true });
schema.index({ organizationId: 1, locationId: 1, fileId: 1 });
schema.pre("validate", function () {
  if (this.retainUntil && !Number.isFinite(this.retainUntil.getTime()) || this.uploadLeases.length > 20 || new Set(this.uploadLeases.map(row => row.token)).size !== this.uploadLeases.length || this.legalHold && !this.holdCiphertext || this.state !== "retained" && (!this.purgeKey || !this.purgeHash || !this.purgeActorId || this.legalHold || this.uploadLeases.length) || (this.state === "purged") !== Boolean(this.purgedAt)) throw Error("File custody requires consistent policy and operation evidence");
});
schema.pre("save", async function () {
  if (this.isNew || !this.isModified()) return;
  const stored = await mongoose.model("PharmacyFileCustody").findOne({ _id: this._id }).select("state").session(this.$session()).lean<{ state: string } | null>();
  if (stored?.state === "purged") throw Error("Removed file custody evidence is immutable");
  if (stored?.state === "purging" && (this.state !== "purged" || this.modifiedPaths().some(path => !["state", "purgedAt", "revision", "updatedAt", "__v"].includes(path)))) throw Error("Reserved removal can only complete through its original retained request");
  if (stored?.state === "retained" && this.state === "purged") throw Error("File removal must retain its original reservation before storage changes");
});
for (const operation of ["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "findOneAndReplace", "deleteOne", "deleteMany", "findOneAndDelete"] as const) schema.pre(operation, function () { throw Error("File custody changes require the audited record workflow"); });
schema.pre("deleteOne", { document: true, query: false }, function () { throw Error("File custody evidence must be retained"); });
schema.pre("bulkWrite", function () { throw Error("File custody cannot be bulk rewritten"); });
export const PharmacyFileCustody = mongoose.model("PharmacyFileCustody", schema);
