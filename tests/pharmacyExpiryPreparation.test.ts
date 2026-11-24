import crypto from "node:crypto";
import mongoose from "mongoose";
import { beforeAll, expect, it } from "vitest";
import { app } from "../index.ts";
import { pharmacyPurchaseFixture } from "./helpers/pharmacyPurchaseFixture.ts";
import { PharmacyPurchaseReturn } from "../models/PharmacyPurchaseReturn.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { StockMovement } from "../models/StockMovement.ts";
import { Role } from "../models/Role.ts";
const key = () => crypto.randomUUID();
type Fixture = Awaited<ReturnType<typeof pharmacyPurchaseFixture>>;
const post = (f: Fixture, path: string, payload: object) => app.inject({ method: "POST", url: `/api/pharmacy/${path}`, headers: { ...f.headers, "idempotency-key": key() }, payload });
const read = (f: Fixture, query = `locationId=${f.locationId}&days=90`) => app.inject({ method: "GET", url: `/api/pharmacy/expiry-return-preparation?${query}`, headers: f.headers });
beforeAll(async () => { await app.ready(); await Promise.all(Object.values(mongoose.models).map(model => model.init())); });
async function sources() {
  const f = await pharmacyPurchaseFixture(["PHARMACY_PURCHASE", "PHARMACY_RECEIVE_STOCK", "PHARMACY_RETURN"]);
  const expiryDate = new Date(); expiryDate.setUTCMonth(expiryDate.getUTCMonth() + 1); const expiry = expiryDate.toISOString().slice(0, 7);
  for (const [index, quantity] of [80, 70, 50].entries()) {
    let supplier = f.party;
    if (index > 0) { const created = await post(f, "parties", { locationId: f.locationId, name: `Synthetic supplier ${index}`, address: "Synthetic recorded address", kinds: ["supplier"], gstRegistration: "registered", gstin: `27ABCDE1234F${index + 1}Z5`, licence: { number: `SYNTHETIC-${index}`, validUntil: "2099-12-31" } }); expect(created.statusCode, created.body).toBe(201); supplier = created.json().data; }
    const body = { ...f.body, supplierId: supplier.id, supplierInvoiceNumber: `EXPIRY-${index}-${key()}`, lines: [{ ...f.body.lines[0], lineId: key(), packs: quantity / 10, looseUnits: 0, freePacks: 0, freeLooseUnits: 0 }] };
    const created = await post(f, "purchases", body); expect(created.statusCode, created.body).toBe(201); const id = created.json().data.id;
    const posted = await post(f, `purchases/${id}/post`, { locationId: f.locationId, expectedRevision: 0, expectedSupplierRevision: 0, supplierStateCode: "27", taxMode: "sgst", costTreatment: "exclude_tax", roundOffPaise: 0, reviewReference: "Synthetic original-source review" }); expect(posted.statusCode, posted.body).toBe(200);
    const received = await post(f, `purchases/${id}/receipts`, { locationId: f.locationId, expectedRevision: 1, deliveryReference: key(), lines: [{ lineId: key(), purchaseLineId: body.lines[0].lineId, billedBaseUnits: quantity, freeBaseUnits: 0, batchNumber: `NEAR-EXPIRY-${index}`, expiry: { precision: "month", value: expiry } }] }); expect(received.statusCode, received.body).toBe(201);
  }
  return f;
}
it("prepares 20 strips from three suppliers without moving goods or posting credit, then rechecks original sources", async () => {
  const f = await sources(), movements = await StockMovement.countDocuments({ locationId: f.locationId });
  const response = await read(f); expect(response.statusCode, response.body).toBe(200); expect(response.headers["cache-control"]).toBe("no-store");
  const data = response.json().data; expect(data.documents).toHaveLength(3); expect(new Set(data.documents.map((doc: any) => doc.supplierId)).size).toBe(3); expect(data.review).toEqual([]);
  expect(data.documents.flatMap((doc: any) => doc.lines).map((row: any) => row.remainingQuantity).sort((a: number, b: number) => a - b)).toEqual([50, 70, 80]);
  expect((await Medicine.findById(f.medicine.id))!.stockQuantity).toBe(200); expect(await StockMovement.countDocuments({ locationId: f.locationId })).toBe(movements); expect(await PharmacyPurchaseReturn.countDocuments({ locationId: f.locationId })).toBe(0);
  const doc = data.documents[0], row = doc.lines[0]; expect(row).not.toHaveProperty("creditBudgetPaise"); expect(row).not.toHaveProperty("expectedStockRevision");
  const intent = { locationId: f.locationId, reason: "Actual expiry return", reviewReference: "Actual packing review", lines: [{ receiptId: row.receiptId, receiptLineId: row.receiptLineId, quantity: 10 }] };
  const quote = await post(f, `purchases/${doc.purchaseId}/returns/quote`, intent); expect(quote.statusCode, quote.body).toBe(200);
  const returned = await post(f, `purchases/${doc.purchaseId}/returns`, quote.json().data.issueInput); expect(returned.statusCode, returned.body).toBe(201); expect(returned.json().data.supplierCreditConfirmed).toBe(false);
  expect((await post(f, `purchases/${doc.purchaseId}/returns`, quote.json().data.issueInput)).statusCode).toBe(409);
  const fresh = (await read(f)).json().data.documents.find((source: any) => source.purchaseId === doc.purchaseId); expect(fresh.lines[0].remainingQuantity).toBe(row.remainingQuantity - 10);
});
it("requires both current purchase and return authority, scopes the branch and rejects malformed bounds", async () => {
  const f = await pharmacyPurchaseFixture(["PHARMACY_PURCHASE", "PHARMACY_RETURN"]), foreign = await pharmacyPurchaseFixture();
  expect((await read(f, `locationId=${foreign.locationId}&days=90`)).statusCode).toBe(404);
  for (const days of ["0", "366", "1.5", "abc", "-1"]) expect((await read(f, `locationId=${f.locationId}&days=${days}`)).statusCode).toBe(400);
  await Role.updateOne({ organizationId: f.organizationId, name: f.role }, { $set: { permissions: ["PHARMACY_PURCHASE"] } }); expect((await read(f)).statusCode).toBe(403);
});
it("keeps unlinked opening stock separate and flags quarantined source stock for review", async () => {
  const f = await sources(), date = new Date(); date.setUTCDate(date.getUTCDate() + 10);
  const empty = await Medicine.create({ locationId: f.locationId, name: "Synthetic unlinked opening product", genericName: "Synthetic", stockQuantity: 0, price: 10, unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 } });
  const opening = await post(f, "stock-receipts", { medicineId: empty.id, locationId: f.locationId, receiptLineId: key(), kind: "opening", expectedUnitVersion: 1, packs: 1, looseUnits: 0, batchNumber: "UNLINKED-OPENING", expiry: { precision: "day", value: date.toISOString().slice(0, 10) }, purchaseTotalPaise: 100, sellingPricePaise: 1000, mrpPaise: 1200, openingSourceReference: "Synthetic actual opening count" }); expect(opening.statusCode, opening.body).toBe(201);
  await MedicineBatch.updateOne({ medicineId: f.medicine.id, batchNumber: "NEAR-EXPIRY-0" }, { $set: { status: "quarantined" } });
  const response = await read(f); expect(response.statusCode, response.body).toBe(200); const data = response.json().data;
  expect(data.documents).toHaveLength(2); expect(data.review).toEqual(expect.arrayContaining([expect.objectContaining({ batch: "UNLINKED-OPENING", reason: expect.stringMatching(/No original supplier/) }), expect.objectContaining({ batch: "NEAR-EXPIRY-0", reason: expect.stringMatching(/disposition/) })]));
});
it("fails explicitly above the lot bound instead of silently truncating supplier preparation", async () => {
  const f = await pharmacyPurchaseFixture(["PHARMACY_PURCHASE", "PHARMACY_RETURN"]);
  await MedicineBatch.insertMany(Array.from({ length: 201 }, (_, index) => ({ organizationId: f.organizationId, locationId: f.locationId, medicineId: f.medicine.id, batchNumber: `BOUND-${index}`, expiryDate: new Date("2026-01-01"), quantity: 1, purchaseCost: 1, sellingPrice: 1 })));
  const response = await read(f); expect(response.statusCode, response.body).toBe(409); expect(response.json().message).toMatch(/200 near-expiry/); expect(response.json().data).toBeUndefined(); expect(await PharmacyPurchaseReturn.countDocuments({ locationId: f.locationId })).toBe(0);
});
