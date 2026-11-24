import { AuditLog } from "../models/AuditLog.ts";
import crypto from "node:crypto";
import mongoose from "mongoose";
import { beforeAll, expect, it } from "vitest";
import { app } from "../index.ts";
import { pharmacyRetailFixture as fixture } from "./helpers/pharmacyRetailFixture.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { Invoice } from "../models/Invoice.ts";
import { InvoiceCollectionReceipt } from "../models/InvoiceCollectionReceipt.ts";
import { StockMovement } from "../models/StockMovement.ts";
import { pharmacyPurchaseFixture } from "./helpers/pharmacyPurchaseFixture.ts";

beforeAll(async () => { await app.ready(); await Promise.all(Object.values(mongoose.models).map(model => model.init())); });
type Fixture = Awaited<ReturnType<typeof fixture>>;
const post = (f: Fixture, path: string, payload: object, key = crypto.randomUUID()) => app.inject({ method: "POST", url: `/api/pharmacy/${path}`, headers: { ...f.headers, "idempotency-key": key }, payload });

it("prevents hiding physical or unreconciled lot stock and retains a zero-stock product's history", async () => {
  const f = await fixture(["MANAGE_MEDICINES"]);
  const archive = () => app.inject({ method: "DELETE", url: `/api/medicines/${f.medicine.id}`, headers: f.headers });
  expect((await archive()).statusCode).toBe(409);
  await Medicine.updateOne({ _id: f.medicine.id }, { $set: { stockQuantity: 0 } });
  expect((await archive()).statusCode).toBe(409);
  await MedicineBatch.updateMany({ medicineId: f.medicine.id }, { $set: { quantity: 0, status: "depleted" } });
  expect((await archive()).statusCode).toBe(200);
  expect((await Medicine.findById(f.medicine.id))?.deletedAt).toBeTruthy();
  expect(await StockMovement.countDocuments({ medicineId: f.medicine.id })).toBeGreaterThan(0);
});

it("creates a branch-local customer with narrow permission, safe retry and explicit duplicate confirmation", async () => {
  const f = await fixture(["PHARMACY_SELL", "PHARMACY_MANAGE_CUSTOMERS"]), foreign = await fixture(["PHARMACY_MANAGE_CUSTOMERS"]);
  const body = { locationId: f.locationId, name: "Retail customer", address: "Actual retail address", phone: "+91 99999 00000" }, key = crypto.randomUUID();
  const saved = await post(f, "sales/customers", body, key); expect(saved.statusCode, saved.body).toBe(201);
  expect(saved.json().data.phone).toBe("9999900000");
  expect((await post(f, "sales/customers", body, key)).json().data.id).toBe(saved.json().data.id);
  const duplicate = await post(f, "sales/customers", body); expect(duplicate.statusCode, duplicate.body).toBe(409);
  expect(duplicate.json().details || duplicate.json().data?.details).toBeDefined();
  expect(await PharmacyParty.countDocuments({ organizationId: f.organizationId })).toBe(1);
  expect((await post(f, "sales/customers", { ...body, name: "Another family member", createSeparateConfirmed: true })).statusCode).toBe(201);
  expect((await post(foreign, "sales/customers", body)).statusCode).toBe(404);
  expect((await post(f, "sales/customers", { ...body, kinds: ["supplier"] })).statusCode).toBe(400);
  const denied = await fixture(["PHARMACY_SELL"]);
  expect((await post(denied, "sales/customers", { ...body, locationId: denied.locationId })).statusCode).toBe(403);
});

it("grants financial readers access without enabling stock, purchase, sale or payment writes", async () => {
  const f = await fixture(["PHARMACY_VIEW_SALES", "PHARMACY_VIEW_PURCHASES", "PHARMACY_VIEW_FINANCE", "PHARMACY_VIEW_REPORTS"]);
  const caps = await app.inject({ method: "GET", url: `/api/pharmacy/locations/${f.locationId}/capabilities`, headers: f.headers });
  expect(caps.statusCode, caps.body).toBe(200);
  expect(caps.json().data.actions).toMatchObject({ viewSales: true, viewPurchases: true, viewReturns: true, viewSettlements: true, sell: false, collect: false, managePurchases: false, processReturn: false, settle: false });
  for (const path of ["sales", "purchases", "settlements/customer_refund"]) expect((await post(f, path, { locationId: f.locationId })).statusCode).toBe(403);
  expect((await app.inject({ method: "GET", url: `/api/pharmacy/invoices?locationId=${f.locationId}`, headers: f.headers })).statusCode).toBe(200);
});

it("atomically saves split part payment for a recorded customer and replays without double billing", async () => {
  const f = await fixture(["PHARMACY_SELL", "PHARMACY_COLLECT_PAYMENT"]);
  const customer = await PharmacyParty.create({ organizationId: f.organizationId, locationIds: [f.locationId], name: "Credit customer", normalizedName: "credit customer", address: "Actual address", kinds: ["customer"], gstRegistration: "unregistered", createdBy: f.user.id, updatedBy: f.user.id });
  const quote = await post(f, "sales/quote", { locationId: f.locationId, customerId: customer.id, lines: f.input.lines.map(({ expectedStockRevision: _revision, ...line }) => line) });
  expect(quote.statusCode, quote.body).toBe(200);
  const input = { ...quote.json().data.issueInput, includeDocument: true, payment: { locationId: f.locationId, expectedPaymentRevision: 0, expectedBalancePaise: 2000, manualConfirmed: true, cashTenderedPaise: 1000,
    entries: [{ componentId: crypto.randomUUID(), amountPaise: 500, paymentMethod: "cash" }, { componentId: crypto.randomUUID(), amountPaise: 700, paymentMethod: "upi", referenceNumber: "VERIFIED-RECEIPT" }] } };
  const key = crypto.randomUUID(), saved = await post(f, "sales", input, key); expect(saved.statusCode, saved.body).toBe(201);
  expect(saved.json().data).toMatchObject({ status: "partially_paid", collection: { collectedPaise: 1200, balancePaise: 800, cashChangePaise: 500 }, document: { status: "partially_paid", amountPaid: 12, balanceDue: 8 } });
  expect((await post(f, "sales", input, key)).json().data.invoiceId).toBe(saved.json().data.invoiceId);
  expect(await Invoice.countDocuments({ organizationId: f.organizationId })).toBe(1);
  expect(await InvoiceCollectionReceipt.countDocuments({ organizationId: f.organizationId })).toBe(1);
  expect((await Medicine.findById(f.medicine.id))?.stockQuantity).toBe(8);
  const anonymous = { ...input, customerId: undefined, expectedCustomerRevision: undefined };
  expect((await post(f, "sales", anonymous)).statusCode).toBe(400);
});

it("blocks archive while an empty product remains on an unresolved purchase", async () => {
  const f = await pharmacyPurchaseFixture(["PHARMACY_PURCHASE", "MANAGE_MEDICINES"]);
  const result = await app.inject({ method: "DELETE", url: `/api/medicines/${f.medicine.id}`, headers: f.headers });
  expect(result.statusCode, result.body).toBe(409);
  expect(result.body).toContain("purchase");
  expect((await Medicine.findById(f.medicine.id))?.deletedAt).toBeNull();
});

it("provides reconciled batch counts without exposing acquisition cost to a stock reader", async () => {
  const f = await fixture(["PHARMACY_VIEW_STOCK"]), foreign = await fixture(["PHARMACY_VIEW_STOCK"]);
  const read = (headers = f.headers) => app.inject({ method: "GET", url: `/api/pharmacy/medicines/${f.medicine.id}/stock-state?locationId=${f.locationId}`, headers });
  const result = await read(); expect(result.statusCode, result.body).toBe(200);
  expect(result.json().data).toMatchObject({ stockQuantity: 10, stockRevision: 1, totals: { saleable: 10, quarantined: 0, expired: 0, held: 0 } });
  expect(result.body).not.toMatch(/purchaseCost|costBasis/);
  expect((await read(foreign.headers)).statusCode).toBe(404);
  await Medicine.updateOne({ _id: f.medicine.id }, { $set: { stockQuantity: 11 } });
  expect((await read()).json().data).toMatchObject({ totals: null, review: expect.stringContaining("need review") });
});

it("only permits referenced disposal of quarantined returned stock, retains quarantine and recovers once", async () => {
  const f = await fixture(["PHARMACY_SELL", "PHARMACY_RETURN", "PHARMACY_APPROVE_REFUND", "PHARMACY_ADJUST_STOCK", "PHARMACY_VIEW_STOCK"]);
  const sale = await post(f, "sales", f.input); expect(sale.statusCode, sale.body).toBe(201);
  const id = sale.json().data.invoiceId;
  const source = await app.inject({ method: "GET", url: `/api/pharmacy/invoices/${id}/return-source?locationId=${f.locationId}`, headers: f.headers });
  const line = source.json().data.lines[0];
  const preview = await post(f, `invoices/${id}/returns/quote`, { locationId: f.locationId, reason: "Actual return", reviewReference: "Actual physical review", confirmedQuarantine: true,
    lines: [{ sourceLineId: line.sourceLineId, sourceBatchId: line.sourceBatchId, quantity: 1, condition: "damaged" }] });
  expect(preview.statusCode, preview.body).toBe(200);
  const returned = await post(f, `invoices/${id}/returns`, preview.json().data.issueInput); expect(returned.statusCode, returned.body).toBe(201);
  const lot = await MedicineBatch.findOne({ medicineId: f.medicine.id, status: "quarantined" }), medicine = await Medicine.findById(f.medicine.id), key = crypto.randomUUID();
  const body = { medicineId: f.medicine.id, batchId: lot!.id, newQuantity: 0, expectedQuantity: 1, expectedRevision: medicine!.stockRevision, clientRequestId: key, reason: "physical_audit", notes: "Actual disposal record" };
  expect((await post(f, "adjust-stock", body)).statusCode).toBe(409);
  const saved = await post(f, "adjust-stock", { ...body, reason: "damaged" }); expect(saved.statusCode, saved.body).toBe(200);
  expect((await MedicineBatch.findById(lot!.id))).toMatchObject({ quantity: 0, status: "quarantined" });
  expect((await Medicine.findById(f.medicine.id))?.stockQuantity).toBe(8);
  const recovered = await app.inject({ method: "GET", url: `/api/pharmacy/medicines/${f.medicine.id}/stock-adjustments/${key}?locationId=${f.locationId}`, headers: f.headers });
  expect(recovered.statusCode, recovered.body).toBe(200);
  expect(recovered.json().data.movement._id).toBe(saved.json().data.movement._id);
});

async function creditCustomer(f: Fixture, policy: { limitPaise?: number; termsDays?: number; blockOverdue: boolean }) {
  return PharmacyParty.create({ organizationId: f.organizationId, locationIds: [f.locationId], name: "Actual credit customer", normalizedName: "actual credit customer", address: "Actual address", kinds: ["customer"], gstRegistration: "unregistered", creditPolicy: policy, createdBy: f.user.id, updatedBy: f.user.id });
}
const creditInput = (f: Fixture, customerId: string) => ({ ...f.input, customerId, expectedCustomerRevision: 0, confirmationMode: "current_total", expectedProfileRevision: undefined, expectedQuoteHash: undefined, lines: f.input.lines.map(line => ({ ...line, lineId: crypto.randomUUID(), expectedStockRevision: undefined, expectedLineTotalPaise: 2000 })) });
it("serializes competing customer credit and rolls back rejected stock, invoice and numbering changes", async () => {
  const f = await fixture(["PHARMACY_SELL"]), customer = await creditCustomer(f, { limitPaise: 2500, termsDays: 7, blockOverdue: true });
  const results = await Promise.all([post(f, "sales", creditInput(f, customer.id)), post(f, "sales", creditInput(f, customer.id))]);
  expect(results.map(r => r.statusCode).sort()).toEqual([201, 409]);
  expect(results.find(r => r.statusCode === 409)!.json().details.code).toBe("CUSTOMER_CREDIT_POLICY");
  expect(await Invoice.countDocuments({ organizationId: f.organizationId })).toBe(1); expect((await Medicine.findById(f.medicine.id))?.stockQuantity).toBe(8);
  expect((await Invoice.findOne({ organizationId: f.organizationId }))?.creditDueAt).toBeInstanceOf(Date);
});
it("requires an audited owner exception for overdue credit and denies cashier overrides", async () => {
  const f = await fixture(["PHARMACY_SELL"]), customer = await creditCustomer(f, { termsDays: 1, blockOverdue: true });
  const first = await post(f, "sales", creditInput(f, customer.id)); expect(first.statusCode, first.body).toBe(201);
  await Invoice.collection.updateOne({ _id: new mongoose.Types.ObjectId(first.json().data.invoiceId) }, { $set: { creditDueAt: new Date(Date.now() - 86400000) } });
  expect((await post(f, "sales", creditInput(f, customer.id))).statusCode).toBe(409);
  expect((await post(f, "sales", { ...creditInput(f, customer.id), creditOverrideReference: "Reviewed by owner" })).statusCode).toBe(403);
});
it("does not allow a purchase operator to change customer credit policy", async () => {
  const f = await fixture(["PHARMACY_PURCHASE"]), customer = await creditCustomer(f, { limitPaise: 2000, blockOverdue: false });
  const response = await app.inject({ method: "PUT", url: "/api/pharmacy/parties/" + customer.id, headers: f.headers, payload: { locationId: f.locationId, locationIds: [f.locationId], name: customer.name, address: customer.address, kinds: ["customer"], gstRegistration: "unregistered", archived: false, expectedRevision: 0, creditPolicy: null } });
  expect(response.statusCode, response.body).toBe(403); expect((await PharmacyParty.findById(customer.id))?.creditPolicy?.limitPaise).toBe(2000);
});

it("allows an explicit owner credit policy and audits an individual exception without changing that policy", async () => {
  const f = await fixture(["PHARMACY_SELL", "MANAGE_ORGANIZATION"]), customer = await creditCustomer(f, { blockOverdue: false });
  const configured = await app.inject({ method: "PUT", url: "/api/pharmacy/parties/" + customer.id, headers: f.headers, payload: { locationId: f.locationId, locationIds: [f.locationId], name: customer.name, address: customer.address, kinds: ["customer"], gstRegistration: "unregistered", archived: false, expectedRevision: 0, creditPolicy: { limitPaise: 0, termsDays: 7, blockOverdue: true } } });
  expect(configured.statusCode, configured.body).toBe(200);
  const intent = { ...creditInput(f, customer.id), expectedCustomerRevision: 1 };
  expect((await post(f, "sales", intent)).statusCode).toBe(409);
  const saved = await post(f, "sales", { ...intent, creditOverrideReference: "Owner checked this customer's exception" }); expect(saved.statusCode, saved.body).toBe(201);
  expect((await PharmacyParty.findById(customer.id))?.creditPolicy?.limitPaise).toBe(0);
  const audit = await AuditLog.findOne({ targetId: saved.json().data.invoiceId, action: "PHARMACY_COUNTER_INVOICE_ISSUED" }).lean(); expect(audit?.details).toMatchObject({ creditOverrideReference: "Owner checked this customer's exception", approvedBy: f.user.id });
  await expect(Invoice.updateOne({ _id: saved.json().data.invoiceId }, { $set: { creditDueAt: new Date() } })).rejects.toMatchObject({ statusCode: 409 });
});

it("archives an empty product after its actual purchase is fully received and damaged units are disposed, retaining purchase history", async () => {
  const f = await pharmacyPurchaseFixture(["PHARMACY_PURCHASE", "MANAGE_MEDICINES"]);
  const request = (path: string, body: object) => app.inject({ method: "POST", url: "/api/pharmacy/" + path, headers: { ...f.headers, "idempotency-key": crypto.randomUUID() }, payload: { locationId: f.locationId, ...body } });
  const posted = await request("purchases/" + f.purchase.id + "/post", { expectedRevision: 0, expectedSupplierRevision: 0, supplierStateCode: "27", taxMode: "sgst", costTreatment: "exclude_tax", roundOffPaise: 0, reviewReference: "Synthetic reviewed purchase" }); expect(posted.statusCode, posted.body).toBe(200);
  const received = await request("purchases/" + f.purchase.id + "/receipts", { expectedRevision: 1, deliveryReference: "Synthetic complete delivery", lines: [{ lineId: crypto.randomUUID(), purchaseLineId: f.body.lines[0].lineId, billedBaseUnits: 3, freeBaseUnits: 1, batchNumber: "FULLY-RECEIVED", expiry: { precision: "month", value: "2099-12" } }] }); expect(received.statusCode, received.body).toBe(201);
  const lot = await MedicineBatch.findOne({ medicineId: f.medicine.id }), medicine = await Medicine.findById(f.medicine.id), key = crypto.randomUUID();
  const disposed = await request("adjust-stock", { medicineId: f.medicine.id, batchId: lot!.id, expectedRevision: medicine!.stockRevision, expectedQuantity: 4, newQuantity: 0, clientRequestId: key, reason: "damaged", notes: "Actual referenced disposal review" }); expect(disposed.statusCode, disposed.body).toBe(200);
  const stale = await request("adjust-stock", { medicineId: f.medicine.id, batchId: lot!.id, expectedRevision: medicine!.stockRevision, expectedQuantity: 4, newQuantity: 0, clientRequestId: crypto.randomUUID(), reason: "damaged", notes: "Stale physical count" }); expect(stale.statusCode, stale.body).toBe(409); expect(stale.json().details.code).toBe("STOCK_COUNT_STALE");
  const archived = await app.inject({ method: "DELETE", url: "/api/medicines/" + f.medicine.id, headers: f.headers }); expect(archived.statusCode, archived.body).toBe(200);
  expect((await Medicine.findById(f.medicine.id))?.deletedAt).toBeInstanceOf(Date);
});
