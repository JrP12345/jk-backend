import crypto from "node:crypto";
import mongoose from "mongoose";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { app } from "../index.ts";
import { pharmacyRetailFixture } from "./helpers/pharmacyRetailFixture.ts";
import { pharmacyTaxFixture } from "./helpers/pharmacyTaxFixture.ts";
import { Location } from "../models/Location.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { PharmacyDispense } from "../models/PharmacyDispense.ts";
import { PharmacyReturn } from "../models/PharmacyReturn.ts";
import { Invoice } from "../models/Invoice.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { StockMovement } from "../models/StockMovement.ts";
import { receivePharmacyStock } from "../services/PharmacyStockReceiptService.ts";
import { publicPharmacyFlags } from "../utilities/publicPharmacy.ts";

const key = () => crypto.randomUUID();
beforeAll(async () => { await app.ready(); await Promise.all(Object.values(mongoose.models).map(model => model.init())); });
type Fixture = Pick<Awaited<ReturnType<typeof pharmacyRetailFixture>>, "locationId" | "headers">;
const settings = (f: Fixture, inventoryMode: "tracked" | "billing_only", expectedRevision = 0) => app.inject({ method: "PATCH", url: `/api/pharmacy/locations/${f.locationId}/settings`, headers: f.headers, payload: { enabled: true, inventoryMode, expectedRevision, reviewReference: "Synthetic branch mode decision" } });
const save = (f: Fixture, payload: object, reference = key()) => app.inject({ method: "POST", url: "/api/pharmacy/sales", headers: { ...f.headers, "idempotency-key": reference }, payload });
async function fixture() {
  const f = await pharmacyRetailFixture(["MANAGE_ORGANIZATION", "MANAGE_MEDICINES", "PHARMACY_SELL", "PHARMACY_COLLECT_PAYMENT", "PHARMACY_RETURN", "PHARMACY_APPROVE_REFUND", "PHARMACY_VIEW_REPORTS"]);
  const product = await Medicine.create({ locationId: f.locationId, name: "Untracked product", genericName: "Synthetic", stockQuantity: 0, price: 10, scheduleType: "general", unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 }, dispensingRevision: 1, dispensingReview: { scheduleType: "general", confirmedAt: new Date(), confirmedBy: f.user.id, reviewReference: "Synthetic reviewed classification" }, billingSupply: { batchNumber: "PRINTED-LOT", expiry: { precision: "month", value: "2099-12" }, mrpPaise: 1200 } });
  await pharmacyTaxFixture(f.locationId, [product.id], f.user.id);
  const input = { locationId: f.locationId, expectedInventoryMode: "billing_only", confirmationMode: "current_total", expectedTotalPaise: 2000, includeDocument: true, lines: [{ lineId: key(), medicineId: product.id, quantity: 2, expectedUnitVersion: 1, expectedLineTotalPaise: 2000, discountPaise: 0 }] };
  return { ...f, product, input };
}

describe("Whole-branch billing without stock accounting", () => {
  it.each(["tax", "dispensing"] as const)("rejects an optional %s note when specialty changes before the atomic save", async kind => {
    const f = await fixture();
    const original = Medicine.collection.findOneAndUpdate.bind(Medicine.collection);
    let changed = false;
    const spy = vi.spyOn(Medicine.collection, "findOneAndUpdate").mockImplementation(((filter: any, update: any, options: any) => {
      if (!changed && String(filter._id) === f.product.id) {
        changed = true;
        return Medicine.collection.updateOne({ _id: f.product._id }, { $set: { "specialtyProfile.mode": "compounding" } }).then(() => original(filter, update, options));
      }
      return original(filter, update, options);
    }) as any);
    try {
      const payload = kind === "tax" ? { expectedRevision: 1, hsnCode: "3004", unitCode: "NOS", gstRate: 5, treatment: "taxable" } : { expectedRevision: 1, scheduleType: "general" };
      const result = await app.inject({ method: "PUT", url: `/api/pharmacy/medicines/${f.product.id}/${kind === "tax" ? "tax-classification" : "dispensing-classification"}`, headers: f.headers, payload });
      expect(changed).toBe(true);
      expect(result.statusCode, result.body).toBe(409);
      const saved = await Medicine.findById(f.product.id).lean();
      expect(saved?.specialtyProfile?.mode).toBe("compounding");
      expect(kind === "tax" ? saved?.taxRevision : saved?.dispensingRevision).toBe(1);
    } finally { spy.mockRestore(); }
  });

  it("still requires an entered statutory reference when enabling controlled workflows", async () => {
    const f = await fixture();
    const previous = process.env.PHARMACY_CONTROLLED_WORKFLOWS_ENABLED;
    process.env.PHARMACY_CONTROLLED_WORKFLOWS_ENABLED = "true";
    try {
      const result = await app.inject({ method: "PATCH", url: `/api/pharmacy/locations/${f.locationId}/settings`, headers: f.headers, payload: { enabled: true, inventoryMode: "tracked", scheduleXEnabled: true, expectedRevision: 0 } });
      expect(result.statusCode, result.body).toBe(409);
      expect(result.json().message).toContain("genuine statutory qualification reference");
    } finally {
      if (previous === undefined) delete process.env.PHARMACY_CONTROLLED_WORKFLOWS_ENABLED;
      else process.env.PHARMACY_CONTROLLED_WORKFLOWS_ENABLED = previous;
    }
  });

  it.each([undefined, "   ", "ok"])("records ordinary product confirmations with an optional note (%s)", async reference => {
    const f = await fixture();
    const note = reference === undefined ? {} : { reviewReference: reference };
    const dispensing = await app.inject({ method: "PUT", url: `/api/pharmacy/medicines/${f.product.id}/dispensing-classification`, headers: f.headers, payload: { expectedRevision: 1, scheduleType: "general", ...note } });
    expect(dispensing.statusCode, dispensing.body).toBe(200);
    expect(dispensing.json().data.dispensingReview.reviewReference).toBe(reference?.trim() || "Product classification reviewed");
    const tax = await app.inject({ method: "PUT", url: `/api/pharmacy/medicines/${f.product.id}/tax-classification`, headers: f.headers, payload: { expectedRevision: f.product.taxRevision || 1, hsnCode: "3004", unitCode: "NOS", gstRate: 5, treatment: "taxable", ...note } });
    expect(tax.statusCode, tax.body).toBe(200);
    expect(tax.json().data.taxClassification.reviewReference).toBe(reference?.trim() || "Product tax classification reviewed");
    const restricted = await app.inject({ method: "PUT", url: `/api/pharmacy/medicines/${f.product.id}/dispensing-classification`, headers: f.headers, payload: { expectedRevision: 2, scheduleType: "schedule_h", ...note } });
    expect(restricted.statusCode, restricted.body).toBe(409);
    await Medicine.updateOne({ _id: f.product._id }, { $set: { scheduleType: "schedule_h" } });
    const restrictedTax = await app.inject({ method: "PUT", url: `/api/pharmacy/medicines/${f.product.id}/tax-classification`, headers: f.headers, payload: { expectedRevision: 2, hsnCode: "3004", unitCode: "NOS", gstRate: 5, treatment: "taxable", ...note } });
    expect(restrictedTax.statusCode, restrictedTax.body).toBe(409);
    await settings(f, "billing_only");
    const quick = await app.inject({ method: "POST", url: "/api/pharmacy/sales/quick-product", headers: f.headers, payload: { locationId: f.locationId, name: "Optional note merchandise", price: 20, retailNonLot: true, hsnCode: "9615", gstRate: 5, taxTreatment: "taxable", unitDefinition: { baseUnit: "piece", packUnit: "piece", unitsPerPack: 1 }, approveForSale: true, ...note } });
    expect(quick.statusCode, quick.body).toBe(201);
    expect(quick.json().data.medicine.dispensingReview.reviewReference).toBe(reference?.trim() || "Product setup recorded");
  });

  it.each([undefined, "   ", "ok"])("saves routine settings with an optional review note (%s)", async reference => {
    const f = await fixture();
    const result = await app.inject({ method: "PATCH", url: `/api/pharmacy/locations/${f.locationId}/settings`, headers: f.headers, payload: { enabled: true, inventoryMode: "billing_only", expectedRevision: 0, ...(reference !== undefined ? { reviewReference: reference } : {}) } });
    expect(result.statusCode, result.body).toBe(200);
    expect((await Location.findById(f.locationId).lean())?.pharmacyCapability?.reviewReference).toBe(reference?.trim() || "Branch pharmacy settings updated");
  });

  it("applies a location batch-free default to eligible catalogue products without approving reviews", async () => {
    const f = await fixture();
    const item = await Medicine.create({ locationId: f.locationId, name: "Location merchandise", genericName: "Merchandise", scheduleType: "general", price: 20, stockQuantity: 0 });
    const restricted = await Medicine.create({ locationId: f.locationId, name: "Rx item", genericName: "Rx", scheduleType: "schedule_h", price: 20, stockQuantity: 0 });
    const exception = await Medicine.create({ locationId: f.locationId, name: "Explicit batch product", genericName: "Product", scheduleType: "general", price: 20, stockQuantity: 0, retailNonLot: false });
    const historical = await Medicine.create({ locationId: f.locationId, name: "Depleted historical product", genericName: "Product", scheduleType: "general", price: 20, stockQuantity: 0 });
    await MedicineBatch.create({ locationId: f.locationId, medicineId: historical._id, batchNumber: "HISTORICAL-ZERO", expiryDate: new Date("2020-01-01"), quantity: 0, purchaseCost: 1, sellingPrice: 20, status: "depleted" });
    const retainedBatch = await Medicine.create({ locationId: f.locationId, name: "Retained batch details", genericName: "Product", scheduleType: "general", price: 20, stockQuantity: 0, batchNumber: "OLD-PRINTED", expiryDate: new Date("2020-01-01") });
    const scheduleC = await Medicine.create({ locationId: f.locationId, name: "Schedule C standard product", genericName: "Product", scheduleType: "general", price: 20, stockQuantity: 0, requiresScheduleC: true });
    const other = await fixture();
    const unrelated = await Medicine.create({ locationId: other.locationId, name: "Other merchandise", genericName: "Merchandise", scheduleType: "general", price: 20, stockQuantity: 0 });
    const result = await app.inject({ method: "PATCH", url: `/api/pharmacy/locations/${f.locationId}/settings`, headers: f.headers, payload: { enabled: true, inventoryMode: "billing_only", generalMerchandiseWithoutBatch: true, expectedRevision: 0, reviewReference: "Synthetic simple billing setup" } });
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json().data.generalMerchandiseWithoutBatch).toBe(true);
    const saved = await Medicine.findById(item.id).lean();
    expect(saved?.retailNonLot).toBe(true);
    expect(saved?.dispensingRevision || 0).toBe(0);
    expect(saved?.taxClassification?.confirmedAt).toBeUndefined();
    expect((await Medicine.findById(restricted.id).lean())?.retailNonLot).not.toBe(true);
    expect((await Medicine.findById(exception.id).lean())?.retailNonLot).toBe(false);
    expect((await Medicine.findById(historical.id).lean())?.retailNonLot).not.toBe(true);
    expect((await Medicine.findById(retainedBatch.id).lean())?.retailNonLot).not.toBe(true);
    expect((await Medicine.findById(scheduleC.id).lean())?.retailNonLot).not.toBe(true);
    expect((await Medicine.findById(unrelated.id).lean())?.retailNonLot).not.toBe(true);
    expect((await Medicine.findById(f.product.id).lean())?.retailNonLot).not.toBe(true);
    const create = await app.inject({ method: "POST", url: "/api/medicines", headers: f.headers, payload: { locationId: f.locationId, name: "New default product", genericName: "Product", stockQuantity: 0, price: 12 } });
    expect(create.statusCode, create.body).toBe(201);
    expect(create.json().data.retailNonLot).toBe(true);
    const quick = await app.inject({ method: "POST", url: "/api/pharmacy/sales/quick-product", headers: f.headers, payload: { locationId: f.locationId, name: "Default quick merchandise", price: 25, hsnCode: "9615", gstRate: 5, taxTreatment: "taxable", unitDefinition: { baseUnit: "piece", packUnit: "piece", unitsPerPack: 1 }, approveForSale: true, reviewReference: "Synthetic operator classification" } });
    expect(quick.statusCode, quick.body).toBe(201);
    expect(quick.json().data.medicine.retailNonLot).toBe(true);
    const disabled = await app.inject({ method: "PATCH", url: `/api/pharmacy/locations/${f.locationId}/settings`, headers: f.headers, payload: { enabled: true, inventoryMode: "billing_only", generalMerchandiseWithoutBatch: false, expectedRevision: 1, reviewReference: "Synthetic default disabled" } });
    expect(disabled.statusCode, disabled.body).toBe(200);
    expect((await Medicine.findById(item.id).lean())?.retailNonLot).toBe(true);
  });

  it("rejects a batch-free default for tracked inventory", async () => {
    const f = await fixture();
    const result = await app.inject({ method: "PATCH", url: `/api/pharmacy/locations/${f.locationId}/settings`, headers: f.headers, payload: { enabled: true, inventoryMode: "tracked", generalMerchandiseWithoutBatch: true, expectedRevision: 0, reviewReference: "Synthetic invalid configuration" } });
    expect(result.statusCode).toBe(409);
  });

  it("issues and returns a mixed bill without inventing a merchandise lot", async () => {
    const f = await fixture();
    expect((await settings(f, "billing_only")).statusCode).toBe(200);
    const payload = { name: "Synthetic toothbrush", genericName: "Toothbrush", category: "other", locationId: f.locationId, price: 10, stockQuantity: 0, retailNonLot: true, unitDefinition: { baseUnit: "piece", packUnit: "piece", unitsPerPack: 1 } };
    const create = (product: object) => app.inject({ method: "POST", url: "/api/medicines", headers: f.headers, payload: product });
    expect((await create({ ...payload, scheduleType: "schedule_h" })).statusCode).toBe(409);
    const created = await create(payload);
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().data.id;
    const extra = { ...f.input.lines[0], lineId: key(), medicineId: id, quantity: 1, expectedLineTotalPaise: 1000 };
    const input = { ...f.input, lines: [...f.input.lines, extra], expectedTotalPaise: 3000 };
    expect((await save(f, input)).statusCode).toBe(409);
    await Medicine.updateOne({ _id: id }, { $set: { dispensingRevision: 1, dispensingReview: { scheduleType: "general", confirmedAt: new Date(), confirmedBy: f.user.id, reviewReference: "Synthetic merchandise review" } } });
    await pharmacyTaxFixture(f.locationId, [id], f.user.id);
    const before = await StockMovement.countDocuments({ locationId: f.locationId });
    const response = await save(f, input);
    expect(response.statusCode, response.body).toBe(201);
    expect(response.json().data.document.items).toMatchObject([{ batches: [{ batchNumber: "PRINTED-LOT" }] }, { batches: [], nonLotUnitPricePaise: 1000 }]);
    const path = `/api/pharmacy/invoices/${response.json().data.invoiceId}`;
    const source = await app.inject({ method: "GET", url: `${path}/return-source?locationId=${f.locationId}`, headers: f.headers });
    expect(source.statusCode, source.body).toBe(200);
    const row = source.json().data.lines.find((line: { nonLot?: boolean }) => line.nonLot);
    expect(row).toMatchObject({ description: "Synthetic toothbrush", eligibleForRestock: false, nonLot: true });
    expect(row).not.toHaveProperty("batchNumber");
    const request = { locationId: f.locationId, reason: "Merchandise returned", reviewReference: "Synthetic approval", confirmedQuarantine: true, lines: [{ sourceLineId: row.sourceLineId, sourceBatchId: row.sourceBatchId, quantity: 1, condition: "unopened" }] };
    const quote = await app.inject({ method: "POST", url: `${path}/returns/quote`, headers: f.headers, payload: request });
    expect(quote.statusCode, quote.body).toBe(200);
    const returned = await app.inject({ method: "POST", url: `${path}/returns`, headers: { ...f.headers, "idempotency-key": key() }, payload: quote.json().data.issueInput });
    expect(returned.statusCode, returned.body).toBe(201);
    expect(returned.json().data.creditedPaise).toBe(1000);
    expect(await StockMovement.countDocuments({ locationId: f.locationId })).toBe(before);
  });
  it("reports missing counter details together on a branch-scoped product lookup", async () => {
    const f = await fixture();
    await settings(f, "billing_only");
    await Medicine.updateOne({ _id: f.product.id }, { $unset: { billingSupply: "", taxClassification: "" } });
    const result = await app.inject({ method: "GET", url: `/api/pharmacy/sales/products?locationId=${f.locationId}&medicineIds=${f.product.id}`, headers: f.headers });
    expect(result.statusCode, result.body).toBe(200);
    const [product] = result.json().data.items;
    expect(product.counterSetupBlockers).toEqual(["tax_review", "billing_supply"]);
    expect(product).not.toHaveProperty("taxClassification");
    expect(product).not.toHaveProperty("billingSupply");
  });
  it("requires settings authority, uses a revision CAS, preserves stock and rolls back when its required audit fails", async () => {
    const cashier = await pharmacyRetailFixture();
    expect((await settings(cashier, "billing_only")).statusCode).toBe(403);
    const f = await fixture(), original = (await Medicine.findById(f.medicine.id))!.stockQuantity;
    const create = AuditLog.create.bind(AuditLog), audit = vi.spyOn(AuditLog, "create").mockImplementation(((docs: any, ...args: any[]) => { if ((Array.isArray(docs) ? docs[0] : docs).action === "PHARMACY_CAPABILITY_REVIEWED") throw Error("Synthetic audit failure"); return (create as any)(docs, ...args); }) as any);
    try { expect((await settings(f, "billing_only")).statusCode).toBe(500); } finally { audit.mockRestore(); }
    expect((await Location.findById(f.locationId))!.pharmacyCapability).toBeUndefined();
    const result = await settings(f, "billing_only"); expect(result.statusCode, result.body).toBe(200);
    expect(result.json().data).toMatchObject({ inventoryMode: "billing_only", revision: 1, actions: { sell: true, receiveStock: false, adjustStock: false, transferStock: false } });
    expect((await settings(f, "tracked", 0)).statusCode).toBe(409);
    expect((await Medicine.findById(f.medicine.id))!.stockQuantity).toBe(original);
    expect((await settings(f, "tracked", 1)).statusCode).toBe(200); // No untracked supply has happened yet.
  });

  it("saves and prints a zero-stock product with an atomic payment, no stock writes and the same replay/recovery evidence", async () => {
    const f = await fixture(); expect((await settings(f, "billing_only")).statusCode).toBe(200);
    const movements = await StockMovement.countDocuments({ locationId: f.locationId }), batches = await MedicineBatch.countDocuments({ locationId: f.locationId });
    const metadataAudits = await AuditLog.countDocuments({ targetId: f.product.id, action: "MEDICINE_UPDATE" });
    const input = { ...f.input, payment: { locationId: f.locationId, expectedPaymentRevision: 0, expectedBalancePaise: 2000, manualConfirmed: true, cashTenderedPaise: 2500, entries: [{ componentId: key(), amountPaise: 2000, paymentMethod: "cash" }] } }, reference = key();
    const response = await save(f, input, reference); expect(response.statusCode, response.body).toBe(201);
    const result = response.json().data;
    expect(result).toMatchObject({ status: "paid", totalPaise: 2000, collection: { cashChangePaise: 500 }, document: { items: [{ batches: [{ batchNumber: "PRINTED-LOT", expiryValue: "2099-12", mrpPaise: 1200, sellingPricePaise: 1000, quantity: 2 }] }] } });
    expect(await StockMovement.countDocuments({ locationId: f.locationId })).toBe(movements);
    expect(await MedicineBatch.countDocuments({ locationId: f.locationId })).toBe(batches);
    expect(await AuditLog.countDocuments({ targetId: f.product.id, action: "MEDICINE_UPDATE" })).toBe(metadataAudits); // A technical lock is not a catalogue edit.
    expect((await Medicine.findById(f.product.id))!).toMatchObject({ stockQuantity: 0, stockRevision: 0 });
    expect((await PharmacyDispense.findById(result.dispenseId))!).toMatchObject({ inventoryMode: "billing_only", lines: [{ batches: [] }] });
    expect((await save(f, input, reference)).json().data).toEqual({ ...result, replayed: true });
    expect((await app.inject({ method: "GET", url: `/api/pharmacy/sale-operations/${reference}?locationId=${f.locationId}`, headers: f.headers })).json().data.invoiceId).toBe(result.invoiceId);
    expect((await settings(f, "tracked", 1)).statusCode).toBe(409);
  });

  it("accepts catalogue supply details through the product API without requiring opening stock or allowing numeric coercion", async () => {
    const f = await fixture(); await settings(f, "billing_only");
    const payload = { locationId: f.locationId, name: "Catalogue-only item", genericName: "Synthetic", price: 10, stockQuantity: 0, unitDefinition: { baseUnit: "piece", packUnit: "box", unitsPerPack: 10 }, billingSupply: { batchNumber: "PRINTED-1", expiry: { precision: "month", value: "2099-12" }, mrpPaise: 1200 } };
    const created = await app.inject({ method: "POST", url: "/api/medicines", headers: f.headers, payload });
    expect(created.statusCode, created.body).toBe(201); const product = created.json().data;
    expect(product).toMatchObject({ stockQuantity: 0, billingSupply: payload.billingSupply });
    expect(await MedicineBatch.countDocuments({ medicineId: product.id })).toBe(0);
    const update = (billingSupply: object) => app.inject({ method: "PUT", url: `/api/medicines/${product.id}`, headers: f.headers, payload: { billingSupply } });
    expect((await update({ ...payload.billingSupply, mrpPaise: "1200" })).statusCode).toBe(400);
    expect((await update({ ...payload.billingSupply, expiry: { precision: "month", value: "2099-13" } })).statusCode).toBe(400);
    const updated = await update({ ...payload.billingSupply, batchNumber: "PRINTED-2" }); expect(updated.statusCode, updated.body).toBe(200);
    expect(updated.json().data.billingSupply.batchNumber).toBe("PRINTED-2");
    expect(await StockMovement.countDocuments({ medicineId: product.id })).toBe(0);
  });

  it("pins distinct billing-only products in one write while keeping printed quantities", async () => {
    const f = await fixture();
    expect((await settings(f, "billing_only")).statusCode).toBe(200);
    const original = (await Medicine.findById(f.product.id).lean())!;
    const second = await Medicine.create({ ...original, _id: new mongoose.Types.ObjectId(), name: "Second billing-only item" });
    const movements = await StockMovement.countDocuments({ locationId: f.locationId });
    const pin = vi.spyOn(Medicine.collection, "updateMany");
    try {
      const lines = [
        { ...f.input.lines[0], quantity: 20, expectedLineTotalPaise: 20000 },
        { ...f.input.lines[0], lineId: key(), medicineId: second.id },
      ];
      const result = await save(f, { ...f.input, lines, expectedTotalPaise: 22000 });
      expect(result.statusCode, result.body).toBe(201);
      expect(result.json().data).toMatchObject({ totalPaise: 22000,
        document: { items: [{ batches: [{ quantity: 20 }] }, { batches: [{ quantity: 2 }] }] } });
      expect(pin).toHaveBeenCalledOnce();
      expect(pin.mock.calls[0][0]).toMatchObject({ _id: { $in: expect.arrayContaining([f.product._id, second._id]) }, deletedAt: null });
      expect(await StockMovement.countDocuments({ locationId: f.locationId })).toBe(movements);
    } finally {
      pin.mockRestore();
    }
  });

  it("rejects stale mode, missing/expired supply evidence, MRP excess, restricted products, foreign products and changed prices without issuing a bill", async () => {
    const f = await fixture();
    expect((await save(f, f.input)).statusCode).toBe(409);
    expect((await settings(f, "billing_only")).statusCode).toBe(200);
    expect((await save(f, { ...f.input, expectedInventoryMode: "tracked" })).statusCode).toBe(409);
    const supply = f.product.billingSupply!;
    for (const change of [{ $unset: { billingSupply: "" } }, { $set: { "billingSupply.expiry.value": "2000-01" } }, { $set: { "billingSupply.mrpPaise": 999 } }, { $set: { scheduleType: "schedule_h" } }]) {
      await Medicine.updateOne({ _id: f.product.id }, change);
      expect((await save(f, f.input)).statusCode).toBe(409);
      await Medicine.updateOne({ _id: f.product.id }, { $set: { billingSupply: supply, scheduleType: "general" } });
    }
    const foreign = await fixture();
    expect((await save(f, { ...f.input, lines: [{ ...f.input.lines[0], medicineId: foreign.product.id }] })).statusCode).toBe(409);
    await Medicine.updateOne({ _id: f.product.id }, { $set: { price: 11 } });
    const changed = await save(f, f.input); expect(changed.statusCode).toBe(409); expect(changed.json().code || changed.json().details?.code || changed.body).toBeTruthy();
    expect(await Invoice.countDocuments({ locationId: f.locationId })).toBe(0);
  });

  it("quotes fresh catalogue prices, blocks receiving and public stock promises, and leaves financial reports available", async () => {
    const f = await fixture(); await settings(f, "billing_only");
    const quote = await app.inject({ method: "POST", url: "/api/pharmacy/sales/quote", headers: f.headers, payload: { locationId: f.locationId, expectedInventoryMode: "billing_only", lines: f.input.lines.map(({ expectedLineTotalPaise: _amount, ...line }) => line) } });
    expect(quote.statusCode, quote.body).toBe(200); expect(quote.json().data.issueInput.expectedInventoryMode).toBe("billing_only");
    // A correction to retained historical stock must not become a billing-only quote assertion.
    await Medicine.collection.updateOne({ _id: f.product._id }, { $set: { stockQuantity: 42, stockRevision: 42 } });
    expect((await save(f, quote.json().data.issueInput)).statusCode).toBe(201);
    expect((await Medicine.findById(f.product.id))!).toMatchObject({ stockQuantity: 42, stockRevision: 42 });
    await expect(receivePharmacyStock({ organizationId: f.organizationId, locationId: f.locationId, actorId: f.user.id }, key(), { locationId: f.locationId, medicineId: f.product.id, receiptLineId: key(), kind: "opening", expectedUnitVersion: 1, packs: 1, looseUnits: 0, batchNumber: "NEW", expiry: { precision: "month", value: "2099-12" }, purchaseTotalPaise: 100, sellingPricePaise: 1000, mrpPaise: 1200, openingSourceReference: "Synthetic count" })).rejects.toThrow(/billing-only/);
    expect(publicPharmacyFlags({ publicPharmacy: { catalogueEnabled: true, pickupEnabled: true }, pharmacyCapability: { enabled: true, inventoryMode: "billing_only" } })).toEqual({ catalogueEnabled: true, pickupEnabled: false });
    expect((await app.inject({ method: "GET", url: `/api/pharmacy/expiring?locationId=${f.locationId}`, headers: f.headers })).statusCode).toBe(409);
    const reports = await app.inject({ method: "GET", url: `/api/pharmacy/reports?locationId=${f.locationId}`, headers: f.headers });
    expect(reports.statusCode, reports.body).toBe(200);
    expect(reports.json().data.items.map((row: any) => row.kind)).toContain("sales");
    expect(reports.json().data.items.map((row: any) => row.kind)).not.toContain("stock");
  });

  it("rolls back an in-flight untracked sale when the branch mode changes before commit", async () => {
    const f = await fixture(); await settings(f, "billing_only");
    let reached = false, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), write = Location.findOneAndUpdate.bind(Location);
    const spy = vi.spyOn(Location, "findOneAndUpdate").mockImplementation(((filter: any, update: any, options: any) => {
      if (!reached && String(filter._id) === f.locationId && update.$inc?.__v === 1) { reached = true; return gate.then(() => (write as any)(filter, update, options)); }
      return (write as any)(filter, update, options);
    }) as any);
    const pending = Promise.resolve(save(f, f.input));
    try {
      await vi.waitFor(() => expect(reached).toBe(true));
      // Inject the committed configuration write directly: the API's required issuer/audit locks
      // also serialize settings with Save and must not be held behind this test's artificial gate.
      const changed = await Location.collection.updateOne({ _id: new mongoose.Types.ObjectId(f.locationId) }, { $set: { "pharmacyCapability.enabled": false, "pharmacyCapability.inventoryMode": "tracked", "pharmacyCapability.revision": 2 } });
      expect(changed.modifiedCount).toBe(1);
      release();
      const response = await pending; expect(response.statusCode, response.body).toBe(409);
    } finally { release(); spy.mockRestore(); }
    expect(await Invoice.countDocuments({ locationId: f.locationId })).toBe(0);
    expect(await PharmacyDispense.countDocuments({ locationId: f.locationId })).toBe(0);
    expect((await Medicine.findById(f.product.id))!.stockQuantity).toBe(0);
  });

  it("credits billing-only returns once without restocking, while old tracked supplies still return to quarantine", async () => {
    const f = await fixture(), tracked = await save(f, { ...f.input, expectedInventoryMode: "tracked", lines: [{ ...f.input.lines[0], medicineId: f.medicine.id }] });
    expect(tracked.statusCode, tracked.body).toBe(201); await settings(f, "billing_only");
    const untracked = await save(f, f.input); expect(untracked.statusCode, untracked.body).toBe(201);
    for (const [sale, trackedReturn] of [[untracked, false], [tracked, true]] as const) {
      const invoiceId = sale.json().data.invoiceId, path = `/api/pharmacy/invoices/${invoiceId}`, source = await app.inject({ method: "GET", url: `${path}/return-source?locationId=${f.locationId}`, headers: f.headers });
      expect(source.statusCode, source.body).toBe(200); const row = source.json().data.lines[0], before = await StockMovement.countDocuments({ locationId: f.locationId });
      const payload = { locationId: f.locationId, reason: "Goods physically returned", reviewReference: "Synthetic approval", confirmedQuarantine: true, lines: [{ sourceLineId: row.sourceLineId, sourceBatchId: row.sourceBatchId, quantity: 1, condition: "unopened" }] };
      const quote = await app.inject({ method: "POST", url: `${path}/returns/quote`, headers: f.headers, payload }); expect(quote.statusCode, quote.body).toBe(200);
      const reference = key(), commit = () => app.inject({ method: "POST", url: `${path}/returns`, headers: { ...f.headers, "idempotency-key": reference }, payload: quote.json().data.issueInput });
      const returned = await commit(); expect(returned.statusCode, returned.body).toBe(201); expect(returned.json().data.creditedPaise).toBe(1000);
      expect((await commit()).json().data.returnId).toBe(returned.json().data.returnId);
      expect(await StockMovement.countDocuments({ locationId: f.locationId })).toBe(before + (trackedReturn ? 1 : 0));
      const record = await PharmacyReturn.findById(returned.json().data.returnId);
      expect(Boolean(record!.lines[0].quarantineBatchId)).toBe(trackedReturn);
    }
    expect((await Medicine.findById(f.product.id))!.stockQuantity).toBe(0);
  });

  it("rechecks a catalogue price changed between its snapshot read and technical lock", async () => {
    const f = await fixture(); await settings(f, "billing_only");
    let reached = false, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), write = Medicine.collection.updateMany.bind(Medicine.collection);
    const spy = vi.spyOn(Medicine.collection, "updateMany").mockImplementation(((filter: any, update: any, options: any) => {
      if (!reached && filter._id?.$in?.some((id: unknown) => String(id) === f.product.id) && update.$inc?.__v === 1) { reached = true; return gate.then(() => (write as any)(filter, update, options)); }
      return (write as any)(filter, update, options);
    }) as any);
    const pending = Promise.resolve(save(f, f.input));
    try {
      await vi.waitFor(() => expect(reached).toBe(true));
      await Medicine.collection.updateOne({ _id: f.product._id }, { $set: { price: 11 } });
      release(); const response = await pending; expect(response.statusCode, response.body).toBe(409); expect(response.body).toContain("COUNTER_TOTAL_CHANGED");
    } finally { release(); spy.mockRestore(); }
    expect(await Invoice.countDocuments({ locationId: f.locationId })).toBe(0);
    expect((await Medicine.findById(f.product.id))!).toMatchObject({ stockQuantity: 0, stockRevision: 0, price: 11 });
  });

  it("rolls back the untracked source and technical lock if the required issued-supply audit fails", async () => {
    const f = await fixture(); await settings(f, "billing_only");
    const original = await Medicine.collection.findOne({ _id: f.product._id }), create = AuditLog.create.bind(AuditLog);
    const audit = vi.spyOn(AuditLog, "create").mockImplementation(((docs: any, ...args: any[]) => { if ((Array.isArray(docs) ? docs[0] : docs).action === "PHARMACY_COUNTER_INVOICE_ISSUED") throw Error("Synthetic required issue audit failure"); return (create as any)(docs, ...args); }) as any);
    try { expect((await save(f, f.input)).statusCode).toBe(500); } finally { audit.mockRestore(); }
    expect(await Invoice.countDocuments({ locationId: f.locationId })).toBe(0);
    expect(await PharmacyDispense.countDocuments({ locationId: f.locationId })).toBe(0);
    expect((await Medicine.collection.findOne({ _id: f.product._id }))!.__v).toBe(original!.__v);
  });

  it("enforces billing-supply MRP, expiry, retailNonLot classification, DPCO ceilings and return guards", async () => {
    const f = await fixture();
    await settings(f, "billing_only");
    const { PharmacyDpcoCeiling } = await import("../models/PharmacyDpcoCeiling.ts");
    await PharmacyDpcoCeiling.create({
      organizationId: f.organizationId,
      genericName: "Ceiling Salt",
      normalizedGenericName: "ceilingsalt",
      ceilingPricePaise: 500,
      gstRatePercent: 5,
      notificationRef: "NPPA-SO-BILL",
      effectiveFrom: "2025-01-01",
      active: true,
    });
    const supply = { batchNumber: "LOT-01", expiry: { precision: "month", value: "2099-12" }, mrpPaise: 600 };
    const overDpco = await app.inject({
      method: "POST",
      url: "/api/medicines",
      headers: f.headers,
      payload: { locationId: f.locationId, name: "ControlledMRP", genericName: "Ceiling Salt", gstRate: 5, price: 4, stockQuantity: 0, billingSupply: supply },
    });
    expect(overDpco.statusCode).toBe(409);

    const created = await app.inject({
      method: "POST",
      url: "/api/medicines",
      headers: f.headers,
      payload: { locationId: f.locationId, name: "Standard Item", genericName: "Synthetic", price: 10, stockQuantity: 0, unitDefinition: { baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 }, billingSupply: { batchNumber: "LOT-OK", expiry: { precision: "month", value: "2099-12" }, mrpPaise: 1200 } },
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().data.id;
    expect((await app.inject({ method: "PUT", url: `/api/medicines/${id}`, headers: f.headers, payload: { price: 15 } })).statusCode).toBe(409);
    expect((await app.inject({ method: "PUT", url: `/api/medicines/${id}`, headers: f.headers, payload: { billingSupply: { batchNumber: "LOT-EXPIRED", expiry: { precision: "month", value: "2020-01" }, mrpPaise: 1200 } } })).statusCode).toBe(409);

    const quick = await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales/quick-product",
      headers: f.headers,
      payload: {
        locationId: f.locationId,
        name: "Quick Non-Lot Comb",
        retailNonLot: true,
        price: 25,
        hsnCode: " 9615 ",
        gstRate: 12,
        taxTreatment: "taxable",
        unitDefinition: { baseUnit: "piece", packUnit: "piece", unitsPerPack: 1 },
        approveForSale: true,
        reviewReference: "Synthetic retail merchandise",
      },
    });
    expect(quick.statusCode, quick.body).toBe(201);
    const nonLotId = quick.json().data.medicine.id;
    expect((await app.inject({ method: "PUT", url: `/api/pharmacy/medicines/${nonLotId}/dispensing-classification`, headers: f.headers, payload: { expectedRevision: 1, scheduleType: "schedule_h", reviewReference: "Invalid reclass" } })).statusCode).toBe(409);
    const unlinked = await app.inject({
      method: "POST",
      url: "/api/pharmacy/returns/unlinked-expiry",
      headers: { ...f.headers, "idempotency-key": key() },
      payload: { locationId: f.locationId, confirmedQuarantine: true, reason: "Invalid batchless return", reviewReference: "Synthetic check", lines: [{ medicineId: nonLotId, batchNumber: "FAKE", expiry: { precision: "month", value: "2020-01" }, quantity: 1, creditPaise: 100, expectedStockRevision: 0 }] },
    });
    expect(unlinked.statusCode).toBe(409);

    const missingGenericMed = await app.inject({
      method: "POST",
      url: "/api/medicines",
      headers: f.headers,
      payload: { locationId: f.locationId, name: "Standard Without Generic", price: 15 },
    });
    expect(missingGenericMed.statusCode).toBe(400);

    const apiNonLot = await app.inject({
      method: "POST",
      url: "/api/medicines",
      headers: f.headers,
      payload: { locationId: f.locationId, name: "API Non-Lot Item", price: 15, retailNonLot: true, unitDefinition: { baseUnit: "piece", packUnit: "piece", unitsPerPack: 1 } },
    });
    expect(apiNonLot.statusCode, apiNonLot.body).toBe(201);
    expect(apiNonLot.json().data.genericName).toBe("API Non-Lot Item");
    expect((await settings(f, "tracked", 1)).statusCode).toBe(409);
  });
});
