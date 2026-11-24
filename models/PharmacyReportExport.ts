import mongoose, { Schema } from "mongoose";
const schema = new Schema({
  organizationId: { type: Schema.Types.ObjectId, required: true }, locationId: { type: Schema.Types.ObjectId, required: true }, actorId: { type: Schema.Types.ObjectId, required: true },
  kind: { type: String, required: true }, filters: { type: Schema.Types.Mixed, required: true }, state: { type: String, enum: ["queued", "processing", "ready", "failed", "expired"], required: true },
  leaseUntil: Date, leaseOwner: String, expiresAt: { type: Date, required: true }, summary: Schema.Types.Mixed, failureReason: String,
  digest: String, contentSha256: String, contentBytes: Number, partCount: Number,
}, { timestamps: true });
schema.index({ state: 1, leaseUntil: 1, _id: 1 });
schema.index({ organizationId: 1, locationId: 1, actorId: 1, _id: -1 });
schema.index({ expiresAt: 1, state: 1 });
export const PharmacyReportExport = mongoose.model("PharmacyReportExport", schema);
const chunk = new Schema({ jobId: { type: Schema.Types.ObjectId, required: true }, organizationId: { type: Schema.Types.ObjectId, required: true }, part: { type: Number, required: true }, ciphertext: { type: String, required: true, select: false } });
chunk.index({ jobId: 1, part: 1 }, { unique: true });
export const PharmacyReportExportChunk = mongoose.model("PharmacyReportExportChunk", chunk);
