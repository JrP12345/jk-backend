import crypto from "node:crypto";
import mongoose from "mongoose";
import { beforeAll, expect, it } from "vitest";
import { app } from "../index.ts";
import { pharmacyRetailFixture } from "./helpers/pharmacyRetailFixture.ts";
import { processPharmacyReportExport } from "../services/PharmacyReportExportService.ts";
import { PharmacyReportExport, PharmacyReportExportChunk } from "../models/PharmacyReportExport.ts";
import { Medicine } from "../models/Medicine.ts";
import { Role } from "../models/Role.ts";
const grants = ["PHARMACY_VIEW_REPORTS", "PHARMACY_VIEW_STOCK"];
beforeAll(async () => { await app.ready(); await Promise.all(Object.values(mongoose.models).map(model => model.init())); });
async function request(f: Awaited<ReturnType<typeof pharmacyRetailFixture>>, key = crypto.randomUUID()) {
  const result = await app.inject({ method: "POST", url: "/api/pharmacy/report-exports", headers: { ...f.headers, "idempotency-key": key }, payload: { kind: "stock", filters: { locationId: f.locationId, limit: 25, days: 90 } } });
  expect(result.statusCode, result.body).toBe(200); return { ...result.json().data, key };
}
it("prepares more than 2,000 records as one snapshot, encrypts chunks and checks the reviewed digest", async () => {
  const f = await pharmacyRetailFixture(grants);
  await Medicine.insertMany(Array.from({ length: 2000 }, (_, index) => ({ locationId: f.locationId, name: `Report product ${index}`, genericName: "Synthetic report product", stockQuantity: 0, price: 1, unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 } })));
  const queued = await request(f); expect((await request(f, queued.key)).id).toBe(queued.id); expect(await PharmacyReportExport.countDocuments({ actorId: f.user.id })).toBe(1);
  expect(await processPharmacyReportExport()).toBe(1);
  const read = await app.inject({ method: "GET", url: `/api/pharmacy/report-exports/${queued.key}?locationId=${f.locationId}`, headers: f.headers }); expect(read.statusCode, read.body).toBe(200);
  expect(read.json().data).toMatchObject({ state: "ready", summary: { rows: 2001, scanned: 2001, totalScope: "complete" } });
  const chunks = await PharmacyReportExportChunk.find({ jobId: queued.id }).select("+ciphertext").lean(); expect(chunks.length).toBeGreaterThan(1); expect(chunks.every(row => !row.ciphertext.includes("Report product"))).toBe(true);
  const url = `/api/pharmacy/report-exports/${queued.key}/download?locationId=${f.locationId}`;
  expect((await app.inject({ method: "GET", url, headers: f.headers })).statusCode).toBe(428);
  const downloaded = await app.inject({ method: "GET", url: `${url}&expectedDigest=${read.json().data.digest}`, headers: f.headers }); expect(downloaded.statusCode, downloaded.body).toBe(200); expect(downloaded.body).toContain("Report product 1999"); expect(downloaded.headers["x-report-digest"]).toBe(read.json().data.digest);
  await PharmacyReportExportChunk.deleteOne({ jobId: queued.id, part: 0 }); expect((await app.inject({ method: "GET", url: `${url}&expectedDigest=${read.json().data.digest}`, headers: f.headers })).statusCode).toBe(409);
}, 60000);
it("rechecks authority in the worker and denies another tenant's download", async () => {
  const f = await pharmacyRetailFixture(grants), queued = await request(f); await Role.updateOne({ organizationId: f.organizationId, name: f.role }, { $set: { permissions: ["PHARMACY_VIEW_REPORTS"] } });
  await processPharmacyReportExport(); const row = await PharmacyReportExport.findById(queued.id); expect(row!.state).toBe("failed"); expect(await PharmacyReportExportChunk.countDocuments({ jobId: queued.id })).toBe(0);
  const other = await pharmacyRetailFixture(grants); expect((await app.inject({ method: "GET", url: `/api/pharmacy/report-exports/${queued.key}?locationId=${f.locationId}`, headers: other.headers })).statusCode).toBeGreaterThanOrEqual(403);
});
it("expires derived copies without deleting source stock and recovers an expired worker lease", async () => {
  const f = await pharmacyRetailFixture(grants), queued = await request(f);
  await PharmacyReportExport.updateOne({ _id: queued.id }, { $set: { state: "processing", leaseUntil: new Date(Date.now() - 1000), leaseOwner: "dead-worker" } });
  await processPharmacyReportExport(); expect((await PharmacyReportExport.findById(queued.id))!.state).toBe("ready");
  await PharmacyReportExport.updateOne({ _id: queued.id }, { $set: { expiresAt: new Date(Date.now() - 1000) } }); await processPharmacyReportExport();
  expect((await PharmacyReportExport.findById(queued.id))!.state).toBe("expired"); expect(await PharmacyReportExportChunk.countDocuments({ jobId: queued.id })).toBe(0); expect(await Medicine.exists({ _id: f.medicine.id })).toBeTruthy();
});
