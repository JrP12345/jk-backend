import crypto from "node:crypto";
import mongoose from "mongoose";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { app } from "../index.ts";
import { pharmacyRetailFixture as fixture } from "./helpers/pharmacyRetailFixture.ts";
import { Invoice } from "../models/Invoice.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { Location } from "../models/Location.ts";
import { Organization } from "../models/Organization.ts";
import { PharmacyOfflineAuthority } from "../models/PharmacyOfflineAuthority.ts";
import { PharmacyPaymentIntent } from "../models/PharmacyPaymentIntent.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import * as reports from "../services/PharmacyReportService.ts";
import { locationDateKey, locationDayRange } from "../utilities/locationTime.ts";

const grants = ["MANAGE_ORGANIZATION", "PHARMACY_VIEW_REPORTS", "PHARMACY_VIEW_COST", "PHARMACY_VIEW_STOCK", "PHARMACY_SELL", "PHARMACY_COLLECT_PAYMENT"];
beforeAll(async () => { await app.ready(); await Promise.all(Object.values(mongoose.models).map(model => model.init())); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
type Fixture = Awaited<ReturnType<typeof fixture>>;
const post = (f: Fixture, path: string, body: object) => app.inject({ method: "POST", url: `/api/pharmacy/${path}`, headers: { ...f.headers, "idempotency-key": crypto.randomUUID() }, payload: { locationId: f.locationId, ...body } });
const get = (f: Fixture, extra = "") => app.inject({ method: "GET", url: `/api/pharmacy/daily-overview?locationId=${f.locationId}${extra}`, headers: f.headers });
async function read(f: Fixture, extra = "") { const result = await get(f, extra); expect(result.statusCode, result.body).toBe(200); return result.json().data; }
async function customer(f: Fixture) { return PharmacyParty.create({ organizationId: f.organizationId, locationIds: [f.locationId], name: "Private customer", normalizedName: "private customer", address: "Private address", kinds: ["customer"], gstRegistration: "unregistered", createdBy: f.user.id, updatedBy: f.user.id }); }
const payment = (locationId: string, balance: number, entries: Array<{ componentId: string; amountPaise: number; paymentMethod: string; referenceNumber?: string }>) => ({ locationId, expectedPaymentRevision: 0, expectedBalancePaise: balance, manualConfirmed: true, cashTenderedPaise: entries.filter(row => row.paymentMethod === "cash").reduce((sum, row) => sum + row.amountPaise, 0), entries });
async function issue(f: Fixture, quantity = 2, party?: Awaited<ReturnType<typeof customer>>, entries?: Parameters<typeof payment>[2]) {
  const quote = await post(f, "sales/quote", { lines: [{ lineId: crypto.randomUUID(), medicineId: f.medicine.id, quantity, discountPaise: 0, expectedUnitVersion: 1 }], ...(party ? { customerId: party.id } : {}) });
  expect(quote.statusCode, quote.body).toBe(200); const input = quote.json().data.issueInput;
  const saved = await post(f, "sales", { ...input, ...(entries ? { payment: payment(f.locationId, input.expectedTotalPaise, entries) } : {}) });
  expect(saved.statusCode, saved.body).toBe(201); return saved.json().data;
}
it("separates local-day sales, older-debt collections, original credit and current dues without exposing customer records", async () => {
  const f = await fixture(grants), party = await customer(f), old = await issue(f, 2, party);
  const yesterday = new Date(Date.now() - 86400000), at = locationDayRange(locationDateKey(yesterday, "Asia/Kolkata"), "Asia/Kolkata").start;
  const oldIssuedAt = new Date(at.getTime() + 3600000);
  await Invoice.collection.updateOne({ _id: new mongoose.Types.ObjectId(old.invoiceId) }, { $set: { issuedAt: oldIssuedAt, "taxDocument.issuedAt": oldIssuedAt } });
  const oldCollection = await post(f, `invoices/${old.invoiceId}/collections`, payment(f.locationId, 2000, [{ componentId: "old-upi-component", amountPaise: 1000, paymentMethod: "upi", referenceNumber: "ACTUAL-OLDER-DEBT" }])); expect(oldCollection.statusCode, oldCollection.body).toBe(201);
  const partial = await issue(f, 2, party, [{ componentId: "part-cash", amountPaise: 500, paymentMethod: "cash" }, { componentId: "part-upi", amountPaise: 500, paymentMethod: "upi", referenceNumber: "ACTUAL-PART" }]);
  await issue(f, 1, undefined, [{ componentId: "cash-component", amountPaise: 1000, paymentMethod: "cash" }]);
  const result = await get(f); expect(result.statusCode, result.body).toBe(200); expect(result.headers["cache-control"]).toContain("no-store");
  const data = result.json().data;
  expect(data.sections.sales.values).toMatchObject({ bills: 2, grossSalesPaise: 3000, currentDuePaise: 1000 });
  expect(data.sections.collections.values).toEqual({ totalPaise: 3000, cashPaise: 1500, upiPaise: 1500, cardPaise: 0, receipts: 3 });
  expect(data.sections.margin.values).toMatchObject({ contributionPaise: 2970, costPaise: 30, netRevenuePaise: 3000, unknownBills: 0 });
  expect(data.sections.newCredit.values).toEqual({ amountPaise: 1000, bills: 1, unknownBills: 0 });
  expect(data.sections.customerDues.values.duePaise).toBe(2000);
  expect(result.body).not.toMatch(/Private customer|Private address|ACTUAL-OLDER-DEBT|purchaseCost|keyId|authorityId/);
  const more = await post(f, `invoices/${partial.invoiceId}/collections`, { ...payment(f.locationId, 1000, [{ componentId: "later-card", amountPaise: 1000, paymentMethod: "card", referenceNumber: "ACTUAL-LATER" }]), expectedPaymentRevision: 1 }); expect(more.statusCode, more.body).toBe(201);
  const after = await read(f); expect(after.sections.newCredit.values.amountPaise).toBe(1000); expect(after.sections.customerDues.values.duePaise).toBe(1000); expect(after.sections.collections.values.cardPaise).toBe(1000);
  expect((await Invoice.findById(partial.invoiceId))!.creditAtIssuePaise).toBe(1000);
  await expect(Invoice.updateOne({ _id: partial.invoiceId }, { $set: { creditAtIssuePaise: 0 } })).rejects.toThrow();
});
it("leaves uncaptured original credit and missing acquisition cost unknown instead of guessing from present balances", async () => {
  const f = await fixture(grants), party = await customer(f), sale = await issue(f, 2, party);
  await Invoice.collection.updateOne({ _id: new mongoose.Types.ObjectId(sale.invoiceId) }, { $unset: { creditAtIssuePaise: 1 } });
  await MedicineBatch.collection.updateOne({ medicineId: f.medicine._id }, { $unset: { costBasis: 1 } });
  const data = await read(f); expect(data.sections.newCredit).toMatchObject({ state: "ready", values: { amountPaise: null, bills: null, unknownBills: 1 } });
  expect(data.sections.margin).toMatchObject({ state: "ready", values: { contributionPaise: null, costPaise: null, unknownBills: 1 } });
  expect(data.sections.sales.values.grossSalesPaise).toBe(2000);
});
it("returns legitimate empty totals but never grants financial or cost access through overview permission", async () => {
  const owner = await fixture(grants), data = await read(owner);
  expect(data.sections.sales.values).toMatchObject({ bills: 0, grossSalesPaise: 0 }); expect(data.sections.newCredit.values).toEqual({ amountPaise: 0, bills: 0, unknownBills: 0 });
  const viewer = await fixture(["PHARMACY_VIEW_REPORTS", "PHARMACY_VIEW_STOCK"]), restricted = await read(viewer);
  for (const key of ["sales", "collections", "returns", "margin", "customerDues", "supplierDues", "cashMovements", "newCredit"]) expect(restricted.sections[key]).toMatchObject({ state: "restricted", values: null, items: [] });
  expect(restricted.paymentReview).toBeNull(); expect(restricted.sections.stock.state).toBe("ready");
  const salesOnly = await fixture(["PHARMACY_VIEW_REPORTS", "PHARMACY_SELL"]), limited = await read(salesOnly);
  expect(limited.sections.sales.state).toBe("ready"); expect(limited.sections.margin.state).toBe("restricted"); expect(limited.sections.cashMovements.state).toBe("restricted");
});
it("rejects other tenants, missing report authority, future/invalid dates and extra request fields", async () => {
  const f = await fixture(grants), outsider = await fixture(grants), seller = await fixture(["PHARMACY_SELL"]);
  expect((await app.inject({ method: "GET", url: `/api/pharmacy/daily-overview?locationId=${outsider.locationId}`, headers: f.headers })).statusCode).toBeGreaterThanOrEqual(400);
  expect((await get(seller)).statusCode).toBe(403);
  for (const extra of ["&date=2026-02-30", "&date=2099-01-01", "&date[]=2026-11-22", "&snapshotAt=2020-01-01", "&limit=1"]) expect((await get(f, extra)).statusCode).toBe(400);
  await Organization.collection.updateOne({ _id: new mongoose.Types.ObjectId(f.organizationId) }, { $set: { currency: "USD" } }); expect((await get(f)).statusCode).toBe(409);
});
it("uses one consistent database snapshot even if a sale commits while the overview is being assembled", async () => {
  const f = await fixture(grants); await Medicine.updateOne({ _id: f.medicine.id }, { $set: { reorderLevel: 5 } }); await issue(f);
  const original = reports.readPharmacyReport; let committed = false;
  vi.spyOn(reports, "readPharmacyReport").mockImplementation(async (...args) => {
    const page = await original(...args);
    if (!committed && args[1] === "sales") {
      committed = true;
      await (mongoose as any).transactionAsyncLocalStorage.exit(() => issue(f, 6));
    }
    return page;
  });
  const data = await read(f); expect(committed).toBe(true); expect((await Medicine.findById(f.medicine.id))!.stockQuantity).toBe(2);
  expect(data.sections.sales.values.bills).toBe(1); expect(data.sections.stock.values.lowPhysicalProducts).toBe(0); expect(data.sections.margin.values.costPaise).toBe(20);
});
it("shows a section failure without presenting a truncated report as a complete daily total", async () => {
  const f = await fixture(grants); await issue(f); const original = reports.readPharmacyReport;
  vi.spyOn(reports, "readPharmacyReport").mockImplementation((...args) => args[1] === "sales" ? Promise.reject(new CommandError(409, "Complete report exceeds its safe read budget")) : original(...args));
  const data = await read(f); expect(data.sections.sales).toMatchObject({ state: "unavailable", values: null }); expect(data.sections.collections.state).toBe("ready"); expect(data.sections.newCredit).toMatchObject({ state: "unavailable", values: null });
});
it("keeps historical-day sales separate from current stock/dues and respects branch-local midnight", async () => {
  const f = await fixture(grants), party = await customer(f), sale = await issue(f, 2, party);
  await Location.updateOne({ _id: f.locationId }, { $set: { timezone: "America/Los_Angeles" } });
  const today = locationDateKey(new Date(), "America/Los_Angeles"), start = locationDayRange(today, "America/Los_Angeles").start;
  const issuedAt = new Date(start.getTime() - 1);
  await Invoice.collection.updateOne({ _id: new mongoose.Types.ObjectId(sale.invoiceId) }, { $set: { issuedAt, "taxDocument.issuedAt": issuedAt } });
  const data = await read(f); expect(data.timezone).toBe("America/Los_Angeles"); expect(data.period.start).toBe(start.toISOString()); expect(data.sections.sales.values.bills).toBe(0); expect(data.sections.customerDues.values.duePaise).toBe(2000);
  const yesterday = locationDateKey(new Date(start.getTime() - 1), "America/Los_Angeles"), previous = await read(f, `&date=${yesterday}`); expect(previous.date).toBe(yesterday); expect(previous.sections.sales.values.bills).toBe(1); expect(previous.sections.newCredit.values.amountPaise).toBe(2000);
});
it("reports period return credits separately from the contribution cohort and actual refunds", async () => {
  const f = await fixture(grants), saved = await issue(f);
  const source = await app.inject({ method: "GET", url: `/api/pharmacy/invoices/${saved.invoiceId}/return-source?locationId=${f.locationId}`, headers: f.headers }); expect(source.statusCode, source.body).toBe(200);
  const line = source.json().data.lines[0], quote = await post(f, `invoices/${saved.invoiceId}/returns/quote`, { confirmedQuarantine: true, reason: "Customer return", reviewReference: "Daily overview return", lines: [{ sourceLineId: line.sourceLineId, sourceBatchId: line.sourceBatchId, quantity: 1, condition: "unopened" }] }); expect(quote.statusCode, quote.body).toBe(200);
  const returned = await post(f, `invoices/${saved.invoiceId}/returns`, quote.json().data.issueInput); expect(returned.statusCode, returned.body).toBe(201);
  const data = await read(f); expect(data.sections.sales.values.grossSalesPaise).toBe(2000); expect(data.sections.returns.values.creditsPaise).toBe(1000); expect(data.sections.margin.values.contributionPaise).toBe(980); expect(data.sections.cashMovements.values.refundsPaise).toBe(0);
});
it("warns about an expired open local session and unposted provider captures without exposing credentials or mutating records", async () => {
  const f = await fixture(grants), saved = await issue(f), now = new Date(), authorityId = crypto.randomUUID();
  await PharmacyOfflineAuthority.create({ authorityId, organizationId: f.organizationId, locationId: f.locationId, actorId: f.user.id, actorAuthVersion: f.user.authVersion || 0, drawerId: new mongoose.Types.ObjectId(), deviceId: crypto.randomUUID(), enrollmentId: crypto.randomUUID(), requestHash: "synthetic", reviewReference: "Synthetic local session", state: "held", revision: 1, firstSequence: 1, lastSequence: 10, importedSequence: 0, validFrom: new Date(now.getTime() - 86400000), validUntil: new Date(now.getTime() - 1), checkoutActivatedAt: new Date(now.getTime() - 3600000), inventoryMode: "tracked", payload: "synthetic", signature: "synthetic", signingKeyId: "synthetic", signingPublicKey: { kty: "RSA" } });
  await PharmacyPaymentIntent.create({ organizationId: f.organizationId, locationId: f.locationId, invoiceId: saved.invoiceId, actorId: f.user.id, amountPaise: 2000, currency: "INR", paymentRevision: 0, keyId: "private-key-id", secretCiphertext: "private-secret", webhookCiphertext: "private-webhook", state: "captured", requestKey: crypto.randomUUID() });
  const before = await AuditLog.countDocuments({ organizationId: f.organizationId }), data = await read(f);
  expect(data.coverage).toEqual({ source: "cloud", offlineSession: "expired" }); expect(data.paymentReview).toBe(1); expect(data.sections.collections.values.totalPaise).toBe(0);
  expect(JSON.stringify(data)).not.toMatch(/private-secret|private-key-id|private-webhook|authorityId|actorId/); expect(await AuditLog.countDocuments({ organizationId: f.organizationId })).toBe(before); expect(await Invoice.countDocuments({ locationId: f.locationId })).toBe(1);
});
it("does not invent tracked stock at a billing-only branch", async () => {
  const f = await fixture(grants); await Location.updateOne({ _id: f.locationId }, { $set: { "pharmacyCapability.inventoryMode": "billing_only" } });
  const data = await read(f); expect(data.sections.stock).toMatchObject({ state: "not_tracked", values: null, items: [] });
});
