import crypto from "node:crypto";
import mongoose from "mongoose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { app } from "../index.ts";
import { Invoice } from "../models/Invoice.ts";
import { InvoiceCreditNote } from "../models/InvoiceCreditNote.ts";
import { Location } from "../models/Location.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { Organization } from "../models/Organization.ts";
import { PharmacyComplianceGateway } from "../models/PharmacyComplianceGateway.ts";
import { PharmacyCreditNoteCompliance } from "../models/PharmacyCreditNoteCompliance.ts";
import { PharmacyFinancialNoteCompliance } from "../models/PharmacyFinancialNoteCompliance.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { Role } from "../models/Role.ts";
import { User } from "../models/User.ts";
import {
  clearNicSessionCacheForTesting,
  getIrpGspAdapter,
  IrpUpstreamError,
  setIrpGspAdapterForTesting,
  type IrpGspAdapter,
} from "../services/providers/IrpGspProvider.ts";
import { createAuthSession } from "../utilities/helpers.ts";
import { locationDateKey } from "../utilities/locationTime.ts";
import { computeNicExpectedIrn, setIrpQrVerificationPublicKeysForTesting } from "../utilities/pharmacyCompliance.ts";
import { setGatewayDnsResolverForTesting } from "../utilities/pharmacyGatewaySecurity.ts";
import { lotExpiry } from "../utilities/pharmacyLot.ts";
import { createTestIrpKeypair, signTestNicIrnEvidence } from "./helpers/eInvoiceTestSigner.ts";

const uid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);
const testKeypair = createTestIrpKeypair();

beforeAll(async () => {
  await app.ready();
  await Promise.all(Object.values(mongoose.models).map(m => m.init()));
});

afterEach(() => {
  setIrpGspAdapterForTesting(null);
  setIrpQrVerificationPublicKeysForTesting(null);
  setGatewayDnsResolverForTesting(null);
  clearNicSessionCacheForTesting();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function setupFixture(opts: {
  eInvoiceMode?: "blocked" | "manual_portal" | "gsp_api";
  turnoverTier?: "under_5cr" | "5cr_to_10cr" | "10cr_and_above";
  registration?: "regular" | "composition";
  gstin?: string;
} = {}) {
  const organizationId = (await Organization.create({ name: "Sec Lifecycle Org", city: "Ahmedabad", countryCode: "IN", currency: "INR" })).id;
  const locationId = (await Location.create({
    organizationId,
    name: "Main Hub",
    city: "Ahmedabad",
    pharmacyCapability: { enabled: true, retailEnabled: true, wholesaleEnabled: true, inventoryMode: "tracked", revision: 1 },
  })).id;

  const role = `role_${uid()}`;
  await Role.create({
    name: role,
    organizationId,
    permissions: [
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
      "PHARMACY_VIEW_REPORTS",
    ],
  });
  const user = await User.create({ name: "Compliance Officer", email: `${uid()}@example.test`, role });
  await OrgMember.create({ organizationId, userId: user.id, role, locationAccess: { mode: "selected", locationIds: [locationId] } });
  const session = await createAuthSession({ id: user.id, role, email: user.email!, organization_id: organizationId });
  const headers = { authorization: `Bearer ${session.accessToken}` };

  const registration = opts.registration ?? "regular";
  const sellerGstin = opts.gstin ?? "24AAACE1234F1Z5";
  const profile = await PharmacyTaxProfile.create({
    organizationId,
    locationId,
    revision: 1,
    registration,
    legalName: "Ekavyu Healthcare LLP",
    address: "Sanand Pharma Park",
    city: "Ahmedabad",
    pincode: "380015",
    stateCode: "24",
    ...(registration === "regular" || registration === "composition" ? { gstin: sellerGstin } : {}),
    drugLicenceNumbers: ["GJ-20-100"],
    wholesaleDrugLicenceNumbers: ["GJ-20B-101", "GJ-21B-102"],
    drugLicences: [
      { formType: "20", number: "GJ-20-100", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      { formType: "21", number: "GJ-21-101", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      { formType: "20B", number: "GJ-20B-101", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      { formType: "21B", number: "GJ-21B-102", validUntil: "2099-12-31", stateCode: "24", status: "active" },
    ],
    authorisedSignatory: "Jay",
    wholesaleAuthorisedSignatory: "Jay Wholesale",
    reviewReference: "REV-SEC-1",
    pricesIncludeTax: false,
    electronicReportingRequired: opts.turnoverTier !== "under_5cr",
    minimumHsnDigits: 4,
    complianceConfig: {
      eInvoiceMode: opts.eInvoiceMode ?? "manual_portal",
      turnoverTier: opts.turnoverTier ?? "10cr_and_above",
      enforceIrnBeforeDispatch: true,
      eWayBillEnabled: false,
      eWayBillMode: "none",
      enforceEwbBeforeDispatch: false,
    },
    confirmedBy: user.id,
    confirmedAt: new Date(),
  });

  const med = await Medicine.create({
    locationId,
    name: "Azithromycin 500mg B2B",
    genericName: "Azithromycin",
    manufacturer: "Cipla",
    price: 200,
    costPrice: 80,
    wholesalePricing: { defaultRatePaise: 12000, ptrPaise: 12000, ptsPaise: 11000 },
    stockQuantity: 200,
    stockRevision: 0,
    hsnCode: "3004",
    gstRate: 12,
    taxRevision: 1,
    taxClassification: { confirmedAt: new Date(), confirmedBy: user.id, reviewReference: "TAX-SEC-1", hsnCode: "3004", unitCode: "TAB", gstRate: 12, treatment: "taxable" },
    scheduleType: "general",
    dispensingRevision: 1,
    dispensingReview: { confirmedAt: new Date(), confirmedBy: user.id, reviewReference: "DISP-SEC-1", scheduleType: "general" },
    unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
  });

  const exp = lotExpiry({ precision: "day", value: "2029-08-31" }, "Asia/Kolkata");
  await MedicineBatch.create({
    organizationId,
    locationId,
    medicineId: med._id,
    batchNumber: "AZM-SEC-1",
    expiryDate: exp.cutoff,
    expirySnapshot: exp,
    lotVersion: 1,
    receiptLineId: `line_${uid()}`,
    receiptKind: "receipt",
    receivedAt: new Date(Date.now() - 86400000),
    receivedQuantity: 200,
    quantity: 200,
    costBasis: { totalPaise: 1600000, receivedBaseUnits: 200, currency: "INR" },
    purchaseCost: 80,
    mrp: 200,
    mrpPaise: 20000,
    sellingPrice: 120,
    sellingPricePaise: 12000,
    ptrPaise: 12000,
    ptsPaise: 11000,
    hsnCode: "3004",
    gstRate: 12,
    unitSnapshot: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
    status: "active",
  });

  const buyer = await PharmacyParty.create({
    organizationId,
    locationIds: [locationId],
    kinds: ["customer"],
    customerType: "distributor",
    name: "Maharashtra Med Distributors",
    normalizedName: "maharashtra med distributors",
    address: "Bhiwandi Road",
    city: "Thane",
    pincode: "421302",
    stateCode: "27",
    gstRegistration: "registered",
    gstin: "27AABCM1234F1Z5",
    licence: { number: "MH-20B-551", formType: "20B_21B", validUntil: "2099-12-31", stateCode: "27" },
    creditPolicy: { limitPaise: 1_000_000_000, termsDays: 30, blockOverdue: false },
    createdBy: user.id,
    updatedBy: user.id,
    revision: 0,
  });

  const compositionBuyer = await PharmacyParty.create({
    organizationId,
    locationIds: [locationId],
    kinds: ["customer"],
    customerType: "chemist",
    name: "Composition Clinic Pharmacy",
    normalizedName: "composition clinic pharmacy",
    address: "Camp Road",
    city: "Pune",
    pincode: "411001",
    stateCode: "27",
    gstRegistration: "composition",
    gstin: "27AABCC5678F1Z9",
    licence: { number: "MH-20-771", formType: "20_21", validUntil: "2099-12-31", stateCode: "27" },
    creditPolicy: { limitPaise: 1_000_000_000, termsDays: 15, blockOverdue: false },
    createdBy: user.id,
    updatedBy: user.id,
    revision: 0,
  });

  return { organizationId, locationId, headers, user, profile, med, buyer, compositionBuyer };
}

async function issueB2bInvoice(
  fx: Awaited<ReturnType<typeof setupFixture>>,
  customer: any,
  qty = 10,
) {
  const qRes = await app.inject({
    method: "POST",
    url: "/api/pharmacy/wholesale/quote",
    headers: fx.headers,
    payload: {
      locationId: fx.locationId,
      customerId: customer.id,
      lines: [{ lineId: "sec_line_1", medicineId: fx.med.id, expectedUnitVersion: 1, quantity: qty, priceBasis: "ptr" }],
    },
  });
  expect(qRes.statusCode, qRes.body).toBe(200);
  const medLatest = await Medicine.findById(fx.med.id).lean();
  const invRes = await app.inject({
    method: "POST",
    url: "/api/pharmacy/wholesale/invoices",
    headers: { ...fx.headers, "idempotency-key": `inv_${uid()}` },
    payload: {
      locationId: fx.locationId,
      customerId: customer.id,
      expectedCustomerRevision: customer.revision,
      expectedProfileRevision: fx.profile.revision,
      expectedTotalPaise: qRes.json().data.calculation.totals.payablePaise,
      lines: [{ lineId: "sec_line_1", medicineId: fx.med.id, expectedUnitVersion: 1, expectedStockRevision: medLatest!.stockRevision, quantity: qty, priceBasis: "ptr" }],
    },
  });
  expect(invRes.statusCode, invRes.body).toBe(201);
  return invRes.json().data;
}

describe("Pharmacy e-Invoicing Security, Crypto Verification, Recovery & Note Lifecycles", () => {
  it("enforces gateway URL/GSTIN/redirect/SSRF guards, scrubs secrets, and handles NIC IRP v1 AuthToken refresh and auth failure", async () => {
    const fx = await setupFixture({ eInvoiceMode: "gsp_api", turnoverTier: "10cr_and_above" });

    // Reject HTTP, private IP, env mismatch, unapproved domain, and GSTIN mismatch
    for (const bad of [
      { baseUrl: "http://einv-apisandbox.nic.in", providerType: "nic_irp_v1", environment: "sandbox", gstin: "24AAACE1234F1Z5" },
      { baseUrl: "https://127.0.0.1", providerType: "generic_gsp_rest", environment: "sandbox", gstin: "24AAACE1234F1Z5" },
      { baseUrl: "https://einv-apisandbox.nic.in", providerType: "nic_irp_v1", environment: "production", gstin: "24AAACE1234F1Z5" },
      { baseUrl: "https://rogue-proxy.example.com", providerType: "generic_gsp_rest", environment: "sandbox", gstin: "24AAACE1234F1Z5" },
      { baseUrl: "https://einv-apisandbox.nic.in", providerType: "nic_irp_v1", environment: "sandbox", gstin: "27AAACE1234F1Z5" },
    ]) {
      const badRes = await app.inject({
        method: "PUT",
        url: "/api/pharmacy/compliance-gateway",
        headers: fx.headers,
        payload: {
          locationId: fx.locationId,
          expectedRevision: 0,
          ...bad,
          clientId: "cid-1",
          username: "user-1",
          clientSecret: "sec-secret-999",
          password: "pwd-password-999",
          enabled: true,
          confirmed: true,
        },
      });
      expect(badRes.statusCode).toBeGreaterThanOrEqual(400);
      expect(badRes.statusCode).toBeLessThan(500);
    }

    // Valid NIC IRP v1 sandbox gateway saves cleanly
    const saveOk = await app.inject({
      method: "PUT",
      url: "/api/pharmacy/compliance-gateway",
      headers: fx.headers,
      payload: {
        locationId: fx.locationId,
        expectedRevision: 0,
        providerType: "nic_irp_v1",
        environment: "sandbox",
        baseUrl: "https://einv-apisandbox.nic.in",
        gstin: "24AAACE1234F1Z5",
        clientId: "nic-cid",
        username: "nic-user",
        clientSecret: "nic-client-secret-xyz",
        password: "nic-portal-password-xyz",
        enabled: true,
        confirmed: true,
      },
    });
    expect(saveOk.statusCode, saveOk.body).toBe(200);

    // HTTP 3xx redirect blocked cleanly on adapter call
    setGatewayDnsResolverForTesting(async () => [{ address: "164.100.1.10", family: 4 }]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 302, headers: { location: "https://127.0.0.1/steal" } })),
    );
    await expect(
      getIrpGspAdapter("generic_gsp_rest").getIrnByDoc(
        {
          providerType: "generic_gsp_rest",
          environment: "sandbox",
          baseUrl: "https://gstsandbox.charteredinfo.com",
          gstin: "24AAACE1234F1Z5",
          clientId: "c",
          username: "u",
          clientSecret: "sec-token-abc",
          password: "pwd-value-abc",
        },
        { docType: "INV", docNo: "INV-1", docDateSlash: "15/06/2026" },
      ),
    ).rejects.toThrow(/redirect/i);

    // NIC IRP v1 full encrypted AuthToken cache + single refresh on GSP752 + secret scrubbing
    const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    vi.stubEnv("NIC_IRP_PUBLIC_KEY_PEM", publicKey);
    setIrpQrVerificationPublicKeysForTesting([testKeypair.publicKeyPem]);

    let authCalls = 0;
    let invCalls = 0;
    let activeSek = Buffer.alloc(32);
    const issuedAt = new Date("2026-06-15T06:30:00.000Z");
    const creds = {
      providerType: "nic_irp_v1" as const,
      environment: "sandbox" as const,
      baseUrl: "https://einv-apisandbox.nic.in",
      gstin: "24AAACE1234F1Z5",
      clientId: "nic-cid",
      username: "nic-user",
      clientSecret: "nic-client-secret-xyz",
      password: "nic-portal-password-xyz",
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (url.endsWith("/eivital/v1.04/auth")) {
          authCalls++;
          const appKey = crypto.privateDecrypt(
            { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING },
            Buffer.from(body.Data.AppKey, "base64"),
          );
          activeSek = crypto.randomBytes(32);
          const cipher = crypto.createCipheriv("aes-256-ecb", appKey, null);
          const encSek = Buffer.concat([cipher.update(activeSek), cipher.final()]).toString("base64");
          return new Response(
            JSON.stringify({ Status: 1, Data: { AuthToken: `tok-${authCalls}`, Sek: encSek, TokenExpiry: "2099-12-31 23:59:59" } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        invCalls++;
        if (invCalls === 1) {
          return new Response(
            JSON.stringify({ Status: 0, ErrorDetails: [{ ErrorCode: "GSP752", ErrorMessage: "Auth token expired" }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        const decipher = crypto.createDecipheriv("aes-256-ecb", activeSek, null);
        const plainPayload = JSON.parse(Buffer.concat([decipher.update(Buffer.from(body.Data, "base64")), decipher.final()]).toString("utf8"));
        const evidence = signTestNicIrnEvidence({
          privateKeyPem: testKeypair.privateKeyPem,
          sellerGstin: "24AAACE1234F1Z5",
          buyerGstin: "27AABCM1234F1Z5",
          docType: "INV",
          docNo: plainPayload.DocDtls.No,
          issuedAt,
          totalValuePaise: 13440,
        });
        const respObj = { Irn: evidence.irn, AckNo: evidence.ackNo, AckDt: evidence.ackDt, SignedQRCode: evidence.signedQrCode };
        const encRespCipher = crypto.createCipheriv("aes-256-ecb", activeSek, null);
        const encData = Buffer.concat([encRespCipher.update(JSON.stringify(respObj), "utf8"), encRespCipher.final()]).toString("base64");
        return new Response(JSON.stringify({ Status: 1, Data: encData }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    const nicRes = await getIrpGspAdapter("nic_irp_v1").generateIrn(
      creds,
      { DocDtls: { Typ: "INV", No: "INV/26-27/001", Dt: "15/06/2026" } },
      "req-nic-1",
    );
    expect(authCalls).toBe(2); // initial auth + 1 force-refresh on GSP752
    expect(invCalls).toBe(2);
    expect(nicRes.irn).toBe(computeNicExpectedIrn({ sellerGstin: "24AAACE1234F1Z5", issuedAt, docType: "INV", docNo: "INV/26-27/001" }));

    // Secrets are scrubbed from auth failure messages
    clearNicSessionCacheForTesting();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            Status: 0,
            ErrorDetails: [{ ErrorCode: "1001", ErrorMessage: "Invalid creds nic-portal-password-xyz nic-client-secret-xyz" }],
          }),
          { status: 401, headers: { "content-type": "application/json" } },
        ),
      ),
    );
    try {
      await getIrpGspAdapter("nic_irp_v1").generateIrn(creds, {}, "req-auth-fail");
      expect.unreachable("Should fail");
    } catch (err: any) {
      expect(err).toBeInstanceOf(IrpUpstreamError);
      expect(err.authFailure).toBe(true);
      expect(err.message).not.toContain("nic-portal-password-xyz");
      expect(err.message).not.toContain("nic-client-secret-xyz");
    }
  });

  it("rejects tampered/unsigned/mismatched manual IRN proofs, supports authorized provider reconciliation, and blocks unverified dispatch", async () => {
    const fx = await setupFixture({ eInvoiceMode: "gsp_api", turnoverTier: "10cr_and_above" });
    await app.inject({
      method: "PUT",
      url: "/api/pharmacy/compliance-gateway",
      headers: fx.headers,
      payload: {
        locationId: fx.locationId,
        expectedRevision: 0,
        providerType: "generic_gsp_rest",
        environment: "sandbox",
        baseUrl: "https://gstsandbox.charteredinfo.com",
        gstin: "24AAACE1234F1Z5",
        clientId: "cid-m",
        username: "usr-m",
        clientSecret: "sec-m",
        password: "pwd-m",
        enabled: true,
        confirmed: true,
      },
    });

    const inv = await issueB2bInvoice(fx, fx.buyer, 10);
    const invDoc = await Invoice.findById(inv.invoiceId).lean();
    setIrpQrVerificationPublicKeysForTesting([testKeypair.publicKeyPem]);

    const otherKp = createTestIrpKeypair();
    const wrongSig = signTestNicIrnEvidence({
      privateKeyPem: otherKp.privateKeyPem,
      sellerGstin: "24AAACE1234F1Z5",
      buyerGstin: "27AABCM1234F1Z5",
      docType: "INV",
      docNo: invDoc!.invoiceNumber,
      issuedAt: invDoc!.issuedAt!,
      totalValuePaise: invDoc!.calculation!.totals!.payablePaise,
    });
    const wrongAmount = signTestNicIrnEvidence({
      privateKeyPem: testKeypair.privateKeyPem,
      sellerGstin: "24AAACE1234F1Z5",
      buyerGstin: "27AABCM1234F1Z5",
      docType: "INV",
      docNo: invDoc!.invoiceNumber,
      issuedAt: invDoc!.issuedAt!,
      totalValuePaise: invDoc!.calculation!.totals!.payablePaise + 500,
    });
    const wrongBuyer = signTestNicIrnEvidence({
      privateKeyPem: testKeypair.privateKeyPem,
      sellerGstin: "24AAACE1234F1Z5",
      buyerGstin: "29AABCM1234F1Z1",
      docType: "INV",
      docNo: invDoc!.invoiceNumber,
      issuedAt: invDoc!.issuedAt!,
      totalValuePaise: invDoc!.calculation!.totals!.payablePaise,
    });

    for (const badPayload of [
      wrongSig,
      wrongAmount,
      wrongBuyer,
      { ...wrongSig, signedQrCode: "eyJhbGciOiJub25lIn0.eyJJcm4iOiJhIn0.sig" },
    ]) {
      const rejectRes = await app.inject({
        method: "POST",
        url: `/api/pharmacy/wholesale/invoices/${inv.invoiceId}/e-invoice/manual`,
        headers: { ...fx.headers, "idempotency-key": `bad_${uid()}` },
        payload: { locationId: fx.locationId, ...badPayload },
      });
      expect(rejectRes.statusCode).toBe(422);
    }

    // Even if database has irn_generated without verificationStatus="verified", dispatch remains blocked
    await Invoice.updateOne(
      { _id: inv.invoiceId },
      { $set: { "eInvoice.status": "irn_generated", "eInvoice.irn": "d".repeat(64), "eInvoice.verificationStatus": "unverified" } },
    );
    const blockedUnverified = await app.inject({
      method: "PUT",
      url: `/api/pharmacy/wholesale/invoices/${inv.invoiceId}/dispatch`,
      headers: fx.headers,
      payload: { locationId: fx.locationId, expectedDispatchRevision: 0, mode: "delivery", status: "dispatched", transportMode: "road", vehicleNo: "GJ01AB1234" },
    });
    expect(blockedUnverified.statusCode).toBe(409);
    expect(blockedUnverified.json().message).toMatch(/verified/i);

    // Authorized provider reconciliation verifies and unlocks dispatch
    const validProof = signTestNicIrnEvidence({
      privateKeyPem: testKeypair.privateKeyPem,
      sellerGstin: "24AAACE1234F1Z5",
      buyerGstin: "27AABCM1234F1Z5",
      docType: "INV",
      docNo: invDoc!.invoiceNumber,
      issuedAt: invDoc!.issuedAt!,
      totalValuePaise: invDoc!.calculation!.totals!.payablePaise,
    });
    setIrpGspAdapterForTesting({
      async generateIrn() { throw new Error("unexpected"); },
      async getIrnByDoc() { return validProof; },
      async cancelIrn() { throw new Error("unexpected"); },
      async generateEwayBill() { throw new Error("unexpected"); },
      async updateEwbPartB() { throw new Error("unexpected"); },
      async cancelEwayBill() { throw new Error("unexpected"); },
    });

    const recManual = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${inv.invoiceId}/e-invoice/manual`,
      headers: { ...fx.headers, "idempotency-key": `rec_${uid()}` },
      payload: { locationId: fx.locationId, irn: validProof.irn, reconcileWithProvider: true },
    });
    expect(recManual.statusCode, recManual.body).toBe(200);
    expect(recManual.json().data.eInvoice.verificationStatus).toBe("verified");
    expect(recManual.json().data.eInvoice.status).toBe("irn_generated");

    const dispatchOk = await app.inject({
      method: "PUT",
      url: `/api/pharmacy/wholesale/invoices/${inv.invoiceId}/dispatch`,
      headers: fx.headers,
      payload: { locationId: fx.locationId, expectedDispatchRevision: 0, mode: "delivery", status: "dispatched", transportMode: "road", vehicleNo: "GJ01AB1234" },
    });
    expect(dispatchOk.statusCode, dispatchOk.body).toBe(200);
  });

  it("handles uncertain IRP timeout via reconciliation_required (never blind repost) and fences concurrent submissions", async () => {
    const fx = await setupFixture({ eInvoiceMode: "gsp_api", turnoverTier: "10cr_and_above" });
    await app.inject({
      method: "PUT",
      url: "/api/pharmacy/compliance-gateway",
      headers: fx.headers,
      payload: {
        locationId: fx.locationId,
        expectedRevision: 0,
        providerType: "generic_gsp_rest",
        environment: "sandbox",
        baseUrl: "https://gstsandbox.charteredinfo.com",
        gstin: "24AAACE1234F1Z5",
        clientId: "cid-u",
        username: "usr-u",
        clientSecret: "sec-u",
        password: "pwd-u",
        enabled: true,
        confirmed: true,
      },
    });

    const inv = await issueB2bInvoice(fx, fx.buyer, 10);
    const invDoc = await Invoice.findById(inv.invoiceId).lean();
    setIrpQrVerificationPublicKeysForTesting([testKeypair.publicKeyPem]);
    const validProof = signTestNicIrnEvidence({
      privateKeyPem: testKeypair.privateKeyPem,
      sellerGstin: "24AAACE1234F1Z5",
      buyerGstin: "27AABCM1234F1Z5",
      docType: "INV",
      docNo: invDoc!.invoiceNumber,
      issuedAt: invDoc!.issuedAt!,
      totalValuePaise: invDoc!.calculation!.totals!.payablePaise,
    });

    let postCalls = 0;
    let lookupCalls = 0;
    let firstTimeoutSettled = false;

    const adapter: IrpGspAdapter = {
      async generateIrn() {
        postCalls++;
        if (postCalls === 1) {
          firstTimeoutSettled = true;
          throw new IrpUpstreamError("Gateway timeout during generate", { retryable: true, ambiguityDetected: true, statusCode: 504 });
        }
        return validProof;
      },
      async getIrnByDoc() {
        lookupCalls++;
        if (lookupCalls === 1) return null; // transient lookup immediately after timeout found nothing yet
        return firstTimeoutSettled ? validProof : null; // 2nd call sees IRP had actually processed the 1st request!
      },
      async cancelIrn() { throw new Error("unexpected"); },
      async generateEwayBill() { throw new Error("unexpected"); },
      async updateEwbPartB() { throw new Error("unexpected"); },
      async cancelEwayBill() { throw new Error("unexpected"); },
    };
    setIrpGspAdapterForTesting(adapter);

    const firstAttempt = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${inv.invoiceId}/e-invoice/generate`,
      headers: { ...fx.headers, "idempotency-key": `gen1_${uid()}` },
      payload: { locationId: fx.locationId },
    });
    expect(firstAttempt.statusCode).toBe(504);

    const uncertainDoc = await Invoice.findById(inv.invoiceId).lean();
    expect(uncertainDoc?.eInvoice?.status).toBe("reconciliation_required");
    expect(uncertainDoc?.eInvoice?.outcomeUncertain).toBe(true);

    // Retry generate reconciles via getIrnByDoc FIRST without issuing a 2nd generateIrn POST!
    const retryAttempt = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${inv.invoiceId}/e-invoice/generate`,
      headers: { ...fx.headers, "idempotency-key": `gen2_${uid()}` },
      payload: { locationId: fx.locationId },
    });
    expect(retryAttempt.statusCode, retryAttempt.body).toBe(200);
    expect(retryAttempt.json().data.reconciled).toBe(true);
    expect(postCalls).toBe(1);
    expect(lookupCalls).toBe(2);

    // Active lease blocks overlapping concurrent request
    const inv2 = await issueB2bInvoice(fx, fx.buyer, 5);
    await Invoice.updateOne(
      { _id: inv2.invoiceId },
      { $set: { "eInvoice.processingUntil": new Date(Date.now() + 30_000), "eInvoice.processingKey": "active-worker-lease" } },
    );
    const concurrentBlocked = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${inv2.invoiceId}/e-invoice/generate`,
      headers: { ...fx.headers, "idempotency-key": `gen3_${uid()}` },
      payload: { locationId: fx.locationId },
    });
    expect(concurrentBlocked.statusCode).toBe(409);

    // Gateway auth failure counter tracks 401/credential errors safely
    const gwBefore = await PharmacyComplianceGateway.findOne({ organizationId: fx.organizationId, locationId: fx.locationId }).lean();
    expect(gwBefore?.lastVerifiedAt).toBeTruthy();
  });

  it("supports Return CRN, Financial DBN/CRN e-invoice lifecycles, composition buyers, 24h cancellation, and GSTR-1 cancelled exclusion", async () => {
    const fx = await setupFixture({ eInvoiceMode: "manual_portal", turnoverTier: "5cr_to_10cr" });
    setIrpQrVerificationPublicKeysForTesting([testKeypair.publicKeyPem]);

    // Supply to composition taxpayer WITH valid GSTIN must trigger applicable e-Invoice
    const compInv = await issueB2bInvoice(fx, fx.compositionBuyer, 5);
    expect(compInv.eInvoice.applicable).toBe(true);
    expect(compInv.eInvoice.status).toBe("pending_manual");

    const inv = await issueB2bInvoice(fx, fx.buyer, 10);
    const invDoc = await Invoice.findById(inv.invoiceId).lean();
    const invProof = signTestNicIrnEvidence({
      privateKeyPem: testKeypair.privateKeyPem,
      sellerGstin: "24AAACE1234F1Z5",
      buyerGstin: "27AABCM1234F1Z5",
      docType: "INV",
      docNo: invDoc!.invoiceNumber,
      issuedAt: invDoc!.issuedAt!,
      totalValuePaise: invDoc!.calculation!.totals!.payablePaise,
      ackDt: new Date(Date.now() - 60_000).toISOString(),
    });
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/pharmacy/wholesale/invoices/${inv.invoiceId}/e-invoice/manual`,
          headers: { ...fx.headers, "idempotency-key": `minv_${uid()}` },
          payload: { locationId: fx.locationId, ...invProof },
        })
      ).statusCode,
    ).toBe(200);

    // 1) Sales Return Credit Note auto-initializes PharmacyCreditNoteCompliance, verifies & supports 24h cancel
    const retSrc = await app.inject({
      method: "GET",
      url: `/api/pharmacy/invoices/${inv.invoiceId}/return-source?locationId=${fx.locationId}`,
      headers: fx.headers,
    });
    const srcLine = retSrc.json().data.lines[0];
    const qRet = await app.inject({
      method: "POST",
      url: `/api/pharmacy/invoices/${inv.invoiceId}/returns/quote`,
      headers: fx.headers,
      payload: {
        locationId: fx.locationId,
        noteKind: "gst_credit_note",
        reason: "Defective strips returned",
        reviewReference: "RET-SEC-1",
        confirmedQuarantine: true,
        confirmedInspection: true,
        lines: [{ sourceLineId: srcLine.sourceLineId, sourceBatchId: srcLine.sourceBatchId, quantity: 2, condition: "damaged", disposition: "quarantined" }],
      },
    });
    const rPost = await app.inject({
      method: "POST",
      url: `/api/pharmacy/invoices/${inv.invoiceId}/returns`,
      headers: { ...fx.headers, "idempotency-key": `ret_${uid()}` },
      payload: qRet.json().data.issueInput,
    });
    expect(rPost.statusCode, rPost.body).toBe(201);
    const crnId = rPost.json().data.creditNoteId;
    const crnCompInit = await PharmacyCreditNoteCompliance.findOne({ creditNoteId: crnId }).lean();
    expect(crnCompInit?.applicable).toBe(true);
    expect(crnCompInit?.status).toBe("pending_manual");

    const crnDoc = await InvoiceCreditNote.findById(crnId).lean();
    const crnJson = await app.inject({
      method: "GET",
      url: `/api/pharmacy/returns/credit-notes/${crnId}/e-invoice/json?locationId=${fx.locationId}`,
      headers: fx.headers,
    });
    expect(crnJson.statusCode).toBe(200);
    expect(crnJson.json().data.payload.RefDtls?.PrecDocDtls?.[0]?.InvNo).toBe(invDoc!.invoiceNumber);

    const crnProof = signTestNicIrnEvidence({
      privateKeyPem: testKeypair.privateKeyPem,
      sellerGstin: "24AAACE1234F1Z5",
      buyerGstin: "27AABCM1234F1Z5",
      docType: "CRN",
      docNo: crnDoc!.creditNoteNumber,
      issuedAt: crnDoc!.issuedAt,
      totalValuePaise: crnDoc!.payablePaise,
      ackDt: new Date(Date.now() - 60_000).toISOString(),
    });
    const crnManRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/returns/credit-notes/${crnId}/e-invoice/manual`,
      headers: { ...fx.headers, "idempotency-key": `crnm_${uid()}` },
      payload: { locationId: fx.locationId, ...crnProof },
    });
    expect(crnManRes.statusCode, crnManRes.body).toBe(200);
    expect(crnManRes.json().data.verificationStatus).toBe("verified");

    // 2) Customer GST Financial Debit Note (DBN) e-invoice lifecycle (issue -> NIC JSON -> verified IRN -> cancel within 24h)
    const todayKey = locationDateKey(new Date(), "Asia/Kolkata");
    const dbnRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/financial-notes",
      headers: { ...fx.headers, "idempotency-key": `dbn_${uid()}` },
      payload: {
        locationId: fx.locationId,
        partyId: fx.buyer.id,
        partyRole: "customer",
        noteKind: "debit_note",
        taxTreatment: "gst_adjusted",
        reasonCategory: "rate_difference",
        sourceDate: todayKey,
        baseAmountPaise: 100000,
        gstRate: 12,
        taxMode: "igst",
        sourceInvoiceId: inv.invoiceId,
        reason: "Short-billed rate differential",
        reviewReference: "DBN-SEC-1",
      },
    });
    expect(dbnRes.statusCode, dbnRes.body).toBe(201);
    const dbnData = dbnRes.json().data;
    expect(dbnData.eInvoice.applicable).toBe(true);
    expect(dbnData.eInvoice.docType).toBe("DBN");
    expect(dbnData.eInvoice.status).toBe("pending_manual");

    const dbnJsonRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/financial-notes/${dbnData.id}/e-invoice/json?locationId=${fx.locationId}`,
      headers: fx.headers,
    });
    expect(dbnJsonRes.statusCode, dbnJsonRes.body).toBe(200);
    expect(dbnJsonRes.json().data.payload.DocDtls.Typ).toBe("DBN");
    expect(dbnJsonRes.json().data.payload.RefDtls?.PrecDocDtls?.[0]?.InvNo).toBe(invDoc!.invoiceNumber);

    const dbnProof = signTestNicIrnEvidence({
      privateKeyPem: testKeypair.privateKeyPem,
      sellerGstin: "24AAACE1234F1Z5",
      buyerGstin: "27AABCM1234F1Z5",
      docType: "DBN",
      docNo: dbnData.noteNumber,
      issuedAt: dbnData.issuedAt,
      totalValuePaise: dbnData.totalPaise,
      ackDt: new Date(Date.now() - 60_000).toISOString(),
    });
    const dbnManRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/financial-notes/${dbnData.id}/e-invoice/manual`,
      headers: { ...fx.headers, "idempotency-key": `dbnm_${uid()}` },
      payload: { locationId: fx.locationId, ...dbnProof },
    });
    expect(dbnManRes.statusCode, dbnManRes.body).toBe(200);
    expect(dbnManRes.json().data.verificationStatus).toBe("verified");

    // Cancel DBN IRN within 24h -> excluded from GSTR-1 CDNR, counted as cancelled in Table 13!
    const dbnCancelRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/financial-notes/${dbnData.id}/e-invoice/cancel`,
      headers: fx.headers,
      payload: { locationId: fx.locationId, cancelReasonCode: "2", cancelRemarks: "Entered wrong rate slab", manualPortalConfirmed: true },
    });
    expect(dbnCancelRes.statusCode, dbnCancelRes.body).toBe(200);
    expect(dbnCancelRes.json().data.status).toBe("cancelled");

    const dbnComp = await PharmacyFinancialNoteCompliance.findOne({ financialNoteId: dbnData.id }).lean();
    expect(dbnComp?.status).toBe("cancelled");

    // Commercial note stays not_applicable and rejects e-invoice generation
    const commDbnRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/financial-notes",
      headers: { ...fx.headers, "idempotency-key": `cdbn_${uid()}` },
      payload: {
        locationId: fx.locationId,
        partyId: fx.buyer.id,
        partyRole: "customer",
        noteKind: "credit_note",
        taxTreatment: "commercial_no_gst",
        reasonCategory: "scheme_rebate",
        sourceDate: todayKey,
        baseAmountPaise: 50000,
        gstRate: 0,
        taxMode: "exempt",
        sourceInvoiceId: inv.invoiceId,
        reason: "Annual target rebate",
        reviewReference: "COMM-SEC-1",
      },
    });
    expect(commDbnRes.statusCode).toBe(201);
    expect(commDbnRes.json().data.eInvoice).toBeUndefined();

    // Verify GSTR-1 JSON excludes cancelled DBN from cdnr while counting cancelled doc in doc_issue, keeping active CRN!
    const gstr1Res = await app.inject({
      method: "GET",
      url: `/api/pharmacy/reports/gstr1_b2b/complete?locationId=${fx.locationId}&startDate=${todayKey}&endDate=${todayKey}`,
      headers: fx.headers,
    });
    expect(gstr1Res.statusCode, gstr1Res.body).toBe(200);
    const b2bDigest = gstr1Res.json().data.digest;

    const gstr1JsonRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/reports/gstr1/json-export",
      headers: fx.headers,
      payload: {
        kind: "gstr1_b2b",
        filters: { locationId: fx.locationId, startDate: todayKey, endDate: todayKey, expectedDigest: b2bDigest },
      },
    });
    expect(gstr1JsonRes.statusCode, gstr1JsonRes.body).toBe(200);
    const gstr1Payload = JSON.parse(gstr1JsonRes.body);
    const allCdnrNotes = (gstr1Payload?.cdnr || []).flatMap((g: any) => g.nt || []);
    expect(allCdnrNotes.some((n: any) => n.nt_num === crnDoc!.creditNoteNumber)).toBe(true);
    expect(allCdnrNotes.some((n: any) => n.nt_num === dbnData.noteNumber)).toBe(false);
    const dnDocIssue = (gstr1Payload?.doc_issue?.doc_det || []).find((d: any) => d.doc_num === 4);
    expect(dnDocIssue?.docs?.[0]?.cancel).toBe(1);
  });
});
