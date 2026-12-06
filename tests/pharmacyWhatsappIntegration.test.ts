import crypto from "node:crypto";
import mongoose from "mongoose";
import { beforeAll, describe, expect, it } from "vitest";
import { app } from "../index.ts";
import { Invoice } from "../models/Invoice.ts";
import { Location } from "../models/Location.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { NotificationLog } from "../models/NotificationLog.ts";
import { Organization } from "../models/Organization.ts";
import { OutboundMessage } from "../models/OutboundMessage.ts";
import { PharmacyCustomerReminder } from "../models/PharmacyCustomerReminder.ts";
import { PharmacyDeliveryChallan } from "../models/PharmacyDeliveryChallan.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyPurchaseOrder } from "../models/PharmacyPurchaseOrder.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { UsageRecord } from "../models/UsageRecord.ts";
import { queueDuePharmacyReminders } from "../services/PharmacyCustomerReminderService.ts";
import { outboundMessageDeliveryWorker } from "../services/OutboundMessageDeliveryWorker.ts";
import { processWhatsAppWebhookPayload } from "../services/WhatsAppWebhookPayloadService.ts";
import {
  buildB2bInvoicePdf,
  buildDeliveryChallanPdf,
  buildPurchaseOrderPdf,
  buildRetailInvoicePdf,
} from "../utilities/b2bInvoicePdf.ts";
import { pharmacyRetailFixture } from "./helpers/pharmacyRetailFixture.ts";

const uid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);
const pdfMagic = (buf: Buffer) => buf.subarray(0, 5).equals(Buffer.from("%PDF-"));

beforeAll(async () => {
  await app.ready();
  await Promise.all(Object.values(mongoose.models).map(m => m.init()));
  process.env.META_WHATSAPP_WABA_ID = process.env.META_WHATSAPP_WABA_ID || "109283746599111";
  process.env.META_WHATSAPP_PHONE_NUMBER_ID = process.env.META_WHATSAPP_PHONE_NUMBER_ID || "104928374699111";
  process.env.PUBLIC_API_BASE_URL = process.env.PUBLIC_API_BASE_URL || "https://app.ekavyu.test";
});

describe("Pharmacy WhatsApp Integration via Existing OutboundMessage Worker", () => {
  it("shares retail/wholesale/challan/PO PDFs, schedules WhatsApp reminders, deducts credits, and enforces STOP opt-out", async () => {
    const f = await pharmacyRetailFixture([
      "PHARMACY_SELL",
      "PHARMACY_VIEW_SALES",
      "PHARMACY_MANAGE_CUSTOMERS",
      "PHARMACY_COLLECT_PAYMENT",
      "PHARMACY_PURCHASE",
      "PHARMACY_VIEW_WHOLESALE",
      "PHARMACY_SELL_WHOLESALE",
      "MANAGE_ORGANIZATION",
    ]);

    await Location.updateOne(
      { _id: f.locationId },
      {
        $set: {
          pharmacyCapability: {
            enabled: true,
            retailEnabled: true,
            wholesaleEnabled: true,
            inventoryMode: "tracked",
            revision: 1,
            reviewReference: "REV-WA-WHL",
            confirmedBy: f.user.id,
            confirmedAt: new Date(),
          },
        },
      },
    );

    const retailCustomer = await PharmacyParty.create({
      organizationId: f.organizationId,
      locationIds: [f.locationId],
      name: "Meera Patient",
      normalizedName: "meera patient",
      kinds: ["customer"],
      customerType: "retail",
      address: "18 MG Road, Pune",
      stateCode: "27",
      phone: "9876501234",
      email: "meera@example.test",
      gstRegistration: "unregistered",
      revision: 0,
      createdBy: f.user.id,
      updatedBy: f.user.id,
    });

    const customer = await PharmacyParty.create({
      organizationId: f.organizationId,
      locationIds: [f.locationId],
      name: "Meera Wholesalers",
      normalizedName: "meera wholesalers",
      kinds: ["customer"],
      customerType: "distributor",
      address: "18 MG Road, Pune",
      stateCode: "27",
      phone: "9876505678",
      email: "b2b.meera@example.test",
      gstRegistration: "registered",
      gstin: "27AABCM1234D1Z5",
      licence: { number: "20B-MH-500", validUntil: "2030-12-31", stateCode: "27", formType: "20B_21B", status: "active" },
      communicationConsent: {
        whatsappOptIn: true,
        whatsappOptInAt: new Date(),
        whatsappOptInRef: "B2B-ONBOARD-01",
      },
      revision: 0,
      createdBy: f.user.id,
      updatedBy: f.user.id,
    });

    const supplier = await PharmacyParty.create({
      organizationId: f.organizationId,
      locationIds: [f.locationId],
      name: "Apex Pharma Distributors",
      normalizedName: "apex pharma distributors",
      kinds: ["supplier"],
      address: "Plot 9 MIDC, Pune",
      stateCode: "27",
      phone: "9811122233",
      gstRegistration: "registered",
      gstin: "27AABCA9999K1Z2",
      licence: { number: "20B-SUP-10", validUntil: "2030-12-31" },
      revision: 0,
      createdBy: f.user.id,
      updatedBy: f.user.id,
    });

    // 1. Issue a retail bill for recorded customer
    const saleRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales",
      headers: { ...f.headers, "idempotency-key": crypto.randomUUID() },
      payload: {
        ...f.input,
        customerId: retailCustomer.id,
        expectedCustomerRevision: retailCustomer.revision,
        payment: {
          locationId: f.locationId,
          expectedPaymentRevision: 0,
          expectedBalancePaise: 2000,
          cashTenderedPaise: 2000,
          manualConfirmed: true,
          entries: [{ componentId: `cash-${uid()}`, amountPaise: 2000, paymentMethod: "cash" }],
        },
      },
    });
    expect(saleRes.statusCode, saleRes.body).toBe(201);
    const retailInvoiceId = saleRes.json().data.invoiceId;
    const retailInvoice = await Invoice.findById(retailInvoiceId).lean();
    expect(pdfMagic(buildRetailInvoicePdf(retailInvoice))).toBe(true);

    // 2. Sending without opt-in and without optInReference fails cleanly
    const blockedNoConsent = await app.inject({
      method: "POST",
      url: `/api/pharmacy/sales/${retailInvoiceId}/send-whatsapp`,
      headers: { ...f.headers, "idempotency-key": crypto.randomUUID() },
      payload: { locationId: f.locationId, confirmed: true },
    });
    expect(blockedNoConsent.statusCode).toBe(409);

    // 3. Record explicit customer WhatsApp opt-in consent
    const consentRes = await app.inject({
      method: "PUT",
      url: `/api/pharmacy/parties/${retailCustomer.id}/whatsapp-consent`,
      headers: f.headers,
      payload: {
        locationId: f.locationId,
        expectedRevision: retailCustomer.revision,
        whatsappOptIn: true,
        whatsappOptOut: false,
        consentReference: "REG-FORM-WA-01",
      },
    });
    expect(consentRes.statusCode, consentRes.body).toBe(200);
    expect(consentRes.json().data.communicationConsent.whatsappOptIn).toBe(true);

    // 4. Queue Retail Invoice WhatsApp PDF share
    const retailWa = await app.inject({
      method: "POST",
      url: `/api/pharmacy/sales/${retailInvoiceId}/send-whatsapp`,
      headers: { ...f.headers, "idempotency-key": crypto.randomUUID() },
      payload: { locationId: f.locationId, confirmed: true },
    });
    expect(retailWa.statusCode, retailWa.body).toBe(200);
    expect(retailWa.json().data.deliveryConfirmed).toBe(false);

    // 5. Issue real B2B Wholesale Invoice + Rule 55 Delivery Challan via API and queue WhatsApp PDFs
    await PharmacyTaxProfile.updateOne(
      { locationId: f.locationId },
      { $set: { registration: "regular", gstin: "27AAACE1234F1Z5", gstinVerifiedAt: new Date(), pricesIncludeTax: false }, $inc: { revision: 1 } },
    );
    await Medicine.updateOne(
      { _id: f.medicine._id },
      {
        $set: {
          hsnCode: "3004",
          gstRate: 12,
          wholesalePricing: { defaultRatePaise: 1000, ptrPaise: 1000 },
          taxClassification: { confirmedAt: new Date(), confirmedBy: f.user.id, reviewReference: "TAX-WHL", hsnCode: "3004", unitCode: "TAB", gstRate: 12, treatment: "taxable" },
        },
      },
    );
    await MedicineBatch.updateOne({ medicineId: f.medicine._id }, { $set: { ptrPaise: 1000, hsnCode: "3004", gstRate: 12 } });

    const whlLine = {
      lineId: `wl-${uid()}`,
      medicineId: f.medicine.id,
      expectedUnitVersion: 1,
      packs: 0,
      looseUnits: 3,
      priceBasis: "ptr",
      rateUnit: "base",
      tradeDiscountBps: 0,
      discountPaise: 0,
    };
    const quoteRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: f.headers,
      payload: { locationId: f.locationId, customerId: customer.id, invoiceDiscountPaise: 0, roundOffPaise: 0, lines: [whlLine] },
    });
    expect(quoteRes.statusCode, quoteRes.body).toBe(200);
    const quote = quoteRes.json().data;
    const medReloaded = await Medicine.findById(f.medicine.id).lean();
    const b2bIssueRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...f.headers, "idempotency-key": crypto.randomUUID() },
      payload: {
        locationId: f.locationId,
        customerId: customer.id,
        expectedCustomerRevision: customer.revision,
        expectedProfileRevision: 2,
        expectedTotalPaise: quote.calculation.totals.payablePaise,
        expectedQuoteHash: quote.quoteHash,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ ...whlLine, expectedStockRevision: medReloaded?.stockRevision ?? 0, expectedLineTotalPaise: quote.lines[0].lineTotalPaise }],
      },
    });
    expect(b2bIssueRes.statusCode, b2bIssueRes.body).toBe(201);
    const b2bInvoiceId = b2bIssueRes.json().data.invoiceId;
    const b2bInvoice = await Invoice.findById(b2bInvoiceId).lean();
    expect(pdfMagic(buildB2bInvoicePdf(b2bInvoice))).toBe(true);

    const b2bWa = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${b2bInvoiceId}/send-whatsapp`,
      headers: { ...f.headers, "idempotency-key": crypto.randomUUID() },
      payload: { locationId: f.locationId, confirmed: true },
    });
    expect(b2bWa.statusCode, b2bWa.body).toBe(200);

    const chlLine = { ...whlLine, lineId: `cl-${uid()}`, looseUnits: 2 };
    const challanRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/challans",
      headers: { ...f.headers, "idempotency-key": crypto.randomUUID() },
      payload: {
        locationId: f.locationId,
        customerId: customer.id,
        expectedCustomerRevision: customer.revision,
        expectedProfileRevision: 2,
        movementReason: "sale_on_approval",
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [chlLine],
      },
    });
    expect(challanRes.statusCode, challanRes.body).toBe(201);
    const challanId = challanRes.json().data.id;
    const challanDoc = await PharmacyDeliveryChallan.findById(challanId).lean();
    expect(pdfMagic(buildDeliveryChallanPdf(challanDoc))).toBe(true);

    const challanWa = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/challans/${challanId}/send-whatsapp`,
      headers: { ...f.headers, "idempotency-key": crypto.randomUUID() },
      payload: { locationId: f.locationId, confirmed: true },
    });
    expect(challanWa.statusCode, challanWa.body).toBe(200);

    // 6. Create & submit Purchase Order, verify PDF, and queue supplier WhatsApp
    const po = await PharmacyPurchaseOrder.create({
      organizationId: f.organizationId,
      locationId: f.locationId,
      supplierId: supplier._id,
      reference: `PO-${uid()}`,
      normalizedReference: `PO-${uid()}`.toUpperCase(),
      state: "submitted",
      revision: 1,
      buyerSnapshot: { name: "Ekavyu Pharmacy", branch: "Retail branch", address: "Pune" },
      supplierSnapshot: { partyId: supplier._id, revision: 0, name: supplier.name, address: supplier.address, gstRegistration: "registered", gstin: supplier.gstin },
      lines: [{ lineId: `pol-${uid()}`, medicineId: f.medicine._id, quantity: 20, packs: 2, looseUnits: 0, medicineSnapshot: { name: f.medicine.name, genericName: "Synthetic" }, unitSnapshot: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 } }],
      createdBy: f.user.id,
      updatedBy: f.user.id,
    });
    expect(pdfMagic(buildPurchaseOrderPdf(po.toObject()))).toBe(true);

    const poWa = await app.inject({
      method: "POST",
      url: `/api/pharmacy/purchase-orders/${po.id}/supplier-whatsapp`,
      headers: { ...f.headers, "idempotency-key": crypto.randomUUID() },
      payload: { locationId: f.locationId, expectedRevision: 1, confirmed: true, optInReference: "SUP-ORD-01" },
    });
    expect(poWa.statusCode, poWa.body).toBe(200);

    // 7. Schedule customer WhatsApp reminder and run due reminder job
    const dueIso = new Date(Date.now() + 2000).toISOString();
    const remRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/customer-reminders",
      headers: { ...f.headers, "idempotency-key": crypto.randomUUID() },
      payload: {
        locationId: f.locationId,
        partyId: retailCustomer.id,
        kind: "refill",
        channel: "whatsapp",
        dueAt: dueIso,
        expectedRecipient: retailCustomer.phone,
        consentConfirmed: true,
        consentReference: "WA-REM-CONSENT",
      },
    });
    expect(remRes.statusCode, remRes.body).toBe(200);
    await PharmacyCustomerReminder.updateOne({ _id: remRes.json().data.id }, { $set: { dueAt: new Date(Date.now() - 1000) } });
    const queuedCount = await queueDuePharmacyReminders();
    expect(queuedCount).toBe(1);

    // 8. Run existing shared OutboundMessage worker and confirm all 5 messages dispatch & deduct 5 shared credits
    const processed = await outboundMessageDeliveryWorker.processBatch(10);
    expect(processed.processed).toBe(5);
    const orgAfter = await Organization.findById(f.organizationId).lean();
    expect(orgAfter?.whatsappConfig?.creditsBalance).toBe(495);
    expect(orgAfter?.whatsappConfig?.creditsUsedThisMonth).toBe(5);
    const logsCount = await NotificationLog.countDocuments({ organizationId: f.organizationId, channel: "whatsapp", status: "accepted" });
    expect(logsCount).toBe(5);
    const usage = await UsageRecord.findOne({ organizationId: f.organizationId }).lean();
    expect(usage?.whatsappSentCount).toBe(5);

    // 9. Disable receipt WhatsApp notification toggle via PATCH and verify enforcement
    const disableToggle = await app.inject({
      method: "PATCH",
      url: "/api/organization/whatsapp",
      headers: f.headers,
      payload: { organizationId: f.organizationId, notifications: { sendPharmacyReceiptWhatsApp: false } },
    });
    expect(disableToggle.statusCode, disableToggle.body).toBe(200);
    const deniedToggle = await app.inject({
      method: "POST",
      url: `/api/pharmacy/sales/${retailInvoiceId}/send-whatsapp`,
      headers: { ...f.headers, "idempotency-key": crypto.randomUUID() },
      payload: { locationId: f.locationId, confirmed: true },
    });
    expect(deniedToggle.statusCode).toBe(409);

    // 10. Inbound STOP webhook opts out the PharmacyParty and suppresses further WhatsApp sends
    await processWhatsAppWebhookPayload({
      entry: [
        {
          id: process.env.META_WHATSAPP_WABA_ID,
          owner: { scope: "platform", organizationId: f.organizationId },
          changes: [
            {
              field: "messages",
              value: {
                metadata: { phone_number_id: process.env.META_WHATSAPP_PHONE_NUMBER_ID },
                messages: [{ id: `wamid.stop.${uid()}`, from: "919876501234", timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: "STOP" } }],
              },
            },
          ],
        },
      ],
    });
    const optedOutParty = await PharmacyParty.findById(retailCustomer.id).lean();
    expect(optedOutParty?.communicationConsent?.whatsappOptOut).toBe(true);
    expect(optedOutParty?.communicationConsent?.whatsappOptIn).toBe(false);

    // Re-enable toggle, confirm party opt-out still blocks WhatsApp reminder/share
    await Organization.updateOne({ _id: f.organizationId }, { $set: { "whatsappConfig.notifications.sendPharmacyReceiptWhatsApp": true } });
    const deniedOptOut = await app.inject({
      method: "POST",
      url: `/api/pharmacy/sales/${retailInvoiceId}/send-whatsapp`,
      headers: { ...f.headers, "idempotency-key": crypto.randomUUID() },
      payload: { locationId: f.locationId, confirmed: true },
    });
    expect(deniedOptOut.statusCode).toBe(409);
  });
});
