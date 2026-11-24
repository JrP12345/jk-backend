import crypto from "node:crypto";
import mongoose from "mongoose";
import { beforeAll, expect, it } from "vitest";
import { app } from "../index.ts";
import { pharmacyPurchaseFixture as fixture } from "./helpers/pharmacyPurchaseFixture.ts";
import { pharmacyTaxFixture } from "./helpers/pharmacyTaxFixture.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { PharmacyPurchase } from "../models/PharmacyPurchase.ts";
import { StockMovement } from "../models/StockMovement.ts";
import { PharmacyPurchaseReceipt } from "../models/PharmacyPurchaseReceipt.ts";
import { normalizeUnitDefinition } from "../utilities/medicineCatalogue.ts";
const key = () => crypto.randomUUID(), unit = { baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10, outerPackUnit: "box", packsPerOuter: 10 } as const;
const permissions = ["MANAGE_MEDICINES", "PHARMACY_PURCHASE", "PHARMACY_RECEIVE_STOCK", "PHARMACY_SELL", "PHARMACY_COLLECT_PAYMENT", "PHARMACY_RETURN", "PHARMACY_APPROVE_REFUND"];
type Fixture = Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => { await app.ready(); await Promise.all(Object.values(mongoose.models).map(model => model.init())); });
const post = (f: Fixture, path: string, payload: object, requestKey = key()) => app.inject({ method: "POST", url: `/api/pharmacy/${path}`, headers: { ...f.headers, "idempotency-key": requestKey }, payload });
const edit = (f: Fixture, value: object, expectedUnitVersion = 1) => app.inject({ method: "PUT", url: `/api/medicines/${f.medicine.id}`, headers: f.headers, payload: { unitDefinition: value, expectedUnitVersion } });
async function configured() { const f = await fixture(permissions); const response = await edit(f, unit); expect(response.statusCode, response.body).toBe(200); expect(response.json().data.unitDefinition).toMatchObject({ ...unit, version: 2 }); await Medicine.updateOne({ _id: f.medicine.id }, { $set: { gstRate: 18, hsnCode: "300490", dispensingRevision: 1, dispensingReview: { scheduleType: "general", confirmedAt: new Date(), confirmedBy: f.user.id, reviewReference: "Synthetic reviewed ordinary product" } } }); await pharmacyTaxFixture(f.locationId, [f.medicine.id], f.user.id); return f; }
async function posted(f: Fixture) {
  const draft = await app.inject({ method: "PUT", url: `/api/pharmacy/purchases/${f.purchase.id}`, headers: f.headers, payload: { ...f.body, expectedRevision: 0, statedTotalPaise: 1180, lines: [{ ...f.body.lines[0], expectedUnitVersion: 2, packs: 10, looseUnits: 0, freePacks: 0, freeLooseUnits: 0, baseAmountPaise: 1000 }] } });
  expect(draft.statusCode, draft.body).toBe(200); expect(draft.json().data.lines[0].unitSnapshot).toMatchObject({ ...unit, version: 2 });
  const result = await post(f, `purchases/${f.purchase.id}/post`, { locationId: f.locationId, expectedRevision: 1, expectedSupplierRevision: 0, supplierStateCode: "27", taxMode: "sgst", costTreatment: "exclude_tax", roundOffPaise: 0, reviewReference: "Synthetic reviewed three-level source units" }); expect(result.statusCode, result.body).toBe(200);
}
it("preserves one exact 100 → 97 base-unit balance through purchase, sale, original-key replay and quarantined return", async () => {
  const f = await configured(); await posted(f);
  const delivered = await post(f, `purchases/${f.purchase.id}/receipts`, { locationId: f.locationId, expectedRevision: 2, deliveryReference: "SYNTHETIC-BOX-DELIVERY", lines: [{ lineId: key(), purchaseLineId: f.body.lines[0].lineId, billedBaseUnits: 100, freeBaseUnits: 0, batchNumber: "BOX-STRIP-TABLET", expiry: { precision: "month", value: "2099-12" } }] }); expect(delivered.statusCode, delivered.body).toBe(201);
  const lot = (await MedicineBatch.findOne({ medicineId: f.medicine.id }))!; expect(lot.unitSnapshot).toMatchObject({ ...unit, version: 2 }); expect(lot.quantity).toBe(100);
  const body = { locationId: f.locationId, confirmationMode: "current_total", includeDocument: true, expectedTotalPaise: 3000, invoiceDiscountPaise: 0, roundOffPaise: 0,
    lines: [{ lineId: key(), medicineId: f.medicine.id, quantity: 3, expectedUnitVersion: 2, expectedLineTotalPaise: 3000, discountPaise: 0 }],
    payment: { locationId: f.locationId, expectedPaymentRevision: 0, expectedBalancePaise: 3000, manualConfirmed: true, cashTenderedPaise: 3000, entries: [{ componentId: key(), amountPaise: 3000, paymentMethod: "cash" }] } };
  const reference = key(), saved = await post(f, "sales", body, reference); expect(saved.statusCode, saved.body).toBe(201); const sale = saved.json().data;
  expect(sale.document.items[0].unitSnapshot).toMatchObject({ ...unit, version: 2 }); expect((await post(f, "sales", body, reference)).json().data.invoiceId).toBe(sale.invoiceId);
  expect((await Medicine.findById(f.medicine.id))!.stockQuantity).toBe(97); expect((await MedicineBatch.findById(lot.id))!.quantity).toBe(97);
  const source = await app.inject({ method: "GET", url: `/api/pharmacy/invoices/${sale.invoiceId}/return-source?locationId=${f.locationId}`, headers: f.headers }); expect(source.statusCode, source.body).toBe(200); const row = source.json().data.lines[0]; expect(row.unitSnapshot).toMatchObject({ ...unit, version: 2 });
  const review = await post(f, `invoices/${sale.invoiceId}/returns/quote`, { locationId: f.locationId, confirmedQuarantine: true, reason: "Synthetic unopened original return", reviewReference: "Synthetic pharmacist return review", lines: [{ sourceLineId: row.sourceLineId, sourceBatchId: row.sourceBatchId, quantity: 1, condition: "unopened" }] }); expect(review.statusCode, review.body).toBe(200);
  const returned = await post(f, `invoices/${sale.invoiceId}/returns`, review.json().data.issueInput); expect(returned.statusCode, returned.body).toBe(201);
  const quarantined = (await MedicineBatch.findOne({ "returnSource.returnId": returned.json().data.returnId }))!; expect(quarantined.unitSnapshot).toMatchObject({ ...unit, version: 2 }); expect(quarantined.status).toBe("quarantined"); expect(quarantined.quantity).toBe(1); expect((await Medicine.findById(f.medicine.id))!.stockQuantity).toBe(98); expect((await MedicineBatch.findById(lot.id))!.quantity).toBe(97);
  expect(await StockMovement.countDocuments({ medicineId: f.medicine.id, kind: "dispense" })).toBe(1);
});
it("does not reinterpret a posted unreceived purchase or accept stale box factors", async () => {
  const f = await configured(); await posted(f);
  expect((await edit(f, { ...unit, packsPerOuter: 20 }, 2)).statusCode).toBe(409); expect((await edit(f, unit, 1)).statusCode).toBe(409);
  expect((await Medicine.findById(f.medicine.id))!.unitDefinition).toMatchObject({ ...unit, version: 2 }); expect((await PharmacyPurchase.findById(f.purchase.id))!.status).toBe("posted");
});
it("normalizes billed/free outer packs and exact outer-pack prices without receiving stock", async () => {
  const f = await configured();
  const csv = "code,boxes,free_boxes,amount,gst,hsn,price,mrp\nBOX-SOURCE,1,1,100.00,18,300490,1000.00,1200.00";
  const response = await post(f, "purchase-csv/preview", { locationId: f.locationId, supplierId: f.party.id, csv, priceBasis: "outer_pack", mapping: { source: "code", outerPacks: "boxes", freeOuterPacks: "free_boxes", baseAmount: "amount", gst: "gst", hsn: "hsn", sellingPrice: "price", mrp: "mrp" }, matches: [{ sourceValue: "BOX-SOURCE", medicineId: f.medicine.id, expectedUnitVersion: 2 }] });
  expect(response.statusCode, response.body).toBe(200); expect(response.json().data.rows[0]).toMatchObject({ error: null, line: { packs: 10, freePacks: 10, sellingPricePaise: 1000, mrpPaise: 1200 } }); expect((await Medicine.findById(f.medicine.id))!.stockQuantity).toBe(0);
});
it.each([{ outerPackUnit: "box" }, { packsPerOuter: 10 }, { outerPackUnit: "strip", packsPerOuter: 10 }, { outerPackUnit: "box", packsPerOuter: 1 }, { outerPackUnit: "box", packsPerOuter: 2.5 }, { outerPackUnit: "box", packsPerOuter: 100001 }, { outerPackUnit: "box", packsPerOuter: "10" }])("rejects incomplete or unsafe factors %j", value => { expect(() => normalizeUnitDefinition({ baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10, ...value }, 1)).toThrow(); });
it("receives 50 distinct medicines with billed/free lots atomically and replays one original receipt", async () => {
  const f = await configured(), medicines = [f.medicine];
  for (let index = 1; index < 50; index++) medicines.push(await Medicine.create({ locationId: f.locationId, name: `Synthetic delivery product ${index}`, genericName: "Synthetic", price: 10, stockQuantity: 0, unitDefinition: { ...unit, version: 2 } }));
  const lines = medicines.map(medicine => ({ ...f.body.lines[0], lineId: key(), medicineId: medicine.id, expectedUnitVersion: 2, packs: 10, looseUnits: 0, freePacks: 1, freeLooseUnits: 0, baseAmountPaise: 100 }));
  const saved = await app.inject({ method: "PUT", url: `/api/pharmacy/purchases/${f.purchase.id}`, headers: f.headers, payload: { ...f.body, expectedRevision: 0, statedTotalPaise: 5900, lines } }); expect(saved.statusCode, saved.body).toBe(200);
  const posted = await post(f, `purchases/${f.purchase.id}/post`, { locationId: f.locationId, expectedRevision: 1, expectedSupplierRevision: 0, supplierStateCode: "27", taxMode: "sgst", costTreatment: "exclude_tax", roundOffPaise: 0, reviewReference: "Synthetic fifty-product source review" }); expect(posted.statusCode, posted.body).toBe(200);
  const delivery = { locationId: f.locationId, expectedRevision: 2, deliveryReference: "SYNTHETIC-FIFTY-LOTS", lines: lines.map((line, index) => ({ lineId: key(), purchaseLineId: line.lineId, billedBaseUnits: 100, freeBaseUnits: 10, batchNumber: `ACTUAL-FIFTY-${index}`, expiry: { precision: "month", value: `2099-${String(index % 12 + 1).padStart(2, "0")}` } })) };
  const invalid = structuredClone(delivery); invalid.lines[49].billedBaseUnits = 101;
  expect((await post(f, `purchases/${f.purchase.id}/receipts`, invalid)).statusCode).toBe(409); expect(await MedicineBatch.countDocuments({ locationId: f.locationId })).toBe(0); expect(await PharmacyPurchaseReceipt.countDocuments({ purchaseId: f.purchase.id })).toBe(0);
  const reference = key(), response = await post(f, `purchases/${f.purchase.id}/receipts`, delivery, reference); expect(response.statusCode, response.body).toBe(201); expect((await post(f, `purchases/${f.purchase.id}/receipts`, delivery, reference)).json().data.receiptId).toBe(response.json().data.receiptId);
  const lots = await MedicineBatch.find({ locationId: f.locationId }); expect(lots).toHaveLength(50); expect(new Set(lots.map(lot => lot.batchNumber)).size).toBe(50); expect(lots.every(lot => lot.quantity === 110 && lot.unitSnapshot?.packsPerOuter === 10)).toBe(true);
  expect((await Medicine.find({ locationId: f.locationId })).every(medicine => medicine.stockQuantity === 110)).toBe(true); expect(await PharmacyPurchaseReceipt.countDocuments({ purchaseId: f.purchase.id })).toBe(1);
}, 60000);
