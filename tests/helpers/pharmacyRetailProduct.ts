import crypto from "node:crypto";
import mongoose from "mongoose";
import { Medicine } from "../../models/Medicine.ts";
import { receivePharmacyStock } from "../../services/PharmacyStockReceiptService.ts";
import type { pharmacyRetailFixture } from "./pharmacyRetailFixture.ts";

export async function additionalRetailProduct(fixture: Awaited<ReturnType<typeof pharmacyRetailFixture>>) {
  const source = (await Medicine.findById(fixture.medicine.id))!;
  const medicine = await Medicine.create({ ...source.toObject(), _id: new mongoose.Types.ObjectId(), name: "Second ordinary product", stockQuantity: 0, stockRevision: 0, stockLedgerStartedAt: undefined });
  const key = crypto.randomUUID();
  await receivePharmacyStock({ organizationId: fixture.organizationId, locationId: fixture.locationId, actorId: fixture.user.id }, key, {
    medicineId: medicine.id, locationId: fixture.locationId, kind: "opening", receiptLineId: key, expectedUnitVersion: 1,
    packs: 1, looseUnits: 0, batchNumber: "SECOND-BATCH", expiry: { precision: "month", value: "2099-12" }, purchaseTotalPaise: 101,
    sellingPricePaise: 1000, mrpPaise: 1200, openingSourceReference: "Synthetic opening count",
  });
  return (await Medicine.findById(medicine.id))!;
}
