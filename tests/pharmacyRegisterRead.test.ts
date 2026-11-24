import mongoose from "mongoose";
import { beforeAll, expect, it, vi } from "vitest";
import { app } from "../index.ts";
import { pharmacyPurchaseFixture as fixture } from "./helpers/pharmacyPurchaseFixture.ts";
import { ScheduleH1Register } from "../models/ScheduleH1Register.ts";
import { AuditLog } from "../models/AuditLog.ts";
beforeAll(async () => { await app.ready(); await Promise.all(Object.values(mongoose.models).map(model => model.init())); });
type Fixture = Awaited<ReturnType<typeof fixture>>;
const url = (f: Fixture, suffix = "") => `/api/pharmacy/schedule-h1-register${suffix}?locationId=${f.locationId}`;
async function rows(f: Fixture, count = 2) {
  // Deliberately incomplete captured records exercise the read-side review state.
  await ScheduleH1Register.collection.insertMany(Array.from({ length: count }, (_, index) => ({ organizationId: new mongoose.Types.ObjectId(f.organizationId), locationId: new mongoose.Types.ObjectId(f.locationId), medicineId: f.medicine._id,
    medicineName: index % 2 ? "Other medicine" : "Matching medicine", patientName: "Synthetic recipient", scheduleType: "schedule_h1", batchNumber: "READ-TEST", quantityDispensed: 1,
    dispensedAt: new Date(index % 2 ? "2026-10-21T18:30:00.000Z" : "2026-10-20T18:30:00.000Z") })));
}
it("uses inclusive branch-local dates and identical search filters for read and full audited export", async () => {
  const f = await fixture(["PHARMACY_PURCHASE", "PHARMACY_EXPORT_REGISTER"]); await rows(f);
  const query = "&startDate=2026-10-21&endDate=2026-10-21&search=Matching";
  const page = await app.inject({ method: "GET", url: url(f) + query, headers: f.headers }); expect(page.statusCode, page.body).toBe(200); expect(page.json().data).toHaveLength(1); expect(page.json().data[0].requiresReview).toBe(true);
  const response = await app.inject({ method: "GET", url: url(f, "/export") + query, headers: f.headers }); expect(response.statusCode, response.body).toBe(200); expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.json().data).toMatchObject({ locationId: f.locationId, totalRecords: 1, filters: { startDate: "2026-10-21", endDate: "2026-10-21", search: "Matching" } }); expect(response.json().data.records[0]._id).toBe(page.json().data[0]._id);
  const audit = await AuditLog.findOne({ organizationId: f.organizationId, action: "PHARMACY_REGISTER_EXPORTED" }).lean(); expect(audit).toBeTruthy(); expect(JSON.stringify(audit)).not.toMatch(/Synthetic recipient|Matching medicine/);
});
it("rejects malformed dates, reversed ranges, pagination and unexpected fields on both routes", async () => {
  const f = await fixture(["PHARMACY_PURCHASE", "PHARMACY_EXPORT_REGISTER"]);
  for (const suffix of ["", "/export"]) for (const query of ["&startDate=2026-02-30&endDate=2026-03-01", "&startDate=2026-10-21", "&startDate=2026-10-22&endDate=2026-10-21", "&limit=NaN", "&page=0", "&limit=101", "&page=99999", "&untrusted=1"]) expect((await app.inject({ method: "GET", url: url(f, suffix) + query, headers: f.headers })).statusCode).toBe(400);
});
it("does not disclose another tenant's register or allow a cashier to read or export", async () => {
  const f = await fixture(["PHARMACY_PURCHASE", "PHARMACY_EXPORT_REGISTER"]), other = await fixture(); await rows(f);
  for (const suffix of ["", "/export"]) { expect((await app.inject({ method: "GET", url: url(f, suffix), headers: other.headers })).statusCode).toBe(403); expect((await app.inject({ method: "GET", url: url(other, suffix), headers: f.headers })).statusCode).toBe(404); }
});
it("fails export if its audit cannot be committed", async () => {
  const f = await fixture(["PHARMACY_PURCHASE", "PHARMACY_EXPORT_REGISTER"]); await rows(f); const spy = vi.spyOn(AuditLog, "create").mockRejectedValueOnce(Error("Synthetic audit failure"));
  try { const response = await app.inject({ method: "GET", url: url(f, "/export"), headers: f.headers }); expect(response.statusCode).toBe(503); expect(response.json().data).toBeUndefined(); } finally { spy.mockRestore(); }
});
it("refuses oversized exports while retaining bounded register pages", async () => {
  const f = await fixture(["PHARMACY_PURCHASE", "PHARMACY_EXPORT_REGISTER"]); await rows(f, 10001);
  const response = await app.inject({ method: "GET", url: url(f, "/export"), headers: f.headers }); expect(response.statusCode, response.body).toBe(409); expect(response.json().data).toBeUndefined();
  const page = await app.inject({ method: "GET", url: url(f) + "&limit=25&page=1", headers: f.headers }); expect(page.statusCode, page.body).toBe(200); expect(page.json().data).toHaveLength(25); expect(page.json().pagination.total).toBe(10001);
});
