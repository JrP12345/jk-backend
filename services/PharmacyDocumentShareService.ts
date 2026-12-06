import type { FastifyRequest } from "fastify";
import { AuditLog } from "../models/AuditLog.ts";
import { Invoice } from "../models/Invoice.ts";
import { PharmacyDeliveryChallan } from "../models/PharmacyDeliveryChallan.ts";
import { PharmacyPurchaseOrder } from "../models/PharmacyPurchaseOrder.ts";
import { object, identifier, text } from "../schemas/pharmacyPurchases.ts";
import { decryptField } from "../utilities/cryptoEnvelope.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { pharmacyRequestAllows } from "./PharmacyCapabilityService.ts";
import { supplierProviderReadiness } from "../utilities/pharmacySupplierReadiness.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { CommunicationPolicyError } from "./PatientCommunicationPolicy.ts";
import { enqueuePharmacyWhatsAppDocument, enqueuePharmacyWhatsAppTemplate } from "./CommunicationOutbox.ts";

function requestKey(req: FastifyRequest) {
  const key = req.headers["idempotency-key"];
  if (typeof key === "string" && /^[a-zA-Z0-9_-]{8,100}$/.test(key)) return key;
  return undefined;
}

function maskPhone(phone: string) {
  const d = phone.replace(/\D/g, "");
  return d.length >= 4 ? `${"*".repeat(Math.max(2, d.length - 4))}${d.slice(-4)}` : "";
}

function mapPolicyError(error: unknown): never {
  if (error instanceof CommunicationPolicyError) {
    if (error.reason === "COMMUNICATION_CONSENT_REQUIRED") {
      throw new CommandError(409, "Record customer WhatsApp opt-in consent before sending.");
    }
    if (error.reason === "PATIENT_OPTED_OUT_WHATSAPP") {
      throw new CommandError(409, "Recipient has opted out of WhatsApp notifications.");
    }
    if (error.reason === "WHATSAPP_DISABLED_FOR_ORGANIZATION" || error.reason === "COMMUNICATION_CHANNEL_DISABLED") {
      throw new CommandError(409, "Pharmacy WhatsApp notifications are disabled in organization settings.");
    }
    if (error.reason === "INSUFFICIENT_CREDITS") {
      throw new CommandError(409, "Organization WhatsApp credits are exhausted. Top up credits before sending.");
    }
    if (error.reason === "PHARMACY_RECIPIENT_PHONE_REQUIRED") {
      throw new CommandError(409, "Record a valid mobile/WhatsApp phone number on the party first.");
    }
    throw new CommandError(409, error.message);
  }
  throw error;
}

export async function sendRetailInvoiceWhatsApp(req: FastifyRequest, id: string) {
  const body = object(req.body, ["locationId", "confirmed", "optInReference", "phone", "organizationId", "organization_id"]);
  if (body.confirmed !== true) throw new CommandError(400, "Confirm sending the retail bill via WhatsApp");
  const scope = await purchaseScope(req, body.locationId);
  const isRoot = req.user?.role === "root";
  const canRetailShare = isRoot || await pharmacyRequestAllows(req, "sell") || await pharmacyRequestAllows(req, "collect") || await pharmacyRequestAllows(req, "manageCustomers");
  if (!canRetailShare) {
    throw new CommandError(403, "Sales or collection access is required to share pharmacy bills");
  }
  const invoice = await Invoice.findOne({
    _id: identifier(id),
    organizationId: scope.organizationId,
    locationId: scope.locationId,
    kind: "pharmacy",
    deletedAt: null,
  }).lean();
  if (!invoice) throw new CommandError(404, "Retail pharmacy bill not found");
  const partyId = (invoice as any).customerSnapshot?.partyId ? String((invoice as any).customerSnapshot.partyId) : undefined;
  if (typeof body.phone === "string" && body.phone.trim() && partyId && !isRoot && !(await pharmacyRequestAllows(req, "sell")) && !(await pharmacyRequestAllows(req, "manageCustomers"))) {
    throw new CommandError(403, "Sales or customer management access is required to override customer phone numbers");
  }
  const fallbackPhone =
    typeof body.phone === "string" && body.phone.trim()
      ? text(body.phone, "recipient phone", 7, 20)
      : (invoice as any).customerSnapshot?.phone || (invoice as any).taxDocument?.recipient?.phone;
  const optInRef =
    typeof body.optInReference === "string" && body.optInReference.trim()
      ? text(body.optInReference, "WhatsApp consent reference", 3, 120)
      : undefined;
  if (optInRef && partyId && !isRoot && !(await pharmacyRequestAllows(req, "manageCustomers"))) {
    throw new CommandError(403, "Customer management permission is required to record saved-party WhatsApp consent");
  }
  if (!partyId && !optInRef) {
    throw new CommandError(409, "Walk-in retail bills require an explicit WhatsApp consent reference.");
  }

  const key = requestKey(req);
  const payable = Number(invoice.totalAmount || 0).toFixed(2);
  const issuerName = (invoice as any).taxDocument?.issuer?.legalName || "Pharmacy";
  let queued: any;
  try {
    queued = await enqueuePharmacyWhatsAppDocument({
      domain: "pharmacy",
      organizationId: scope.organizationId,
      locationId: scope.locationId,
      ...(partyId ? { partyId } : {}),
      ...(!partyId && fallbackPhone ? { to: fallbackPhone } : {}),
      filename: `${invoice.invoiceNumber || "bill"}.pdf`,
      caption: `${issuerName}: Bill ${invoice.invoiceNumber} (INR ${payable})`,
      templateName: "pharmacy_document_share",
      parameters: [issuerName, invoice.invoiceNumber || "Bill", `INR ${payable}`],
      documentKind: "retail_invoice",
      documentId: String(invoice._id),
      toggleKey: "sendPharmacyReceiptWhatsApp",
      allowWithoutOptIn: !partyId && Boolean(optInRef),
      ...(optInRef ? { optInReference: optInRef } : {}),
      ...(key ? { idempotencyKey: `pharmacy-retail-wa:${String(invoice._id)}:${key}` } : {}),
    });
  } catch (err) {
    mapPolicyError(err);
  }

  await AuditLog.create({
    organizationId: scope.organizationId,
    userId: scope.actorId,
    action: "PHARMACY_RETAIL_BILL_WHATSAPP_QUEUED",
    category: "ADMIN",
    targetModel: "Invoice",
    targetId: invoice._id,
    details: { locationId: scope.locationId, messageId: String(queued._id), deliveryConfirmed: false },
  });

  return {
    messageId: String(queued._id),
    status: queued.status,
    documentNumber: invoice.invoiceNumber,
    phoneMasked: maskPhone(String(fallbackPhone || "")),
    deliveryConfirmed: false,
  };
}

export async function sendWholesaleInvoiceWhatsApp(req: FastifyRequest, id: string) {
  const body = object(req.body, ["locationId", "confirmed", "optInReference", "organizationId", "organization_id"]);
  if (body.confirmed !== true) throw new CommandError(400, "Confirm sending the B2B invoice via WhatsApp");
  const scope = await purchaseScope(req, body.locationId);
  const isRoot = req.user?.role === "root";
  if (!isRoot && !(await pharmacyRequestAllows(req, "sellWholesale")) && !(await pharmacyRequestAllows(req, "manageCustomers"))) {
    throw new CommandError(403, "Wholesale sales or customer management permission is required");
  }
  const invoice = await Invoice.findOne({
    _id: identifier(id),
    organizationId: scope.organizationId,
    locationId: scope.locationId,
    kind: "pharmacy",
    documentVersion: 4,
    deletedAt: null,
  }).lean();
  if (!invoice) throw new CommandError(404, "Wholesale invoice not found");
  const partyId = (invoice as any).customerSnapshot?.partyId
    ? String((invoice as any).customerSnapshot.partyId)
    : (invoice as any).buyerSnapshot?.partyId
      ? String((invoice as any).buyerSnapshot.partyId)
      : undefined;
  const optInRef =
    typeof body.optInReference === "string" && body.optInReference.trim()
      ? text(body.optInReference, "WhatsApp consent reference", 3, 120)
      : undefined;
  if (optInRef && partyId && !isRoot && !(await pharmacyRequestAllows(req, "manageCustomers"))) {
    throw new CommandError(403, "Customer management permission is required to record saved-party WhatsApp consent");
  }

  const key = requestKey(req);
  const payable = Number(invoice.totalAmount || 0).toFixed(2);
  const issuerName = (invoice as any).taxDocument?.issuer?.legalName || "Wholesale Pharmacy";
  let queued: any;
  try {
    queued = await enqueuePharmacyWhatsAppDocument({
      domain: "pharmacy",
      organizationId: scope.organizationId,
      locationId: scope.locationId,
      ...(partyId ? { partyId } : {}),
      filename: `${invoice.invoiceNumber || "b2b-invoice"}.pdf`,
      caption: `${issuerName}: B2B Tax Invoice ${invoice.invoiceNumber} (INR ${payable})`,
      templateName: "pharmacy_document_share",
      parameters: [issuerName, invoice.invoiceNumber || "Tax Invoice", `INR ${payable}`],
      documentKind: "wholesale_invoice",
      documentId: String(invoice._id),
      toggleKey: "sendPharmacyReceiptWhatsApp",
      ...(optInRef ? { optInReference: optInRef } : {}),
      ...(key ? { idempotencyKey: `pharmacy-b2b-wa:${String(invoice._id)}:${key}` } : {}),
    });
  } catch (err) {
    mapPolicyError(err);
  }

  await AuditLog.create({
    organizationId: scope.organizationId,
    userId: scope.actorId,
    action: "PHARMACY_WHOLESALE_INVOICE_WHATSAPP_QUEUED",
    category: "ADMIN",
    targetModel: "Invoice",
    targetId: invoice._id,
    details: { locationId: scope.locationId, messageId: String(queued._id), deliveryConfirmed: false },
  });

  return {
    messageId: String(queued._id),
    status: queued.status,
    documentNumber: invoice.invoiceNumber,
    deliveryConfirmed: false,
  };
}

export async function sendDeliveryChallanWhatsApp(req: FastifyRequest, id: string) {
  const body = object(req.body, ["locationId", "confirmed", "optInReference", "organizationId", "organization_id"]);
  if (body.confirmed !== true) throw new CommandError(400, "Confirm sending the delivery challan via WhatsApp");
  const scope = await purchaseScope(req, body.locationId);
  const isRoot = req.user?.role === "root";
  if (!isRoot && !(await pharmacyRequestAllows(req, "sellWholesale")) && !(await pharmacyRequestAllows(req, "manageCustomers"))) {
    throw new CommandError(403, "Wholesale sales or customer management permission is required");
  }
  const challan = await PharmacyDeliveryChallan.findOne({
    _id: identifier(id),
    organizationId: scope.organizationId,
    locationId: scope.locationId,
  }).lean();
  if (!challan) throw new CommandError(404, "Delivery challan not found");
  const partyId = challan.buyerId ? String(challan.buyerId) : undefined;
  const optInRef =
    typeof body.optInReference === "string" && body.optInReference.trim()
      ? text(body.optInReference, "WhatsApp consent reference", 3, 120)
      : undefined;
  if (optInRef && partyId && !isRoot && !(await pharmacyRequestAllows(req, "manageCustomers"))) {
    throw new CommandError(403, "Customer management permission is required to record saved-party WhatsApp consent");
  }
  const key = requestKey(req);
  const sellerName = (challan as any).sellerSnapshot?.legalName || "Wholesale Pharmacy";
  const payable = Number(((challan as any).totals?.payablePaise ?? 0) / 100).toFixed(2);
  let queued: any;
  try {
    queued = await enqueuePharmacyWhatsAppDocument({
      domain: "pharmacy",
      organizationId: scope.organizationId,
      locationId: scope.locationId,
      ...(partyId ? { partyId } : {}),
      filename: `${challan.challanNumber || "challan"}.pdf`,
      caption: `${sellerName}: CGST Rule 55 Delivery Challan ${challan.challanNumber} (Provisional INR ${payable})`,
      templateName: "pharmacy_document_share",
      parameters: [sellerName, `Challan ${challan.challanNumber}`, `INR ${payable}`],
      documentKind: "delivery_challan",
      documentId: String(challan._id),
      toggleKey: "sendPharmacyReceiptWhatsApp",
      ...(optInRef ? { optInReference: optInRef } : {}),
      ...(key ? { idempotencyKey: `pharmacy-challan-wa:${String(challan._id)}:${key}` } : {}),
    });
  } catch (err) {
    mapPolicyError(err);
  }

  await AuditLog.create({
    organizationId: scope.organizationId,
    userId: scope.actorId,
    action: "PHARMACY_CHALLAN_WHATSAPP_QUEUED",
    category: "ADMIN",
    targetModel: "PharmacyDeliveryChallan",
    targetId: challan._id,
    details: { locationId: scope.locationId, messageId: String(queued._id), deliveryConfirmed: false },
  });

  return {
    messageId: String(queued._id),
    status: queued.status,
    documentNumber: challan.challanNumber,
    deliveryConfirmed: false,
  };
}

export async function sendPurchaseOrderWhatsApp(req: FastifyRequest, id: string) {
  const body = object(req.body, ["locationId", "expectedRevision", "confirmed", "optInReference", "organizationId", "organization_id"]);
  if (body.confirmed !== true || !Number.isSafeInteger(body.expectedRevision)) {
    throw new CommandError(400, "Confirm sending the current purchase order to supplier via WhatsApp");
  }
  const scope = await purchaseScope(req, body.locationId);
  if (req.user?.role !== "root" && !(await pharmacyRequestAllows(req, "managePurchases"))) {
    throw new CommandError(403, "Purchase management permission is required");
  }
  const order = await PharmacyPurchaseOrder.findOne({
    _id: identifier(id),
    organizationId: scope.organizationId,
    locationId: scope.locationId,
  }).lean();
  if (!order) throw new CommandError(404, "Purchase order not found at this branch");
  if (order.revision !== body.expectedRevision) throw new CommandError(409, "Purchase order changed; reload before sending");
  if (["draft", "cancelled", "closed"].includes(order.state)) {
    throw new CommandError(409, "Mark the purchase order as submitted before sending to supplier");
  }
  const optInRef =
    typeof body.optInReference === "string" && body.optInReference.trim()
      ? text(body.optInReference, "WhatsApp consent reference", 3, 120)
      : undefined;
  const readiness = supplierProviderReadiness();
  const hasActiveLink =
    Boolean(order.supplierAccess?.tokenCiphertext) &&
    !order.supplierAccess?.revokedAt &&
    order.supplierAccess?.expiresAt &&
    new Date(order.supplierAccess.expiresAt) > new Date();
  const linkUrl =
    hasActiveLink && readiness.appOrigin
      ? `${new URL(readiness.appOrigin).origin}/supplier-order#${decryptField(order.supplierAccess!.tokenCiphertext!)}`
      : "";
  const buyerName = order.buyerSnapshot?.name || "Pharmacy";
  const key = requestKey(req);

  let queued: any;
  try {
    queued = await enqueuePharmacyWhatsAppDocument({
      domain: "pharmacy",
      organizationId: scope.organizationId,
      locationId: scope.locationId,
      partyId: String(order.supplierId),
      filename: `${order.reference || "PO"}.pdf`,
      caption: `${buyerName}: Purchase Order ${order.reference}.${linkUrl ? ` Supplier response portal: ${linkUrl}` : ""}`,
      templateName: "pharmacy_po_portal",
      parameters: [buyerName, order.reference, linkUrl || "PDF attached"],
      documentKind: "purchase_order",
      documentId: String(order._id),
      toggleKey: "sendPharmacyProcurementWhatsApp",
      ...(optInRef ? { optInReference: optInRef } : {}),
      ...(key ? { idempotencyKey: `pharmacy-po-wa:${String(order._id)}:${key}` } : {}),
    });
  } catch (err) {
    mapPolicyError(err);
  }

  await AuditLog.create({
    organizationId: scope.organizationId,
    userId: scope.actorId,
    action: "PHARMACY_PO_WHATSAPP_QUEUED",
    category: "ADMIN",
    targetModel: "PharmacyPurchaseOrder",
    targetId: order._id,
    details: { locationId: scope.locationId, messageId: String(queued._id), deliveryConfirmed: false },
  });

  return {
    messageId: String(queued._id),
    status: queued.status,
    reference: order.reference,
    deliveryConfirmed: false,
  };
}

export async function tryQueuePharmacyRecallWhatsApp(params: {
  organizationId: string;
  locationId: string;
  partyId: string;
  recallId: string;
  supplyId: string;
  recallNumber: string;
  productName: string;
  batchNumber?: string;
  documentNumber: string;
  reason: string;
}) {
  try {
    return await enqueuePharmacyWhatsAppTemplate({
      domain: "pharmacy",
      organizationId: params.organizationId,
      locationId: params.locationId,
      partyId: params.partyId,
      templateName: "pharmacy_document_notice",
      parameters: [params.recallNumber, params.productName, params.documentNumber],
      messageText: `URGENT RECALL ${params.recallNumber}: Stop using ${params.productName}${params.batchNumber ? ` (Batch ${params.batchNumber})` : ""} supplied under ${params.documentNumber}. Reason: ${params.reason}. Return unused units to pharmacy.`,
      toggleKey: "sendPharmacyReminderWhatsApp",
      allowWithoutOptIn: false,
      idempotencyKey: `pharmacy-recall-wa:${params.recallId}:${params.supplyId}`,
    });
  } catch {
    return null;
  }
}
