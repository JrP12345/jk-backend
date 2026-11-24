import crypto from "node:crypto";
import mongoose from "mongoose";
import { beforeAll, describe, expect, it } from "vitest";
import { app } from "../index.ts";
import { pharmacyRetailFixture } from "./helpers/pharmacyRetailFixture.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { capturedAcquisitionCost } from "../services/PharmacyProfitabilityReportService.ts";
import { accountingLedgers } from "../utilities/pharmacyAccountingExport.ts";
const key = () => crypto.randomUUID();
const grants = ["MANAGE_ORGANIZATION", "PHARMACY_VIEW_COST", "PHARMACY_VIEW_STOCK", "PHARMACY_VIEW_REPORTS", "PHARMACY_ADJUST_STOCK", "PHARMACY_SELL", "PHARMACY_COLLECT_PAYMENT", "PHARMACY_RETURN", "PHARMACY_APPROVE_REFUND"];
beforeAll(async () => { await app.ready(); await Promise.all(Object.values(mongoose.models).map(model => model.init())); });
const post = (f: { locationId: string; headers: Record<string, string> }, path: string, payload: object) => app.inject({ method: "POST", url: `/api/pharmacy/${path}`, headers: { ...f.headers, "idempotency-key": key() }, payload: { locationId: f.locationId, ...payload } });
const report = (f: { locationId: string; headers: Record<string, string> }, kind: string) => app.inject({ method: "GET", url: `/api/pharmacy/reports/${kind}?locationId=${f.locationId}`, headers: f.headers });
describe("Pharmacy owner reporting and comparison", () => {
  it("rounds combined captured fractions once, including zero cost and mixed denominators", () => {
    expect(capturedAcquisitionCost([{ quantity: 1, totalPaise: 1, receivedBaseUnits: 3 }, { quantity: 1, totalPaise: 1, receivedBaseUnits: 3 }])).toBe(1);
    expect(capturedAcquisitionCost([{ quantity: 2, totalPaise: 101, receivedBaseUnits: 10 }])).toBe(20);
    expect(capturedAcquisitionCost([{ quantity: 10, totalPaise: 0, receivedBaseUnits: 10 }])).toBe(0);
    expect(() => capturedAcquisitionCost([{ quantity: 1, totalPaise: 1, receivedBaseUnits: 0 }])).toThrow(/review/);
  });
  it("reports captured contribution, retains quarantined-return costs and excludes opening debts", async () => {
    const f = await pharmacyRetailFixture(grants), issued = await post(f, "sales", f.input); expect(issued.statusCode, issued.body).toBe(201);
    let response = await report(f, "gross_margin"); expect(response.statusCode, response.body).toBe(200);
    expect(response.json().data.rows).toHaveLength(1); expect(response.json().data.rows[0]).toMatchObject({ revenuePaise: 2000, costPaise: 20, marginPaise: 1980, review: "" });
    const invoiceId = issued.json().data.invoiceId, source = await app.inject({ method: "GET", url: `/api/pharmacy/invoices/${invoiceId}/return-source?locationId=${f.locationId}`, headers: f.headers });
    expect(source.statusCode, source.body).toBe(200);
    const row = source.json().data.lines[0];
    const quote = await post(f, `invoices/${invoiceId}/returns/quote`, { confirmedQuarantine: true, reason: "Customer return", reviewReference: "Synthetic return review", lines: [{ sourceLineId: row.sourceLineId, sourceBatchId: row.sourceBatchId, quantity: 1, condition: "unopened" }] });
    expect(quote.statusCode, quote.body).toBe(200);
    const returned = await post(f, `invoices/${invoiceId}/returns`, quote.json().data.issueInput); expect(returned.statusCode, returned.body).toBe(201);
    response = await report(f, "gross_margin"); expect(response.statusCode, response.body).toBe(200);
    expect(response.json().data.rows[0]).toMatchObject({ returnBasePaise: 1000, netRevenuePaise: 1000, costPaise: 20, marginPaise: 980 });
  });
  it("does not turn missing acquisition evidence into zero cost or leak it without cost permission", async () => {
    const f = await pharmacyRetailFixture(grants); expect((await post(f, "sales", f.input)).statusCode).toBe(201);
    await MedicineBatch.collection.updateOne({ medicineId: f.medicine._id }, { $unset: { costBasis: 1 } });
    const result = await report(f, "gross_margin"); expect(result.statusCode, result.body).toBe(200); expect(result.json().data.rows[0]).toMatchObject({ costPaise: null, marginPaise: null }); expect(result.json().data.totals.marginPaise).toBeNull();
    const viewer = await pharmacyRetailFixture(["PHARMACY_VIEW_REPORTS", "PHARMACY_SELL", "PHARMACY_RETURN"]); expect((await report(viewer, "gross_margin")).statusCode).toBe(403); expect((await report(viewer, "expiry_value")).statusCode).toBe(403);
  });
  it("keeps expiry exposure separate from actual disposal losses", async () => {
    const f = await pharmacyRetailFixture(grants);
    const risk = await report(f, "expiry_value"); expect(risk.statusCode, risk.body).toBe(200); expect(risk.json().data.rows).toEqual([]);
    const lot = (await MedicineBatch.findOne({ medicineId: f.medicine.id }))!;
    const adjustment = await post(f, "adjust-stock", { medicineId: f.medicine.id, batchId: lot.id, expectedQuantity: 10, expectedRevision: 1, newQuantity: 8, reason: "damaged", clientRequestId: key(), notes: "Synthetic physical disposal" });
    expect(adjustment.statusCode, adjustment.body).toBe(200);
    const losses = await report(f, "stock_losses"); expect(losses.statusCode, losses.body).toBe(200); expect(losses.json().data.rows[0]).toMatchObject({ reason: "damaged", units: 2, costPaise: 20 });
  });
  it("exports balanced, escaped accounting vouchers only after complete-source review", async () => {
    const f = await pharmacyRetailFixture(grants); expect((await post(f, "sales", f.input)).statusCode).toBe(201);
    const ledgers = { receivable: "Debtors & retail", sales: "Sales <pharmacy>", cgst: "CGST", sgst: "SGST", utgst: "UTGST", igst: "IGST", rounding: "Rounding" };
    const complete = await app.inject({ method: "GET", url: `/api/pharmacy/reports/tax/complete?locationId=${f.locationId}`, headers: f.headers }); expect(complete.statusCode, complete.body).toBe(200);
    const filters = { locationId: f.locationId, expectedDigest: complete.json().data.digest };
    const response = await post(f, "reports/tax/accounting-export", { filters, ledgers });
    // The export contract keeps its report filters nested, separate from party/write fields.
    expect(response.statusCode, response.body).toBe(400);
    const exported = await app.inject({ method: "POST", url: "/api/pharmacy/reports/tax/accounting-export", headers: f.headers, payload: { filters, ledgers } });
    expect(exported.statusCode, exported.body).toBe(200); expect(exported.body).toContain("Debtors &amp; retail"); expect(exported.body).toContain("Sales &lt;pharmacy&gt;"); expect(exported.body).toContain("<AMOUNT>-20.00</AMOUNT>"); expect(exported.body).toContain("<AMOUNT>20.00</AMOUNT>");
    expect(() => accountingLedgers({ ...ledgers, sales: ledgers.receivable })).toThrow(/separate ledger/);
  });
  it("compares only exact recorded identity and keeps other branches and costs private", async () => {
    const f = await pharmacyRetailFixture(grants); await Medicine.updateOne({ _id: f.medicine.id }, { $set: { strength: "10 mg", category: "tablet" } });
    const base = { locationId: f.locationId, genericName: "Synthetic", strength: "10 mg", category: "tablet" as const, stockQuantity: 0, price: 5, unitDefinition: { version: 1, baseUnit: "tablet" as const, packUnit: "strip" as const, unitsPerPack: 10 } };
    const matching = await Medicine.create({ ...base, name: "Other exact brand" }); await Medicine.create({ ...base, name: "Other strength", strength: "20 mg" }); await Medicine.create({ ...base, name: "Other form", category: "capsule" });
    const other = await pharmacyRetailFixture(grants); await Medicine.create({ ...base, locationId: other.locationId, name: "Foreign branch brand" });
    const result = await app.inject({ method: "GET", url: `/api/pharmacy/medicines/${f.medicine.id}/alternatives?locationId=${f.locationId}`, headers: f.headers });
    expect(result.statusCode, result.body).toBe(200); expect(result.json().data.items.map((row: any) => row.id)).toEqual([matching.id]); expect(result.body).not.toMatch(/purchaseCost|costBasis|Foreign branch/);
    expect((await app.inject({ method: "GET", url: `/api/pharmacy/medicines/${f.medicine.id}/alternatives?locationId=${other.locationId}`, headers: f.headers })).statusCode).toBeGreaterThanOrEqual(403);
  });
  it("restricts member pricing to owner changes and exposes the configured rate in customer search", async () => {
    const f = await pharmacyRetailFixture(grants), party = await PharmacyParty.create({ organizationId: f.organizationId, locationIds: [f.locationId], name: "Member", normalizedName: "member", kinds: ["customer"], address: "Synthetic customer address", email: "member@example.test", gstRegistration: "unregistered", revision: 0, createdBy: f.user.id, updatedBy: f.user.id });
    const body = { locationId: f.locationId, locationIds: [f.locationId], name: party.name, kinds: ["customer"], address: party.address, email: party.email, gstRegistration: "unregistered", archived: false, expectedRevision: 0, memberDiscountBps: 725 };
    const saved = await app.inject({ method: "PUT", url: `/api/pharmacy/parties/${party.id}`, headers: f.headers, payload: body }); expect(saved.statusCode, saved.body).toBe(200);
    const search = await app.inject({ method: "GET", url: `/api/pharmacy/sales/customers?locationId=${f.locationId}&search=Member`, headers: f.headers }); expect(search.json().data.items[0]).toMatchObject({ memberDiscountBps: 725 });
    const cashier = await pharmacyRetailFixture(["PHARMACY_PURCHASE"]); const forbidden = await app.inject({ method: "POST", url: "/api/pharmacy/parties", headers: { ...cashier.headers, "idempotency-key": key() }, payload: { ...body, locationId: cashier.locationId, locationIds: [cashier.locationId] } }); expect(forbidden.statusCode).toBe(403);
  });
});
