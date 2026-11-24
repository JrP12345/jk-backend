import crypto from "node:crypto";
import mongoose from "mongoose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { app } from "../index.ts";
import { seedPharmacyDemo, demoMedicineId, DEMO_SOURCE, demoProducts } from "../scripts/seed-pharmacy-demo.ts";
import { pharmacyRetailFixture } from "./helpers/pharmacyRetailFixture.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { StockMovement } from "../models/StockMovement.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { Location } from "../models/Location.ts";
import { User } from "../models/User.ts";
import { OrgMember } from "../models/OrgMember.ts";

beforeAll(async () => { await app.ready(); await Promise.all(Object.values(mongoose.models).map(model => model.init())); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

async function fixture() {
  const f = await pharmacyRetailFixture(["VIEW_LOCATIONS", "PHARMACY_SELL"]);
  const admin = await User.create({ name: "Demo setup administrator", email: `${crypto.randomUUID()}@example.test`, role: "admin" });
  await OrgMember.create({ organizationId: f.organizationId, userId: admin.id, role: "admin" });
  vi.stubEnv("NODE_ENV", "development");
  return { ...f, scope: { organizationId: f.organizationId, locationId: f.locationId, actorId: admin.id, confirmedDatabase: mongoose.connection.name! } };
}
const filter = (locationId: string) => ({ locationId, "catalogueSource.provider": DEMO_SOURCE });

describe("Additive development pharmacy examples", () => {
  it("previews without writes and refuses wrong database, foreign branch, unauthorized actor and production", async () => {
    const f = await fixture(), foreign = await fixture();
    const before = await AuditLog.countDocuments();
    const preview = await seedPharmacyDemo(f.scope);
    expect(preview).toMatchObject({ preview: true, databaseChanged: false, inventoryMode: "tracked" });
    expect(preview.products).toHaveLength(12);
    expect(await Medicine.countDocuments(filter(f.locationId))).toBe(0);
    expect(await AuditLog.countDocuments()).toBe(before);
    await expect(seedPharmacyDemo({ ...f.scope, confirmedDatabase: "wrong" }, true)).rejects.toThrow(/exact connected/);
    await expect(seedPharmacyDemo({ ...f.scope, locationId: foreign.locationId }, true)).rejects.toThrow(/owned branch/);
    await expect(seedPharmacyDemo({ ...f.scope, actorId: f.user.id }, true)).rejects.toThrow(/administrator/);
    vi.stubEnv("NODE_ENV", "production");
    await expect(seedPharmacyDemo(f.scope, true)).rejects.toThrow(/NODE_ENV=development/);
    expect(await Medicine.countDocuments(filter(f.locationId))).toBe(0);
  });

  it("creates real opening lots and ledgers, supports counter quote and preserves stock after sale and repeat", async () => {
    const f = await fixture(), original = await Medicine.findById(f.medicine.id).lean();
    expect(await seedPharmacyDemo(f.scope, true)).toMatchObject({ created: 12, existing: 0 });
    for (const product of demoProducts) {
      const id = demoMedicineId(f.locationId, product.sku), medicine = await Medicine.findById(id).lean();
      const batches = await MedicineBatch.find({ medicineId: id }).lean(), movements = await StockMovement.find({ medicineId: id }).lean();
      const total = product.lots.reduce((sum, lot) => sum + lot.quantity, 0);
      expect(medicine).toMatchObject({ name: product.name, stockQuantity: total, barcodes: [`EKTEST1-${product.sku}`] });
      expect(batches.reduce((sum, lot) => sum + lot.quantity, 0)).toBe(total);
      expect(movements.reduce((sum, row) => sum + row.quantityDelta, 0)).toBe(total);
      expect(batches).toHaveLength(product.lots.length);
      for (const batch of batches) expect(batch).toMatchObject({ lotVersion: 1, receiptKind: "opening", unitSnapshot: { unitsPerPack: product.unitsPerPack } });
    }
    expect(await Medicine.findById(f.medicine.id).lean()).toEqual(original);
    const quote = (sku: string, quantity: number) => app.inject({ method: "POST", url: "/api/pharmacy/sales/quote", headers: f.headers,
      payload: { locationId: f.locationId, lines: [{ lineId: crypto.randomUUID(), medicineId: String(demoMedicineId(f.locationId, sku)), quantity, expectedUnitVersion: 1, discountPaise: 0 }] } });
    const cotton = await quote("COTTON", 3); expect(cotton.statusCode, cotton.body).toBe(200);
    expect(cotton.json().data.issueInput.expectedTotalPaise).toBe(4500);
    const fefo = await quote("FEFO", 25); expect(fefo.statusCode, fefo.body).toBe(200);
    expect(fefo.json().data.issueInput.expectedTotalPaise).toBe(5100);
    for (const sku of ["EMPTY", "HOLD", "REVIEW"]) { const blocked = await quote(sku, 1); expect(blocked.statusCode, `${sku}: ${blocked.body}`).toBe(409); }
    const sold = await app.inject({ method: "POST", url: "/api/pharmacy/sales", headers: { ...f.headers, "idempotency-key": crypto.randomUUID() }, payload: cotton.json().data.issueInput });
    expect(sold.statusCode, sold.body).toBe(201);
    const cottonId = demoMedicineId(f.locationId, "COTTON");
    await Medicine.updateOne({ _id: cottonId }, { $set: { name: "TEST Edited Cotton", price: 17 } });
    const beforeRepeat = await Medicine.findById(cottonId).lean(), batchCount = await MedicineBatch.countDocuments(), ledgerCount = await StockMovement.countDocuments(), auditCount = await AuditLog.countDocuments();
    expect(beforeRepeat?.stockQuantity).toBe(37);
    expect(await seedPharmacyDemo(f.scope, true)).toMatchObject({ created: 0, existing: 12 });
    expect(await Medicine.findById(cottonId).lean()).toEqual(beforeRepeat);
    expect(await MedicineBatch.countDocuments()).toBe(batchCount);
    expect(await StockMovement.countDocuments()).toBe(ledgerCount);
    expect(await AuditLog.countDocuments()).toBe(auditCount);
    expect(await Medicine.countDocuments(filter(f.locationId))).toBe(12);
  });

  it("rolls product, lots and movements back together if receipt persistence fails", async () => {
    const f = await fixture(), before = await AuditLog.countDocuments();
    vi.spyOn(StockMovement, "create").mockRejectedValueOnce(new Error("Synthetic ledger failure"));
    await expect(seedPharmacyDemo(f.scope, true)).rejects.toThrow("Synthetic ledger failure");
    const id = demoMedicineId(f.locationId, "COTTON");
    expect(await Medicine.findById(id)).toBeNull();
    expect(await MedicineBatch.countDocuments({ medicineId: id })).toBe(0);
    expect(await StockMovement.countDocuments({ medicineId: id })).toBe(0);
    expect(await AuditLog.countDocuments()).toBe(before);
  });

  it("refuses disabled branches and active offline ownership", async () => {
    const f = await fixture();
    await Location.updateOne({ _id: f.locationId }, { $set: { "pharmacyCapability.enabled": false } });
    await expect(seedPharmacyDemo(f.scope, true)).rejects.toThrow(/Enable this branch/);
    await Location.updateOne({ _id: f.locationId }, { $set: { "pharmacyCapability.enabled": true, pharmacyOfflineOwner: crypto.randomUUID() } });
    await expect(seedPharmacyDemo(f.scope, true)).rejects.toThrow(/offline billing ownership/);
    expect(await Medicine.countDocuments(filter(f.locationId))).toBe(0);
  });

  it("adds products without artificial physical stock in billing-only mode", async () => {
    const f = await fixture();
    await Location.updateOne({ _id: f.locationId }, { $set: { "pharmacyCapability.inventoryMode": "billing_only" } });
    const beforeBatches = await MedicineBatch.countDocuments(), beforeMovements = await StockMovement.countDocuments();
    expect(await seedPharmacyDemo(f.scope, true)).toMatchObject({ created: 12, inventoryMode: "billing_only" });
    const products = await Medicine.find(filter(f.locationId)).lean();
    expect(products).toHaveLength(12);
    expect(products.every(product => product.stockQuantity === 0 && product.billingSupply?.batchNumber.startsWith("TEST-"))).toBe(true);
    expect(await MedicineBatch.countDocuments()).toBe(beforeBatches);
    expect(await StockMovement.countDocuments()).toBe(beforeMovements);
  });
});
