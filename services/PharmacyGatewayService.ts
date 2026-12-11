import crypto from "node:crypto";
import { Types } from "mongoose";
import type { FastifyRequest } from "fastify";
import { PharmacyMerchantGateway } from "../models/PharmacyMerchantGateway.ts";
import { PharmacyPaymentIntent } from "../models/PharmacyPaymentIntent.ts";
import { Invoice } from "../models/Invoice.ts";
import { InvoiceCollectionReceipt } from "../models/InvoiceCollectionReceipt.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { CommandError, executeRecordedCommand } from "./CommandReceiptService.ts";
import { invoiceBalancePaise } from "./InvoicePaymentService.ts";
import { recordPharmacyCollection } from "./PharmacyCollectionService.ts";
import { identifier, object, text, whole, calendarDate } from "../schemas/pharmacyPurchases.ts";
import { withTransaction, createWithSession } from "../utilities/transaction.ts";
import { encryptField, decryptField } from "../utilities/cryptoEnvelope.ts";
import { pharmacyRequestAllows } from "./PharmacyCapabilityService.ts";
import { hasAllOrganizationBranchAccess } from "./LocationAccessService.ts";
import { resilientHttpClient } from "../utilities/resilientHttpClient.ts";
type Intent = InstanceType<typeof PharmacyPaymentIntent>;
const secretFields = "+secretCiphertext +webhookCiphertext";
async function merchantRequest<T>(keyId: string, secretCiphertext: string, path: string, body?: object) {
  return (await resilientHttpClient.request<T>(`https://api.razorpay.com/v1/${path}`, { provider: "razorpay", method: body ? "POST" : "GET", headers: { Authorization: `Basic ${Buffer.from(`${keyId}:${decryptField(secretCiphertext)}`).toString("base64")}`, ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body } : {}), timeoutMs: 10000, isIdempotent: !body })).data;
}
async function requireOwner(req: FastifyRequest) {
  if (!await pharmacyRequestAllows(req, "manageSettings")) throw new CommandError(403, "Only the pharmacy owner or organization administrator may configure its merchant gateway");
}
export async function merchantGatewaySettings(req: FastifyRequest, write = false) {
  await requireOwner(req);
  const input = object(write ? req.body : req.query, write ? ["locationId", "expectedRevision", "keyId", "keySecret", "webhookSecret", "enabled", "merchantConfirmed", "organizationId", "organization_id"] : ["locationId", "organizationId", "organization_id"]), scope = await purchaseScope(req, input.locationId);
  if (!(await hasAllOrganizationBranchAccess(scope.actorId, scope.organizationId, req.user!.role))) {
    throw new CommandError(403, "Organization-wide branch access is required to manage merchant gateway credentials");
  }
  if (!write) { const row = await PharmacyMerchantGateway.findOne({ organizationId: scope.organizationId }).lean(); return { locationId: scope.locationId, configured: Boolean(row), keyId: row?.keyId || "", enabled: row?.enabled || false, revision: row?.revision || 0, webhookPath: `/api/public/pharmacy/merchant-webhook/${scope.organizationId}` }; }
  if (input.merchantConfirmed !== true || typeof input.enabled !== "boolean" || typeof input.keyId !== "string" || !/^rzp_(test|live)_[a-zA-Z0-9]{4,100}$/.test(input.keyId)) throw new CommandError(400, "Confirm this pharmacy's own merchant account, valid key and enabled state");
  const keySecret = text(input.keySecret, "merchant key secret", 8, 200), webhookSecret = text(input.webhookSecret, "webhook secret", 8, 200), revision = whole(input.expectedRevision, "gateway revision", Number.MAX_SAFE_INTEGER - 1);
  await withTransaction(async session => {
    if (!session) throw new CommandError(503, "Merchant configuration requires transaction support");
    const fields = { organizationId: scope.organizationId, keyId: input.keyId, enabled: input.enabled, secretCiphertext: encryptField(keySecret), webhookCiphertext: encryptField(webhookSecret), updatedBy: scope.actorId, revision: revision + 1 };
    const saved = revision === 0 ? await createWithSession(PharmacyMerchantGateway, fields, session) : await PharmacyMerchantGateway.findOneAndUpdate({ organizationId: scope.organizationId, revision }, { $set: fields }, { session, returnDocument: "after", runValidators: true });
    if (!saved) throw new CommandError(409, "Merchant settings changed; reload before saving");
    await createWithSession(AuditLog, { organizationId: scope.organizationId, userId: scope.actorId, action: "PHARMACY_MERCHANT_CONFIGURED", category: "ADMIN", targetModel: "PharmacyMerchantGateway", targetId: saved._id, details: { revision: revision + 1, enabled: input.enabled, mode: input.keyId.startsWith("rzp_test_") ? "test" : "live" } }, session);
  });
  return { locationId: scope.locationId, configured: true, enabled: input.enabled, keyId: input.keyId, revision: revision + 1 };
}
function publicIntent(row: Intent) {
  return { id: String(row._id), locationId: String(row.locationId), invoiceId: String(row.invoiceId), keyId: row.keyId, orderId: row.orderId, amountPaise: row.amountPaise, currency: row.currency, state: row.state === "creating" && Date.now() - row.createdAt.getTime() > 30000 ? "unknown" : row.state, paymentId: row.paymentId, reviewReason: row.reviewReason, receiptId: row.collectionReceiptId ? String(row.collectionReceiptId) : undefined };
}
export async function createPharmacyPaymentIntent(req: FastifyRequest) {
  const input = object(req.body, ["locationId", "invoiceId", "expectedPaymentRevision", "expectedBalancePaise", "organizationId", "organization_id"]), scope = await purchaseScope(req, input.locationId), invoiceId = identifier(input.invoiceId), key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) throw new CommandError(428, "Keep a stable online checkout reference");
  const revision = whole(input.expectedPaymentRevision, "invoice payment revision"), amountPaise = whole(input.expectedBalancePaise, "invoice balance", 50_000_000);
  if (!amountPaise) throw new CommandError(400, "Choose an invoice with a positive balance");
  const reservation = await executeRecordedCommand(`pharmacy-gateway:${scope.organizationId}:${scope.locationId}`, key, { actorId: scope.actorId, invoiceId, revision, amountPaise }, () => withTransaction(async session => {
    if (!session) throw new CommandError(503, "Online checkout requires transaction support");
    const invoice = await Invoice.findOneAndUpdate({ _id: invoiceId, organizationId: scope.organizationId, locationId: scope.locationId, kind: "pharmacy", deletedAt: null }, { $inc: { __v: 1 } }, { session });
    if (!invoice || (invoice.paymentRevision || 0) !== revision || invoiceBalancePaise(invoice, true).balancePaise !== amountPaise || ["cancelled", "refunded"].includes(invoice.status)) throw new CommandError(409, "Invoice changed; reload before online checkout");
    const prior = await PharmacyPaymentIntent.findOne({ organizationId: scope.organizationId, invoiceId }).session(session);
    if (prior) return String(prior._id);
    const gateway = await PharmacyMerchantGateway.findOne({ organizationId: scope.organizationId, enabled: true }).select(secretFields).session(session);
    if (!gateway) throw new CommandError(409, "The pharmacy owner must configure its own merchant gateway first");
    const intent = await createWithSession(PharmacyPaymentIntent, { ...scope, invoiceId, amountPaise, currency: "INR", paymentRevision: revision, keyId: gateway.keyId, secretCiphertext: gateway.secretCiphertext, webhookCiphertext: gateway.webhookCiphertext, state: "creating", requestKey: key }, session);
    await createWithSession(AuditLog, { organizationId: scope.organizationId, userId: scope.actorId, action: "PHARMACY_ONLINE_CHECKOUT_CREATED", category: "BILLING", targetModel: "PharmacyPaymentIntent", targetId: intent._id, details: { invoiceId, amountPaise, mode: gateway.keyId.startsWith("rzp_test_") ? "test" : "live" } }, session);
    return String(intent._id);
  }));
  const row = (await PharmacyPaymentIntent.findOne({ _id: reservation.resultId, organizationId: scope.organizationId, locationId: scope.locationId }).select(secretFields))!;
  // Only the request that created this reservation can make its single provider POST.
  if (!reservation.replayed && row.requestKey === key && row.state === "creating") {
    const claimed = await PharmacyPaymentIntent.updateOne({ _id: row._id, state: "creating", nextCheckAt: null }, { $set: { nextCheckAt: new Date(Date.now() + 120000) } });
    if (claimed.modifiedCount) try {
      const order = await merchantRequest<{ id: string; amount: number; currency: string; receipt: string }>(row.keyId, row.secretCiphertext, "orders", { amount: row.amountPaise, currency: "INR", receipt: `ekp_${row._id}`, notes: { pharmacy_intent: String(row._id) } });
      if (!/^order_[a-zA-Z0-9]+$/.test(order.id) || order.amount !== row.amountPaise || order.currency !== "INR" || order.receipt !== `ekp_${row._id}`) throw Error("Provider order does not match checkout");
      await PharmacyPaymentIntent.updateOne({ _id: row._id, state: "creating" }, { $set: { orderId: order.id, state: "ready" } });
    } catch { await PharmacyPaymentIntent.updateOne({ _id: row._id, state: "creating" }, { $set: { state: "unknown", reviewReason: "Provider order acceptance is unknown. Do not create another charge; reconcile the original merchant reference." } }); }
  }
  return publicIntent((await PharmacyPaymentIntent.findById(row._id))!);
}
export async function readPharmacyPaymentIntent(req: FastifyRequest) {
  const query = object(req.query, ["locationId", "invoiceId", "organizationId", "organization_id"]), scope = await purchaseScope(req, query.locationId);
  const row = await PharmacyPaymentIntent.findOne({ organizationId: scope.organizationId, locationId: scope.locationId, invoiceId: identifier(query.invoiceId) });
  return { locationId: scope.locationId, intent: row ? publicIntent(row) : null };
}
type Capture = { id: string; order_id: string; amount: number; currency: string; status: string; method: string; amount_refunded?: number; created_at: number };
async function capturedPayment(row: Intent) {
  if (!row.orderId || !/^order_[a-zA-Z0-9]+$/.test(row.orderId)) throw new CommandError(409, "Original online order needs operator reconciliation");
  const result = await merchantRequest<{ items: Capture[] }>(row.keyId, row.secretCiphertext, `orders/${row.orderId}/payments`);
  if (!Array.isArray(result.items) || result.items.length > 100) throw new CommandError(409, "Provider payment history exceeds the supported review scope");
  const captures = result.items.filter(payment => payment.status === "captured");
  if (captures.length > 1) throw new CommandError(409, "Multiple captures require owner reconciliation");
  const payment = captures[0]; if (!payment) return null;
  if (!/^pay_[a-zA-Z0-9]+$/.test(payment.id) || payment.order_id !== row.orderId || payment.amount !== row.amountPaise || payment.currency !== row.currency || !["upi", "card"].includes(payment.method) || !Number.isSafeInteger(payment.created_at) || payment.created_at <= 0 || payment.created_at > Math.floor(Date.now() / 1000) + 60 || (payment.amount_refunded || 0) !== 0) throw new CommandError(409, "Captured amount, method, currency or refund state needs owner review");
  return payment;
}
export async function confirmPharmacyPayment(req: FastifyRequest) {
  const body = object(req.body, ["locationId", "organizationId", "organization_id"]), scope = await purchaseScope(req, body.locationId), id = identifier((req.params as { id: string }).id);
  const row = await PharmacyPaymentIntent.findOne({ _id: id, organizationId: scope.organizationId, locationId: scope.locationId }).select(secretFields);
  if (!row) throw new CommandError(404, "Online checkout not found");
  if (row.state === "posted") return { ...publicIntent(row), receipt: await InvoiceCollectionReceipt.findOne({ _id: row.collectionReceiptId, organizationId: scope.organizationId, locationId: scope.locationId }).lean() };
  let payment: Capture | null;
  try { payment = await capturedPayment(row); }
  catch (error) {
    if (error instanceof CommandError && error.statusCode === 409) await PharmacyPaymentIntent.updateOne({ _id: row._id, state: { $ne: "posted" } }, { $set: { state: "review", reviewReason: error.message } });
    throw error;
  }
  if (!payment) return { ...publicIntent(row), captured: false };
  await PharmacyPaymentIntent.updateOne({ _id: row._id, state: { $ne: "posted" } }, { $set: { state: "captured", paymentId: payment.id, method: payment.method, providerCapturedAt: new Date(payment.created_at * 1000) } });
  try {
    return await withTransaction(async session => {
      if (!session) throw new CommandError(503, "Online collection requires transaction support");
      const current = await PharmacyPaymentIntent.findOneAndUpdate({ _id: id, organizationId: scope.organizationId, locationId: scope.locationId }, { $inc: { __v: 1 } }, { session, returnDocument: "after" });
      if (!current) throw new CommandError(404, "Online checkout not found");
      if (current.state === "posted") return { ...publicIntent(current), captured: true, receipt: await InvoiceCollectionReceipt.findOne({ _id: current.collectionReceiptId, organizationId: scope.organizationId, locationId: scope.locationId }).session(session).lean() };
      const input = { locationId: scope.locationId, expectedPaymentRevision: current.paymentRevision, expectedBalancePaise: current.amountPaise, entries: [{ componentId: id, amountPaise: current.amountPaise, paymentMethod: payment.method as "upi" | "card", referenceNumber: payment.id }], cashTenderedPaise: 0, manualConfirmed: true as const };
      const receipt = await recordPharmacyCollection(scope, String(current.invoiceId), input, `pharmacy-online:${id}`, session, true, undefined, undefined, { intentId: id, paymentId: payment.id, capturedAt: new Date(payment.created_at * 1000) });
      current.state = "posted"; current.collectionReceiptId = new Types.ObjectId(receipt.receiptId); current.reviewReason = undefined; await current.save({ session });
      return { ...publicIntent(current), captured: true, receipt };
    });
  } catch (error) {
    await PharmacyPaymentIntent.updateOne({ _id: id, state: { $ne: "posted" } }, { $set: { state: "review", reviewReason: "Money was captured. Invoice balance or drawer posting needs reconciliation; do not collect again." } });
    throw error instanceof CommandError ? error : new CommandError(503, "Captured payment posting is uncertain. Check this original online checkout; do not collect again.");
  }
}
export async function pharmacyPaymentWebhook(req: FastifyRequest) {
  const organizationId = identifier((req.params as { organizationId: string }).organizationId);
  const event = req.body as { event?: string; payload?: { payment?: { entity?: Capture } } }, payment = event.payload?.payment?.entity;
  const row = payment?.order_id && /^order_[a-zA-Z0-9]+$/.test(payment.order_id) ? await PharmacyPaymentIntent.findOne({ organizationId, orderId: payment.order_id }).select(secretFields) : null;
  const gateway = row || await PharmacyMerchantGateway.findOne({ organizationId }).select(secretFields);
  if (!gateway) throw new CommandError(401, "Invalid pharmacy webhook");
  const signature = req.headers["x-razorpay-signature"], raw = (req as FastifyRequest & { rawBody?: string }).rawBody;
  if (typeof signature !== "string" || !/^[a-f\d]{64}$/i.test(signature) || typeof raw !== "string") throw new CommandError(401, "Invalid pharmacy webhook");
  const expected = crypto.createHmac("sha256", decryptField(gateway.webhookCiphertext)).update(raw).digest(), received = Buffer.from(signature, "hex");
  if (received.length !== expected.length || !crypto.timingSafeEqual(received, expected)) throw new CommandError(401, "Invalid pharmacy webhook");
  if (event.event !== "payment.captured" || !row) return { received: true };
  if (!payment || payment.order_id !== row.orderId || payment.amount !== row.amountPaise || payment.currency !== row.currency || payment.status !== "captured" || !/^pay_[a-zA-Z0-9]+$/.test(payment.id)) throw new CommandError(409, "Webhook capture does not match its online checkout");
  await PharmacyPaymentIntent.updateOne({ _id: row._id, state: { $nin: ["posted", "review"] } }, { $set: { state: "captured", paymentId: payment.id } });
  return { received: true, allocation: "staff_reconciliation_required" };
}
export async function readPharmacySettlements(req: FastifyRequest) {
  const query = object(req.query, ["locationId", "date", "skip", "organizationId", "organization_id"]), scope = await purchaseScope(req, query.locationId), date = calendarDate(query.date), skip = query.skip === undefined ? 0 : Number(query.skip);
  if (!Number.isSafeInteger(skip) || skip < 0 || skip > 1000000 || query.skip !== undefined && !/^\d+$/.test(String(query.skip)) || date > new Date().toISOString().slice(0, 10)) throw new CommandError(400, "Choose a past/current settlement date and a valid page");
  const gateway = await PharmacyMerchantGateway.findOne({ organizationId: scope.organizationId }).select(secretFields);
  if (!gateway) throw new CommandError(409, "The pharmacy merchant gateway is not configured");
  const [year, month, day] = date.split("-");
  const report = await merchantRequest<{ items: Array<Record<string, unknown>> }>(gateway.keyId, gateway.secretCiphertext, `settlements/recon/combined?year=${year}&month=${month}&day=${day}&count=100&skip=${skip}`);
  if (!Array.isArray(report.items) || report.items.length > 100) throw new CommandError(409, "Settlement response requires review");
  const paymentIds = report.items.flatMap(row => row.type === "payment" && typeof row.entity_id === "string" && /^pay_[a-zA-Z0-9]+$/.test(row.entity_id) ? [row.entity_id] : []);
  const intents = await PharmacyPaymentIntent.find({ organizationId: scope.organizationId, locationId: scope.locationId, keyId: gateway.keyId, paymentId: { $in: paymentIds } }).select("paymentId invoiceId amountPaise state").limit(101).lean();
  const safeAmount = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
  const items = report.items.flatMap(row => {
    const intent = intents.find(item => item.paymentId === row.entity_id); if (!intent) return [];
    const amount = safeAmount(row.amount);
    return [{ paymentId: intent.paymentId!, invoiceId: String(intent.invoiceId), settlementId: typeof row.settlement_id === "string" && /^setl_[a-zA-Z0-9]+$/.test(row.settlement_id) ? row.settlement_id : null, amountPaise: amount, creditPaise: safeAmount(row.credit), debitPaise: safeAmount(row.debit), feePaise: safeAmount(row.fee), taxPaise: safeAmount(row.tax), ledgerState: intent.state, matched: amount !== null && amount === intent.amountPaise && intent.state === "posted" }];
  });
  return { locationId: scope.locationId, date, currency: "INR", items, nextSkip: report.items.length === 100 ? skip + 100 : null, scanned: report.items.length, basis: "Provider settlement transactions matched only to this branch's online checkout records. Other merchant transactions are excluded. Provider settlement is not confirmation of a bank-statement deposit. Missing fees/amounts require review; current-page amounts are not a complete daily total." };
}
