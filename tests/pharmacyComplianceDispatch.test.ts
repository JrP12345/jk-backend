import crypto from "node:crypto";
import mongoose from "mongoose";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { app } from "../index.ts";
import { DomainEventOutbox } from "../models/DomainEventOutbox.ts";
import { Invoice } from "../models/Invoice.ts";
import { Location } from "../models/Location.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { Organization } from "../models/Organization.ts";
import { PharmacyDeliveryChallan } from "../models/PharmacyDeliveryChallan.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { Role } from "../models/Role.ts";
import { StockMovement } from "../models/StockMovement.ts";
import { User } from "../models/User.ts";
import { DomainEventDeliveryWorker } from "../services/DomainEventDeliveryWorker.ts";
import {
  IrpUpstreamError,
  setIrpGspAdapterForTesting,
  type IrpGspAdapter,
} from "../services/providers/IrpGspProvider.ts";
import { createAuthSession } from "../utilities/helpers.ts";
import { formatEwbTimestampIst, setIrpQrVerificationPublicKeysForTesting } from "../utilities/pharmacyCompliance.ts";
import { lotExpiry } from "../utilities/pharmacyLot.ts";
import { createTestIrpKeypair, signTestNicIrnEvidence } from "./helpers/eInvoiceTestSigner.ts";

const uid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);
const testIrpKeypair = createTestIrpKeypair();

beforeAll(async () => {
  await app.ready();
  await Promise.all(Object.values(mongoose.models).map(m => m.init()));
});

afterEach(() => {
  setIrpGspAdapterForTesting(null);
  setIrpQrVerificationPublicKeysForTesting(null);
});

async function createActor(organizationId: string, locationId: string, permissions: string[]) {
  const role = `role_${uid()}`;
  await Role.create({ name: role, organizationId, permissions });
  const user = await User.create({ name: "Compliance Staff", email: `${uid()}@example.test`, role });
  await OrgMember.create({ organizationId, userId: user.id, role, locationAccess: { mode: "selected", locationIds: [locationId] } });
  const session = await createAuthSession({ id: user.id, role, email: user.email!, organization_id: organizationId });
  return { user, headers: { authorization: `Bearer ${session.accessToken}` } };
}

async function setupComplianceFixture(opts: {
  eInvoiceMode?: "blocked" | "manual_portal" | "gsp_api";
  turnoverTier?: "under_5cr" | "5cr_to_10cr" | "10cr_and_above";
  eWayBillEnabled?: boolean;
  eWayBillMode?: "none" | "irp_integrated" | "gsp_api" | "manual_portal";
  eWayInterstateThresholdPaise?: number;
  sellerPincode?: string;
  buyerPincode?: string;
} = {}) {
  const organizationId = (await Organization.create({ name: "Ekavyu Compliance Org", city: "Ahmedabad", countryCode: "IN", currency: "INR" })).id;
  const locationId = (await Location.create({
    organizationId,
    name: "Compliance Depot",
    city: "Ahmedabad",
    pharmacyCapability: { enabled: true, wholesaleEnabled: true, inventoryMode: "tracked", revision: 1 },
  })).id;

  const owner = await createActor(organizationId, locationId, [
    "MANAGE_ORGANIZATION",
    "MANAGE_MEDICINES",
    "PHARMACY_VIEW_WHOLESALE",
    "PHARMACY_SELL_WHOLESALE",
    "PHARMACY_VIEW_STOCK",
    "PHARMACY_VIEW_SALES",
    "PHARMACY_COLLECT_PAYMENT",
    "PHARMACY_SETTLE_FINANCE",
    "PHARMACY_VIEW_SETTLEMENTS",
    "PHARMACY_RETURN",
    "PHARMACY_APPROVE_RETURN",
  ]);

  const profile = await PharmacyTaxProfile.create({
    organizationId,
    locationId,
    revision: 1,
    registration: "regular",
    legalName: "Ekavyu Pharma Wholesale LLP",
    address: "Sanand Pharma Zone",
    city: "Ahmedabad",
    pincode: opts.sellerPincode ?? "380015",
    stateCode: "24",
    gstin: "24AAACE1234F1Z5",
    drugLicenceNumbers: ["GJ-20-100"],
    wholesaleDrugLicenceNumbers: ["GJ-20B-101", "GJ-21B-102"],
    drugLicences: [
      { formType: "20", number: "GJ-20-100", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      { formType: "21", number: "GJ-21-101", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      { formType: "20B", number: "GJ-20B-101", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      { formType: "21B", number: "GJ-21B-102", validUntil: "2099-12-31", stateCode: "24", status: "active" },
    ],
    authorisedSignatory: "Jay Signatory",
    wholesaleAuthorisedSignatory: "Jay Wholesale",
    reviewReference: "REV-COMP-1",
    pricesIncludeTax: false,
    electronicReportingRequired: opts.turnoverTier !== undefined && opts.turnoverTier !== "under_5cr",
    minimumHsnDigits: 4,
    complianceConfig: {
      eInvoiceMode: opts.eInvoiceMode ?? "manual_portal",
      turnoverTier: opts.turnoverTier ?? "10cr_and_above",
      enforceIrnBeforeDispatch: true,
      eWayBillEnabled: opts.eWayBillEnabled ?? true,
      eWayBillMode: opts.eWayBillMode ?? "manual_portal",
      eWayInterstateThresholdPaise: opts.eWayInterstateThresholdPaise ?? 5_000_000,
      eWayIntrastateThresholdPaise: 5_000_000,
      enforceEwbBeforeDispatch: true,
      requireDispatchComplianceOnIssue: false,
    },
    confirmedBy: owner.user.id,
    confirmedAt: new Date(),
  });

  const med = await Medicine.create({
    locationId,
    name: "Cefixime 200mg B2B",
    genericName: "Cefixime",
    manufacturer: "Alkem Pharma",
    price: 200,
    costPrice: 80,
    wholesalePricing: { defaultRatePaise: 150000, ptrPaise: 150000, ptsPaise: 140000 },
    stockQuantity: 1000,
    stockRevision: 0,
    hsnCode: "3004",
    gstRate: 12,
    taxRevision: 1,
    taxClassification: { confirmedAt: new Date(), confirmedBy: owner.user.id, reviewReference: "TAX-C1", hsnCode: "3004", unitCode: "TAB", gstRate: 12, treatment: "taxable" },
    scheduleType: "general",
    dispensingRevision: 1,
    dispensingReview: { confirmedAt: new Date(), confirmedBy: owner.user.id, reviewReference: "DISP-C1", scheduleType: "general" },
    unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
  });
  const exp = lotExpiry({ precision: "day", value: "2029-06-30" }, "Asia/Kolkata");
  const batch = await MedicineBatch.create({
    organizationId,
    locationId,
    medicineId: med._id,
    batchNumber: "CFX-001",
    expiryDate: exp.cutoff,
    expirySnapshot: exp,
    lotVersion: 1,
    receiptLineId: `line_${uid()}`,
    receiptKind: "receipt",
    receivedAt: new Date(Date.now() - 86400000),
    receivedQuantity: 1000,
    quantity: 1000,
    costBasis: { totalPaise: 80000000, receivedBaseUnits: 1000, currency: "INR" },
    purchaseCost: 800,
    mrp: 2000,
    mrpPaise: 200000,
    sellingPrice: 1500,
    sellingPricePaise: 150000,
    ptrPaise: 150000,
    ptsPaise: 140000,
    hsnCode: "3004",
    gstRate: 12,
    unitSnapshot: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
    status: "active",
  });

  const interstateBuyer = await PharmacyParty.create({
    organizationId,
    locationIds: [locationId],
    kinds: ["customer"],
    customerType: "distributor",
    name: "Maharashtra MedTrade Pvt Ltd",
    normalizedName: "maharashtra medtrade pvt ltd",
    address: "Andheri East",
    city: "Mumbai",
    ...(opts.buyerPincode !== "" ? { pincode: opts.buyerPincode ?? "400053" } : {}),
    stateCode: "27",
    shippingAddress: "Bhiwandi Logistics Park",
    shippingCity: "Thane",
    ...(opts.buyerPincode !== "" ? { shippingPincode: opts.buyerPincode ?? "400053" } : {}),
    shippingStateCode: "27",
    gstRegistration: "registered",
    gstin: "27AABCD1234F1Z5",
    licence: { number: "MH-20B-900", formType: "20B_21B", validUntil: "2099-12-31", stateCode: "27" },
    creditPolicy: { limitPaise: 1_000_000_000, termsDays: 30, blockOverdue: false },
    createdBy: owner.user.id,
    updatedBy: owner.user.id,
    revision: 0,
  });

  const samePanDepot = await PharmacyParty.create({
    organizationId,
    locationIds: [locationId],
    kinds: ["customer"],
    customerType: "stockist",
    name: "Ekavyu Surat Branch",
    normalizedName: "ekavyu surat branch",
    address: "Ring Road, Surat",
    city: "Surat",
    pincode: "395002",
    stateCode: "24",
    gstRegistration: "registered",
    gstin: "24AAACE1234F2Z4",
    licence: { number: "GJ-20B-777", formType: "20B_21B", validUntil: "2099-12-31", stateCode: "24" },
    createdBy: owner.user.id,
    updatedBy: owner.user.id,
    revision: 0,
  });

  return { organizationId, locationId, owner, profile, med, batch, interstateBuyer, samePanDepot };
}

describe("Pharmacy B2B Compliance, IRP/GSP Retries, Dispatch & Rule 55 Delivery Challans", () => {
  it("enforces mandatory PIN/registration, allows counter pickup, blocks dispatch without IRN/EWB Part-B, supports manual portal flow, and generates Packing/Dispatch/Statement PDFs", async () => {
    // 1. Missing buyer PIN blocks B2B e-invoice issue upfront
    const missingPin = await setupComplianceFixture({ eInvoiceMode: "manual_portal", turnoverTier: "5cr_to_10cr", buyerPincode: "" });
    const quoteBad = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: missingPin.owner.headers,
      payload: {
        locationId: missingPin.locationId,
        customerId: missingPin.interstateBuyer.id,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "comp-line-1", medicineId: missingPin.med.id, expectedUnitVersion: 1, quantity: 40, priceBasis: "ptr", tradeDiscountBps: 0, discountPaise: 0 }],
      },
    });
    expect(quoteBad.statusCode).toBe(200);
    expect(quoteBad.json().data.issuanceEligible).toBe(false);
    expect(quoteBad.json().data.issuanceBlockers.join(" ")).toMatch(/PIN code/i);

    const issueBad = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...missingPin.owner.headers, "idempotency-key": `blk_${uid()}` },
      payload: {
        locationId: missingPin.locationId,
        customerId: missingPin.interstateBuyer.id,
        expectedCustomerRevision: missingPin.interstateBuyer.revision,
        expectedProfileRevision: missingPin.profile.revision,
        expectedTotalPaise: quoteBad.json().data.calculation.totals.payablePaise,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "comp-line-1", medicineId: missingPin.med.id, expectedUnitVersion: 1, expectedStockRevision: 0, quantity: 40, priceBasis: "ptr", tradeDiscountBps: 0, discountPaise: 0 }],
      },
    });
    expect(issueBad.statusCode).toBe(409);

    // 2. Full manual portal compliance + dispatch flow (> ₹50,000 consignment = 40 * ₹1500 + 12% GST = ₹67,200)
    const fx = await setupComplianceFixture({ eInvoiceMode: "manual_portal", eWayBillEnabled: true, eWayBillMode: "manual_portal" });
    const quoteRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: fx.owner.headers,
      payload: {
        locationId: fx.locationId,
        customerId: fx.interstateBuyer.id,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "comp-line-1", medicineId: fx.med.id, expectedUnitVersion: 1, packs: 40, priceBasis: "ptr", tradeDiscountBps: 0, discountPaise: 0 }],
      },
    });
    expect(quoteRes.statusCode).toBe(200);
    const quote = quoteRes.json().data;
    expect(quote.compliancePreview.eInvoiceApplicable).toBe(true);
    expect(quote.compliancePreview.eWayBillApplicable).toBe(true);

    // Ordinary counter issue succeeds WITHOUT forcing transport fields at issue time
    const invKey = `inv_${uid()}`;
    const issueRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...fx.owner.headers, "idempotency-key": invKey },
      payload: {
        locationId: fx.locationId,
        customerId: fx.interstateBuyer.id,
        expectedCustomerRevision: fx.interstateBuyer.revision,
        expectedProfileRevision: fx.profile.revision,
        expectedTotalPaise: quote.calculation.totals.payablePaise,
        expectedQuoteHash: quote.quoteHash,
        includeDocument: true,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "comp-line-1", medicineId: fx.med.id, expectedUnitVersion: 1, expectedStockRevision: 0, packs: 40, priceBasis: "ptr", tradeDiscountBps: 0, discountPaise: 0 }],
      },
    });
    expect(issueRes.statusCode, issueRes.body).toBe(201);
    const inv = issueRes.json().data;
    expect(inv.eInvoice.status).toBe("pending_manual");
    expect(inv.eWayBill.status).toBe("pending");
    expect(inv.dispatch.mode).toBe("counter_pickup");

    // Dispatch MUST be blocked while IRN is missing
    const dispBlockedIrn = await app.inject({
      method: "PUT",
      url: `/api/pharmacy/wholesale/invoices/${inv.invoiceId}/dispatch`,
      headers: fx.owner.headers,
      payload: { locationId: fx.locationId, expectedDispatchRevision: 0, mode: "delivery", status: "dispatched", transportMode: "road", vehicleNo: "GJ01AB1234" },
    });
    expect(dispBlockedIrn.statusCode).toBe(409);
    expect(dispBlockedIrn.json().message).toMatch(/IRN/);

    // Download official NIC e-Invoice JSON v1.1 & EWB JSON
    const nicJsonRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/wholesale/invoices/${inv.invoiceId}/e-invoice/json?locationId=${fx.locationId}`,
      headers: fx.owner.headers,
    });
    expect(nicJsonRes.statusCode).toBe(200);
    expect(nicJsonRes.json().data.payload.Version).toBe("1.1");
    expect(nicJsonRes.json().data.payload.DocDtls.Typ).toBe("INV");

    const ewbJsonRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/wholesale/invoices/${inv.invoiceId}/e-way-bill/json?locationId=${fx.locationId}`,
      headers: fx.owner.headers,
    });
    expect(ewbJsonRes.statusCode).toBe(200);
    expect(ewbJsonRes.json().data.payload.docType).toBe("INV");

    // Strict rejection of fake/non-hex IRN & synthetic QR on manual recording
    const fakeIrnRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${inv.invoiceId}/e-invoice/manual`,
      headers: { ...fx.owner.headers, "idempotency-key": `mirn_${uid()}` },
      payload: { locationId: fx.locationId, irn: "FAKE-IRN-123", ackNo: "123456", ackDt: "2026-11-29 10:00:00", signedQrCode: "SYNTHETIC-QR-DATA-DO-NOT-ACCEPT" },
    });
    expect(fakeIrnRes.statusCode).toBe(400);

    // Record verified NIC Portal IRN + RS256 SignedQRCode
    setIrpQrVerificationPublicKeysForTesting([testIrpKeypair.publicKeyPem]);
    const invDoc = await Invoice.findById(inv.invoiceId).lean();
    const signedPortalProof = signTestNicIrnEvidence({
      privateKeyPem: testIrpKeypair.privateKeyPem,
      sellerGstin: "24AAACE1234F1Z5",
      buyerGstin: String(invDoc!.customerGstin || invDoc!.taxDocument?.recipient?.gstin),
      docType: "INV",
      docNo: invDoc!.invoiceNumber,
      issuedAt: invDoc!.issuedAt!,
      totalValuePaise: Number(invDoc!.calculation?.totals?.payablePaise ?? Math.round((invDoc!.totalAmount || 0) * 100)),
      ackNo: "112600987654",
      ackDt: "2026-11-29 10:05:00",
    });
    const validIrnRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${inv.invoiceId}/e-invoice/manual`,
      headers: { ...fx.owner.headers, "idempotency-key": `mirn_${uid()}` },
      payload: {
        locationId: fx.locationId,
        ...signedPortalProof,
      },
    });
    expect(validIrnRes.statusCode, validIrnRes.body).toBe(200);
    expect(validIrnRes.json().data.eInvoice.status).toBe("irn_generated");
    expect(validIrnRes.json().data.eInvoice.verificationStatus).toBe("verified");
    expect(validIrnRes.json().data.eInvoice.verificationMethod).toBe("nic_qr_signature");

    // Dispatch MUST STILL be blocked because E-Way Bill Part A is missing
    const dispBlockedEwb = await app.inject({
      method: "PUT",
      url: `/api/pharmacy/wholesale/invoices/${inv.invoiceId}/dispatch`,
      headers: fx.owner.headers,
      payload: { locationId: fx.locationId, expectedDispatchRevision: 0, mode: "delivery", status: "dispatched", transportMode: "road", vehicleNo: "GJ01AB1234" },
    });
    expect(dispBlockedEwb.statusCode).toBe(409);
    expect(dispBlockedEwb.json().message).toMatch(/E-Way Bill/);

    const freshNowIst = formatEwbTimestampIst(Date.now());
    const futureValidIst = formatEwbTimestampIst(Date.now() + 2 * 86400_000);
    // Record Portal EWB without Part-B vehicle -> enters part_b_pending; dispatch blocked until Part-B vehicle added
    const manEwb = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${inv.invoiceId}/e-way-bill/manual`,
      headers: fx.owner.headers,
      payload: { locationId: fx.locationId, ewbNo: "141009988776", ewbDate: freshNowIst, validUntil: futureValidIst },
    });
    expect(manEwb.statusCode).toBe(200);
    expect(manEwb.json().data.eWayBill.status).toBe("part_b_pending");

    const dispNoVeh = await app.inject({
      method: "PUT",
      url: `/api/pharmacy/wholesale/invoices/${inv.invoiceId}/dispatch`,
      headers: fx.owner.headers,
      payload: { locationId: fx.locationId, expectedDispatchRevision: 0, mode: "delivery", status: "dispatched", transportMode: "road" },
    });
    expect(dispNoVeh.statusCode).toBe(409);

    // Complete dispatch with valid Vehicle No, Transporter, LR & packages -> succeeds!
    const dispOk = await app.inject({
      method: "PUT",
      url: `/api/pharmacy/wholesale/invoices/${inv.invoiceId}/dispatch`,
      headers: fx.owner.headers,
      payload: {
        locationId: fx.locationId,
        expectedDispatchRevision: 0,
        mode: "delivery",
        status: "dispatched",
        transportMode: "road",
        vehicleNo: "GJ01AB1234",
        transporterName: "Western Cold Logistics",
        transporterId: "24AABCW1111F1Z5",
        consignmentRef: "LR-88291",
        consignmentDate: "2026-11-29",
        packageCount: 3,
        grossWeightKg: 14.5,
      },
    });
    expect(dispOk.statusCode, dispOk.body).toBe(200);
    expect(dispOk.json().data.dispatch.status).toBe("dispatched");
    expect(dispOk.json().data.dispatch.revision).toBe(1);

    // Download Packing Slip, Dispatch Note, A4 B2B PDF & Consolidated Customer Period Statement PDF
    for (const url of [
      `/api/pharmacy/wholesale/invoices/${inv.invoiceId}/pdf?locationId=${fx.locationId}`,
      `/api/pharmacy/wholesale/invoices/${inv.invoiceId}/dispatch-pdf?locationId=${fx.locationId}&type=packing`,
      `/api/pharmacy/wholesale/invoices/${inv.invoiceId}/dispatch-pdf?locationId=${fx.locationId}&type=dispatch`,
      `/api/pharmacy/customers/${fx.interstateBuyer.id}/statement/pdf?locationId=${fx.locationId}&startDate=2026-11-01&endDate=2026-11-30`,
    ]) {
      const pdfRes = await app.inject({ method: "GET", url, headers: fx.owner.headers });
      expect(pdfRes.statusCode, url).toBe(200);
      expect(pdfRes.headers["content-type"]).toBe("application/pdf");
      expect(pdfRes.body.startsWith("%PDF-1.4")).toBe(true);
    }

    const stmtRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/customers/${fx.interstateBuyer.id}/statement?locationId=${fx.locationId}&startDate=2026-11-01&endDate=2026-11-30`,
      headers: fx.owner.headers,
    });
    expect(stmtRes.statusCode).toBe(200);
    expect(stmtRes.json().data.gstStatementNotice).toMatch(/NOT a consolidated/i);
  });

  it("handles GSP API failure + outbox retry recovery, duplicate conflict reconciliation, 30-day expiry, and cancellation constraints", async () => {
    const fx = await setupComplianceFixture({ eInvoiceMode: "gsp_api", turnoverTier: "10cr_and_above", eWayBillEnabled: true, eWayBillMode: "irp_integrated" });

    // Configure encrypted compliance credentials
    const gwRes = await app.inject({
      method: "PUT",
      url: "/api/pharmacy/compliance-gateway",
      headers: fx.owner.headers,
      payload: {
        locationId: fx.locationId,
        expectedRevision: 0,
        providerType: "generic_gsp_rest",
        environment: "sandbox",
        baseUrl: "https://gstsandbox.charteredinfo.com",
        gstin: "24AAACE1234F1Z5",
        clientId: "cid-test",
        username: "erp-user",
        clientSecret: "sec-test-value",
        password: "pwd-test-value",
        enabled: true,
        confirmed: true,
      },
    });
    expect(gwRes.statusCode, gwRes.body).toBe(200);

    setIrpQrVerificationPublicKeysForTesting([testIrpKeypair.publicKeyPem]);
    let irnCalls = 0;
    let cancelCalls = 0;
    let irnGeneratedHex = "";
    let generatedEvidence: ReturnType<typeof signTestNicIrnEvidence> | null = null;
    const signFromNicPayload = (payload: any) => {
      const [dd, mm, yyyy] = String(payload.DocDtls.Dt).split("/");
      const issuedDate = new Date(`${yyyy}-${mm}-${dd}T12:00:00Z`);
      return signTestNicIrnEvidence({
        privateKeyPem: testIrpKeypair.privateKeyPem,
        sellerGstin: String(payload.SellerDtls.Gstin),
        buyerGstin: String(payload.BuyerDtls.Gstin),
        docType: payload.DocDtls.Typ,
        docNo: String(payload.DocDtls.No),
        issuedAt: issuedDate,
        totalValuePaise: Math.round(Number(payload.ValDtls.TotInvVal) * 100),
        ackNo: "112600555444",
        ackDt: new Date().toISOString(),
      });
    };
    const mockAdapter: IrpGspAdapter = {
      async generateIrn(_creds, payload) {
        irnCalls++;
        if (irnCalls === 1) {
          throw new IrpUpstreamError("NIC IRP 503 Gateway Timeout", { retryable: true, ambiguityDetected: true, statusCode: 503 });
        }
        generatedEvidence = signFromNicPayload(payload);
        irnGeneratedHex = generatedEvidence.irn;
        const nowIst = formatEwbTimestampIst(Date.now());
        const futureIst = formatEwbTimestampIst(Date.now() + 2 * 86400_000);
        return {
          ...generatedEvidence,
          ewbNo: "181001234567",
          ewbDate: nowIst,
          validUntil: futureIst,
        };
      },
      async getIrnByDoc() {
        if (irnCalls <= 1 || !generatedEvidence) return null;
        return {
          ...generatedEvidence,
          ewbNo: "181001234567",
          ewbDate: formatEwbTimestampIst(Date.now()),
          validUntil: formatEwbTimestampIst(Date.now() + 2 * 86400_000),
        };
      },
      async cancelIrn() {
        cancelCalls++;
        return { irn: irnGeneratedHex, cancelDate: new Date().toISOString() };
      },
      async generateEwayBill() {
        return {
          ewbNo: "181001234567",
          ewbDate: formatEwbTimestampIst(Date.now()),
          validUntil: formatEwbTimestampIst(Date.now() + 2 * 86400_000),
        };
      },
      async updateEwbPartB() {
        return {
          ewbNo: "181001234567",
          validUntil: formatEwbTimestampIst(Date.now() + 3 * 86400_000),
          updatedDate: new Date().toISOString(),
        };
      },
      async cancelEwayBill() {
        return { ewbNo: "181001234567", cancelDate: new Date().toISOString() };
      },
    };
    setIrpGspAdapterForTesting(mockAdapter);

    // Quote & issue B2B invoice -> queues outbox event
    const quoteRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: fx.owner.headers,
      payload: {
        locationId: fx.locationId,
        customerId: fx.interstateBuyer.id,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "gsp-line-1", medicineId: fx.med.id, expectedUnitVersion: 1, quantity: 40, priceBasis: "ptr", tradeDiscountBps: 0, discountPaise: 0 }],
      },
    });
    const issueRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...fx.owner.headers, "idempotency-key": `gsp_${uid()}` },
      payload: {
        locationId: fx.locationId,
        customerId: fx.interstateBuyer.id,
        expectedCustomerRevision: fx.interstateBuyer.revision,
        expectedProfileRevision: fx.profile.revision,
        expectedTotalPaise: quoteRes.json().data.calculation.totals.payablePaise,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "gsp-line-1", medicineId: fx.med.id, expectedUnitVersion: 1, expectedStockRevision: 0, quantity: 40, priceBasis: "ptr", tradeDiscountBps: 0, discountPaise: 0 }],
      },
    });
    expect(issueRes.statusCode).toBe(201);
    const invId = issueRes.json().data.invoiceId;
    expect(issueRes.json().data.eInvoice.status).toBe("pending_irp");

    const worker = new DomainEventDeliveryWorker();
    // 1st outbox attempt hits ambiguous 503 -> invoice records reconciliation_required + outcomeUncertain & retries safely via getIrnByDoc
    await worker.processOne();
    const afterFirstFail = await Invoice.findById(invId).lean();
    expect(afterFirstFail?.eInvoice?.status).toBe("reconciliation_required");
    expect(afterFirstFail?.eInvoice?.outcomeUncertain).toBe(true);
    expect(afterFirstFail?.eInvoice?.retryCount).toBe(1);

    // Trigger retry immediately via worker -> checks getIrnByDoc, then generates verified IRN + IRP EWB!
    await DomainEventOutbox.updateMany({}, { $set: { nextAttemptAt: new Date(Date.now() - 1000) } });
    await worker.processOne();
    const afterRetry = await Invoice.findById(invId).lean();
    expect(afterRetry?.eInvoice?.status).toBe("irn_generated");
    expect(afterRetry?.eInvoice?.verificationStatus).toBe("verified");
    expect(afterRetry?.eInvoice?.irn).toBe(irnGeneratedHex);
    expect(afterRetry?.eWayBill?.ewbNo).toBe("181001234567");

    // Update dispatch Part B -> active EWB prevents IRN cancellation!
    const irnCancelBlocked = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${invId}/e-invoice/cancel`,
      headers: fx.owner.headers,
      payload: { locationId: fx.locationId, cancelReasonCode: "2", cancelRemarks: "Need rate fix" },
    });
    expect(irnCancelBlocked.statusCode).toBe(409);

    // Sync Part-B via GSP mock adapter cleanly
    await Invoice.updateOne({ _id: invId }, { $set: { "eWayBill.status": "generated" } });
    const cancelBlocked2 = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${invId}/e-invoice/cancel`,
      headers: fx.owner.headers,
      payload: { locationId: fx.locationId, cancelReasonCode: "2", cancelRemarks: "Need rate fix" },
    });
    expect(cancelBlocked2.statusCode).toBe(409);

    // Cancel EWB first, then cancel IRN succeeds cleanly
    const ewbCancelRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${invId}/e-way-bill/cancel`,
      headers: fx.owner.headers,
      payload: { locationId: fx.locationId, cancelReasonCode: "2", cancelRemarks: "Order revised" },
    });
    expect(ewbCancelRes.statusCode).toBe(200);

    const irnCancelOk = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${invId}/e-invoice/cancel`,
      headers: fx.owner.headers,
      payload: { locationId: fx.locationId, cancelReasonCode: "3", cancelRemarks: "Order cancelled" },
    });
    expect(irnCancelOk.statusCode).toBe(200);
    expect(irnCancelOk.json().data.eInvoice.status).toBe("cancelled");
    expect(cancelCalls).toBe(1);

    // 30-day IRP reporting deadline test (backdate issuedAt 35 days)
    const oldQuote = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: fx.owner.headers,
      payload: {
        locationId: fx.locationId,
        customerId: fx.interstateBuyer.id,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "old-line-2", medicineId: fx.med.id, expectedUnitVersion: 1, quantity: 5, priceBasis: "ptr", tradeDiscountBps: 0, discountPaise: 0 }],
      },
    });
    const oldInv = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...fx.owner.headers, "idempotency-key": `old_${uid()}` },
      payload: {
        locationId: fx.locationId,
        customerId: fx.interstateBuyer.id,
        expectedCustomerRevision: fx.interstateBuyer.revision,
        expectedProfileRevision: fx.profile.revision,
        expectedTotalPaise: oldQuote.json().data.calculation.totals.payablePaise,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "old-line-2", medicineId: fx.med.id, expectedUnitVersion: 1, expectedStockRevision: 1, quantity: 5, priceBasis: "ptr", tradeDiscountBps: 0, discountPaise: 0 }],
      },
    });
    expect(oldInv.statusCode).toBe(201);
    const oldInvId = oldInv.json().data.invoiceId;
    await Invoice.collection.updateOne({ _id: new mongoose.Types.ObjectId(oldInvId) }, { $set: { issuedAt: new Date(Date.now() - 35 * 86400000) } });
    const expiredGen = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${oldInvId}/e-invoice/generate`,
      headers: { ...fx.owner.headers, "idempotency-key": `exp_${uid()}` },
      payload: { locationId: fx.locationId },
    });
    expect(expiredGen.statusCode).toBe(409);
    expect(expiredGen.json().message).toMatch(/30-day/);
  });

  it("enforces CGST Rule 55 Delivery Challan restrictions, prevents double stock deduction on concurrent conversion, and restocks returned challans", async () => {
    const fx = await setupComplianceFixture({ eInvoiceMode: "manual_portal", eWayBillEnabled: true, eWayBillMode: "manual_portal" });

    // Reject illegal movement reason (e.g. direct_sale)
    const badReason = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/challans",
      headers: { ...fx.owner.headers, "idempotency-key": `badc_${uid()}` },
      payload: {
        locationId: fx.locationId,
        customerId: fx.interstateBuyer.id,
        expectedCustomerRevision: fx.interstateBuyer.revision,
        expectedProfileRevision: fx.profile.revision,
        movementReason: "direct_sale",
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "challan-line-1", medicineId: fx.med.id, expectedUnitVersion: 1, quantity: 10, priceBasis: "ptr", tradeDiscountBps: 0, discountPaise: 0 }],
      },
    });
    expect(badReason.statusCode).toBe(400);

    // Reject intra-state stock transfer for distinct PAN inter-state buyer
    const badTransfer = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/challans",
      headers: { ...fx.owner.headers, "idempotency-key": `badt_${uid()}` },
      payload: {
        locationId: fx.locationId,
        customerId: fx.interstateBuyer.id,
        expectedCustomerRevision: fx.interstateBuyer.revision,
        expectedProfileRevision: fx.profile.revision,
        movementReason: "stock_transfer_same_state",
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "challan-line-1", medicineId: fx.med.id, expectedUnitVersion: 1, quantity: 10, priceBasis: "ptr", tradeDiscountBps: 0, discountPaise: 0 }],
      },
    });
    expect(badTransfer.statusCode).toBe(409);

    // Issue legitimate inter-state Job Work challan under ₹50,000 -> MUST flag E-Way Bill mandatory under Rule 138(3)!
    const jobChallan = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/challans",
      headers: { ...fx.owner.headers, "idempotency-key": `job_${uid()}` },
      payload: {
        locationId: fx.locationId,
        customerId: fx.interstateBuyer.id,
        expectedCustomerRevision: fx.interstateBuyer.revision,
        expectedProfileRevision: fx.profile.revision,
        movementReason: "job_work",
        reasonNotes: "Blister secondary labeling",
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "jobwork-line-1", medicineId: fx.med.id, expectedUnitVersion: 1, quantity: 5, priceBasis: "ptr", tradeDiscountBps: 0, discountPaise: 0 }],
      },
    });
    expect(jobChallan.statusCode, jobChallan.body).toBe(201);
    const jobData = jobChallan.json().data;
    expect(jobData.eWayBill.applicable).toBe(true);
    expect(jobData.eWayBill.mandatoryReason).toMatch(/job work/i);
    expect(jobData.convertible).toBe(false);

    // Return Job Work challan -> restores 5 units back to 1000
    const retJob = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/challans/${jobData.id}/return`,
      headers: { ...fx.owner.headers, "idempotency-key": `jret_${uid()}` },
      payload: { locationId: fx.locationId, reason: "Job work completed and goods returned" },
    });
    expect(retJob.statusCode, retJob.body).toBe(201);
    const medAfterReturn = await Medicine.findById(fx.med.id).lean();
    expect(medAfterReturn?.stockQuantity).toBe(1000);

    // Issue Sale-on-Approval Delivery Challan for 12 units (stock goes 1000 -> 988)
    const approvalChallan = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/challans",
      headers: { ...fx.owner.headers, "idempotency-key": `appr_${uid()}` },
      payload: {
        locationId: fx.locationId,
        customerId: fx.samePanDepot.id,
        expectedCustomerRevision: fx.samePanDepot.revision,
        expectedProfileRevision: fx.profile.revision,
        movementReason: "sale_on_approval",
        reasonNotes: "7-day institutional approval trial",
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "approval-line-1", medicineId: fx.med.id, expectedUnitVersion: 1, quantity: 12, priceBasis: "ptr", tradeDiscountBps: 0, discountPaise: 0 }],
      },
    });
    expect(approvalChallan.statusCode, approvalChallan.body).toBe(201);
    const appr = approvalChallan.json().data;
    expect(appr.convertible).toBe(true);

    const medAfterChallan = await Medicine.findById(fx.med.id).lean();
    expect(medAfterChallan?.stockQuantity).toBe(988);

    // Challan PDF works cleanly
    const chPdf = await app.inject({
      method: "GET",
      url: `/api/pharmacy/wholesale/challans/${appr.id}/pdf?locationId=${fx.locationId}`,
      headers: fx.owner.headers,
    });
    expect(chPdf.statusCode).toBe(200);
    expect(chPdf.body.startsWith("%PDF-1.4")).toBe(true);
    expect(chPdf.body).toContain("Movement Notes: 7-day institutional approval trial");
    expect(chPdf.body).toContain("Drug Licence: GJ-20B-777");
    expect(chPdf.body).toContain(`(Challan No: ${appr.challanNumber})`);
    expect(chPdf.body).toContain("Provisional Consignment Value");
    expect(chPdf.body).not.toMatch(/Provisional Consignment Value[\s\S]{0,80}\(Rs\. 0\.00\)/);

    // Fire TWO concurrent conversion requests to verify atomic single invoice + NO duplicate stock deduction
    const [conv1, conv2] = await Promise.all([
      app.inject({
        method: "POST",
        url: `/api/pharmacy/wholesale/challans/${appr.id}/convert`,
        headers: { ...fx.owner.headers, "idempotency-key": `conv1_${uid()}` },
        payload: {
          locationId: fx.locationId,
          expectedChallanRevision: 0,
          expectedProfileRevision: fx.profile.revision,
          expectedCustomerRevision: fx.samePanDepot.revision,
          includeDocument: true,
        },
      }),
      app.inject({
        method: "POST",
        url: `/api/pharmacy/wholesale/challans/${appr.id}/convert`,
        headers: { ...fx.owner.headers, "idempotency-key": `conv2_${uid()}` },
        payload: {
          locationId: fx.locationId,
          expectedChallanRevision: 0,
          expectedProfileRevision: fx.profile.revision,
          expectedCustomerRevision: fx.samePanDepot.revision,
          includeDocument: true,
        },
      }),
    ]);
    const codes = [conv1.statusCode, conv2.statusCode].sort();
    expect(codes).toEqual([201, 409]);

    const winner = conv1.statusCode === 201 ? conv1.json().data : conv2.json().data;
    expect(winner.deliveryChallanId).toBe(appr.id);
    expect(winner.deliveryChallanNumber).toBe(appr.challanNumber);

    // Stock MUST still be 988 (deducted once at challan issue, NOT deducted again at conversion!)
    const medAfterConvert = await Medicine.findById(fx.med.id).lean();
    expect(medAfterConvert?.stockQuantity).toBe(988);

    // Converted invoices count strictly 1
    const convertedCount = await Invoice.countDocuments({ deliveryChallanId: appr.id });
    expect(convertedCount).toBe(1);

    const chRow = await PharmacyDeliveryChallan.findById(appr.id).lean();
    expect(chRow?.status).toBe("converted");

    const challanMovements = await StockMovement.find({ medicineId: fx.med._id, locationId: fx.locationId }).lean();
    expect(challanMovements.some(m => m.kind === "challan_out")).toBe(true);
    expect(challanMovements.some(m => m.kind === "challan_return")).toBe(true);
  });

  it("accepts shippingCity/shippingPinCode on challan issue, reports open challan value in customer ledger, and preserves challan discount on convert", async () => {
    const fx = await setupComplianceFixture();
    const issueRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/challans",
      headers: { ...fx.owner.headers, "idempotency-key": `city_${uid()}` },
      payload: {
        locationId: fx.locationId,
        customerId: fx.samePanDepot.id,
        expectedCustomerRevision: fx.samePanDepot.revision,
        expectedProfileRevision: fx.profile.revision,
        movementReason: "sale_on_approval",
        reasonNotes: "City/PIN + discount carry-forward check",
        shippingStateCode: "24",
        shippingAddress: "Plot 9, RC Dutt Road",
        shippingCity: "Vadodara",
        shippingPinCode: "390007",
        invoiceDiscountPaise: 500,
        roundOffPaise: 0,
        lines: [{ lineId: "disc-line-1", medicineId: fx.med.id, expectedUnitVersion: 1, quantity: 10, priceBasis: "ptr", tradeDiscountBps: 0, discountPaise: 0 }],
      },
    });
    expect(issueRes.statusCode, issueRes.body).toBe(201);
    const ch = issueRes.json().data;
    expect(ch.totals.invoiceDiscountPaise).toBe(500);
    expect(ch.totals.payablePaise).toBeGreaterThan(0);

    const stmtRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/customers/${fx.samePanDepot.id}/statement?locationId=${fx.locationId}`,
      headers: fx.owner.headers,
    });
    expect(stmtRes.statusCode, stmtRes.body).toBe(200);
    const openCh = stmtRes.json().data.openChallans.find((c: any) => c.challanId === ch.id);
    expect(openCh?.provisionalTotalPaise).toBe(ch.totals.payablePaise);

    const pdfRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/wholesale/challans/${ch.id}/pdf?locationId=${fx.locationId}`,
      headers: fx.owner.headers,
    });
    expect(pdfRes.statusCode).toBe(200);
    expect(pdfRes.body).toContain("Vadodara");
    expect(pdfRes.body).toContain("390007");
    expect(pdfRes.body).toContain("Provisional Invoice Discount");

    const convRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/challans/${ch.id}/convert`,
      headers: { ...fx.owner.headers, "idempotency-key": `dconv_${uid()}` },
      payload: {
        locationId: fx.locationId,
        expectedChallanRevision: 0,
        expectedProfileRevision: fx.profile.revision,
        expectedCustomerRevision: fx.samePanDepot.revision,
      },
    });
    expect(convRes.statusCode, convRes.body).toBe(201);
    const invData = convRes.json().data;
    expect(invData.totalPaise).toBe(ch.totals.payablePaise);
    const invDoc = await Invoice.findById(invData.invoiceId).lean();
    expect(invDoc?.discount).toBe(5);
  });

  it("supports partial Rule 55 Delivery Challan conversion and partial restock return while tracking remaining open exposure", async () => {
    const fx = await setupComplianceFixture();
    const issueRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/challans",
      headers: { ...fx.owner.headers, "idempotency-key": `pchl_${uid()}` },
      payload: {
        locationId: fx.locationId,
        customerId: fx.samePanDepot.id,
        expectedCustomerRevision: fx.samePanDepot.revision,
        expectedProfileRevision: fx.profile.revision,
        movementReason: "sale_on_approval",
        reasonNotes: "Partial approval dispatch",
        shippingStateCode: "24",
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "part-line-1", medicineId: fx.med.id, expectedUnitVersion: 1, quantity: 10, priceBasis: "ptr", tradeDiscountBps: 0, discountPaise: 0 }],
      },
    });
    expect(issueRes.statusCode, issueRes.body).toBe(201);
    const challan = issueRes.json().data;
    expect((await Medicine.findById(fx.med.id).lean())?.stockQuantity).toBe(990);

    // Partial convert 4 of 10 base units
    const convPartial = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/challans/${challan.id}/convert`,
      headers: { ...fx.owner.headers, "idempotency-key": `pconv_${uid()}` },
      payload: {
        locationId: fx.locationId,
        expectedChallanRevision: 0,
        expectedProfileRevision: fx.profile.revision,
        expectedCustomerRevision: fx.samePanDepot.revision,
        lines: [{ lineId: "part-line-1", quantity: 4 }],
      },
    });
    expect(convPartial.statusCode, convPartial.body).toBe(201);
    expect(convPartial.json().data.challanStatus).toBe("partial");
    expect((await Medicine.findById(fx.med.id).lean())?.stockQuantity).toBe(990);

    // Ledger statement should show remaining 60% provisional exposure
    const stmtMid = await app.inject({
      method: "GET",
      url: `/api/pharmacy/customers/${fx.samePanDepot.id}/statement?locationId=${fx.locationId}`,
      headers: fx.owner.headers,
    });
    expect(stmtMid.statusCode).toBe(200);
    const openEntry = stmtMid.json().data.openChallans.find((c: any) => c.challanId === challan.id);
    expect(openEntry?.status).toBe("partial");
    expect(openEntry?.provisionalTotalPaise).toBeLessThan(challan.totals.payablePaise);

    // Partial return 3 more units -> still partial (3 remaining)
    const retPartial = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/challans/${challan.id}/return`,
      headers: { ...fx.owner.headers, "idempotency-key": `pret_${uid()}` },
      payload: {
        locationId: fx.locationId,
        expectedChallanRevision: 1,
        reason: "3 units returned unopened",
        lines: [{ lineId: "part-line-1", quantity: 3 }],
      },
    });
    expect(retPartial.statusCode, retPartial.body).toBe(201);
    expect(retPartial.json().data.status).toBe("partial");
    expect((await Medicine.findById(fx.med.id).lean())?.stockQuantity).toBe(993);

    // Convert final remaining 3 units -> challan closes as converted
    const convFinal = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/challans/${challan.id}/convert`,
      headers: { ...fx.owner.headers, "idempotency-key": `fconv_${uid()}` },
      payload: {
        locationId: fx.locationId,
        expectedChallanRevision: 2,
        expectedProfileRevision: fx.profile.revision,
        expectedCustomerRevision: fx.samePanDepot.revision,
      },
    });
    expect(convFinal.statusCode, convFinal.body).toBe(201);
    expect(convFinal.json().data.challanStatus).toBe("converted");
    const closedCh = await PharmacyDeliveryChallan.findById(challan.id).lean();
    expect(closedCh?.status).toBe("converted");
    expect(closedCh?.lines[0].convertedQuantity).toBe(7);
    expect(closedCh?.lines[0].returnedQuantity).toBe(3);
  });
});
