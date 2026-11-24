import crypto from "node:crypto";
import mongoose from "mongoose";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { app } from "../index.ts";
import { pharmacyRetailFixture } from "./helpers/pharmacyRetailFixture.ts";
import { PharmacyExternalPrescription } from "../models/PharmacyExternalPrescription.ts";
import { PharmacyPrescriptionAttachment } from "../models/PharmacyPrescriptionAttachment.ts";
import { PharmacyFileCustody } from "../models/PharmacyFileCustody.ts";
import { Medicine } from "../models/Medicine.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { Prescription } from "../models/Prescription.ts";
import { Encounter } from "../models/Encounter.ts";
import { ClinicalNote } from "../models/ClinicalNote.ts";
import { Role } from "../models/Role.ts";
import { encryptField, decryptField } from "../utilities/cryptoEnvelope.ts";
import * as storage from "../utilities/r2.ts";
beforeAll(async () => { await app.ready(); await Promise.all(Object.values(mongoose.models).map(model => model.init())); });
beforeEach(() => { vi.spyOn(storage.s3Client, "send").mockResolvedValue({} as never); vi.spyOn(storage, "generatePresignedDownloadUrl").mockResolvedValue("https://synthetic.r2.cloudflarestorage.com/private?signature=synthetic"); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
async function fixture(permissions = ["PHARMACY_DISPENSE_RESTRICTED"]) {
  const f = await pharmacyRetailFixture(permissions);
  // Synthetic source existence is sufficient for attachments; files grant no dispensing authority.
  const rx = await PharmacyExternalPrescription.create({ organizationId: f.organizationId, locationId: f.locationId, sourceKey: crypto.randomUUID(), evidenceCiphertext: encryptField("Synthetic source evidence"), reviewedBy: f.user.id, reviewedAt: new Date(), validUntil: new Date("2099-12-31"), revision: 0, status: "approved", supplies: [] });
  return { ...f, rx };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const payload = (f: Fixture) => ({ locationId: f.locationId, name: "original-prescription.pdf", contentType: "application/pdf", base64Data: Buffer.from("%PDF-1.4\nSynthetic flattened prescription\n%%EOF").toString("base64"), confirmed: true });
let requestAddress = 1;
const post = (f: Fixture, key = "original-file-reference", extra = {}) => app.inject({ method: "POST", remoteAddress: `127.0.1.${requestAddress++}`, url: `/api/pharmacy/external-prescriptions/${f.rx.id}/files`, headers: { ...f.headers, "idempotency-key": key }, payload: { ...payload(f), ...extra } });
const get = (f: Fixture, suffix = "files", extra = "") => app.inject({ method: "GET", url: `/api/pharmacy/external-prescriptions/${f.rx.id}/${suffix}?locationId=${f.locationId}${extra}`, headers: f.headers });
it("reserves a private encrypted file identity, retries once, audits access and never changes stock or prescription allowance", async () => {
  const f = await fixture(), created = await post(f); expect(created.statusCode, created.body).toBe(201); const doc = created.json().data;
  expect(doc).toMatchObject({ name: "original-prescription.pdf", state: "attached", contentType: "application/pdf" }); expect(doc.objectKeyCiphertext).toBeUndefined();
  expect((await post(f)).json().data.id).toBe(doc.id); expect(storage.s3Client.send).toHaveBeenCalledOnce();
  const raw = (await PharmacyPrescriptionAttachment.findById(doc.id).select("+nameCiphertext +objectKeyCiphertext").lean())!;
  expect(raw.nameCiphertext).toMatch(/^enc:v1:/); expect(raw.objectKeyCiphertext).toMatch(/^enc:v1:/); expect(decryptField(raw.objectKeyCiphertext)).toContain(`/pharmacy-prescriptions/outside/${f.rx.id}/`);
  const listing = await get(f); expect(listing.statusCode).toBe(200); expect(listing.headers["cache-control"]).toBe("no-store"); expect(listing.json().data.items).toHaveLength(1); expect(listing.body).not.toMatch(/objectKey|Ciphertext|requestHash|requestKey|actorId/);
  const download = await get(f, "file-download", `&documentId=${doc.id}`); expect(download.statusCode, download.body).toBe(200); expect(download.json().data.expiresInSeconds).toBe(60); expect(storage.generatePresignedDownloadUrl).toHaveBeenCalledWith(decryptField(raw.objectKeyCiphertext), 60);
  expect(await AuditLog.countDocuments({ organizationId: f.organizationId, action: "PHARMACY_RX_FILE_DOWNLOAD" })).toBe(1); expect((await Medicine.findById(f.medicine.id))!.stockQuantity).toBe(10); expect((await PharmacyExternalPrescription.findById(f.rx.id))!.revision).toBe(0); expect((await PharmacyExternalPrescription.findById(f.rx.id))!.supplies).toHaveLength(0);
});
it("retains an uncertain storage result and retries the exact same object with the original file", async () => {
  const f = await fixture(); vi.mocked(storage.s3Client.send).mockRejectedValueOnce(Error("Synthetic lost storage acknowledgement"));
  const first = await post(f); expect(first.statusCode).toBe(503); const pending = (await PharmacyPrescriptionAttachment.findOne({ prescriptionId: f.rx.id }).select("+objectKeyCiphertext"))!; expect(pending.state).toBe("pending");
  expect((await get(f, "file-download", `&documentId=${pending.id}`)).statusCode).toBe(404);
  const second = await post(f); expect(second.statusCode, second.body).toBe(201); expect(second.json().data.id).toBe(pending.id);
  const calls = vi.mocked(storage.s3Client.send).mock.calls; expect((calls[0][0] as { input: { Key: string } }).input.Key).toBe((calls[1][0] as { input: { Key: string } }).input.Key); expect(await PharmacyPrescriptionAttachment.countDocuments({ prescriptionId: f.rx.id })).toBe(1);
  expect((await post(f, "original-file-reference", { name: "different.pdf" })).statusCode).toBe(409);
});
it("rejects active content, mismatched signatures, oversized files and unsupported or unconfirmed uploads", async () => {
  const f = await fixture();
  for (const fields of [{ confirmed: false }, { contentType: "text/html" }, { name: "../unsafe.pdf" }, { base64Data: "invalid base64" }, { base64Data: Buffer.from("not a PDF").toString("base64") }, { base64Data: Buffer.from("%PDF-1.4\n/OpenAction /JavaScript\n%%EOF").toString("base64") }, { base64Data: "A".repeat(Math.ceil(4 * 1024 * 1024 / 3) * 4 + 4) }]) expect((await post(f, crypto.randomUUID(), fields)).statusCode).toBe(400);
  expect(storage.s3Client.send).not.toHaveBeenCalled(); expect(await PharmacyPrescriptionAttachment.countDocuments({ prescriptionId: f.rx.id })).toBe(0);
});
it("keeps files private across roles, branches and tenants", async () => {
  const f = await fixture(), other = await fixture(), cashier = await fixture(["PHARMACY_SELL"]); const attached = (await post(f)).json().data;
  for (const suffix of ["files", `file-download?locationId=${f.locationId}&documentId=${attached.id}`]) {
    const url = `/api/pharmacy/external-prescriptions/${f.rx.id}/${suffix.includes("?") ? suffix : suffix + "?locationId=" + f.locationId}`;
    expect((await app.inject({ method: "GET", url, headers: other.headers })).statusCode).toBe(404); expect((await app.inject({ method: "GET", url, headers: cashier.headers })).statusCode).toBe(403);
  }
  const response = await app.inject({ method: "POST", url: `/api/pharmacy/external-prescriptions/${f.rx.id}/files`, headers: { ...other.headers, "idempotency-key": "foreign-original-file" }, payload: { ...payload(f), locationId: other.locationId } }); expect(response.statusCode).toBe(404);
});
it("survives a failed attachment audit without exposing an unaudited file", async () => {
  const f = await fixture(); const original = AuditLog.create;
  vi.spyOn(AuditLog, "create").mockImplementation(async (...args: unknown[]) => { const value = Array.isArray(args[0]) ? args[0][0] : args[0]; if (value.action === "PHARMACY_RX_FILE_ATTACHED") throw Error("Synthetic audit failure"); return Reflect.apply(original, AuditLog, args); });
  const response = await post(f); expect(response.statusCode).toBe(503); expect((await PharmacyPrescriptionAttachment.findOne({ prescriptionId: f.rx.id }))!.state).toBe("pending");
  expect((await get(f)).json().data.items[0].state).toBe("pending");
});
it("fails closed without storage configuration and bounds unresolved uploads", async () => {
  const f = await fixture(); vi.stubEnv("R2_BUCKET_NAME", ""); expect((await get(f)).json().data.uploadsAvailable).toBe(false); expect((await post(f)).statusCode).toBe(503); expect(storage.s3Client.send).not.toHaveBeenCalled();
  vi.stubEnv("R2_BUCKET_NAME", "test-only-fake-bucket"); vi.mocked(storage.s3Client.send).mockRejectedValue(Error("Synthetic provider outage"));
  for (let index = 0; index < 10; index++) expect((await post(f, `pending-reference-${index}`)).statusCode).toBe(503);
  expect((await post(f, "eleventh-original-file")).statusCode).toBe(409); expect(await PharmacyPrescriptionAttachment.countDocuments({ prescriptionId: f.rx.id })).toBe(10);
});
it("keeps concurrent copies of the same original request on one attachment and one completion audit", async () => {
  const f = await fixture(); const results = await Promise.all([post(f), post(f), post(f)]);
  for (const result of results) expect(result.statusCode, result.body).toBe(201);
  expect(new Set(results.map(result => result.json().data.id)).size).toBe(1); expect(await PharmacyPrescriptionAttachment.countDocuments({ prescriptionId: f.rx.id })).toBe(1);
  expect(await AuditLog.countDocuments({ organizationId: f.organizationId, action: "PHARMACY_RX_FILE_ATTACHED" })).toBe(1);
});
it("retains the upload rate limit for repeated requests from the same address", async () => {
  const f = await fixture();
  const send = () => app.inject({ method: "POST", remoteAddress: "127.9.9.9", url: `/api/pharmacy/external-prescriptions/${f.rx.id}/files`, headers: { ...f.headers, "idempotency-key": "rate-limited-original-file" }, payload: { ...payload(f), confirmed: false } });
  for (let index = 0; index < 5; index++) expect((await send()).statusCode).toBe(400);
  expect((await send()).statusCode).toBe(429); expect(storage.s3Client.send).not.toHaveBeenCalled();
});
it("protects retained file evidence against document, query, replacement and bulk rewriting", async () => {
  const f = await fixture(), response = await post(f); expect(response.statusCode, response.body).toBe(201); const row = (await PharmacyPrescriptionAttachment.findById(response.json().data.id))!;
  row.state = "pending"; row.attachedAt = undefined; await expect(row.save()).rejects.toThrow(/immutable/);
  await expect(PharmacyPrescriptionAttachment.updateOne({ _id: row._id }, { $set: { state: "pending" } })).rejects.toThrow(/audited attachment/);
  await expect(PharmacyPrescriptionAttachment.replaceOne({ _id: row._id }, {})).rejects.toThrow(/audited attachment/);
  await expect(row.deleteOne()).rejects.toThrow(/cannot be deleted/);
  await expect(PharmacyPrescriptionAttachment.bulkWrite([{ deleteOne: { filter: { _id: row._id } } }])).rejects.toThrow(/bulk rewritten/);
});
async function clinicFixture() {
  const f = await fixture(["PHARMACY_DISPENSE_RESTRICTED", "PHARMACY_VIEW_RX_QUEUE"]), patientId = new mongoose.Types.ObjectId();
  const encounter = await Encounter.create({ organizationId: f.organizationId, locationId: f.locationId, patientId, doctorId: f.user.id, status: "completed" });
  // Synthetic signed-source evidence; this test does not provide professional approval.
  const prescription = await Prescription.create({ _id: f.rx.id, organizationId: f.organizationId, locationId: f.locationId, patientId, encounterId: encounter.id, doctorId: f.user.id, medicineId: f.medicine.id, medicineName: "Synthetic signed medicine", dosage: "1 tablet", frequency: "Daily", duration: "2 days", isSealed: true, sealedAt: new Date(), prescriptionHash: "a".repeat(64), digitalSignature: "synthetic-test-signature" });
  await ClinicalNote.create({ organizationId: f.organizationId, locationId: f.locationId, patientId, encounterId: encounter.id, doctorId: f.user.id, subjective: { chiefComplaint: "Synthetic file access evidence" }, status: "signed", plan: { prescriptionIds: [prescription.id] }, signature: { signerId: f.user.id, signerName: "Synthetic signer", signedAt: new Date() } });
  return { ...f, prescription, encounter };
}
const clinicPost = (f: Fixture, reference = "clinic-original-file") => app.inject({ method: "POST", url: `/api/pharmacy/clinic-prescriptions/${f.rx.id}/files`, headers: { ...f.headers, "idempotency-key": reference }, payload: payload(f) });
const clinicGet = (f: Fixture, suffix = "files") => app.inject({ method: "GET", url: `/api/pharmacy/clinic-prescriptions/${f.rx.id}/${suffix}?locationId=${f.locationId}`, headers: f.headers });
it("retains finalized clinic files separately from outside sources with the same ID and leaves clinical quantities unchanged", async () => {
  const f = await clinicFixture(), original = await Prescription.findById(f.prescription.id).lean(), stock = (await Medicine.findById(f.medicine.id))!.stockQuantity;
  const outside = await post(f), clinic = await clinicPost(f); expect(outside.statusCode, outside.body).toBe(201); expect(clinic.statusCode, clinic.body).toBe(201); expect(clinic.json().data.id).not.toBe(outside.json().data.id);
  expect((await clinicPost(f)).json().data.id).toBe(clinic.json().data.id); expect(storage.s3Client.send).toHaveBeenCalledTimes(2);
  expect((await clinicGet(f)).json().data).toMatchObject({ sourceKind: "clinic", items: [{ id: clinic.json().data.id }] }); expect((await get(f)).json().data).toMatchObject({ sourceKind: "outside", items: [{ id: outside.json().data.id }] });
  const wrongFile = await app.inject({ method: "GET", url: `/api/pharmacy/clinic-prescriptions/${f.rx.id}/file-download?locationId=${f.locationId}&documentId=${outside.json().data.id}`, headers: f.headers }); expect(wrongFile.statusCode).toBe(404);
  const retained = await Prescription.findById(f.prescription.id).lean(); expect(retained).toMatchObject({ prescriptionHash: original!.prescriptionHash, digitalSignature: original!.digitalSignature, fulfillmentRevision: original!.fulfillmentRevision, suppliedQuantity: original!.suppliedQuantity, status: original!.status }); expect((await Medicine.findById(f.medicine.id))!.stockQuantity).toBe(stock);
});
it("requires clinic queue authority, rejects unsigned or non-finalized sources, and preserves read-only access", async () => {
  const f = await clinicFixture();
  await Role.updateOne({ organizationId: f.organizationId, name: f.role }, { $set: { permissions: ["PHARMACY_DISPENSE_RESTRICTED"] } }); expect((await clinicGet(f)).statusCode).toBe(403); expect((await clinicPost(f)).statusCode).toBe(403);
  await Role.updateOne({ organizationId: f.organizationId, name: f.role }, { $set: { permissions: ["PHARMACY_VIEW_RX_QUEUE"] } }); expect((await clinicGet(f)).statusCode).toBe(200); expect((await clinicPost(f)).statusCode).toBe(403);
  const unsigned = await Prescription.create({ organizationId: f.organizationId, locationId: f.locationId, patientId: f.prescription.patientId, encounterId: f.encounter.id, doctorId: f.user.id, medicineName: "Synthetic unsigned draft", dosage: "1 tablet", frequency: "Daily", duration: "2 days" });
  expect((await app.inject({ method: "GET", url: `/api/pharmacy/clinic-prescriptions/${unsigned.id}/files?locationId=${f.locationId}`, headers: f.headers })).statusCode).toBe(404);
  await Encounter.updateOne({ _id: f.encounter.id }, { $set: { status: "in_progress" } }); expect((await clinicGet(f)).statusCode).toBe(404);
  const foreign = await clinicFixture(); expect((await app.inject({ method: "GET", url: `/api/pharmacy/clinic-prescriptions/${foreign.rx.id}/files?locationId=${f.locationId}`, headers: f.headers })).statusCode).toBe(404);
});
const recordPermissions = ["PHARMACY_DISPENSE_RESTRICTED", "PHARMACY_READ_PRESCRIPTION_FILES", "PHARMACY_MANAGE_RECORDS"];
const recordRead = (f: Fixture, fileId: string) => app.inject({ method: "GET", url: `/api/pharmacy/prescription-files/${fileId}/custody?locationId=${f.locationId}`, headers: f.headers });
const history = (f: Fixture) => app.inject({ method: "GET", url: `/api/pharmacy/prescription-files?locationId=${f.locationId}`, headers: f.headers });
const recordPost = (f: Fixture, fileId: string, path: string, body: object, reference = crypto.randomUUID()) => app.inject({ method: "POST", remoteAddress: `127.1.1.${requestAddress++}`, url: `/api/pharmacy/prescription-files/${fileId}/${path}`, headers: { ...f.headers, "idempotency-key": reference }, payload: body });
const policy = (f: Fixture, fileId: string, expectedRevision: number, changes: object = {}) => app.inject({ method: "PUT", url: `/api/pharmacy/prescription-files/${fileId}/custody`, headers: f.headers, payload: { locationId: f.locationId, expectedRevision, retainUntil: new Date(Date.now() - 86400000).toISOString(), legalHold: false, holdReason: "", policyReference: "Synthetic approved retention policy - not legal advice", reviewReference: "Synthetic records review", confirmed: true, ...changes } });
async function removable() { const f = await fixture(recordPermissions), uploaded = await post(f); expect(uploaded.statusCode, uploaded.body).toBe(201); const file = uploaded.json().data, reviewed = await policy(f, file.id, file.custody.revision); expect(reviewed.statusCode, reviewed.body).toBe(200); return { f, file, revision: reviewed.json().data.revision }; }
const removeIntent = (f: Fixture, revision: number) => ({ locationId: f.locationId, expectedRevision: revision, confirmedIrreversibleRemoval: true, reviewReference: "Synthetic actual removal approval" });
it("reads archived clinic originals only with explicit file-history authority and audits access", async () => {
  const f = await clinicFixture(), uploaded = await clinicPost(f); expect(uploaded.statusCode, uploaded.body).toBe(201); const fileId = uploaded.json().data.id;
  expect((await history(f)).statusCode).toBe(403);
  await Prescription.updateOne({ _id: f.prescription.id }, { $set: { status: "superseded", supersededByPrescriptionId: new mongoose.Types.ObjectId(), deletedAt: new Date() } });
  expect((await clinicGet(f)).statusCode).toBe(404);
  await Role.updateOne({ organizationId: f.organizationId, name: f.role }, { $set: { permissions: ["PHARMACY_READ_PRESCRIPTION_FILES"] } });
  const page = await history(f); expect(page.statusCode, page.body).toBe(200); expect(page.json().data.items).toMatchObject([{ id: fileId, sourceKind: "clinic", prescriptionId: f.prescription.id, custody: { state: "retained" } }]); expect(page.headers["cache-control"]).toBe("no-store"); expect(page.body).not.toMatch(/Ciphertext|objectKey|requestKey|uploadLeases|purgeKey/);
  const download = await app.inject({ method: "GET", url: `/api/pharmacy/prescription-files/${fileId}/download?locationId=${f.locationId}`, headers: f.headers }); expect(download.statusCode, download.body).toBe(200); expect(await AuditLog.countDocuments({ organizationId: f.organizationId, action: "PHARMACY_RX_FILE_HISTORY_DOWNLOAD" })).toBe(1);
  expect((await recordRead(f, fileId)).statusCode).toBe(403);
  const foreign = await fixture(recordPermissions); expect((await recordRead(foreign, fileId)).statusCode).toBe(404);
});
it("retains indefinitely by default and blocks early removal, legal holds and stale policy changes", async () => {
  const f = await fixture(recordPermissions), uploaded = await post(f), file = uploaded.json().data;
  expect(file.custody).toMatchObject({ state: "retained", retainUntil: null, legalHold: false, pendingUploads: 0 });
  expect((await recordRead(f, file.id)).statusCode).toBe(200);
  expect(await AuditLog.countDocuments({ organizationId: f.organizationId, targetId: file.id, action: "PHARMACY_RX_FILE_CUSTODY_READ" })).toBe(1);
  expect((await recordPost(f, file.id, "remove-bytes", removeIntent(f, file.custody.revision))).statusCode).toBe(409);
  const future = await policy(f, file.id, file.custody.revision, { retainUntil: new Date(Date.now() + 86400000).toISOString() }); expect(future.statusCode, future.body).toBe(200);
  expect((await recordPost(f, file.id, "remove-bytes", removeIntent(f, future.json().data.revision))).statusCode).toBe(409);
  expect((await policy(f, file.id, file.custody.revision)).statusCode).toBe(409);
  const held = await policy(f, file.id, future.json().data.revision, { legalHold: true, holdReason: "Synthetic actual litigation hold" }); expect(held.statusCode, held.body).toBe(200);
  expect((await recordPost(f, file.id, "remove-bytes", removeIntent(f, held.json().data.revision))).statusCode).toBe(409); expect(storage.s3Client.send).toHaveBeenCalledOnce();
});
it("removes only reviewed file bytes once while retaining immutable source metadata and stock", async () => {
  const { f, file, revision } = await removable(), reference = crypto.randomUUID(), input = removeIntent(f, revision), stock = (await Medicine.findById(f.medicine.id))!.stockQuantity;
  const response = await recordPost(f, file.id, "remove-bytes", input, reference); expect(response.statusCode, response.body).toBe(200); expect(response.json().data).toMatchObject({ fileId: file.id, requestKey: reference, state: "purged" }); expect(storage.s3Client.send).toHaveBeenCalledTimes(2);
  expect((await recordPost(f, file.id, "remove-bytes", input, reference)).statusCode).toBe(200); expect(storage.s3Client.send).toHaveBeenCalledTimes(2); expect((await recordPost(f, file.id, "remove-bytes", input)).statusCode).toBe(409);
  expect((await PharmacyPrescriptionAttachment.findById(file.id))!.state).toBe("attached"); expect((await Medicine.findById(f.medicine.id))!.stockQuantity).toBe(stock);
  expect((await get(f, "file-download", `&documentId=${file.id}`)).statusCode).toBe(409); expect((await post(f)).statusCode).toBe(409);
  expect((await history(f)).json().data.items[0].custody.state).toBe("purged"); expect(await AuditLog.countDocuments({ organizationId: f.organizationId, action: "PHARMACY_RX_FILE_BYTES_REMOVED" })).toBe(1);
  const tombstone = (await PharmacyFileCustody.findOne({ fileId: file.id }))!; tombstone.state = "retained"; tombstone.purgedAt = undefined; await expect(tombstone.save()).rejects.toThrow(/immutable/);
  await expect(PharmacyFileCustody.deleteOne({ fileId: file.id })).rejects.toThrow(/audited/);
});
it("blocks access after an uncertain removal and recovers the original server-retained request", async () => {
  const { f, file, revision } = await removable(), reference = crypto.randomUUID(), input = removeIntent(f, revision); vi.mocked(storage.s3Client.send).mockRejectedValueOnce(Error("Synthetic delete acknowledgement lost"));
  expect((await recordPost(f, file.id, "remove-bytes", input, reference)).statusCode).toBe(503);
  const current = (await recordRead(f, file.id)).json().data; expect(current).toMatchObject({ state: "purging", removal: { key: reference, input } }); expect((await get(f, "file-download", `&documentId=${file.id}`)).statusCode).toBe(409);
  expect((await policy(f, file.id, current.revision, { legalHold: true, holdReason: "Cannot undo removal already reserved" })).statusCode).toBe(409);
  const retried = await recordPost(f, file.id, "remove-bytes", current.removal.input, current.removal.key); expect(retried.statusCode, retried.body).toBe(200); expect(retried.json().data.state).toBe("purged");
});
it("rolls back before storage on required reservation-audit failure and retains recovery after completion-audit failure", async () => {
  const { f, file, revision } = await removable(), reference = crypto.randomUUID(), input = removeIntent(f, revision), create = AuditLog.create;
  const failure = (action: string) => vi.spyOn(AuditLog, "create").mockImplementation(async (...args: unknown[]) => { const row = Array.isArray(args[0]) ? args[0][0] : args[0]; if (row.action === action) throw Error("Synthetic required records audit unavailable"); return Reflect.apply(create, AuditLog, args); });
  let spy = failure("PHARMACY_RX_FILE_REMOVAL_RESERVED"); expect((await recordPost(f, file.id, "remove-bytes", input, reference)).statusCode).toBe(503); spy.mockRestore(); expect((await recordRead(f, file.id)).json().data.state).toBe("retained"); expect(storage.s3Client.send).toHaveBeenCalledOnce();
  spy = failure("PHARMACY_RX_FILE_BYTES_REMOVED"); expect((await recordPost(f, file.id, "remove-bytes", input, reference)).statusCode).toBe(503); spy.mockRestore(); expect((await recordRead(f, file.id)).json().data.state).toBe("purging");
  expect((await recordPost(f, file.id, "remove-bytes", input, reference)).json().data.state).toBe("purged");
});
it("does not erase unresolved upload evidence automatically or reconcile an upload that may still be running", async () => {
  const f = await fixture(recordPermissions); vi.mocked(storage.s3Client.send).mockRejectedValueOnce(Error("Synthetic original upload outcome unknown")); expect((await post(f)).statusCode).toBe(503); const retried = await post(f); expect(retried.statusCode, retried.body).toBe(201); const file = retried.json().data; expect(file.custody.pendingUploads).toBe(1);
  const reviewed = (await policy(f, file.id, file.custody.revision)).json().data; expect((await recordPost(f, file.id, "remove-bytes", removeIntent(f, reviewed.revision))).statusCode).toBe(409);
  const reconcile = { locationId: f.locationId, expectedRevision: reviewed.revision, confirmedProviderRequestsSettled: true, reviewReference: "Synthetic provider logs confirm all original requests ended" };
  expect((await recordPost(f, file.id, "reconcile-uploads", reconcile)).statusCode).toBe(409);
  const row = (await PharmacyFileCustody.findOne({ fileId: file.id }))!; row.uploadLeases[0].startedAt = new Date(Date.now() - 120000); await row.save();
  expect((await recordPost(f, file.id, "reconcile-uploads", { ...reconcile, confirmedProviderRequestsSettled: false })).statusCode).toBe(400);
  const cleared = await recordPost(f, file.id, "reconcile-uploads", reconcile); expect(cleared.statusCode, cleared.body).toBe(200); expect(cleared.json().data.pendingUploads).toBe(0);
  expect((await recordPost(f, file.id, "remove-bytes", removeIntent(f, cleared.json().data.revision))).statusCode).toBe(200);
});
it("serializes a competing legal hold and removal and refuses unaudited historical reads", async () => {
  const { f, file, revision } = await removable(); const results = await Promise.all([policy(f, file.id, revision, { legalHold: true, holdReason: "Synthetic concurrent legal hold" }), recordPost(f, file.id, "remove-bytes", removeIntent(f, revision))]); expect(results.map(row => row.statusCode).sort()).toEqual([200, 409]);
  const row = (await recordRead(f, file.id)).json().data; expect(row.legalHold && row.state !== "retained").toBe(false);
  const create = AuditLog.create; vi.spyOn(AuditLog, "create").mockImplementation(async (...args: unknown[]) => { const entry = Array.isArray(args[0]) ? args[0][0] : args[0]; if (entry.action === "PHARMACY_RX_FILE_HISTORY_READ") throw Error("Synthetic required read audit unavailable"); return Reflect.apply(create, AuditLog, args); }); expect((await history(f)).statusCode).toBe(503);
});
