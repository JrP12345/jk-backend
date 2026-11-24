import mongoose from "mongoose";
import { beforeAll, expect, it } from "vitest";
import { app } from "../index.ts";
import { pharmacyRetailFixture } from "./helpers/pharmacyRetailFixture.ts";
import { StockMovement } from "../models/StockMovement.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { stockVelocity } from "../services/PharmacyStockVelocity.ts";
beforeAll(async () => { await app.ready(); await Promise.all(Object.values(mongoose.models).map(model => model.init())); });
const now = new Date("2026-11-23T12:00:00Z"), date = (days: number) => new Date(now.getTime() - days * 86400000);
const baseline = { kind: "opening_baseline", revision: 0, beforeQuantity: 100, afterQuantity: 100, quantityDelta: 0, createdAt: date(200) };
const sale = { kind: "dispense", revision: 1, beforeQuantity: 100, afterQuantity: 90, quantityDelta: -10, createdAt: date(1) };
it("calculates gross supply and estimated cover from a complete chain without treating returns as negative demand", () => {
  const returned = { kind: "sales_return", revision: 2, beforeQuantity: 90, afterQuantity: 95, quantityDelta: 5, createdAt: now };
  expect(stockVelocity({ stockQuantity: 95, stockRevision: 2 }, [baseline, sale, returned], now, 90, 90, date(200))).toMatchObject({ dispensedUnits: 10, estimatedCoverDays: 810, trackingDays: 200, activity: "Slow: at least 90 days estimated cover" });
});
it("distinguishes no supply, recent receipts and shorter tracking windows", () => {
  expect(stockVelocity({ stockQuantity: 100, stockRevision: 0 }, [baseline], now, 90, 100, date(200))).toMatchObject({ dispensedUnits: 0, estimatedCoverDays: null, activity: "No recorded supply in window" });
  expect(stockVelocity({ stockQuantity: 100, stockRevision: 0 }, [baseline], now, 90, 100, date(10)).activity).toBe("Recent stock");
  expect(stockVelocity({ stockQuantity: 90, stockRevision: 1 }, [{ ...baseline, createdAt: date(10) }, sale], now, 90, 90, date(10))).toMatchObject({ dispensedUnits: 10, estimatedCoverDays: null, activity: "Tracking shorter than selected window" });
});
it.each(["absent", "revision", "balance", "baseline", "positive_supply", "time"])("keeps %s history unknown", reason => {
  const rows = [{ ...baseline }, { ...sale }]; if (reason === "revision") rows[1].revision = 3; if (reason === "balance") rows[1].beforeQuantity = 110; if (reason === "baseline") rows[0].kind = "receipt"; if (reason === "positive_supply") { rows[1].afterQuantity = 110; rows[1].quantityDelta = 10; } if (reason === "time") rows[1].createdAt = date(201);
  expect(stockVelocity({ stockQuantity: 90, stockRevision: 1 }, reason === "absent" ? [] : rows, now, 90, 90, date(200))).toMatchObject({ dispensedUnits: null, estimatedCoverDays: null, activity: "History needs review" });
});
it("exposes velocity through the authorized current-stock report and reviewed export", async () => {
  const f = await pharmacyRetailFixture(["PHARMACY_SELL", "PHARMACY_VIEW_REPORTS", "PHARMACY_VIEW_STOCK"]);
  const old = new Date(Date.now() - 200 * 86400000);
  await StockMovement.collection.updateMany({ medicineId: f.medicine._id }, { $set: { createdAt: old } }); await MedicineBatch.collection.updateMany({ medicineId: f.medicine._id }, { $set: { receivedAt: old } });
  const sold = await app.inject({ method: "POST", url: "/api/pharmacy/sales", headers: { ...f.headers, "idempotency-key": "velocity-sale-reference" }, payload: f.input }); expect(sold.statusCode, sold.body).toBe(201);
  const path = `/api/pharmacy/reports/stock_velocity?locationId=${f.locationId}&days=90`;
  const result = await app.inject({ method: "GET", url: path, headers: f.headers }); expect(result.statusCode, result.body).toBe(200); expect(result.json().data.rows[0]).toMatchObject({ units: 8, eligible: 8, dispensedUnits: 2, estimatedCoverDays: 360, activity: "Slow: at least 90 days estimated cover" });
  const exported = await app.inject({ method: "GET", url: path.replace("stock_velocity?", "stock_velocity/export?") + `&expectedDigest=${result.json().data.digest}`, headers: f.headers }); expect(exported.statusCode, exported.body).toBe(200); expect(exported.body).toContain("Recorded supply units in window");
});
