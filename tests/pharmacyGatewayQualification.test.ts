import crypto from "node:crypto";
import mongoose from "mongoose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { app } from "../index.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { Invoice } from "../models/Invoice.ts";
import { Location } from "../models/Location.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { Organization } from "../models/Organization.ts";
import { PharmacyComplianceCallLog } from "../models/PharmacyComplianceCallLog.ts";
import { PharmacyComplianceGateway } from "../models/PharmacyComplianceGateway.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { Role } from "../models/Role.ts";
import { User } from "../models/User.ts";
import { reconcilePendingComplianceDocuments } from "../services/PharmacyComplianceService.ts";
import {
  clearProviderSessionCachesForTesting,
  getIrpGspAdapter,
  IrpUpstreamError,
  setIrpGspAdapterForTesting,
  type IrpGatewayCredentials,
  type IrpGspAdapter,
} from "../services/providers/IrpGspProvider.ts";
import { encryptField } from "../utilities/cryptoEnvelope.ts";
import { createAuthSession } from "../utilities/helpers.ts";
import {
  formatEwbTimestampIst,
  setIrpQrVerificationPublicKeysForTesting,
} from "../utilities/pharmacyCompliance.ts";
import {
  configureGatewayThrottleForTesting,
  resetGatewayThrottleForTesting,
} from "../utilities/pharmacyGatewayThrottle.ts";
import { lotExpiry } from "../utilities/pharmacyLot.ts";
import { createTestIrpKeypair, signTestNicIrnEvidence } from "./helpers/eInvoiceTestSigner.ts";

const uid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);
const sandboxIrpKeys = createTestIrpKeypair();
const prodIrpKeys = createTestIrpKeypair();

const prevSandboxPem = process.env.NIC_IRP_SANDBOX_PUBLIC_KEY_PEM;
const prevProdPem = process.env.NIC_IRP_PRODUCTION_PUBLIC_KEY_PEM;

beforeAll(async () => {
  await app.ready();
  await Promise.all(Object.values(mongoose.models).map(m => m.init()));
});

afterEach(async () => {
  vi.restoreAllMocks();
  setIrpGspAdapterForTesting(null);
  setIrpQrVerificationPublicKeysForTesting(null);
  clearProviderSessionCachesForTesting();
  await resetGatewayThrottleForTesting();
  if (prevSandboxPem === undefined) delete process.env.NIC_IRP_SANDBOX_PUBLIC_KEY_PEM;
  else process.env.NIC_IRP_SANDBOX_PUBLIC_KEY_PEM = prevSandboxPem;
  if (prevProdPem === undefined) delete process.env.NIC_IRP_PRODUCTION_PUBLIC_KEY_PEM;
  else process.env.NIC_IRP_PRODUCTION_PUBLIC_KEY_PEM = prevProdPem;
});

function rsaPrivateDecryptBase64(b64: string, privateKeyPem: string): Buffer {
  return crypto.privateDecrypt(
    { key: privateKeyPem, padding: crypto.constants.RSA_PKCS1_PADDING },
    Buffer.from(b64, "base64"),
  );
}

function aesEcbEncryptBase64(plain: Buffer | string, key32: Buffer): string {
  const cipher = crypto.createCipheriv("aes-256-ecb", key32, null);
  const buf = typeof plain === "string" ? Buffer.from(plain, "utf8") : plain;
  return Buffer.concat([cipher.update(buf), cipher.final()]).toString("base64");
}

function aesEcbDecryptJson(b64: string, key32: Buffer): Record<string, any> {
  const decipher = crypto.createDecipheriv("aes-256-ecb", key32, null);
  const plain = Buffer.concat([decipher.update(Buffer.from(b64, "base64")), decipher.final()]).toString("utf8");
  return JSON.parse(plain);
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function setupGatewayFixture(opts: {
  providerType?: IrpGatewayCredentials["providerType"];
  environment?: "sandbox" | "production";
  baseUrl?: string;
  ewbBaseUrl?: string;
  enabled?: boolean;
  eInvoiceMode?: "blocked" | "manual_portal" | "gsp_api";
  eWayBillMode?: "none" | "irp_integrated" | "gsp_api" | "manual_portal";
  withGateway?: boolean;
} = {}) {
  const org = await Organization.create({ name: "Gateway Qual Pharma", city: "Ahmedabad", countryCode: "IN", currency: "INR" });
  const organizationId = org.id;
  const location = await Location.create({
    organizationId,
    name: "Sanand Central Depot",
    city: "Ahmedabad",
    timezone: "Asia/Kolkata",
    facilityType: "pharmacy",
    pharmacyCapability: { enabled: true, retailEnabled: true, wholesaleEnabled: true, inventoryMode: "tracked", revision: 1 },
  });
  const locationId = location.id;

  const ownerRole = `gw_owner_${uid()}`;
  const staffRole = `gw_staff_${uid()}`;
  await Role.create([
    {
      name: ownerRole,
      organizationId,
      permissions: [
        "MANAGE_ORGANIZATION",
        "MANAGE_MEDICINES",
        "PHARMACY_MANAGE_SETTINGS",
        "PHARMACY_SELL_WHOLESALE",
        "PHARMACY_VIEW_WHOLESALE",
        "PHARMACY_MANAGE_B2B_PARTIES",
        "PHARMACY_VIEW_STOCK",
        "PHARMACY_VIEW_SALES",
      ],
    },
    {
      name: staffRole,
      organizationId,
      permissions: ["PHARMACY_SELL_WHOLESALE", "PHARMACY_VIEW_WHOLESALE", "PHARMACY_VIEW_STOCK", "PHARMACY_VIEW_SALES"],
    },
  ]);

  const owner = await User.create({ name: "Gateway Owner", email: `${uid()}@example.test`, role: ownerRole });
  const staff = await User.create({ name: "Wholesale Clerk", email: `${uid()}@example.test`, role: staffRole });
  await OrgMember.create([
    { organizationId, userId: owner.id, role: ownerRole, locationAccess: { mode: "all", locationIds: [] } },
    { organizationId, userId: staff.id, role: staffRole, locationAccess: { mode: "all", locationIds: [] } },
  ]);

  const ownerSession = await createAuthSession({ id: owner.id, role: ownerRole, email: owner.email!, organization_id: organizationId });
  const staffSession = await createAuthSession({ id: staff.id, role: staffRole, email: staff.email!, organization_id: organizationId });
  const headers = { authorization: `Bearer ${ownerSession.accessToken}` };
  const staffHeaders = { authorization: `Bearer ${staffSession.accessToken}` };

  const profile = await PharmacyTaxProfile.create({
    organizationId,
    locationId,
    revision: 1,
    registration: "regular",
    legalName: "Ekavyu Healthcare Distributors",
    address: "Plot 10, Sanand GIDC",
    city: "Ahmedabad",
    pincode: "380015",
    stateCode: "24",
    gstin: "24AAACE1234F1Z5",
    drugLicenceNumbers: ["GJ-20-500"],
    wholesaleDrugLicenceNumbers: ["GJ-20B-501"],
    drugLicences: [
      { formType: "20", number: "GJ-20-500", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      { formType: "21", number: "GJ-21-500", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      { formType: "20B", number: "GJ-20B-501", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      { formType: "21B", number: "GJ-21B-502", validUntil: "2099-12-31", stateCode: "24", status: "active" },
    ],
    authorisedSignatory: "Jay Admin",
    wholesaleAuthorisedSignatory: "Jay Admin",
    reviewReference: "REV-GW-1",
    pricesIncludeTax: true,
    electronicReportingRequired: opts.eInvoiceMode === "gsp_api",
    minimumHsnDigits: 4,
    complianceConfig: {
      eInvoiceMode: opts.eInvoiceMode ?? "gsp_api",
      turnoverTier: "10cr_and_above",
      enforceIrnBeforeDispatch: false,
      eWayBillEnabled: true,
      eWayBillMode: opts.eWayBillMode ?? "gsp_api",
      eWayInterstateThresholdPaise: 5_000_000,
      eWayIntrastateThresholdPaise: 5_000_000,
      enforceEwbBeforeDispatch: false,
    },
    confirmedBy: owner.id,
    confirmedAt: new Date(),
  });

  if (opts.withGateway) {
    await PharmacyComplianceGateway.create({
      organizationId,
      locationId,
      providerType: opts.providerType ?? "taxpro_gsp",
      environment: opts.environment ?? "sandbox",
      baseUrl: opts.baseUrl ?? "https://gstsandbox.charteredinfo.com",
      ...(opts.ewbBaseUrl ? { ewbBaseUrl: opts.ewbBaseUrl } : {}),
      irpPreference: "1",
      gstin: "24AAACE1234F1Z5",
      clientId: "ASP_QUAL_ID",
      username: "tp_taxpayer_user",
      clientSecretCiphertext: encryptField("ASP_SECRET_VAL_999"),
      passwordCiphertext: encryptField("TP_TAX_PASS_888"),
      enabled: opts.enabled ?? true,
      revision: 1,
      confirmedBy: owner.id,
    });
  }

  const med = await Medicine.create({
    locationId,
    name: "Piperacillin Tazobactam 4.5g",
    genericName: "Piperacillin + Tazobactam",
    manufacturer: "Cipla",
    category: "injection",
    price: 2500,
    costPrice: 1800,
    wholesalePricing: { defaultRatePaise: 200_000, ptrPaise: 200_000, ptsPaise: 190_000 },
    stockQuantity: 200,
    stockRevision: 0,
    hsnCode: "30049099",
    gstRate: 12,
    taxRevision: 1,
    taxClassification: {
      confirmedAt: new Date(),
      confirmedBy: owner.id,
      reviewReference: "TAX-GW-1",
      hsnCode: "30049099",
      unitCode: "VIA",
      gstRate: 12,
      treatment: "taxable",
    },
    scheduleType: "general",
    dispensingRevision: 1,
    dispensingReview: { confirmedAt: new Date(), confirmedBy: owner.id, reviewReference: "DISP-GW-1", scheduleType: "general" },
    unitDefinition: { version: 1, baseUnit: "piece", packUnit: "piece", unitsPerPack: 1 },
  });

  const exp = lotExpiry({ precision: "day", value: "2029-12-31" }, "Asia/Kolkata");
  await MedicineBatch.create({
    organizationId,
    locationId,
    medicineId: med._id,
    batchNumber: "PIP-GW-01",
    expiryDate: exp.cutoff,
    expirySnapshot: exp,
    lotVersion: 1,
    receiptLineId: `open_${uid()}`,
    receiptKind: "opening",
    openingSourceReference: "OPEN-GW-1",
    receivedAt: new Date(Date.now() - 86400_000),
    receivedQuantity: 200,
    quantity: 200,
    costBasis: { totalPaise: 36_000_000, receivedBaseUnits: 200, currency: "INR" },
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
    name: "Maharashtra Medico Agency",
    normalizedName: "maharashtra medico agency",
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
    createdBy: owner.id,
    updatedBy: owner.id,
  });

  return { organizationId, locationId, owner, headers, staffHeaders, profile, med, buyer };
}

async function issueB2BWholesaleInvoice(fx: Awaited<ReturnType<typeof setupGatewayFixture>>, qty = 30) {
  const quoteRes = await app.inject({
    method: "POST",
    url: "/api/pharmacy/wholesale/quote",
    headers: fx.headers,
    payload: {
      locationId: fx.locationId,
      customerId: fx.buyer.id,
      invoiceDiscountPaise: 0,
      roundOffPaise: 0,
      lines: [{ lineId: `l-${uid()}`, medicineId: fx.med.id, expectedUnitVersion: 1, quantity: qty, priceBasis: "ptr", tradeDiscountBps: 0, discountPaise: 0 }],
    },
  });
  expect(quoteRes.statusCode, quoteRes.body).toBe(200);
  const payable = quoteRes.json().data.calculation.totals.payablePaise;
  const invRes = await app.inject({
    method: "POST",
    url: "/api/pharmacy/wholesale/invoices",
    headers: { ...fx.headers, "idempotency-key": uid() },
    payload: {
      locationId: fx.locationId,
      customerId: fx.buyer.id,
      expectedCustomerRevision: fx.buyer.revision,
      expectedProfileRevision: fx.profile.revision,
      expectedTotalPaise: payable,
      invoiceDiscountPaise: 0,
      roundOffPaise: 0,
      lines: [{ lineId: `l-${uid()}`, medicineId: fx.med.id, expectedUnitVersion: 1, expectedStockRevision: 0, quantity: qty, priceBasis: "ptr", tradeDiscountBps: 0, discountPaise: 0 }],
    },
  });
  expect(invRes.statusCode, invRes.body).toBe(201);
  return invRes.json().data;
}

describe("Pharmacy Government Gateway Sandbox Qualification & Contract Suite", () => {
  it("exposes capability matrix and strictly enforces RBAC, matching GSTIN, and sandbox vs production host isolation", async () => {
    process.env.NIC_IRP_SANDBOX_PUBLIC_KEY_PEM = sandboxIrpKeys.publicKeyPem;
    const fx = await setupGatewayFixture({ withGateway: false });

    const forbidden = await app.inject({
      method: "GET",
      url: `/api/pharmacy/compliance-gateway/status?locationId=${fx.locationId}`,
      headers: fx.staffHeaders,
    });
    expect(forbidden.statusCode).toBe(403);

    const capsRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/compliance-gateway/capabilities?locationId=${fx.locationId}`,
      headers: fx.headers,
    });
    expect(capsRes.statusCode, capsRes.body).toBe(200);
    const caps = capsRes.json().data;
    expect(caps.nicKeyConfig.sandboxKeySource).toBe("env_sandbox");
    expect(caps.providers.map((p: any) => p.providerType)).toEqual(
      expect.arrayContaining(["taxpro_gsp", "sandbox_co_in", "cleartax_compatible", "nic_irp_v1", "generic_gsp_rest"]),
    );
    const taxproCap = caps.providers.find((p: any) => p.providerType === "taxpro_gsp");
    const nicCap = caps.providers.find((p: any) => p.providerType === "nic_irp_v1");
    expect(taxproCap.staticIpRequiredByTenant).toBe(false);
    expect(nicCap.staticIpRequiredByTenant).toBe(true);

    // Reject mismatched GSTIN
    const badGstin = await app.inject({
      method: "PUT",
      url: "/api/pharmacy/compliance-gateway",
      headers: fx.headers,
      payload: {
        locationId: fx.locationId,
        expectedRevision: 0,
        providerType: "taxpro_gsp",
        environment: "sandbox",
        baseUrl: "https://gstsandbox.charteredinfo.com",
        gstin: "27AAACD1111F1Z5",
        clientId: "ASP_ID",
        clientSecret: "ASP_SEC",
        username: "tpuser",
        password: "tppass",
        enabled: true,
        confirmed: true,
      },
    });
    expect(badGstin.statusCode).toBe(409);

    // Reject sandbox host inside production profile
    const crossEnv = await app.inject({
      method: "PUT",
      url: "/api/pharmacy/compliance-gateway",
      headers: fx.headers,
      payload: {
        locationId: fx.locationId,
        expectedRevision: 0,
        providerType: "taxpro_gsp",
        environment: "production",
        baseUrl: "https://gstsandbox.charteredinfo.com",
        gstin: "24AAACE1234F1Z5",
        clientId: "ASP_ID",
        clientSecret: "ASP_SEC",
        username: "tpuser",
        password: "tppass",
        enabled: true,
        confirmed: true,
      },
    });
    expect(crossEnv.statusCode).toBe(400);

    // Save valid sandbox configuration and verify secrets never return
    const saved = await app.inject({
      method: "PUT",
      url: "/api/pharmacy/compliance-gateway",
      headers: fx.headers,
      payload: {
        locationId: fx.locationId,
        expectedRevision: 0,
        providerType: "taxpro_gsp",
        environment: "sandbox",
        baseUrl: "https://gstsandbox.charteredinfo.com",
        irpPreference: "1",
        gstin: "24AAACE1234F1Z5",
        clientId: "ASP_ID_SAFE",
        clientSecret: "ULTRA_SECRET_VALUE",
        username: "tpuser",
        password: "ULTRA_PASSWORD_VALUE",
        enabled: true,
        confirmed: true,
      },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.body).not.toContain("ULTRA_SECRET_VALUE");
    expect(saved.body).not.toContain("ULTRA_PASSWORD_VALUE");
    expect(saved.json().data.irpPreference).toBe("1");
  });

  it("verifies wire contracts across all 5 provider adapters (NIC RSA Password+AppKey, TaxPro ASP, Sandbox.co.in 2-step JWT, ClearTax v2/v3, Generic)", async () => {
    process.env.NIC_IRP_SANDBOX_PUBLIC_KEY_PEM = sandboxIrpKeys.publicKeyPem;
    process.env.NIC_IRP_PRODUCTION_PUBLIC_KEY_PEM = prodIrpKeys.publicKeyPem;

    const sek = crypto.randomBytes(32);
    const signedEv = signTestNicIrnEvidence({
      privateKeyPem: sandboxIrpKeys.privateKeyPem,
      sellerGstin: "24AAACE1234F1Z5",
      buyerGstin: "27AAACD1111F1Z5",
      docType: "INV",
      docNo: "WS/QUAL/001",
      issuedAt: new Date("2026-06-15T10:00:00Z"),
      totalValuePaise: 6_720_000,
    });

    const recordedCalls: Array<{ url: string; method: string; headers: Record<string, string>; body: any }> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any, init?: RequestInit) => {
      const url = String(typeof input === "string" ? input : input.url);
      const method = (init?.method || "GET").toUpperCase();
      const hdrs: Record<string, string> = {};
      if (init?.headers) {
        const entries = init.headers instanceof Headers ? Array.from(init.headers.entries()) : Object.entries(init.headers as Record<string, string>);
        for (const [k, v] of entries) hdrs[k.toLowerCase()] = String(v);
      }
      const rawBody = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      recordedCalls.push({ url, method, headers: hdrs, body: rawBody });

      // 1. NIC Direct Sandbox / Prod + TaxPro ASP Auth
      if (url.endsWith("/eivital/v1.04/auth") || url.endsWith("/ewaybillapi/v1.03/auth")) {
        const isProdHost = url.includes("einvoice1.gst.gov.in");
        const privKey = isProdHost ? prodIrpKeys.privateKeyPem : sandboxIrpKeys.privateKeyPem;
        const encPwd = rawBody?.Data?.Password ?? rawBody?.password;
        const encAppKey = rawBody?.Data?.AppKey ?? rawBody?.app_key;
        const decPwd = rsaPrivateDecryptBase64(encPwd, privKey).toString("utf8");
        const decAppKey = rsaPrivateDecryptBase64(encAppKey, privKey);
        expect(decPwd).toBe("API_PASS_123");
        expect(decAppKey.length).toBe(32);
        return jsonResponse({
          Status: 1,
          Data: {
            AuthToken: `NIC_TOK_${isProdHost ? "PROD" : "SBX"}`,
            TokenExpiry: "2099-12-31 23:59:59",
            Sek: aesEcbEncryptBase64(sek, decAppKey),
          },
        });
      }

      if (url.includes("/eicore/v1.03/Invoice/irnbydocdetails") && url.includes("taxpayer")) {
        return jsonResponse({ Status: 0, ErrorDetails: [{ ErrorCode: "2283", ErrorMessage: "IRN details not found" }] });
      }
      if (url.includes("einv-apisandbox.nic.in/eicore/v1.03/Invoice/irnbydocdetails") || url.includes("einvoice1.gst.gov.in/eicore/v1.03/Invoice/irnbydocdetails")) {
        return jsonResponse({ Status: 0, ErrorDetails: [{ ErrorCode: "2283", ErrorMessage: "Not found" }] });
      }
      if (url.endsWith("/eicore/v1.03/Invoice") && url.includes("charteredinfo.com")) {
        const inner = aesEcbDecryptJson(rawBody.Data, sek);
        expect(inner.DocDtls?.No).toBe("WS/QUAL/001");
        expect(hdrs.aspid).toBe("CID_123");
        expect(hdrs.password).toBe("CSEC_123");
        expect(hdrs.irp).toBe("2");
        expect(hdrs.authtoken).toBe("NIC_TOK_SBX");
        return jsonResponse({
          Status: 1,
          Data: aesEcbEncryptBase64(
            JSON.stringify({
              Irn: signedEv.irn,
              AckNo: signedEv.ackNo,
              AckDt: signedEv.ackDt,
              SignedQRCode: signedEv.signedQrCode,
              SignedInvoice: "hdr.pay.sig",
            }),
            sek,
          ),
        });
      }
      if (url.endsWith("/ewaybillapi/v1.03/ewayapi/genewaybill") && url.includes("einv-apisandbox.nic.in")) {
        expect(hdrs["x-request-id"]).toBeTruthy();
        const inner = aesEcbDecryptJson(rawBody.Data, sek);
        expect(inner.docNo).toBe("WS/QUAL/001");
        return jsonResponse({
          Status: 1,
          Data: aesEcbEncryptBase64(
            JSON.stringify({ ewayBillNo: 141001234567, ewayBillDate: "15/06/2026 10:30:00", validUpto: "16/06/2026 23:59:00" }),
            sek,
          ),
        });
      }
      if (url.endsWith("/eiewb/v1.03/ewaybill/updatePartB") && url.includes("charteredinfo.com")) {
        return jsonResponse({
          Status: 1,
          Data: aesEcbEncryptBase64(JSON.stringify({ validUpto: "17/06/2026 23:59:00", vehUpdDate: "15/06/2026 11:00:00" }), sek),
        });
      }

      // 2. Sandbox.co.in 2-step JWT + Taxpayer endpoints
      if (url === "https://test-api.sandbox.co.in/authenticate") {
        expect(hdrs["x-api-key"]).toBe("SBX_KEY");
        expect(hdrs["x-api-secret"]).toBe("SBX_SEC");
        return jsonResponse({ access_token: "SBX_PLATFORM_JWT" });
      }
      if (url === "https://test-api.sandbox.co.in/gst/compliance/e-invoice/tax-payer/authenticate") {
        expect(hdrs.authorization).toBe("SBX_PLATFORM_JWT");
        expect(rawBody.username).toBe("sbxuser");
        return jsonResponse({ data: { auth_token: "SBX_TP_TOK" } });
      }
      if (url === "https://test-api.sandbox.co.in/gst/compliance/e-invoice/tax-payer/invoice") {
        expect(hdrs.authorization).toBe("SBX_PLATFORM_JWT");
        return jsonResponse({
          Status: 1,
          data: { Irn: signedEv.irn, AckNo: signedEv.ackNo, AckDt: signedEv.ackDt, SignedQRCode: signedEv.signedQrCode },
        });
      }

      // 3. ClearTax v2/v3/v1 endpoints
      if (url === "https://api-sandbox.clear.in/einv/v2/eInvoice/generate") {
        expect(method).toBe("PUT");
        expect(hdrs["x-cleartax-auth-token"]).toBe("CT_TOKEN");
        expect(Array.isArray(rawBody)).toBe(true);
        return jsonResponse([
          {
            govt_response: {
              Success: "Y",
              Irn: signedEv.irn,
              AckNo: signedEv.ackNo,
              AckDt: signedEv.ackDt,
              SignedQRCode: signedEv.signedQrCode,
            },
          },
        ]);
      }
      if (url === "https://api-sandbox.clear.in/einv/v3/ewaybill/generate") {
        expect(method).toBe("PUT");
        return jsonResponse({ govt_response: { Success: "Y", ewayBillNo: "151009998887", ewayBillDate: "15/06/2026 10:45:00" } });
      }
      if (url === "https://api-sandbox.clear.in/einv/v1/ewaybill/update?action=PARTB") {
        return jsonResponse({ govt_response: { Success: "Y", validUpto: "18/06/2026 23:59:00", vehUpdDate: "15/06/2026 11:30:00" } });
      }
      if (url === "https://api-sandbox.clear.in/einv/v1/ewaybill/update?action=EXTEND_VALIDITY") {
        return jsonResponse({ govt_response: { Success: "Y", validUpto: "20/06/2026 23:59:00", updatedDate: "16/06/2026 12:00:00" } });
      }
      if (url === "https://api-sandbox.clear.in/einv/v2/eInvoice/ewaybill/cancel") {
        return jsonResponse({ govt_response: { Success: "Y", cancelDate: "15/06/2026 13:00:00" } });
      }

      // 4. Generic REST bridge
      if (url === "https://einv-apisandbox.nic.in/eicore/v1.03/Invoice" && hdrs["x-client-id"] === "GEN_ID") {
        return jsonResponse({
          Status: 1,
          Data: { Irn: signedEv.irn, AckNo: signedEv.ackNo, AckDt: signedEv.ackDt, SignedQRCode: signedEv.signedQrCode },
        });
      }

      // 5. Fallback probe / lookup (TaxPro or ClearTax testConnection)
      if (url.includes("/eicore/v1.03/Invoice/irnbydocdetails")) {
        return jsonResponse({ Status: 0, ErrorDetails: [{ ErrorCode: "2283", ErrorMessage: "Not found" }] });
      }

      throw new Error(`Unexpected mocked fetch call: ${method} ${url}`);
    });

    // Test NIC Direct Sandbox & Production key isolation + standalone EWB
    const nicCredsSbx: IrpGatewayCredentials = {
      providerType: "nic_irp_v1",
      environment: "sandbox",
      baseUrl: "https://einv-apisandbox.nic.in",
      ewbBaseUrl: "https://einv-apisandbox.nic.in",
      gstin: "24AAACE1234F1Z5",
      clientId: "CID_123",
      clientSecret: "CSEC_123",
      username: "nicuser",
      password: "API_PASS_123",
    };
    const nicAdapter = getIrpGspAdapter("nic_irp_v1");
    const nicTest = await nicAdapter.testConnection!(nicCredsSbx);
    expect(nicTest.ok).toBe(true);
    expect(nicTest.publicKeySource).toBe("env_sandbox");
    const ewbOut = await nicAdapter.generateEwayBill(nicCredsSbx, { docNo: "WS/QUAL/001" }, "k-ewb-1");
    expect(ewbOut.ewbNo).toBe("141001234567");

    const nicProdLookup = await nicAdapter.getIrnByDoc(
      { ...nicCredsSbx, environment: "production", baseUrl: "https://einvoice1.gst.gov.in" },
      { docType: "INV", docNo: "CONNPROBE", docDateSlash: "01/01/2026" },
    );
    expect(nicProdLookup).toBeNull();

    // Test TaxPro GSP ASP headers + IRP preference + SEK encrypted IRN + Part B
    const tpCreds: IrpGatewayCredentials = {
      ...nicCredsSbx,
      providerType: "taxpro_gsp",
      baseUrl: "https://gstsandbox.charteredinfo.com",
      irpPreference: "2",
    };
    const tpAdapter = getIrpGspAdapter("taxpro_gsp");
    const tpIrn = await tpAdapter.generateIrn(tpCreds, { DocDtls: { No: "WS/QUAL/001" } }, "k-tp-1");
    expect(tpIrn.irn).toBe(signedEv.irn);
    const tpPartB = await tpAdapter.updateEwbPartB(tpCreds, {
      ewbNo: "141001234567",
      vehicleNo: "GJ01AB1234",
      fromPlace: "Sanand",
      fromState: 24,
      reasonCode: "4",
      reasonRem: "First trip",
      transMode: "road",
    });
    expect(tpPartB.validUntil).toBe("17/06/2026 23:59:00");

    // Test Sandbox.co.in 2-step JWT + taxpayer auth
    const sbxAdapter = getIrpGspAdapter("sandbox_co_in");
    const sbxCreds: IrpGatewayCredentials = {
      providerType: "sandbox_co_in",
      environment: "sandbox",
      baseUrl: "https://test-api.sandbox.co.in",
      gstin: "24AAACE1234F1Z5",
      clientId: "SBX_KEY",
      clientSecret: "SBX_SEC",
      username: "sbxuser",
      password: "API_PASS_123",
    };
    const sbxTest = await sbxAdapter.testConnection!(sbxCreds);
    expect(sbxTest.ok).toBe(true);
    const sbxIrn = await sbxAdapter.generateIrn(sbxCreds, { DocDtls: { No: "WS/QUAL/001" } }, "k-sbx-1");
    expect(sbxIrn.irn).toBe(signedEv.irn);

    // Test ClearTax v2/v3/v1 endpoints
    const ctAdapter = getIrpGspAdapter("cleartax_compatible");
    const ctCreds: IrpGatewayCredentials = {
      providerType: "cleartax_compatible",
      environment: "sandbox",
      baseUrl: "https://api-sandbox.clear.in",
      gstin: "24AAACE1234F1Z5",
      clientId: "CT_OWNER",
      clientSecret: "CT_TOKEN",
      username: "ctuser",
      password: "unused",
    };
    expect((await ctAdapter.generateIrn(ctCreds, { DocDtls: { No: "WS/QUAL/001" } }, "k-ct-1")).irn).toBe(signedEv.irn);
    expect((await ctAdapter.generateEwayBill(ctCreds, { docNo: "WS/QUAL/001" }, "k-ct-2")).ewbNo).toBe("151009998887");
    expect(
      (await ctAdapter.updateEwbPartB(ctCreds, {
        ewbNo: "151009998887",
        vehicleNo: "GJ01AB1234",
        fromPlace: "Sanand",
        fromState: 24,
        reasonCode: "4",
        reasonRem: "Dispatched",
        transMode: "road",
      })).validUntil,
    ).toBe("18/06/2026 23:59:00");
    expect(
      (await ctAdapter.extendEwbValidity!(ctCreds, {
        ewbNo: "151009998887",
        fromPlace: "Vapi",
        fromState: 24,
        remainingDistance: 120,
        transMode: "road",
        extnRsnCode: "3",
        extnRemarks: "Traffic delay",
      })).validUntil,
    ).toBe("20/06/2026 23:59:00");
    expect((await ctAdapter.cancelEwayBill(ctCreds, { ewbNo: "151009998887", cancelReasonCode: "2", cancelRemarks: "Order cancelled" })).cancelDate).toBe("15/06/2026 13:00:00");

    // Test Generic REST adapter
    const genIrn = await getIrpGspAdapter("generic_gsp_rest").generateIrn(
      { ...nicCredsSbx, providerType: "generic_gsp_rest", clientId: "GEN_ID", clientSecret: "GEN_SEC" },
      { DocDtls: { No: "WS/QUAL/001" } },
      "k-gen-1",
    );
    expect(genIrn.irn).toBe(signedEv.irn);
    expect(recordedCalls.length).toBeGreaterThanOrEqual(11);
  });

  it("tests connection handshake, session reset, status diagnostics with secret-scrubbed logs, and tags sandbox evidence on invoices", async () => {
    process.env.NIC_IRP_SANDBOX_PUBLIC_KEY_PEM = sandboxIrpKeys.publicKeyPem;
    setIrpQrVerificationPublicKeysForTesting([sandboxIrpKeys.publicKeyPem]);
    const fx = await setupGatewayFixture({ withGateway: true, providerType: "taxpro_gsp", environment: "sandbox" });
    const inv = await issueB2BWholesaleInvoice(fx, 30);

    const mockAdapter: IrpGspAdapter = {
      async testConnection() {
        return {
          ok: true,
          latencyMs: 42,
          endpointTested: "https://gstsandbox.charteredinfo.com/eivital/v1.04/auth",
          tokenExpiresAt: "2099-12-31T23:59:59.000Z",
          publicKeySource: "env_sandbox",
          message: "TaxPro GSP sandbox handshake passed.",
          operationsChecked: ["auth_handshake", "rsa_key_encrypt", "sek_decrypt"],
        };
      },
      async generateIrn() {
        return signTestNicIrnEvidence({
          privateKeyPem: sandboxIrpKeys.privateKeyPem,
          sellerGstin: "24AAACE1234F1Z5",
          buyerGstin: "27AAACD1111F1Z5",
          docType: "INV",
          docNo: inv.invoiceNumber,
          issuedAt: new Date(),
          totalValuePaise: inv.totalPaise,
        });
      },
      async getIrnByDoc() {
        return null;
      },
      async cancelIrn(_c, p) {
        return { irn: p.irn, cancelDate: "2026-12-06 11:00:00" };
      },
      async generateEwayBill() {
        return { ewbNo: "141001234567", ewbDate: formatEwbTimestampIst(Date.now()), validUntil: "2026-12-08 23:59:00" };
      },
      async generateEwayBillByIrn() {
        return { ewbNo: "141001234567", ewbDate: formatEwbTimestampIst(Date.now()), validUntil: "2026-12-08 23:59:00" };
      },
      async getEwbByDoc() {
        return null;
      },
      async getEwayBill() {
        return null;
      },
      async updateEwbPartB(_c, p) {
        return { ewbNo: p.ewbNo, updatedDate: formatEwbTimestampIst(Date.now()) };
      },
      async extendEwbValidity(_c, p) {
        return { ewbNo: p.ewbNo, validUntil: "2026-12-10 23:59:00", updatedDate: formatEwbTimestampIst(Date.now()) };
      },
      async cancelEwayBill(_c, p) {
        return { ewbNo: p.ewbNo, cancelDate: formatEwbTimestampIst(Date.now()) };
      },
    };
    setIrpGspAdapterForTesting(mockAdapter);

    // 1. Connection test updates health & logs correlationId
    const testRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/compliance-gateway/test",
      headers: fx.headers,
      payload: { locationId: fx.locationId },
    });
    expect(testRes.statusCode, testRes.body).toBe(200);
    expect(testRes.json().data.ok).toBe(true);
    expect(testRes.json().data.savedConfigUpdated).toBe(true);

    // 2. Generate sandbox IRN + save dispatch details + generate sandbox EWB and confirm gatewayEnvironment === "sandbox" is stamped on invoice
    const irnRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${inv.invoiceId}/e-invoice/generate`,
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: { locationId: fx.locationId },
    });
    expect(irnRes.statusCode, irnRes.body).toBe(200);
    expect(irnRes.json().data.eInvoice.gatewayEnvironment).toBe("sandbox");

    const dispRes = await app.inject({
      method: "PUT",
      url: `/api/pharmacy/wholesale/invoices/${inv.invoiceId}/dispatch`,
      headers: fx.headers,
      payload: {
        locationId: fx.locationId,
        expectedDispatchRevision: 0,
        mode: "delivery",
        status: "packed",
        transportMode: "road",
        vehicleNo: "GJ01AB1234",
        distanceKm: 520,
      },
    });
    expect(dispRes.statusCode, dispRes.body).toBe(200);

    const ewbRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${inv.invoiceId}/e-way-bill/generate`,
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: { locationId: fx.locationId },
    });
    expect(ewbRes.statusCode, ewbRes.body).toBe(200);
    expect(ewbRes.json().data.eWayBill.gatewayEnvironment).toBe("sandbox");

    // 3. Test failure logs scrubbed error & actionable remediation without leaking clientSecret or password
    setIrpGspAdapterForTesting({
      ...mockAdapter,
      async testConnection() {
        throw new IrpUpstreamError("Auth fail with ASP_SECRET_VAL_999 and TP_TAX_PASS_888", {
          retryable: false,
          authFailure: true,
          statusCode: 401,
          errorCode: "1005",
        });
      },
    });
    const failedTest = await app.inject({
      method: "POST",
      url: "/api/pharmacy/compliance-gateway/test",
      headers: fx.headers,
      payload: { locationId: fx.locationId },
    });
    expect(failedTest.statusCode).toBe(401);
    expect(failedTest.body).not.toContain("ASP_SECRET_VAL_999");
    expect(failedTest.body).not.toContain("TP_TAX_PASS_888");
    expect(failedTest.body).toContain("Session token expired");

    // 4. Inspect Status endpoint & call log audit trail
    const statusRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/compliance-gateway/status?locationId=${fx.locationId}`,
      headers: fx.headers,
    });
    expect(statusRes.statusCode, statusRes.body).toBe(200);
    const status = statusRes.json().data;
    expect(status.taxProfileSummary.manualFallbackAlwaysAvailable).toBe(true);
    expect(status.recentCallLogs.length).toBeGreaterThanOrEqual(4);
    expect(statusRes.body).not.toContain("ASP_SECRET_VAL_999");
    expect(statusRes.body).not.toContain("TP_TAX_PASS_888");
    const errLog = status.recentCallLogs.find((l: any) => l.outcome === "auth_failed" && l.errorCode === "1005");
    expect(errLog?.remediationHint).toContain("Session token expired");

    // 5. Session reset clears cooldown and writes audit entry
    const resetRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/compliance-gateway/reset-session",
      headers: fx.headers,
      payload: { locationId: fx.locationId },
    });
    expect(resetRes.statusCode).toBe(200);
    expect(resetRes.json().data.reset).toBe(true);
    const resetAudit = await AuditLog.findOne({ organizationId: fx.organizationId, action: "PHARMACY_COMPLIANCE_GATEWAY_SESSION_RESET" }).lean();
    expect(resetAudit).toBeTruthy();
  });

  it("enforces per-tenant rate limits, validation error cooldowns, and preserves manual fallback when API gateway is disabled", async () => {
    const fx = await setupGatewayFixture({ withGateway: true, enabled: true });
    configureGatewayThrottleForTesting({ maxPerMinute: 2, validationStreakLimit: 3 });

    let upstreamHits = 0;
    const baseAdapter: IrpGspAdapter = {
      async testConnection() {
        upstreamHits += 1;
        return { ok: true, latencyMs: 5, endpointTested: "https://gstsandbox.charteredinfo.com", message: "ok", operationsChecked: ["irn_lookup"] };
      },
      async generateIrn() { throw new Error("unused"); },
      async getIrnByDoc() { return null; },
      async cancelIrn() { throw new Error("unused"); },
      async generateEwayBill() { throw new Error("unused"); },
      async getEwbByDoc() { return null; },
      async getEwayBill() { return null; },
      async updateEwbPartB() { throw new Error("unused"); },
      async extendEwbValidity() { throw new Error("unused"); },
      async cancelEwayBill() { throw new Error("unused"); },
    };
    setIrpGspAdapterForTesting(baseAdapter);

    expect((await app.inject({ method: "POST", url: "/api/pharmacy/compliance-gateway/test", headers: fx.headers, payload: { locationId: fx.locationId } })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/api/pharmacy/compliance-gateway/test", headers: fx.headers, payload: { locationId: fx.locationId } })).statusCode).toBe(200);
    const rateLimited = await app.inject({ method: "POST", url: "/api/pharmacy/compliance-gateway/test", headers: fx.headers, payload: { locationId: fx.locationId } });
    expect(rateLimited.statusCode).toBe(429);
    expect(upstreamHits).toBe(2);

    // Clear throttle & verify consecutive validation error cooldown blocks repeated invalid calls
    await resetGatewayThrottleForTesting();
    configureGatewayThrottleForTesting({ maxPerMinute: 20, validationStreakLimit: 3 });
    setIrpGspAdapterForTesting({
      ...baseAdapter,
      async testConnection() {
        upstreamHits += 1;
        throw new IrpUpstreamError("Invalid payload HSN", { retryable: false, statusCode: 400, errorCode: "2150" });
      },
    });
    for (let i = 0; i < 3; i += 1) {
      await app.inject({ method: "POST", url: "/api/pharmacy/compliance-gateway/test", headers: fx.headers, payload: { locationId: fx.locationId } });
    }
    const cooldownBlocked = await app.inject({ method: "POST", url: "/api/pharmacy/compliance-gateway/test", headers: fx.headers, payload: { locationId: fx.locationId } });
    expect(cooldownBlocked.statusCode).toBe(429);
    expect(cooldownBlocked.body).toContain("cooldown");

    const blockedLog = await PharmacyComplianceCallLog.findOne({ organizationId: fx.organizationId, outcome: "rate_limited", sanitizedMessage: /cooldown/i }).lean();
    expect(blockedLog).toBeTruthy();

    // Disable gateway & switch branch mode to manual_portal -> manual NIC JSON + manual verified IRN remain operational at ₹0
    await PharmacyComplianceGateway.updateOne({ organizationId: fx.organizationId, locationId: fx.locationId }, { $set: { enabled: false } });
    await PharmacyTaxProfile.updateOne(
      { organizationId: fx.organizationId, locationId: fx.locationId },
      { $set: { "complianceConfig.eInvoiceMode": "manual_portal", "complianceConfig.eWayBillMode": "manual_portal" } },
    );
    const inv = await issueB2BWholesaleInvoice(fx, 30);
    const jsonRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/wholesale/invoices/${inv.invoiceId}/e-invoice/json?locationId=${fx.locationId}`,
      headers: fx.headers,
    });
    expect(jsonRes.statusCode).toBe(200);

    setIrpQrVerificationPublicKeysForTesting([sandboxIrpKeys.publicKeyPem]);
    const manualProof = signTestNicIrnEvidence({
      privateKeyPem: sandboxIrpKeys.privateKeyPem,
      sellerGstin: "24AAACE1234F1Z5",
      buyerGstin: "27AAACD1111F1Z5",
      docType: "INV",
      docNo: inv.invoiceNumber,
      issuedAt: new Date(),
      totalValuePaise: inv.totalPaise,
    });
    const manualIrn = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${inv.invoiceId}/e-invoice/manual`,
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        locationId: fx.locationId,
        irn: manualProof.irn,
        ackNo: manualProof.ackNo,
        ackDt: manualProof.ackDt,
        signedQrCode: manualProof.signedQrCode,
      },
    });
    expect(manualIrn.statusCode, manualIrn.body).toBe(200);
    expect(manualIrn.json().data.eInvoice.status).toBe("irn_generated");
  });

  it("reconciles uncertain reconciliation_required IRNs and EWBs automatically via background job pass", async () => {
    setIrpQrVerificationPublicKeysForTesting([sandboxIrpKeys.publicKeyPem]);
    const fx = await setupGatewayFixture({ withGateway: true, providerType: "taxpro_gsp", environment: "sandbox" });
    const inv = await issueB2BWholesaleInvoice(fx, 30);

    const irnEv = signTestNicIrnEvidence({
      privateKeyPem: sandboxIrpKeys.privateKeyPem,
      sellerGstin: "24AAACE1234F1Z5",
      buyerGstin: "27AAACD1111F1Z5",
      docType: "INV",
      docNo: inv.invoiceNumber,
      issuedAt: new Date(),
      totalValuePaise: inv.totalPaise,
    });

    // Step 1: simulate ambiguous IRP timeout during IRN submission
    setIrpGspAdapterForTesting({
      async generateIrn() {
        throw new IrpUpstreamError("Timeout", { retryable: true, ambiguityDetected: true, statusCode: 504 });
      },
      async getIrnByDoc() {
        return null;
      },
      async cancelIrn() { throw new Error("unused"); },
      async generateEwayBill() {
        throw new IrpUpstreamError("Timeout", { retryable: true, ambiguityDetected: true, statusCode: 504 });
      },
      async getEwbByDoc() {
        return null;
      },
      async getEwayBill() { return null; },
      async updateEwbPartB() { throw new Error("unused"); },
      async extendEwbValidity() { throw new Error("unused"); },
      async cancelEwayBill() { throw new Error("unused"); },
    });

    await app.inject({
      method: "PUT",
      url: `/api/pharmacy/wholesale/invoices/${inv.invoiceId}/dispatch`,
      headers: fx.headers,
      payload: {
        locationId: fx.locationId,
        expectedDispatchRevision: 0,
        mode: "delivery",
        status: "packed",
        transportMode: "road",
        vehicleNo: "GJ01AB1234",
        distanceKm: 520,
      },
    });

    await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${inv.invoiceId}/e-invoice/generate`,
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: { locationId: fx.locationId },
    });

    await Invoice.updateOne(
      { _id: inv.invoiceId },
      {
        $set: {
          "eInvoice.status": "reconciliation_required",
          "eWayBill.applicable": true,
          "eWayBill.status": "reconciliation_required",
          "eWayBill.providerMode": "gsp_api",
        },
        $unset: { "eInvoice.nextRetryAt": 1 },
      },
    );

    // Step 2: IRP now returns the generated IRN & EWB on read lookup -> background reconciler heals both
    setIrpGspAdapterForTesting({
      async generateIrn() { throw new Error("Should reconcile without calling generateIrn again"); },
      async getIrnByDoc() { return irnEv; },
      async cancelIrn() { throw new Error("unused"); },
      async generateEwayBill() { throw new Error("Should reconcile without calling generateEwayBill again"); },
      async getEwbByDoc() {
        return { ewbNo: "141009998887", ewbDate: formatEwbTimestampIst(Date.now()), validUntil: "2026-12-10 23:59:00" };
      },
      async getEwayBill() { return null; },
      async updateEwbPartB() { throw new Error("unused"); },
      async extendEwbValidity() { throw new Error("unused"); },
      async cancelEwayBill() { throw new Error("unused"); },
    });

    const summary = await reconcilePendingComplianceDocuments(20);
    expect(summary.reconciled, JSON.stringify(summary)).toBeGreaterThanOrEqual(2);

    const healed = await Invoice.findById(inv.invoiceId).lean();
    expect(healed?.eInvoice?.status).toBe("irn_generated");
    expect(healed?.eInvoice?.irn).toBe(irnEv.irn);
    expect(healed?.eInvoice?.gatewayEnvironment).toBe("sandbox");
    expect(healed?.eWayBill?.status).toBe("generated");
    expect(healed?.eWayBill?.ewbNo).toBe("141009998887");
    expect(healed?.eWayBill?.gatewayEnvironment).toBe("sandbox");
  });
});
