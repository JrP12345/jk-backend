import crypto from "node:crypto";
import mongoose from "mongoose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { app } from "../index.ts";
import { pharmacyRetailFixture } from "./helpers/pharmacyRetailFixture.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyCustomerReminder } from "../models/PharmacyCustomerReminder.ts";
import { PharmacyInvoiceExtraction } from "../models/PharmacyInvoiceExtraction.ts";
import { PharmacyPaymentIntent } from "../models/PharmacyPaymentIntent.ts";
import { InvoiceCollectionReceipt } from "../models/InvoiceCollectionReceipt.ts";
import { OutboundMessage } from "../models/OutboundMessage.ts";
import { Invoice } from "../models/Invoice.ts";
import { Role } from "../models/Role.ts";
import { resilientHttpClient } from "../utilities/resilientHttpClient.ts";
import { mayDeliverPharmacyReminder, queueDuePharmacyReminders } from "../services/PharmacyCustomerReminderService.ts";
import { invoiceExtractionProjection } from "../services/PharmacyInvoiceExtractionService.ts";
const key = () => crypto.randomUUID(), grants = ["MANAGE_ORGANIZATION", "PHARMACY_SELL", "PHARMACY_COLLECT_PAYMENT", "PHARMACY_VIEW_STOCK", "PHARMACY_MANAGE_CUSTOMERS"];
beforeAll(async () => { await app.ready(); await Promise.all(Object.values(mongoose.models).map(model => model.init())); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
type Scope = { locationId: string; headers: Record<string, string> };
const post = (f: Scope, path: string, payload: object, reference = key()) => app.inject({ method: "POST", url: `/api/pharmacy/${path}`, headers: { ...f.headers, "idempotency-key": reference }, payload: { locationId: f.locationId, ...payload } });
async function party(f: Awaited<ReturnType<typeof pharmacyRetailFixture>>, supplier = false) { return PharmacyParty.create({ organizationId: f.organizationId, locationIds: [f.locationId], name: supplier ? "Supplier" : "Customer", normalizedName: supplier ? "supplier" : "customer", kinds: [supplier ? "supplier" : "customer"], address: "Synthetic party address", email: `${key()}@example.test`, gstRegistration: "unregistered", ...(supplier ? { licence: { number: "SYNTHETIC-LICENCE" } } : {}), revision: 0, createdBy: f.user.id, updatedBy: f.user.id }); }
async function invoice(f: Awaited<ReturnType<typeof pharmacyRetailFixture>>) { const result = await post(f, "sales", f.input); expect(result.statusCode, result.body).toBe(201); return result.json().data.invoiceId as string; }
async function gateway(f: Scope) { const response = await app.inject({ method: "PUT", url: "/api/pharmacy/merchant-gateway", headers: f.headers, payload: { locationId: f.locationId, expectedRevision: 0, enabled: true, keyId: "rzp_test_pharmacy1234", keySecret: "synthetic-merchant-secret", webhookSecret: "synthetic-webhook-secret", merchantConfirmed: true } }); expect(response.statusCode, response.body).toBe(200); expect(response.body).not.toContain("synthetic-merchant-secret"); }
describe("Pharmacy merchant capture integrity", () => {
  it("requires the pharmacy merchant account and does not use platform subscription credentials", async () => {
    const f = await pharmacyRetailFixture(grants), invoiceId = await invoice(f);
    vi.stubEnv("RAZORPAY_KEY_ID", "rzp_test_platform"); vi.stubEnv("RAZORPAY_KEY_SECRET", "platform-secret");
    const result = await post(f, "payment-intents", { invoiceId, expectedPaymentRevision: 0, expectedBalancePaise: 2000 }); expect(result.statusCode, result.body).toBe(409); expect(await PharmacyPaymentIntent.countDocuments({ invoiceId })).toBe(0);
  });
  it("creates one order, rejects forged webhook events and posts a captured payment once under competing confirmations", async () => {
    const f = await pharmacyRetailFixture(grants), invoiceId = await invoice(f); await gateway(f);
    const provider = vi.spyOn(resilientHttpClient, "request").mockImplementation(async (_url: string, options: any) => ({ data: options.method === "POST" ? { id: "order_PharmacyOne", amount: options.body.amount, currency: "INR", receipt: options.body.receipt } : { items: [{ id: "pay_PharmacyOne", order_id: "order_PharmacyOne", amount: 2000, currency: "INR", status: "captured", method: "upi", amount_refunded: 0, created_at: Math.floor(Date.now() / 1000) }] } }) as any);
    const reference = key(), input = { invoiceId, expectedPaymentRevision: 0, expectedBalancePaise: 2000 };
    const created = await post(f, "payment-intents", input, reference); expect(created.statusCode, created.body).toBe(200); const intent = created.json().data;
    const repeated = await post(f, "payment-intents", input, reference); expect(repeated.statusCode, repeated.body).toBe(200); expect(repeated.json().data.id).toBe(intent.id); expect(provider).toHaveBeenCalledOnce();
    const event = JSON.stringify({ event: "payment.captured", payload: { payment: { entity: { id: "pay_PharmacyOne", order_id: "order_PharmacyOne", amount: 2000, currency: "INR", status: "captured" } } } });
    const url = `/api/public/pharmacy/merchant-webhook/${f.organizationId}`;
    expect((await app.inject({ method: "POST", url, headers: { "content-type": "application/json", "x-razorpay-signature": "0".repeat(64) }, payload: event })).statusCode).toBe(401);
    const signature = crypto.createHmac("sha256", "synthetic-webhook-secret").update(event).digest("hex");
    expect((await app.inject({ method: "POST", url, headers: { "content-type": "application/json", "x-razorpay-signature": signature }, payload: event })).statusCode).toBe(200);
    expect(await InvoiceCollectionReceipt.countDocuments({ invoiceId })).toBe(0);
    const results = await Promise.all([post(f, `payment-intents/${intent.id}/confirm`, {}), post(f, `payment-intents/${intent.id}/confirm`, {})]); results.forEach(result => expect(result.statusCode, result.body).toBe(200));
    expect(await InvoiceCollectionReceipt.countDocuments({ invoiceId })).toBe(1); const receipt = (await InvoiceCollectionReceipt.findOne({ invoiceId }))!; expect(receipt.evidenceMode).toBe("provider_verified"); expect(receipt.providerEvidence?.paymentId).toBe("pay_PharmacyOne"); expect((await Invoice.findById(invoiceId))!.amountPaid).toBe(20);
    expect(JSON.stringify(results.map(result => result.json()))).not.toContain("secretCiphertext");
  });
  it("preserves an unknown provider order and never automatically repeats its POST", async () => {
    const f = await pharmacyRetailFixture(grants), invoiceId = await invoice(f); await gateway(f); const provider = vi.spyOn(resilientHttpClient, "request").mockRejectedValue(new Error("Synthetic timeout"));
    const reference = key(), input = { invoiceId, expectedPaymentRevision: 0, expectedBalancePaise: 2000 };
    const first = await post(f, "payment-intents", input, reference); expect(first.statusCode, first.body).toBe(200); expect(first.json().data.state).toBe("unknown");
    expect((await post(f, "payment-intents", input, reference)).json().data.id).toBe(first.json().data.id); expect((await post(f, "payment-intents", input)).json().data.id).toBe(first.json().data.id); expect(provider).toHaveBeenCalledOnce();
  });
  it("rejects capture amount mismatches without changing money or stock and scopes intent reads", async () => {
    const f = await pharmacyRetailFixture(grants), invoiceId = await invoice(f); await gateway(f);
    vi.spyOn(resilientHttpClient, "request").mockImplementation(async (_url: string, options: any) => ({ data: options.method === "POST" ? { id: "order_Mismatch", amount: options.body.amount, currency: "INR", receipt: options.body.receipt } : { items: [{ id: "pay_Mismatch", order_id: "order_Mismatch", amount: 1999, currency: "INR", status: "captured", method: "card", created_at: Math.floor(Date.now() / 1000) }] } }) as any);
    const created = await post(f, "payment-intents", { invoiceId, expectedPaymentRevision: 0, expectedBalancePaise: 2000 }); const intent = created.json().data;
    const result = await post(f, `payment-intents/${intent.id}/confirm`, {}); expect(result.statusCode, result.body).toBe(409); expect(await InvoiceCollectionReceipt.countDocuments({ invoiceId })).toBe(0); expect((await Invoice.findById(invoiceId))!.amountPaid).toBe(0); expect((await PharmacyPaymentIntent.findById(intent.id))!.state).toBe("review");
    const other = await pharmacyRetailFixture(grants); expect((await app.inject({ method: "GET", url: `/api/pharmacy/payment-intents?locationId=${f.locationId}&invoiceId=${invoiceId}`, headers: other.headers })).statusCode).toBeGreaterThanOrEqual(403);
  });
});
describe("Consent-bound pharmacy follow-ups", () => {
  it("requires renewed consent when the recorded customer address changes before scheduling", async () => {
    const f = await pharmacyRetailFixture(grants), customer = await party(f), oldEmail = customer.email;
    await PharmacyParty.updateOne({ _id: customer.id }, { $set: { email: "changed@example.test" } });
    const result = await post(f, "customer-reminders", { partyId: customer.id, kind: "refill", dueAt: new Date(Date.now() + 3600000).toISOString(), expectedEmail: oldEmail, consentConfirmed: true, consentReference: "Consent to original address" });
    expect(result.statusCode, result.body).toBe(409); expect(await PharmacyCustomerReminder.countDocuments({ partyId: customer.id })).toBe(0);
  });
  it("queues once, encrypts delivery data and rechecks consent before sending", async () => {
    const f = await pharmacyRetailFixture(grants), customer = await party(f); vi.stubEnv("SMTP_HOST", "smtp.example.test"); vi.stubEnv("SMTP_USER", "synthetic"); vi.stubEnv("SMTP_PASS", "synthetic");
    const reference = key(), input = { partyId: customer.id, kind: "refill", dueAt: new Date(Date.now() - 1000).toISOString(), expectedEmail: customer.email, consentConfirmed: true, consentReference: "Customer requested email follow-up" };
    const created = await post(f, "customer-reminders", input, reference); expect(created.statusCode, created.body).toBe(200); expect((await post(f, "customer-reminders", input, reference)).json().data.id).toBe(created.json().data.id);
    await queueDuePharmacyReminders(); await queueDuePharmacyReminders();
    const reminder = (await PharmacyCustomerReminder.findById(created.json().data.id))!, message = await OutboundMessage.findById(reminder.messageId).select("+sensitivePayloadCiphertext");
    expect(reminder.status).toBe("queued"); expect(message.sensitivePayloadCiphertext).not.toContain(customer.email); expect(JSON.stringify(message.payload)).not.toContain(customer.email); expect(await mayDeliverPharmacyReminder(reminder.id, String(reminder.messageId))).toBe(true);
    await PharmacyParty.updateOne({ _id: customer._id }, { $set: { email: "different@example.test" } }); expect(await mayDeliverPharmacyReminder(reminder.id, String(reminder.messageId))).toBe(false);
    expect((await post(f, `customer-reminders/${reminder.id}/cancel`, {})).statusCode).toBe(200); expect((await OutboundMessage.findById(reminder.messageId)).status).toBe("suppressed");
  });
  it("suppresses withdrawn staff authority and rejects missing consent or foreign customers", async () => {
    const f = await pharmacyRetailFixture(grants), customer = await party(f); vi.stubEnv("SMTP_HOST", "smtp.example.test"); vi.stubEnv("SMTP_USER", "synthetic"); vi.stubEnv("SMTP_PASS", "synthetic");
    const input = { partyId: customer.id, kind: "refill", dueAt: new Date(Date.now() - 1000).toISOString(), expectedEmail: customer.email, consentConfirmed: true, consentReference: "Explicit customer request" };
    expect((await post(f, "customer-reminders", { ...input, consentConfirmed: false })).statusCode).toBe(400);
    const foreign = await pharmacyRetailFixture(grants); expect((await post(foreign, "customer-reminders", input)).statusCode).toBe(409);
    const scheduled = await post(f, "customer-reminders", input); expect(scheduled.statusCode, scheduled.body).toBe(200);
    await Role.updateOne({ organizationId: f.organizationId, name: f.role }, { $set: { permissions: ["PHARMACY_SELL"] } }); await queueDuePharmacyReminders(); expect((await PharmacyCustomerReminder.findById(scheduled.json().data.id))!.status).toBe("suppressed");
  });
});
it("holds a captured payment for reconciliation after another payment changed the source invoice", async () => {
  const f = await pharmacyRetailFixture(grants), invoiceId = await invoice(f); await gateway(f);
  vi.spyOn(resilientHttpClient, "request").mockImplementation(async (_url: string, options: any) => ({ data: options.method === "POST" ? { id: "order_ChangedBill", amount: options.body.amount, currency: "INR", receipt: options.body.receipt } : { items: [{ id: "pay_ChangedBill", order_id: "order_ChangedBill", amount: 2000, currency: "INR", status: "captured", method: "upi", amount_refunded: 0, created_at: Math.floor(Date.now() / 1000) }] } }) as any);
  const created = await post(f, "payment-intents", { invoiceId, expectedPaymentRevision: 0, expectedBalancePaise: 2000 }); const intent = created.json().data;
  const paid = await post(f, `invoices/${invoiceId}/collections`, { expectedPaymentRevision: 0, expectedBalancePaise: 2000, manualConfirmed: true, cashTenderedPaise: 2000, entries: [{ componentId: key(), amountPaise: 2000, paymentMethod: "cash" }] }); expect(paid.statusCode, paid.body).toBe(201);
  const result = await post(f, `payment-intents/${intent.id}/confirm`, {}); expect(result.statusCode, result.body).toBe(409); expect((await PharmacyPaymentIntent.findById(intent.id))!.state).toBe("review"); expect(await InvoiceCollectionReceipt.countDocuments({ invoiceId })).toBe(1); expect((await Invoice.findById(invoiceId))!.amountPaid).toBe(20);
});
it("reconciles only this branch's captured provider payments without exposing other merchant transactions", async () => {
  const f = await pharmacyRetailFixture(grants), invoiceId = await invoice(f); await gateway(f);
  vi.spyOn(resilientHttpClient, "request").mockImplementation(async (url: string, options: any) => ({ data: options.method === "POST" ? { id: "order_Settled", amount: options.body.amount, currency: "INR", receipt: options.body.receipt } : url.includes("settlements/recon") ? { items: [{ entity_id: "pay_Settled", type: "payment", amount: 2000, credit: 1882, debit: 0, fee: 100, tax: 18, settlement_id: "setl_Actual" }, { entity_id: "pay_Foreign", type: "payment", amount: 9000, credit: 9000, customer: "Foreign merchant customer" }] } : { items: [{ id: "pay_Settled", order_id: "order_Settled", amount: 2000, currency: "INR", status: "captured", method: "card", created_at: Math.floor(Date.now() / 1000) }] } }) as any);
  const created = await post(f, "payment-intents", { invoiceId, expectedPaymentRevision: 0, expectedBalancePaise: 2000 }); expect((await post(f, `payment-intents/${created.json().data.id}/confirm`, {})).statusCode).toBe(200);
  const result = await app.inject({ method: "GET", url: `/api/pharmacy/merchant-settlements?locationId=${f.locationId}&date=${new Date().toISOString().slice(0, 10)}`, headers: f.headers }); expect(result.statusCode, result.body).toBe(200); expect(result.json().data.items).toEqual([expect.objectContaining({ paymentId: "pay_Settled", matched: true, feePaise: 100, taxPaise: 18 })]); expect(result.body).not.toContain("pay_Foreign"); expect(result.body).not.toContain("Foreign merchant customer");
});
describe("Recoverable supplier-invoice OCR", () => {
  const extracted = { documents: [{ fields: { VendorName: { content: "Supplier" }, InvoiceId: { content: "INV-01" }, Items: { valueArray: [{ confidence: 0.87, valueObject: { Description: { content: "Synthetic medicine" }, Quantity: { content: "2" }, Unit: { content: "strips" }, Amount: { content: "₹100.00" } } }] } } }] };
  it("keeps raw units and money unapproved and rejects multi-invoice results", () => {
    const result = invoiceExtractionProjection(extracted); expect(result.rows[0]).toMatchObject({ quantity: "2", unit: "strips", amount: "₹100.00", taxRate: "", confidencePercent: 87 }); expect(() => invoiceExtractionProjection({ documents: [...extracted.documents, ...extracted.documents] })).toThrow(/one supplier invoice/);
  });
  it("uses one provider upload, supports same-reference recovery and persists no document bytes", async () => {
    const f = await pharmacyRetailFixture(grants), supplier = await party(f, true); vi.stubEnv("PHARMACY_INVOICE_OCR_ENABLED", "true"); vi.stubEnv("PHARMACY_INVOICE_OCR_ENDPOINT", "https://synthetic.cognitiveservices.azure.com/"); vi.stubEnv("PHARMACY_INVOICE_OCR_KEY", "synthetic-key");
    const network = vi.fn().mockImplementation(async (_url: unknown, options: RequestInit) => options.method === "POST" ? new Response(null, { status: 202, headers: { "operation-location": "https://synthetic.cognitiveservices.azure.com/documentintelligence/documentModels/prebuilt-invoice/analyzeResults/synthetic-job?api-version=2024-11-30" } }) : Response.json({ status: "succeeded", analyzeResult: extracted })); vi.stubGlobal("fetch", network);
    const reference = key(), input = { supplierId: supplier.id, name: "invoice.pdf", contentType: "application/pdf", base64Data: Buffer.from("%PDF-1.4\nSynthetic invoice\n%%EOF").toString("base64"), processingConfirmed: true };
    const started = await post(f, "invoice-extractions", input, reference); expect(started.statusCode, started.body).toBe(200); expect((await post(f, "invoice-extractions", input, reference)).json().data.id).toBe(started.json().data.id); expect(network).toHaveBeenCalledOnce();
    const read = await app.inject({ method: "GET", url: `/api/pharmacy/invoice-extractions/${reference}?locationId=${f.locationId}&supplierId=${supplier.id}`, headers: f.headers }); expect(read.statusCode, read.body).toBe(200); expect(read.json().data).toMatchObject({ status: "succeeded", extracted: { invoiceNumber: "INV-01" } });
    expect(JSON.stringify(await PharmacyInvoiceExtraction.findById(started.json().data.id).lean())).not.toContain(input.base64Data);
  });
  it("rejects unapproved processing, invalid file bytes and non-Azure endpoints before upload", async () => {
    const f = await pharmacyRetailFixture(grants), supplier = await party(f, true); vi.stubEnv("PHARMACY_INVOICE_OCR_ENABLED", "true"); vi.stubEnv("PHARMACY_INVOICE_OCR_ENDPOINT", "https://synthetic.cognitiveservices.azure.com/"); vi.stubEnv("PHARMACY_INVOICE_OCR_KEY", "synthetic-key"); const network = vi.fn(); vi.stubGlobal("fetch", network);
    const input = { supplierId: supplier.id, name: "invoice.pdf", contentType: "application/pdf", base64Data: Buffer.from("not a pdf").toString("base64"), processingConfirmed: true };
    expect((await post(f, "invoice-extractions", { ...input, processingConfirmed: false })).statusCode).toBe(400); expect((await post(f, "invoice-extractions", input)).statusCode).toBe(400);
    vi.stubEnv("PHARMACY_INVOICE_OCR_ENDPOINT", "http://127.0.0.1/"); expect((await post(f, "invoice-extractions", input)).statusCode).toBe(503); expect(network).not.toHaveBeenCalled();
  });
});
