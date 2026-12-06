import crypto from "node:crypto";
import mongoose from "mongoose";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { app } from "../index.ts";
import { Invoice } from "../models/Invoice.ts";
import { Location } from "../models/Location.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { Organization } from "../models/Organization.ts";
import { PharmacyComplianceGateway } from "../models/PharmacyComplianceGateway.ts";
import { PharmacyCreditNoteCompliance } from "../models/PharmacyCreditNoteCompliance.ts";
import { PharmacyDeliveryChallan } from "../models/PharmacyDeliveryChallan.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyPurchaseReturnCompliance } from "../models/PharmacyPurchaseReturnCompliance.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { PharmacyTransfer } from "../models/PharmacyTransfer.ts";
import { Role } from "../models/Role.ts";
import { User } from "../models/User.ts";
import {
  IrpUpstreamError,
  setIrpGspAdapterForTesting,
  type IrpGspAdapter,
} from "../services/providers/IrpGspProvider.ts";
import { encryptField } from "../utilities/cryptoEnvelope.ts";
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

async function setupEwbLifecycleFixture(opts: {
  eInvoiceMode?: "blocked" | "manual_portal" | "gsp_api";
  eWayBillEnabled?: boolean;
  eWayBillMode?: "none" | "irp_integrated" | "gsp_api" | "manual_portal";
  enforceEwbBeforeDispatch?: boolean;
  withGateway?: boolean;
} = {}) {
  const org = await Organization.create({ name: "EWB Lifecycle Chain", city: "Ahmedabad", countryCode: "IN", currency: "INR" });
  const organizationId = org.id;
  const location = await Location.create({
    organizationId,
    name: "Sanand Wholesale Hub",
    city: "Ahmedabad",
    timezone: "Asia/Kolkata",
    facilityType: "pharmacy",
    pharmacyCapability: { enabled: true, retailEnabled: true, wholesaleEnabled: true, inventoryMode: "tracked", revision: 1 },
  });
  const locationId = location.id;
  const dstLocation = await Location.create({
    organizationId,
    name: "Vadodara Depot",
    city: "Vadodara",
    timezone: "Asia/Kolkata",
    facilityType: "pharmacy",
    pharmacyCapability: { enabled: true, retailEnabled: true, wholesaleEnabled: true, inventoryMode: "tracked", revision: 1 },
  });

  const permissions = [
    "MANAGE_ORGANIZATION",
    "MANAGE_MEDICINES",
    "PHARMACY_MANAGE_SETTINGS",
    "PHARMACY_SELL_WHOLESALE",
    "PHARMACY_VIEW_WHOLESALE",
    "PHARMACY_MANAGE_B2B_PARTIES",
    "PHARMACY_VIEW_STOCK",
    "PHARMACY_VIEW_SALES",
    "PHARMACY_SELL",
    "PHARMACY_COLLECT_PAYMENT",
    "PHARMACY_RETURN",
    "PHARMACY_APPROVE_REFUND",
    "PHARMACY_PURCHASE",
    "PHARMACY_VIEW_PURCHASES",
    "PHARMACY_VIEW_FINANCE",
    "PHARMACY_TRANSFER",
    "PHARMACY_VIEW_COST",
    "PHARMACY_OVERRIDE_CREDIT_LIMIT",
  ];
  const role = `ewb_role_${uid()}`;
  await Role.create({ name: role, organizationId, permissions });
  const user = await User.create({ name: "EWB Operator", email: `${uid()}@example.test`, role });
  await OrgMember.create({ organizationId, userId: user.id, role, locationAccess: { mode: "all", locationIds: [] } });
  const session = await createAuthSession({ id: user.id, role, email: user.email!, organization_id: organizationId });
  const headers = { authorization: `Bearer ${session.accessToken}` };

  const profile = await PharmacyTaxProfile.create({
    organizationId,
    locationId,
    revision: 1,
    registration: "regular",
    legalName: "Ekavyu Lifesciences Wholesale Depot",
    address: "Plot 22, GIDC Sanand",
    city: "Ahmedabad",
    pincode: "380015",
    stateCode: "24",
    gstin: "24AAACE1234F1Z5",
    drugLicenceNumbers: ["GJ-20-100"],
    wholesaleDrugLicenceNumbers: ["GJ-20B-101"],
    drugLicences: [
      { formType: "20", number: "GJ-20-100", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      { formType: "21", number: "GJ-21-101", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      { formType: "20B", number: "GJ-20B-101", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      { formType: "21B", number: "GJ-21B-102", validUntil: "2099-12-31", stateCode: "24", status: "active" },
    ],
    authorisedSignatory: "Jay Wholesale",
    wholesaleAuthorisedSignatory: "Jay Wholesale",
    reviewReference: "REV-EWB-1",
    pricesIncludeTax: true,
    electronicReportingRequired: false,
    minimumHsnDigits: 4,
    complianceConfig: {
      eInvoiceMode: opts.eInvoiceMode ?? "manual_portal",
      turnoverTier: "under_5cr",
      enforceIrnBeforeDispatch: false,
      eWayBillEnabled: opts.eWayBillEnabled ?? true,
      eWayBillMode: opts.eWayBillMode ?? "gsp_api",
      eWayInterstateThresholdPaise: 5_000_000,
      eWayIntrastateThresholdPaise: 5_000_000,
      enforceEwbBeforeDispatch: opts.enforceEwbBeforeDispatch ?? true,
    },
    confirmedBy: user.id,
    confirmedAt: new Date(),
  });

  await PharmacyTaxProfile.create({
    organizationId,
    locationId: dstLocation.id,
    revision: 1,
    registration: "regular",
    legalName: "Ekavyu Lifesciences Wholesale Depot",
    address: "Alkapuri Road, Vadodara",
    city: "Vadodara",
    pincode: "390007",
    stateCode: "24",
    gstin: "24AAACE1234F1Z5",
    drugLicenceNumbers: ["GJ-20-200"],
    wholesaleDrugLicenceNumbers: ["GJ-20B-201"],
    drugLicences: [
      { formType: "20", number: "GJ-20-200", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      { formType: "21", number: "GJ-21-201", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      { formType: "20B", number: "GJ-20B-201", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      { formType: "21B", number: "GJ-21B-202", validUntil: "2099-12-31", stateCode: "24", status: "active" },
    ],
    authorisedSignatory: "Jay Vadodara",
    reviewReference: "REV-EWB-2",
    pricesIncludeTax: true,
    electronicReportingRequired: false,
    minimumHsnDigits: 4,
    complianceConfig: {
      eInvoiceMode: "manual_portal",
      eWayBillEnabled: true,
      eWayBillMode: "manual_portal",
      eWayIntrastateThresholdPaise: 1,
    },
    confirmedBy: user.id,
    confirmedAt: new Date(),
  });

  if (opts.withGateway) {
    await PharmacyComplianceGateway.create({
      organizationId,
      locationId,
      providerType: "generic_gsp_rest",
      environment: "sandbox",
      baseUrl: "https://gstsandbox.charteredinfo.com",
      gstin: "24AAACE1234F1Z5",
      clientId: "ewb-cid",
      username: "ewb-user",
      clientSecretCiphertext: encryptField("sec-ewb-1"),
      passwordCiphertext: encryptField("pwd-ewb-1"),
      enabled: true,
      revision: 1,
      confirmedBy: user.id,
    });
  }

  const medData = {
    name: "Meropenem 1g Vial",
    genericName: "Meropenem",
    manufacturer: "Cipla",
    category: "injection" as const,
    price: 2500,
    costPrice: 1800,
    wholesalePricing: { defaultRatePaise: 200_000, ptrPaise: 200_000, ptsPaise: 190_000 },
    stockQuantity: 100,
    stockRevision: 0,
    hsnCode: "30049099",
    gstRate: 12,
    taxRevision: 1,
    taxClassification: {
      confirmedAt: new Date(),
      confirmedBy: user.id,
      reviewReference: "TAX-EWB-1",
      hsnCode: "30049099",
      unitCode: "VIA",
      gstRate: 12,
      treatment: "taxable" as const,
    },
    scheduleType: "general" as const,
    dispensingRevision: 1,
    dispensingReview: { confirmedAt: new Date(), confirmedBy: user.id, reviewReference: "DISP-EWB-1", scheduleType: "general" as const },
    unitDefinition: { version: 1, baseUnit: "piece" as const, packUnit: "piece" as const, unitsPerPack: 1 },
  };
  const med = await Medicine.create({ ...medData, locationId });
  const dstMed = await Medicine.create({ ...medData, locationId: dstLocation.id, stockQuantity: 0 });

  const exp = lotExpiry({ precision: "day", value: "2029-12-31" }, "Asia/Kolkata");
  const lot = await MedicineBatch.create({
    organizationId,
    locationId,
    medicineId: med._id,
    batchNumber: "MER-EWB-01",
    expiryDate: exp.cutoff,
    expirySnapshot: exp,
    lotVersion: 1,
    receiptLineId: `open_${uid()}`,
    receiptKind: "opening",
    openingSourceReference: "OPEN-EWB-1",
    receivedAt: new Date(Date.now() - 86400_000),
    receivedQuantity: 100,
    quantity: 100,
    costBasis: { totalPaise: 18_000_000, receivedBaseUnits: 100, currency: "INR" },
    purchaseCost: 1800,
    mrp: 2500,
    mrpPaise: 250_000,
    sellingPrice: 2000,
    sellingPricePaise: 200_000,
    hsnCode: "30049099",
    gstRate: 12,
    unitSnapshot: { version: 1, baseUnit: "piece", packUnit: "piece", unitsPerPack: 1 },
    status: "active",
  });

  const buyer = await PharmacyParty.create({
    organizationId,
    locationIds: [locationId],
    name: "Maharashtra MedTrade Pvt Ltd",
    normalizedName: "maharashtra medtrade pvt ltd",
    address: "Andheri East, Mumbai",
    city: "Mumbai",
    stateCode: "27",
    pincode: "400053",
    kinds: ["customer"],
    customerType: "distributor",
    gstRegistration: "registered",
    gstin: "27AAACD1111F1Z5",
    licence: { number: "MH-20B-900", formType: "20B_21B", validUntil: "2099-12-31", stateCode: "27", status: "active" },
    revision: 1,
    archived: false,
    createdBy: user.id,
    updatedBy: user.id,
  });

  const supplier = await PharmacyParty.create({
    organizationId,
    locationIds: [locationId],
    name: "Pune Pharma Distributors",
    normalizedName: "pune pharma distributors",
    address: "Pimpri Industrial Estate, Pune",
    city: "Pune",
    stateCode: "27",
    pincode: "411018",
    kinds: ["supplier"],
    gstRegistration: "registered",
    gstin: "27AAACP2222F1Z5",
    licence: { number: "MH-SUP-20B", formType: "20B_21B", validUntil: "2099-12-31", stateCode: "27", status: "active" },
    revision: 1,
    archived: false,
    createdBy: user.id,
    updatedBy: user.id,
  });

  return { organizationId, locationId, dstLocationId: dstLocation.id, user, headers, profile, med, dstMed, lot, buyer, supplier };
}

describe("Pharmacy E-Way Bill & Dispatch End-to-End Lifecycle", () => {
  it("enforces Rule 138 statutory obligation and dispatch blocks even when API integration is disabled (manual_portal fallback)", async () => {
    const fx = await setupEwbLifecycleFixture({
      eWayBillEnabled: false,
      eWayBillMode: "none",
      enforceEwbBeforeDispatch: true,
      withGateway: true,
    });

    // Quote > Rs 50,000 MUST show eWayBillApplicable: true & resolve mode to manual_portal
    const quoteRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: fx.headers,
      payload: {
        locationId: fx.locationId,
        customerId: fx.buyer.id,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "ewb-line-1", medicineId: fx.med.id, expectedUnitVersion: 1, quantity: 30, priceBasis: "ptr", tradeDiscountBps: 0, discountPaise: 0 }],
      },
    });
    expect(quoteRes.statusCode, quoteRes.body).toBe(200);
    const quoteData = quoteRes.json().data;
    expect(quoteData.compliancePreview.eWayBillApplicable).toBe(true);
    expect(quoteData.compliancePreview.eWayBillMode).toBe("manual_portal");
    expect(quoteData.compliancePreview.eWayBillApiEnabled).toBe(false);

    // Issue invoice -> eWayBill.applicable = true, status = pending, providerMode = manual_portal
    const issueRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        locationId: fx.locationId,
        customerId: fx.buyer.id,
        expectedCustomerRevision: fx.buyer.revision,
        expectedProfileRevision: fx.profile.revision,
        expectedTotalPaise: quoteData.calculation.totals.payablePaise,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "ewb-line-1", medicineId: fx.med.id, expectedUnitVersion: 1, expectedStockRevision: 0, quantity: 30, priceBasis: "ptr", tradeDiscountBps: 0, discountPaise: 0 }],
      },
    });
    expect(issueRes.statusCode, issueRes.body).toBe(201);
    const invId = issueRes.json().data.invoiceId;
    expect(issueRes.json().data.eWayBill.applicable).toBe(true);
    expect(issueRes.json().data.eWayBill.status).toBe("pending");
    expect(issueRes.json().data.eWayBill.providerMode).toBe("manual_portal");

    // Dispatch MUST STILL be blocked even though eWayBillEnabled was false!
    const dispBlocked = await app.inject({
      method: "PUT",
      url: `/api/pharmacy/wholesale/invoices/${invId}/dispatch`,
      headers: fx.headers,
      payload: { locationId: fx.locationId, expectedDispatchRevision: 0, mode: "delivery", status: "dispatched", transportMode: "road", vehicleNo: "GJ01AB1234" },
    });
    expect(dispBlocked.statusCode).toBe(409);
    expect(dispBlocked.json().message).toMatch(/E-Way Bill/);

    // API auto-generate refuses when API integration is disabled
    const apiBlocked = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${invId}/e-way-bill/generate`,
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: { locationId: fx.locationId },
    });
    expect(apiBlocked.statusCode).toBe(409);

    // Record manual portal EWB with optional reconcileWithProvider: true against gateway
    const nowIst = formatEwbTimestampIst(Date.now());
    const futureIst = formatEwbTimestampIst(Date.now() + 2 * 86400_000);
    setIrpGspAdapterForTesting({
      async generateIrn() { throw new Error("unused"); },
      async getIrnByDoc() { return null; },
      async cancelIrn() { throw new Error("unused"); },
      async generateEwayBill() { throw new Error("unused"); },
      async updateEwbPartB() { throw new Error("unused"); },
      async cancelEwayBill() { throw new Error("unused"); },
      async getEwbByDoc() {
        return { ewbNo: "141009988771", ewbDate: nowIst, validUntil: futureIst };
      },
    });

    const manMismatch = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${invId}/e-way-bill/manual`,
      headers: fx.headers,
      payload: { locationId: fx.locationId, ewbNo: "141009988999", ewbDate: nowIst, reconcileWithProvider: true },
    });
    expect(manMismatch.statusCode).toBe(422);

    const manVerify = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${invId}/e-way-bill/manual`,
      headers: fx.headers,
      payload: { locationId: fx.locationId, ewbNo: "141009988771", ewbDate: nowIst, reconcileWithProvider: true, transportMode: "road", vehicleNo: "GJ01AB1234" },
    });
    expect(manVerify.statusCode, manVerify.body).toBe(200);
    expect(manVerify.json().data.reconciled).toBe(true);
    expect(manVerify.json().data.eWayBill.ewbNo).toBe("141009988771");
    expect(manVerify.json().data.eWayBill.status).toBe("generated");

    // Attempting to overwrite with a DIFFERENT active EWB number is blocked
    const dupOverwrite = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${invId}/e-way-bill/manual`,
      headers: fx.headers,
      payload: { locationId: fx.locationId, ewbNo: "141009988772", ewbDate: nowIst, transportMode: "road", vehicleNo: "GJ01AB1234" },
    });
    expect(dupOverwrite.statusCode).toBe(409);

    // Physical dispatch succeeds once Part B matches!
    const dispOk = await app.inject({
      method: "PUT",
      url: `/api/pharmacy/wholesale/invoices/${invId}/dispatch`,
      headers: fx.headers,
      payload: { locationId: fx.locationId, expectedDispatchRevision: 0, mode: "delivery", status: "dispatched", transportMode: "road", vehicleNo: "GJ01AB1234" },
    });
    expect(dispOk.statusCode, dispOk.body).toBe(200);
  });

  it("handles IRP-integrated EWBbyIRN vs standalone Challan GENEWAYBILL, uncertain timeout reconciliation, Part-B preservation, 180d limit, expiry dispatch block, extension window & 24h cancel limit", async () => {
    const fx = await setupEwbLifecycleFixture({
      eInvoiceMode: "gsp_api",
      eWayBillEnabled: true,
      eWayBillMode: "irp_integrated",
      enforceEwbBeforeDispatch: true,
      withGateway: true,
    });
    await PharmacyTaxProfile.updateOne(
      { _id: fx.profile._id },
      { $set: { electronicReportingRequired: true, "complianceConfig.turnoverTier": "10cr_and_above" } },
    );
    setIrpQrVerificationPublicKeysForTesting([testIrpKeypair.publicKeyPem]);

    let irnEwbCalls = 0;
    let standaloneEwbCalls = 0;
    let irnLookupCount = 0;
    let extendCalls = 0;
    const nowIst = formatEwbTimestampIst(Date.now());
    const expiringIn2hIst = formatEwbTimestampIst(Date.now() + 2 * 3600_000);
    const extendedFutureIst = formatEwbTimestampIst(Date.now() + 2 * 86400_000);

    const mockAdapter: IrpGspAdapter = {
      async generateIrn(_creds, payload: any) {
        const [dd, mm, yyyy] = String(payload.DocDtls.Dt).split("/").map(Number);
        const issuedAt = new Date(Date.UTC(yyyy, mm - 1, dd, 12, 0, 0));
        return signTestNicIrnEvidence({
          privateKeyPem: testIrpKeypair.privateKeyPem,
          sellerGstin: payload.SellerDtls.Gstin,
          buyerGstin: payload.BuyerDtls.Gstin,
          docType: payload.DocDtls.Typ,
          docNo: payload.DocDtls.No,
          issuedAt,
          totalValuePaise: Math.round(Number(payload.ValDtls.TotInvVal) * 100),
          ackDt: new Date(Date.now() - 60_000).toISOString(),
        });
      },
      async getIrnByDoc() { return null; },
      async cancelIrn() { return { irn: "cancelled", cancelDate: new Date().toISOString() }; },
      async generateEwayBill() {
        standaloneEwbCalls++;
        if (standaloneEwbCalls === 1) {
          throw new IrpUpstreamError("[4002] EwayBill is already generated for this document number", {
            retryable: false,
            duplicateEwbConflict: true,
            statusCode: 400,
            errorCode: "4002",
          });
        }
        return { ewbNo: "171001122334", ewbDate: nowIst, validUntil: extendedFutureIst };
      },
      async generateEwayBillByIrn() {
        irnEwbCalls++;
        if (irnEwbCalls === 1) {
          throw new IrpUpstreamError("NIC IRP 504 Timeout", { retryable: true, ambiguityDetected: true, statusCode: 504 });
        }
        return { ewbNo: "181001122334", ewbDate: nowIst, validUntil: expiringIn2hIst };
      },
      async getEwbByIrn() {
        irnLookupCount++;
        // First lookup right after failure returns null -> puts invoice into reconciliation_required; second lookup recovers!
        if (irnLookupCount === 1) return null;
        return { ewbNo: "181001122334", ewbDate: nowIst, validUntil: expiringIn2hIst };
      },
      async getEwbByDoc(_creds, doc) {
        if (doc.docType === "CHL" && standaloneEwbCalls > 0) {
          return { ewbNo: "171001122334", ewbDate: nowIst, validUntil: extendedFutureIst };
        }
        return null;
      },
      async updateEwbPartB() {
        return { ewbNo: "181001122334", validUntil: expiringIn2hIst, updatedDate: new Date().toISOString() };
      },
      async extendEwbValidity() {
        extendCalls++;
        return { ewbNo: "181001122334", validUntil: extendedFutureIst, updatedDate: new Date().toISOString() };
      },
      async cancelEwayBill() {
        return { ewbNo: "181001122334", cancelDate: new Date().toISOString() };
      },
    };
    setIrpGspAdapterForTesting(mockAdapter);

    // Issue invoice
    const quoteRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: fx.headers,
      payload: {
        locationId: fx.locationId,
        customerId: fx.buyer.id,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "irp-line-1", medicineId: fx.med.id, expectedUnitVersion: 1, quantity: 30, priceBasis: "ptr", tradeDiscountBps: 0, discountPaise: 0 }],
      },
    });
    expect(quoteRes.statusCode, quoteRes.body).toBe(200);
    const invRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        locationId: fx.locationId,
        customerId: fx.buyer.id,
        expectedCustomerRevision: fx.buyer.revision,
        expectedProfileRevision: fx.profile.revision + 0,
        expectedTotalPaise: quoteRes.json().data.calculation.totals.payablePaise,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "irp-line-1", medicineId: fx.med.id, expectedUnitVersion: 1, expectedStockRevision: 0, quantity: 30, priceBasis: "ptr", tradeDiscountBps: 0, discountPaise: 0 }],
      },
    });
    const invId = invRes.json().data.invoiceId;

    // 1. IRP-integrated EWB blocked BEFORE IRN is generated
    const preIrnEwb = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${invId}/e-way-bill/generate`,
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: { locationId: fx.locationId },
    });
    expect(preIrnEwb.statusCode).toBe(409);

    // Generate IRN + save transporter ID (Part A only without vehicleNo -> part_b_pending!)
    expect((await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${invId}/e-invoice/generate`,
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: { locationId: fx.locationId },
    })).statusCode).toBe(200);
    expect((await app.inject({
      method: "PUT",
      url: `/api/pharmacy/wholesale/invoices/${invId}/dispatch`,
      headers: fx.headers,
      payload: { locationId: fx.locationId, expectedDispatchRevision: 0, mode: "delivery", status: "packed", transporterId: "24AAACE1234F1Z5" },
    })).statusCode).toBe(200);

    // 2. First generateEwayBillByIrn times out -> reconciliation_required!
    const ambigRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${invId}/e-way-bill/generate`,
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: { locationId: fx.locationId },
    });
    expect(ambigRes.statusCode).toBe(504);
    const invAfterTimeout = await Invoice.findById(invId).lean();
    expect(invAfterTimeout?.eWayBill?.status).toBe("reconciliation_required");
    expect(invAfterTimeout?.eWayBill?.outcomeUncertain).toBe(true);

    // 3. Reconcile endpoint (or retry) recovers EWB via getEwbByIrn WITHOUT calling POST generateEwayBillByIrn again!
    const recRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${invId}/e-way-bill/reconcile`,
      headers: fx.headers,
      payload: { locationId: fx.locationId },
    });
    expect(recRes.statusCode, recRes.body).toBe(200);
    expect(recRes.json().data.reconciled).toBe(true);
    expect(recRes.json().data.eWayBill.ewbNo).toBe("181001122334");
    expect(recRes.json().data.eWayBill.status).toBe("part_b_pending");
    expect(irnEwbCalls).toBe(1);

    // 4. Sync Part-B completes EWB while PRESERVING Part-A ewbNo!
    const partBRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${invId}/e-way-bill/part-b`,
      headers: fx.headers,
      payload: { locationId: fx.locationId, transportMode: "road", vehicleNo: "GJ01AB1234", reasonCode: "4" },
    });
    expect(partBRes.statusCode, partBRes.body).toBe(200);
    expect(partBRes.json().data.eWayBill.ewbNo).toBe("181001122334");
    expect(partBRes.json().data.eWayBill.status).toBe("generated");

    // 5. Conveyance mismatch: update dispatch packed vehicle to GJ01CD5678 without Part-B update -> dispatch blocked!
    expect((await app.inject({
      method: "PUT",
      url: `/api/pharmacy/wholesale/invoices/${invId}/dispatch`,
      headers: fx.headers,
      payload: { locationId: fx.locationId, expectedDispatchRevision: 1, mode: "delivery", status: "packed", transportMode: "road", vehicleNo: "GJ01CD5678" },
    })).statusCode).toBe(200);
    const mismatchDisp = await app.inject({
      method: "PUT",
      url: `/api/pharmacy/wholesale/invoices/${invId}/dispatch`,
      headers: fx.headers,
      payload: { locationId: fx.locationId, expectedDispatchRevision: 2, mode: "delivery", status: "dispatched", transportMode: "road", vehicleNo: "GJ01CD5678" },
    });
    expect(mismatchDisp.statusCode).toBe(409);
    expect(mismatchDisp.json().message).toMatch(/vehicle/i);

    // Sync Part-B back to GJ01CD5678 & test expiry block + extension inside -8h/+8h window
    expect((await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${invId}/e-way-bill/part-b`,
      headers: fx.headers,
      payload: { locationId: fx.locationId, transportMode: "road", vehicleNo: "GJ01CD5678", reasonCode: "1" },
    })).statusCode).toBe(200);

    // Simulate expired validUntil on DB -> dispatch blocked!
    await Invoice.updateOne({ _id: invId }, { $set: { "eWayBill.validUntil": formatEwbTimestampIst(Date.now() - 3600_000) } });
    const expiredDisp = await app.inject({
      method: "PUT",
      url: `/api/pharmacy/wholesale/invoices/${invId}/dispatch`,
      headers: fx.headers,
      payload: { locationId: fx.locationId, expectedDispatchRevision: 2, mode: "delivery", status: "dispatched", transportMode: "road", vehicleNo: "GJ01CD5678" },
    });
    expect(expiredDisp.statusCode).toBe(409);
    expect(expiredDisp.json().message).toMatch(/expired/i);

    // Extend validity (within 8h of expiry!) -> succeeds & extends validUntil!
    const extRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${invId}/e-way-bill/extend`,
      headers: fx.headers,
      payload: {
        locationId: fx.locationId,
        transportMode: "road",
        vehicleNo: "GJ01CD5678",
        fromPlace: "Bharuch",
        fromStateCode: "24",
        remainingDistance: 120,
        extnRsnCode: "3",
        extnRemarks: "Vehicle transshipment",
      },
    });
    expect(extRes.statusCode, extRes.body).toBe(200);
    expect(extRes.json().data.eWayBill.validUntil).toBe(extendedFutureIst);
    expect(extendCalls).toBe(1);

    // Simulate >24h old ewbDate -> EWB cancellation blocked by Rule 138(9)!
    await Invoice.updateOne({ _id: invId }, { $set: { "eWayBill.ewbDate": formatEwbTimestampIst(Date.now() - 25 * 3600_000) } });
    const lateCancel = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${invId}/e-way-bill/cancel`,
      headers: fx.headers,
      payload: { locationId: fx.locationId, cancelReasonCode: "2", cancelRemarks: "Too late" },
    });
    expect(lateCancel.statusCode).toBe(409);
    expect(lateCancel.json().message).toMatch(/24 hours/);

    // Now dispatch succeeds with valid extended EWB!
    expect((await app.inject({
      method: "PUT",
      url: `/api/pharmacy/wholesale/invoices/${invId}/dispatch`,
      headers: fx.headers,
      payload: { locationId: fx.locationId, expectedDispatchRevision: 2, mode: "delivery", status: "dispatched", transportMode: "road", vehicleNo: "GJ01CD5678" },
    })).statusCode).toBe(200);

    // 6. Non-IRN Challan uses standalone GENEWAYBILL & recovers from error 4002 duplicate automatically!
    const chlRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/challans",
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        locationId: fx.locationId,
        customerId: fx.buyer.id,
        expectedCustomerRevision: fx.buyer.revision,
        expectedProfileRevision: (await PharmacyTaxProfile.findById(fx.profile._id).lean())!.revision,
        movementReason: "sale_on_approval",
        dispatch: { transporterId: "24AAACE1234F1Z5" },
        lines: [{ lineId: "chl-line-c1", medicineId: fx.med.id, expectedUnitVersion: 1, quantity: 30, priceBasis: "ptr", tradeDiscountBps: 0, discountPaise: 0 }],
      },
    });
    expect(chlRes.statusCode, chlRes.body).toBe(201);
    const challanId = chlRes.json().data.id;
    const chlEwb = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/challans/${challanId}/e-way-bill/generate`,
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: { locationId: fx.locationId },
    });
    expect(chlEwb.statusCode, chlEwb.body).toBe(200);
    expect(chlEwb.json().data.reconciled).toBe(true);
    expect(chlEwb.json().data.eWayBill.ewbNo).toBe("171001122334");
    expect(standaloneEwbCalls).toBe(1);

    // 7. 180-day invoice age limit enforced on EWB generation
    await Invoice.collection.updateOne({ _id: new mongoose.Types.ObjectId(invId) }, { $set: { "eWayBill.status": "pending", issuedAt: new Date(Date.now() - 185 * 86400_000) }, $unset: { "eWayBill.ewbNo": 1 } });
    const oldEwb = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${invId}/e-way-bill/generate`,
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: { locationId: fx.locationId },
    });
    expect(oldEwb.statusCode).toBe(409);
    expect(oldEwb.json().message).toMatch(/180-day/);
  });

  it("prevents duplicate EWB on dispatched Challan partial conversions and evaluates unmoved split partial conversions independently", async () => {
    const fx = await setupEwbLifecycleFixture({ eInvoiceMode: "manual_portal", eWayBillEnabled: true, eWayBillMode: "manual_portal" });

    // Case A: Dispatched Challan with active EWB -> 2 partial conversions get coveredByChallanEwbNo & applicable: false
    const chlA = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/challans",
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        locationId: fx.locationId,
        customerId: fx.buyer.id,
        expectedCustomerRevision: fx.buyer.revision,
        expectedProfileRevision: fx.profile.revision,
        movementReason: "sale_on_approval",
        dispatch: { transportMode: "road", vehicleNo: "GJ01AB1111" },
        lines: [{ lineId: "chl-line-a1", medicineId: fx.med.id, expectedUnitVersion: 1, quantity: 30, priceBasis: "ptr", tradeDiscountBps: 0, discountPaise: 0 }],
      },
    });
    expect(chlA.statusCode).toBe(201);
    const chAId = chlA.json().data.id;
    const chADetail = await app.inject({ method: "GET", url: `/api/pharmacy/wholesale/challans/${chAId}?locationId=${fx.locationId}`, headers: fx.headers });
    const chALineId = chADetail.json().data.lines[0].lineId;

    expect((await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/challans/${chAId}/e-way-bill/manual`,
      headers: fx.headers,
      payload: { locationId: fx.locationId, ewbNo: "141000000111", ewbDate: formatEwbTimestampIst(Date.now()), validUntil: formatEwbTimestampIst(Date.now() + 86400_000), transportMode: "road", vehicleNo: "GJ01AB1111" },
    })).statusCode).toBe(200);
    expect((await app.inject({
      method: "PUT",
      url: `/api/pharmacy/wholesale/challans/${chAId}/dispatch`,
      headers: fx.headers,
      payload: { locationId: fx.locationId, expectedDispatchRevision: 0, mode: "delivery", status: "dispatched", transportMode: "road", vehicleNo: "GJ01AB1111" },
    })).statusCode).toBe(200);

    const convA1 = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/challans/${chAId}/convert`,
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        locationId: fx.locationId,
        expectedChallanRevision: 0,
        expectedProfileRevision: fx.profile.revision,
        expectedCustomerRevision: fx.buyer.revision,
        lines: [{ lineId: chALineId, quantity: 15 }],
      },
    });
    expect(convA1.statusCode, convA1.body).toBe(201);
    expect(convA1.json().data.eWayBill.applicable).toBe(false);
    expect(convA1.json().data.eWayBill.coveredByChallanEwbNo).toBe("141000000111");

    // Trying to mint a second EWB on covered converted invoice MUST block
    const dupChlInvEwb = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${convA1.json().data.invoiceId}/e-way-bill/manual`,
      headers: fx.headers,
      payload: { locationId: fx.locationId, ewbNo: "141000000222", ewbDate: formatEwbTimestampIst(Date.now()) },
    });
    expect(dupChlInvEwb.statusCode).toBe(409);

    // Case B: Undispatched Rs 80,000 Challan (no EWB yet) split into Rs 40,000 (<=50k) & Rs 60,000 (>50k)
    const chlB = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/challans",
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        locationId: fx.locationId,
        customerId: fx.buyer.id,
        expectedCustomerRevision: fx.buyer.revision,
        expectedProfileRevision: fx.profile.revision,
        movementReason: "sale_on_approval",
        lines: [{ lineId: "chl-line-b1", medicineId: fx.med.id, expectedUnitVersion: 1, quantity: 50, priceBasis: "ptr", tradeDiscountBps: 0, discountPaise: 0 }],
      },
    });
    expect(chlB.statusCode).toBe(201);
    const chBId = chlB.json().data.id;
    const chBDetail = await app.inject({ method: "GET", url: `/api/pharmacy/wholesale/challans/${chBId}?locationId=${fx.locationId}`, headers: fx.headers });
    const chBLineId = chBDetail.json().data.lines[0].lineId;

    // Convert 20 units (Rs 40,000 < Rs 50,000 threshold) -> NOT applicable independently
    const convB1 = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/challans/${chBId}/convert`,
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        locationId: fx.locationId,
        expectedChallanRevision: 0,
        expectedProfileRevision: fx.profile.revision,
        expectedCustomerRevision: fx.buyer.revision,
        lines: [{ lineId: chBLineId, quantity: 20 }],
      },
    });
    expect(convB1.statusCode).toBe(201);
    expect(convB1.json().data.eWayBill.applicable).toBe(false);

    // Convert remaining 30 units (Rs 60,000 > Rs 50,000 threshold) -> Applicable independently!
    const convB2 = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/challans/${chBId}/convert`,
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        locationId: fx.locationId,
        expectedChallanRevision: 1,
        expectedProfileRevision: fx.profile.revision,
        expectedCustomerRevision: fx.buyer.revision,
        lines: [{ lineId: chBLineId, quantity: 30 }],
      },
    });
    expect(convB2.statusCode).toBe(201);
    expect(convB2.json().data.eWayBill.applicable).toBe(true);
    expect(convB2.json().data.eWayBill.status).toBe("pending");
  });

  it("supports in-transit Transfer Part-B/Extend, Purchase Return EWB/Dispatch lifecycle, and Customer Sales Return EWB advisory", async () => {
    const fx = await setupEwbLifecycleFixture({
      eInvoiceMode: "manual_portal",
      eWayBillEnabled: true,
      eWayBillMode: "gsp_api",
      withGateway: true,
    });
    const nowIst = formatEwbTimestampIst(Date.now());
    const validIst = formatEwbTimestampIst(Date.now() + 2 * 3600_000);
    const extendedIst = formatEwbTimestampIst(Date.now() + 2 * 86400_000);
    setIrpGspAdapterForTesting({
      async generateIrn() { throw new Error("unused"); },
      async getIrnByDoc() { return null; },
      async cancelIrn() { throw new Error("unused"); },
      async generateEwayBill() { return { ewbNo: "151001122334", ewbDate: nowIst, validUntil: validIst }; },
      async getEwbByDoc() { return { ewbNo: "151001122334", ewbDate: nowIst, validUntil: validIst }; },
      async updateEwbPartB(_c, p) { return { ewbNo: p.ewbNo, validUntil: validIst, updatedDate: new Date().toISOString() }; },
      async extendEwbValidity(_c, p) { return { ewbNo: p.ewbNo, validUntil: extendedIst, updatedDate: new Date().toISOString() }; },
      async cancelEwayBill(_c, p) { return { ewbNo: p.ewbNo, cancelDate: new Date().toISOString() }; },
    });

    // 1. Transfer in_transit Part B & Extend
    const trCreate = await app.inject({
      method: "POST",
      url: "/api/pharmacy/transfers",
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        locationId: fx.locationId,
        destinationLocationId: fx.dstLocationId,
        sourceMedicineId: fx.med.id,
        destinationMedicineId: fx.dstMed.id,
        sourceBatchId: fx.lot.id,
        quantity: 2,
        transportReference: "Van TR-01",
        reviewReference: "Reviewed branch stock shift",
      },
    });
    expect(trCreate.statusCode).toBe(201);
    const trId = trCreate.json().data.id;
    const stage = (action: string, rev: number) =>
      app.inject({
        method: "POST",
        url: `/api/pharmacy/transfers/${trId}/${action}`,
        headers: { ...fx.headers, "idempotency-key": uid() },
        payload: { locationId: fx.locationId, expectedRevision: rev, reviewReference: "Stage confirmed" },
      });
    expect((await stage("approve", 0)).statusCode).toBe(200);
    expect((await stage("prepare_documents", 1)).statusCode).toBe(200);
    await PharmacyDeliveryChallan.updateOne({ transferId: trId }, { $set: { "eWayBill.applicable": true, "eWayBill.status": "pending", "eWayBill.providerMode": "gsp_api" } });
    expect((await app.inject({
      method: "POST",
      url: `/api/pharmacy/transfers/${trId}/compliance/dispatch`,
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: { locationId: fx.locationId, expectedDispatchRevision: 0, mode: "delivery", status: "packed", transportMode: "road", vehicleNo: "GJ01AA1111" },
    })).statusCode).toBe(200);
    expect((await app.inject({
      method: "POST",
      url: `/api/pharmacy/transfers/${trId}/compliance/ewb_generate`,
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: { locationId: fx.locationId },
    })).statusCode).toBe(200);
    expect((await stage("dispatch", 2)).statusCode).toBe(200);

    // While in_transit: Part B & Extend succeed; Cancel is blocked!
    const trRow = await PharmacyTransfer.findById(trId).lean();
    expect(trRow?.status).toBe("in_transit");
    const trPartB = await app.inject({
      method: "POST",
      url: `/api/pharmacy/transfers/${trId}/compliance/ewb_part_b`,
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: { locationId: fx.locationId, transportMode: "road", vehicleNo: "GJ01BB2222", reasonCode: "2" },
    });
    expect(trPartB.statusCode, trPartB.body).toBe(200);
    const trExtend = await app.inject({
      method: "POST",
      url: `/api/pharmacy/transfers/${trId}/compliance/ewb_extend`,
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: { locationId: fx.locationId, transportMode: "road", vehicleNo: "GJ01BB2222", fromPlace: "Karjan", fromStateCode: "24", remainingDistance: 60, extnRsnCode: "3", extnRemarks: "Breakdown shift" },
    });
    expect(trExtend.statusCode, trExtend.body).toBe(200);
    const trCancel = await app.inject({
      method: "POST",
      url: `/api/pharmacy/transfers/${trId}/compliance/ewb_cancel`,
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: { locationId: fx.locationId, cancelReasonCode: "2", cancelRemarks: "Should block in transit" },
    });
    expect(trCancel.statusCode).toBe(409);

    // 2. Unlinked Supplier Purchase Return (Circular 72 Option B) > Rs 50,000 -> compliance, EWB JSON, generate, dispatch & statement
    const prRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/purchases/unlinked-returns",
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        locationId: fx.locationId,
        supplierId: fx.supplier.id,
        circularMode: "circular_72_option_b_challan",
        reason: "Outward supplier return exceeding 50k threshold",
        reviewReference: "EXP-RET-1",
        expectedCreditPaise: 6_000_000,
        lots: [{ batchId: fx.lot.id, quantity: 30, expectedStockRevision: 1, expectedCreditPaise: 6_000_000 }],
      },
    });
    expect(prRes.statusCode, prRes.body).toBe(201);
    const prData = prRes.json().data;
    expect(prData.eWayBill.applicable).toBe(true);
    expect(prData.eWayBill.status).toBe("pending");
    const prCompDoc = await PharmacyPurchaseReturnCompliance.findOne({ purchaseReturnId: prData.returnId }).lean();
    expect(prCompDoc?.documentNumber).toBeTruthy();

    // Dispatch blocked until EWB generated!
    const prDispBlocked = await app.inject({
      method: "PUT",
      url: `/api/pharmacy/purchase-returns/${prData.returnId}/dispatch`,
      headers: fx.headers,
      payload: { locationId: fx.locationId, expectedDispatchRevision: 0, mode: "delivery", status: "dispatched", transportMode: "road", vehicleNo: "GJ01PR1234" },
    });
    expect(prDispBlocked.statusCode).toBe(409);

    expect((await app.inject({
      method: "PUT",
      url: `/api/pharmacy/purchase-returns/${prData.returnId}/dispatch`,
      headers: fx.headers,
      payload: { locationId: fx.locationId, expectedDispatchRevision: 0, mode: "delivery", status: "packed", transportMode: "road", vehicleNo: "GJ01PR1234" },
    })).statusCode).toBe(200);
    const prEwbGen = await app.inject({
      method: "POST",
      url: `/api/pharmacy/purchase-returns/${prData.returnId}/e-way-bill/generate`,
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: { locationId: fx.locationId },
    });
    expect(prEwbGen.statusCode, prEwbGen.body).toBe(200);
    expect(prEwbGen.json().data.eWayBill.ewbNo).toBe("151001122334");
    expect((await app.inject({
      method: "PUT",
      url: `/api/pharmacy/purchase-returns/${prData.returnId}/dispatch`,
      headers: fx.headers,
      payload: { locationId: fx.locationId, expectedDispatchRevision: 1, mode: "delivery", status: "dispatched", transportMode: "road", vehicleNo: "GJ01PR1234" },
    })).statusCode).toBe(200);

    const supStmt = await app.inject({
      method: "GET",
      url: `/api/pharmacy/suppliers/${fx.supplier.id}/statement?locationId=${fx.locationId}`,
      headers: fx.headers,
    });
    expect(supStmt.statusCode).toBe(200);
    const retRow = supStmt.json().data.returns.find((r: any) => r.id === prData.returnId);
    expect(retRow?.compliance?.eWayBill?.ewbNo).toBe("151001122334");

    // 3. Customer B2B Sales Return records buyer/return EWB & Rule 138 physical movement advisory on PharmacyCreditNoteCompliance
    const wQuote = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: fx.headers,
      payload: {
        locationId: fx.locationId,
        customerId: fx.buyer.id,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "ret-line-r1", medicineId: fx.med.id, expectedUnitVersion: 1, quantity: 30, priceBasis: "ptr", tradeDiscountBps: 0, discountPaise: 0 }],
      },
    });
    const wInv = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        locationId: fx.locationId,
        customerId: fx.buyer.id,
        expectedCustomerRevision: fx.buyer.revision,
        expectedProfileRevision: fx.profile.revision,
        expectedTotalPaise: wQuote.json().data.calculation.totals.payablePaise,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "ret-line-r1", medicineId: fx.med.id, expectedUnitVersion: 1, expectedStockRevision: 2, quantity: 30, priceBasis: "ptr", tradeDiscountBps: 0, discountPaise: 0 }],
      },
    });
    const wInvId = wInv.json().data.invoiceId;
    const retSrc = await app.inject({ method: "GET", url: `/api/pharmacy/invoices/${wInvId}/return-source?locationId=${fx.locationId}`, headers: fx.headers });
    const srcLine = retSrc.json().data.lines[0];
    const rQuote = await app.inject({
      method: "POST",
      url: `/api/pharmacy/invoices/${wInvId}/returns/quote`,
      headers: fx.headers,
      payload: {
        locationId: fx.locationId,
        reason: "Physical transit return",
        reviewReference: "CRN-EWB-1",
        confirmedQuarantine: true,
        returnEwbNo: "191009998887",
        returnEwbMode: "buyer_ewb",
        lines: [{ sourceLineId: srcLine.sourceLineId, sourceBatchId: srcLine.sourceBatchId, quantity: 30, condition: "damaged", disposition: "quarantined" }],
      },
    });
    expect(rQuote.statusCode, rQuote.body).toBe(200);
    const rCommit = await app.inject({
      method: "POST",
      url: `/api/pharmacy/invoices/${wInvId}/returns`,
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        ...rQuote.json().data.issueInput,
        returnEwbNo: "191009998887",
        returnEwbMode: "buyer_ewb",
      },
    });
    expect(rCommit.statusCode, rCommit.body).toBe(201);
    const cnComp = await PharmacyCreditNoteCompliance.findOne({ creditNoteId: rCommit.json().data.creditNoteId }).lean();
    expect(cnComp?.returnEwbApplicable).toBe(true);
    expect(cnComp?.returnEwbNo).toBe("191009998887");
    expect(cnComp?.returnEwbMode).toBe("buyer_ewb");
  });
});
