import mongoose from "mongoose";
import { additionalRetailProduct } from "./helpers/pharmacyRetailProduct.ts";
import { Location } from "../models/Location.ts";
import { beforeAll, expect, it, vi } from "vitest";
import { app } from "../index.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { StockMovement } from "../models/StockMovement.ts";
import { pharmacyRetailFixture } from "./helpers/pharmacyRetailFixture.ts";
import { createCounterStockPreparer, prepareCounterStock, dispenseMedicineFEFO, type CounterStockPreparation } from "../services/PharmacyInventoryService.ts";
import { withTransaction } from "../utilities/transaction.ts";
import { createCapturedLotValidator } from "../utilities/pharmacyLot.ts";

beforeAll(async () => { await app.ready(); await Promise.all(Object.values(mongoose.models).map(model => model.init())); });

it("consumes prepared stock only once and preserves its movement and lot allocation", async () => {
  const fixture = await pharmacyRetailFixture();
  await withTransaction(async session => {
    const medicine = (await Medicine.findById(fixture.medicine.id).session(session))!;
    const stock = await prepareCounterStock(medicine, fixture, 2, session, true);
    const result = await dispenseMedicineFEFO(medicine.id, fixture.locationId, 2, session, { dispensedBy: fixture.user.id }, stock.preparation);
    expect(result.dispensedBatches).toEqual(stock.selected.map(({ batch, quantity }) => ({ batchId: batch.id, batchNumber: batch.batchNumber, quantity })));
    await expect(dispenseMedicineFEFO(medicine.id, fixture.locationId, 2, session, undefined, stock.preparation)).rejects.toThrow(/preparation changed/);
  });
  expect((await Medicine.findById(fixture.medicine.id))!.stockQuantity).toBe(8);
  expect((await MedicineBatch.findOne({ medicineId: fixture.medicine.id }))!.quantity).toBe(8);
  expect(await StockMovement.countDocuments({ medicineId: fixture.medicine.id, kind: "dispense" })).toBe(1);
});

it.each(["quantity", "location", "medicine", "forged"])("rejects a mismatched %s before any stock delta", async mismatch => {
  const fixture = await pharmacyRetailFixture();
  await withTransaction(async session => {
    const medicine = (await Medicine.findById(fixture.medicine.id).session(session))!;
    const stock = await prepareCounterStock(medicine, fixture, 1, session, true);
    await expect(dispenseMedicineFEFO(mismatch === "medicine" ? new mongoose.Types.ObjectId().toString() : medicine.id,
      mismatch === "location" ? new mongoose.Types.ObjectId().toString() : fixture.locationId,
      mismatch === "quantity" ? 2 : 1, session, undefined, mismatch === "forged" ? {} as CounterStockPreparation : stock.preparation)).rejects.toThrow(/preparation changed/);
  });
  expect((await Medicine.findById(fixture.medicine.id))!.stockQuantity).toBe(10);
});

it("rejects evidence from an earlier transaction on the same session", async () => {
  const fixture = await pharmacyRetailFixture(), session = await mongoose.startSession();
  let preparation: CounterStockPreparation | undefined;
  try {
    await session.withTransaction(async () => {
      const medicine = (await Medicine.findById(fixture.medicine.id).session(session))!;
      preparation = (await prepareCounterStock(medicine, fixture, 1, session, true)).preparation;
    });
    await session.withTransaction(async () => {
      await expect(dispenseMedicineFEFO(fixture.medicine.id, fixture.locationId, 1, session, undefined, preparation)).rejects.toThrow(/preparation changed/);
    });
  } finally { await session.endSession(); }
  expect((await Medicine.findById(fixture.medicine.id))!.stockQuantity).toBe(10);
});

it("rechecks eligibility at allocation if prepared lots expire before mutation", async () => {
  const fixture = await pharmacyRetailFixture();
  await withTransaction(async session => {
    const medicine = (await Medicine.findById(fixture.medicine.id).session(session))!;
    const stock = await prepareCounterStock(medicine, fixture, 1, session, true);
    stock.selected[0].batch.expiryDate = new Date(0);
    await expect(dispenseMedicineFEFO(medicine.id, fixture.locationId, 1, session, undefined, stock.preparation)).rejects.toThrow();
  });
  expect((await MedicineBatch.findOne({ medicineId: fixture.medicine.id }))!.quantity).toBe(10);
});

it("memoizes only expiry arithmetic while still rejecting each corrupted snapshot", async () => {
  const fixture = await pharmacyRetailFixture(), lot = (await MedicineBatch.findOne({ medicineId: fixture.medicine.id }).lean())!;
  const validate = createCapturedLotValidator();
  expect(() => validate(lot, lot.unitSnapshot, fixture.organizationId)).not.toThrow();
  const invalid = [
    { ...lot, expirySnapshot: { ...lot.expirySnapshot, cutoff: new Date(0) } },
    { ...lot, expirySnapshot: { ...lot.expirySnapshot, timezone: "UTC" } },
    { ...lot, expirySnapshot: { ...lot.expirySnapshot, value: "2099-11" } },
    { ...lot, quantity: -1 }, { ...lot, sellingPricePaise: 500 },
    { ...lot, costBasis: { ...lot.costBasis, totalPaise: 500 } },
    { ...lot, unitSnapshot: { ...lot.unitSnapshot, version: 2 } },
    { ...lot, organizationId: new mongoose.Types.ObjectId() },
  ];
  for (const corrupt of invalid) expect(() => validate(corrupt, lot.unitSnapshot, fixture.organizationId)).toThrow(/review/);
  expect(() => validate(lot, lot.unitSnapshot, fixture.organizationId)).not.toThrow();
});

it("shares one complete stock read and one location pin across a multi-product transaction", async () => {
  const fixture = await pharmacyRetailFixture(), second = await additionalRetailProduct(fixture);
  await withTransaction(async session => {
    const medicines = await Medicine.find({ _id: { $in: [fixture.medicine.id, second.id] } }).session(session);
    const find = vi.spyOn(MedicineBatch, "find"), classify = vi.spyOn(Medicine, "findOne"), pin = vi.spyOn(Location, "findOneAndUpdate");
    try {
      const prepare = await createCounterStockPreparer(medicines, fixture, session, true);
      for (const medicine of medicines) {
        const stock = await prepare(medicine, 2);
        await dispenseMedicineFEFO(medicine.id, fixture.locationId, 2, session, { dispensedBy: fixture.user.id }, stock.preparation);
      }
      expect(find).toHaveBeenCalledTimes(1);
      expect(classify).not.toHaveBeenCalled();
      expect(pin).toHaveBeenCalledTimes(1);
    } finally { find.mockRestore(); classify.mockRestore(); pin.mockRestore(); }
  });
  expect((await Medicine.findById(fixture.medicine.id))!.stockQuantity).toBe(8);
  expect((await Medicine.findById(second.id))!.stockQuantity).toBe(8);
  expect(await StockMovement.countDocuments({ kind: "dispense", locationId: fixture.locationId })).toBe(2);
});

it("rejects a shared stock reader reused after its original transaction", async () => {
  const fixture = await pharmacyRetailFixture(), second = await additionalRetailProduct(fixture), session = await mongoose.startSession();
  let read!: Awaited<ReturnType<typeof createCounterStockPreparer>>, medicine!: InstanceType<typeof Medicine>;
  try {
    await session.withTransaction(async () => {
      const medicines = await Medicine.find({ _id: { $in: [fixture.medicine.id, second.id] } }).session(session);
      medicine = medicines[0]; read = await createCounterStockPreparer(medicines, fixture, session, true);
    });
    await session.withTransaction(async () => { await expect(read(medicine, 1)).rejects.toThrow(/stock read changed/); });
  } finally { await session.endSession(); }
});

it("falls back to complete per-product reads when the shared result reaches its bound", async () => {
  const fixture = await pharmacyRetailFixture(), second = await additionalRetailProduct(fixture);
  await withTransaction(async session => {
    const medicines = await Medicine.find({ _id: { $in: [fixture.medicine.id, second.id] } }).session(session);
    const lot = (await MedicineBatch.findOne({ medicineId: fixture.medicine.id }).session(session))!;
    // Simulate a truncated shared page without manufacturing thousands of stock lots.
    const find = vi.spyOn(MedicineBatch, "find");
    find.mockImplementationOnce(() => ({ sort: () => ({ limit: () => ({ session: async () => Array.from({ length: 5001 }, () => lot) }) }) }) as any);
    try {
      const prepare = await createCounterStockPreparer(medicines, fixture, session, true);
      for (const medicine of medicines) {
        const stock = await prepare(medicine, 2);
        expect(stock.selected.reduce((sum, row) => sum + row.quantity, 0)).toBe(2);
      }
      expect(find).toHaveBeenCalledTimes(3);
    } finally { find.mockRestore(); }
  });
});
