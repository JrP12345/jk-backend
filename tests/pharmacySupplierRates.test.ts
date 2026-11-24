import crypto from "node:crypto";
import mongoose from "mongoose";
import { beforeAll, expect, it } from "vitest";
import { app } from "../index.ts";
import { pharmacyPurchaseFixture as fixture } from "./helpers/pharmacyPurchaseFixture.ts";
import { PharmacyPurchase } from "../models/PharmacyPurchase.ts";
import { Medicine } from "../models/Medicine.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { Organization } from "../models/Organization.ts";
const key = () => crypto.randomUUID();
type Fixture = Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => { await app.ready(); await Promise.all(Object.values(mongoose.models).map(model => model.init())); });
const post = (f: Fixture, path: string, payload: object) => app.inject({ method: "POST", url: `/api/pharmacy/${path}`, headers: { ...f.headers, "idempotency-key": key() }, payload });
const url = (f: Fixture, extra = "") => `/api/pharmacy/supplier-rates?locationId=${f.locationId}&medicineId=${f.medicine.id}&startDate=2026-10-01&endDate=2026-10-31${extra}`;
async function commit(f: Fixture, purchaseId = f.purchase.id, costTreatment = "exclude_tax") {
  const result = await post(f, `purchases/${purchaseId}/post`, { locationId: f.locationId, expectedRevision: 0, expectedSupplierRevision: 0, supplierStateCode: "27", taxMode: "sgst", costTreatment, roundOffPaise: 0, reviewReference: "Synthetic reviewed purchase for historical comparison" });
  expect(result.statusCode, result.body).toBe(200); return result;
}
async function second(f: Fixture, base = 100, discount = 20, free = 2, date = "2026-10-21") {
  const supplier = await post(f, "parties", { locationId: f.locationId, name: "Synthetic second supplier", address: "Synthetic supplier address", kinds: ["supplier"], gstRegistration: "unregistered", licence: { number: "SYNTHETIC-LICENCE" } });
  expect(supplier.statusCode, supplier.body).toBe(201);
  const response = await post(f, "purchases", { ...f.body, supplierId: supplier.json().data.id, invoiceDate: date, supplierInvoiceNumber: key(), statedTotalPaise: base - discount,
    lines: [{ ...f.body.lines[0], baseAmountPaise: base, discountPaise: discount, gstRateBps: 0, freeLooseUnits: free }] });
  expect(response.statusCode, response.body).toBe(201); await commit(f, response.json().data.id, "include_tax"); return response.json().data;
}
it("compares exact net cost after discounts and free units, preserves tax policy and source invoices, and makes no financial writes", async () => {
  const f = await fixture(["PHARMACY_PURCHASE", "PHARMACY_RECEIVE_STOCK", "PHARMACY_VIEW_COST"]); await commit(f); const other = await second(f);
  const before = { purchases: await PharmacyPurchase.countDocuments({ organizationId: f.organizationId }), audit: await AuditLog.countDocuments({ organizationId: f.organizationId }), stock: (await Medicine.findById(f.medicine.id))!.stockQuantity };
  const response = await app.inject({ method: "GET", url: url(f), headers: f.headers }); expect(response.statusCode, response.body).toBe(200); expect(response.headers["cache-control"]).toBe("no-store");
  const data = response.json().data; expect(data).toMatchObject({ currency: "INR", basis: "net_excluding_gst", sourcePurchases: 2 });
  expect(data.items[0]).toMatchObject({ purchaseId: other.id, netPaise: 80, grossPaise: 80, billedUnits: 3, freeUnits: 2, receivedUnits: 0, costTreatment: "include_tax", state: "comparable" });
  expect(data.items[1]).toMatchObject({ purchaseId: f.purchase.id, netPaise: 100, grossPaise: 118, billedUnits: 3, freeUnits: 1, state: "comparable" });
  expect(await PharmacyPurchase.countDocuments({ organizationId: f.organizationId })).toBe(before.purchases); expect(await AuditLog.countDocuments({ organizationId: f.organizationId })).toBe(before.audit); expect((await Medicine.findById(f.medicine.id))!.stockQuantity).toBe(before.stock);
  expect(JSON.stringify(data)).not.toMatch(/licence|phone|gstin|reviewReference|postedBy/);
});
it("uses only the latest invoice per supplier in the selected period and combines repeated product lines", async () => {
  const f = await fixture(["PHARMACY_PURCHASE", "PHARMACY_VIEW_COST"]); await commit(f);
  const response = await post(f, "purchases", { ...f.body, supplierInvoiceNumber: key(), invoiceDate: "2026-10-22", statedTotalPaise: 236, lines: [f.body.lines[0], { ...f.body.lines[0], lineId: key() }] });
  expect(response.statusCode, response.body).toBe(201); const latest = response.json().data; await commit(f, latest.id);
  const result = await app.inject({ method: "GET", url: url(f), headers: f.headers }); expect(result.statusCode, result.body).toBe(200);
  expect(result.json().data.items).toHaveLength(1); expect(result.json().data.items[0]).toMatchObject({ purchaseId: latest.id, billedUnits: 6, freeUnits: 2, netPaise: 200, grossPaise: 236 });
});
it("excludes drafts and other branches or tenants, and rejects an out-of-scope product", async () => {
  const f = await fixture(["PHARMACY_PURCHASE", "PHARMACY_VIEW_COST"]), other = await fixture(["PHARMACY_PURCHASE", "PHARMACY_VIEW_COST"]); await commit(other);
  expect((await app.inject({ method: "GET", url: url(f), headers: f.headers })).json().data.items).toEqual([]);
  const foreign = await app.inject({ method: "GET", url: url(other), headers: f.headers }); expect([403, 404]).toContain(foreign.statusCode);
  expect((await app.inject({ method: "GET", url: url(f).replace(f.medicine.id, other.medicine.id), headers: f.headers })).statusCode).toBe(404);
});
it("requires acquisition-cost authority even for a purchase manager", async () => {
  const f = await fixture(); const response = await app.inject({ method: "GET", url: url(f), headers: f.headers }); expect(response.statusCode).toBe(403); expect(response.json().data).toBeUndefined();
});
it("flags changed unit snapshots instead of ranking incompatible quantities", async () => {
  const f = await fixture(["PHARMACY_PURCHASE", "PHARMACY_VIEW_COST"]); await commit(f);
  await Medicine.collection.updateOne({ _id: f.medicine._id }, { $set: { "unitDefinition.version": 2, "unitDefinition.unitsPerPack": 20 } });
  const response = await app.inject({ method: "GET", url: url(f), headers: f.headers }); expect(response.statusCode, response.body).toBe(200); expect(response.json().data.items[0]).toMatchObject({ state: "needs_review", baseUnit: "tablet", unitVersion: 1 });
});
it("rejects invalid, future, oversized and foreign-scope query inputs and unsupported currency", async () => {
  const f = await fixture(["PHARMACY_PURCHASE", "PHARMACY_VIEW_COST"]);
  for (const query of [url(f, "&supplierId=anything"), url(f).replace("2026-10-01", "2026-02-30"), url(f).replace("2026-10-31", "2099-12-31"), url(f).replace("2026-10-01", "2020-01-01"), url(f).replace("2026-10-01", "2026-11-01")]) expect((await app.inject({ method: "GET", url: query, headers: f.headers })).statusCode).toBe(400);
  await Organization.updateOne({ _id: f.organizationId }, { $set: { currency: "USD" } }); expect((await app.inject({ method: "GET", url: url(f), headers: f.headers })).statusCode).toBe(409);
});
it("fails a complete comparison when history exceeds its bound rather than ranking a truncated page", async () => {
  const f = await fixture(["PHARMACY_PURCHASE", "PHARMACY_VIEW_COST"]); await commit(f);
  const source = (await PharmacyPurchase.findById(f.purchase.id).lean())!;
  await PharmacyPurchase.collection.insertMany(Array.from({ length: 500 }, (_, index) => ({ ...source, _id: new mongoose.Types.ObjectId(), normalizedInvoiceNumber: `BOUND-${index}` })));
  const response = await app.inject({ method: "GET", url: url(f), headers: f.headers }); expect(response.statusCode, response.body).toBe(409); expect(response.json().data).toBeUndefined();
});
