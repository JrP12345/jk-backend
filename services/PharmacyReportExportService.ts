import crypto from "node:crypto";
import type { FastifyRequest } from "fastify";
import { PharmacyReportExport, PharmacyReportExportChunk } from "../models/PharmacyReportExport.ts";
import { User } from "../models/User.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { Organization } from "../models/Organization.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { OperationReceipt } from "../models/OperationReceipt.ts";
import { object, identifier, text } from "../schemas/pharmacyPurchases.ts";
import { pharmacyReportInput } from "../schemas/pharmacyReports.ts";
import { CommandError, executeRecordedCommand } from "./CommandReceiptService.ts";
import { readPharmacyReport, reportCatalogue, pharmacyReportCsv } from "./PharmacyReportService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { encryptField, decryptField } from "../utilities/cryptoEnvelope.ts";
const chunkBytes = 256 * 1024, maximumBytes = 16 * 1024 * 1024;
async function allowKind(req: FastifyRequest, locationId: string, kind: string) {
  const allowed = await reportCatalogue(req, locationId);
  if (!allowed.items.some(item => item.kind === kind)) throw new CommandError(403, "Current permission for this report source is required");
}
export async function requestPharmacyReportExport(req: FastifyRequest) {
  const body = object(req.body, ["kind", "filters"]), input = pharmacyReportInput(body.filters, body.kind), scope = await purchaseScope(req, input.locationId);
  if (input.cursor || input.expectedDigest) throw new CommandError(400, "Background exports start at the first source record");
  await allowKind(req, scope.locationId, input.kind);
  const key = req.headers["idempotency-key"]; if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) throw new CommandError(428, "Keep a stable report export reference");
  const result = await executeRecordedCommand(`pharmacy-export:${scope.organizationId}:${scope.locationId}:${scope.actorId}`, key, input, () => withTransaction(async session => {
    if (!session) throw new CommandError(503, "Report exports require transaction support");
    const pending = await PharmacyReportExport.find({ organizationId: scope.organizationId, locationId: scope.locationId, actorId: scope.actorId, state: { $in: ["queued", "processing"] } }).select("_id").limit(3).session(session).lean();
    if (pending.length >= 3) throw new CommandError(409, "Wait for your pending branch exports before requesting another");
    // Serialize the per-actor queue bound against competing requests.
    await User.updateOne({ _id: scope.actorId }, { $inc: { __v: 1 } }, { session, timestamps: false });
    const { kind, gstRateBps, ...restFilters } = input;
    const filters = { ...restFilters, ...(gstRateBps !== undefined ? { gstRate: gstRateBps / 100 } : {}) };
    const row = await createWithSession(PharmacyReportExport, { ...scope, kind, filters, state: "queued", expiresAt: new Date(Date.now() + 7 * 86400000) }, session);
    await createWithSession(AuditLog, { organizationId: scope.organizationId, userId: scope.actorId, action: "PHARMACY_REPORT_EXPORT_REQUESTED", category: "ADMIN", targetModel: "PharmacyReportExport", targetId: row._id, details: { kind: input.kind } }, session);
    return String(row._id);
  }));
  return { id: result.resultId, locationId: scope.locationId, requestKey: key, replayed: result.replayed };
}
async function scopedExport(req: FastifyRequest) {
  const query = object(req.query, ["locationId", "expectedDigest", "organizationId", "organization_id"]), scope = await purchaseScope(req, query.locationId), key = text((req.params as { key: string }).key, "export request reference", 8, 100);
  const receipt = await OperationReceipt.findOne({ scope: `pharmacy-export:${scope.organizationId}:${scope.locationId}:${scope.actorId}`, key }).lean();
  const job = receipt?.resultId ? await PharmacyReportExport.findOne({ _id: receipt.resultId, organizationId: scope.organizationId, locationId: scope.locationId, actorId: scope.actorId }) : null;
  if (!job) throw new CommandError(404, "Report export was not found for this request");
  await allowKind(req, scope.locationId, job.kind);
  return { job, scope, query, key };
}
export async function readPharmacyReportExport(req: FastifyRequest) {
  const { job, scope, key } = await scopedExport(req), expired = job.expiresAt <= new Date();
  return { id: String(job._id), locationId: scope.locationId, requestKey: key, kind: job.kind, state: expired ? "expired" : job.state, expiresAt: job.expiresAt.toISOString(), summary: !expired && job.state === "ready" ? job.summary : null, digest: !expired ? job.digest : undefined, failureReason: job.failureReason };
}
export async function downloadPharmacyReportExport(req: FastifyRequest) {
  const { job, scope, query } = await scopedExport(req);
  if (job.state !== "ready" || job.expiresAt <= new Date()) throw new CommandError(409, "Report export is not ready or has expired");
  if (!job.digest || query.expectedDigest !== job.digest) throw new CommandError(428, "Review this prepared report summary before downloading");
  const parts = await PharmacyReportExportChunk.find({ jobId: job._id, organizationId: scope.organizationId }).sort({ part: 1 }).limit(65).select("+ciphertext").lean();
  if (!job.partCount || parts.length !== job.partCount || parts.some((part, index) => part.part !== index)) throw new CommandError(409, "Prepared report parts are incomplete");
  const bytes = Buffer.concat(parts.map(part => Buffer.from(decryptField(part.ciphertext), "base64")));
  if (bytes.length > maximumBytes || bytes.length !== job.contentBytes || crypto.createHash("sha256").update(bytes).digest("hex") !== job.contentSha256) throw new CommandError(409, "Prepared export integrity requires review");
  await AuditLog.create({ organizationId: scope.organizationId, userId: scope.actorId, action: "PHARMACY_BACKGROUND_REPORT_DOWNLOADED", category: "ADMIN", targetModel: "PharmacyReportExport", targetId: job._id, details: { kind: job.kind, digest: job.digest, bytes: bytes.length } });
  return { bytes, digest: job.digest, kind: job.kind };
}
export async function processPharmacyReportExport() {
  const expired = await PharmacyReportExport.find({ expiresAt: { $lte: new Date() }, state: { $ne: "expired" } }).select("_id").limit(5).lean();
  for (const row of expired) await withTransaction(async session => {
    if (!session) throw new CommandError(503, "Report copy cleanup requires transaction support");
    const copy = await PharmacyReportExport.findById(row._id).session(session);
    if (!copy || copy.expiresAt > new Date()) return;
    await PharmacyReportExportChunk.deleteMany({ jobId: row._id }).session(session);
    copy.state = "expired"; copy.summary = undefined; copy.digest = undefined; copy.contentSha256 = undefined; await copy.save({ session });
  });
  const leaseOwner = crypto.randomUUID(), job = await PharmacyReportExport.findOneAndUpdate({ expiresAt: { $gt: new Date() }, $or: [{ state: "queued" }, { state: "processing", leaseUntil: { $lte: new Date() } }] }, { $set: { state: "processing", leaseOwner, leaseUntil: new Date(Date.now() + 120000) } }, { sort: { _id: 1 }, returnDocument: "after" });
  if (!job) return 0;
  try {
    const [user, member, organization] = await Promise.all([User.findOne({ _id: job.actorId, isActive: { $ne: false } }).lean(), OrgMember.findOne({ userId: job.actorId, organizationId: job.organizationId }).lean(), Organization.findOne({ _id: job.organizationId, isActive: { $ne: false }, status: { $ne: "inactive" } }).select("_id").lean()]);
    if (!user || !member || !organization) throw new CommandError(403, "Export requester no longer has active organization access");
    const req = { user: { id: user._id.toString(), role: member.role, email: user.email || "", organization_id: String(job.organizationId), authVersion: user.authVersion }, query: job.filters } as FastifyRequest;
    const page = await readPharmacyReport(req, job.kind, false, false, true, true), bytes = Buffer.from(pharmacyReportCsv(page), "utf8");
    if (bytes.length > maximumBytes) throw new CommandError(409, "Report export exceeds 16 MB; narrow the date range");
    // Recheck source access after the snapshot and before retaining private results.
    await allowKind(req, String(job.locationId), job.kind);
    await withTransaction(async session => {
      if (!session) throw new CommandError(503, "Report exports require transaction support");
      const claimed = await PharmacyReportExport.findOne({ _id: job._id, state: "processing", leaseOwner, expiresAt: { $gt: new Date() } }).session(session);
      if (!claimed) throw new CommandError(409, "Export lease expired");
      await PharmacyReportExportChunk.deleteMany({ jobId: job._id }).session(session);
      const parts = []; for (let offset = 0; offset < bytes.length; offset += chunkBytes) parts.push({ jobId: job._id, organizationId: job.organizationId, part: parts.length, ciphertext: encryptField(bytes.subarray(offset, offset + chunkBytes).toString("base64")) });
      if (parts.length) await PharmacyReportExportChunk.insertMany(parts, { session });
      claimed.state = "ready"; claimed.digest = page.digest; claimed.contentSha256 = crypto.createHash("sha256").update(bytes).digest("hex"); claimed.contentBytes = bytes.length; claimed.partCount = parts.length;
      claimed.summary = { label: page.label, timezone: page.timezone, asOf: page.asOf, startDate: page.startDate, endDate: page.endDate, rows: page.rows.length, scanned: page.scanned, totals: page.totals, amountColumns: page.columns.filter(column => column.format === "paise" && Object.hasOwn(page.totals, column.key)), basis: page.basis, totalScope: page.totalScope };
      claimed.leaseUntil = undefined; claimed.leaseOwner = undefined; await claimed.save({ session });
    });
  } catch (error) { await PharmacyReportExport.updateOne({ _id: job._id, state: "processing", leaseOwner }, { $set: { state: "failed", failureReason: error instanceof CommandError ? error.message : "Export could not be prepared; review access or narrow the period and request a separate export" }, $unset: { leaseUntil: 1, leaseOwner: 1 } }); }
  return 1;
}
