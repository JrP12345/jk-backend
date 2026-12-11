import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import speakeasy from "speakeasy";
import mongoose from "mongoose";
import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { app } from "../index.ts";
import { User } from "../models/User.ts";
import { Patient } from "../models/Patient.ts";
import { Doctor } from "../models/Doctor.ts";
import { Organization } from "../models/Organization.ts";
import { Location } from "../models/Location.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { ModuleRegistry } from "../models/ModuleRegistry.ts";
import { SaaSPlan } from "../models/SaaSPlan.ts";
import { Subscription } from "../models/Subscription.ts";
import { SubscriptionPayment } from "../models/SubscriptionPayment.ts";
import { PharmacyOnboardingRequest } from "../models/PharmacyOnboardingRequest.ts";
import { OtpVerification } from "../models/OtpVerification.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { Medicine } from "../models/Medicine.ts";
import { Invoice } from "../models/Invoice.ts";
import { Encounter } from "../models/Encounter.ts";
import { otpService } from "../services/OtpService.ts";
import { emailProvider } from "../notifications/providers/emailProvider.ts";
import { encryptField, decryptField } from "../utilities/cryptoEnvelope.ts";
import { verifyTwoFactorChallenge } from "../utilities/helpers.ts";
import { provisioningFixtureHeaders } from "./helpers/provisioningFixture.ts";
import { fixtureAccessToken } from "./helpers/sessionFixture.ts";

const password = "PharmacyOwner123!", codeByEmail = new Map<string, string>(); let ipSequence = 0;

describe("Root-assisted pharmacy setup", () => {
  async function assistedInput() {
    const f = await fixture();
    const payload = { org_name: f.input.businessName, city: f.input.city, address: f.input.address, org_phone: "9876543210", countryCode: "IN", currency: "INR", timezone: "Asia/Kolkata",
      facilityType: "pharmacy", admin_name: f.input.ownerName, admin_email: f.input.email, admin_password: password, pharmacyPlanId: f.plan.id, pharmacyPlanFingerprint: f.option.fingerprint, sendWelcomeEmail: false };
    return { f, payload, headers: await provisioningFixtureHeaders() };
  }
  it("creates the canonical one-branch trial with zero doctor seats and optional authenticator enrollment", async () => {
    const { f, payload, headers } = await assistedInput();
    const response = await app.inject({ method: "POST", url: "/api/onboarding/organization", headers, payload });
    expect(response.statusCode, response.body).toBe(201);
    const organizationId = response.json().data.organization.id;
    const organization = await Organization.findById(organizationId).lean();
    const branch = await Location.findOne({ organizationId }).lean();
    const subscription = await Subscription.findOne({ organizationId }).lean();
    expect(organization).toMatchObject({ workspaceProfile: "pharmacy", maxLocations: 1, maxDoctors: 0, maxStaff: f.option.maxStaff });
    expect(branch).toMatchObject({ facilityType: "pharmacy", address: payload.address, phone: payload.org_phone, pharmacyCapability: { enabled: false, revision: 0 } });
    expect(subscription).toMatchObject({ status: "trialing", entitlementSource: "trial", commercialQuote: { commercialFamily: "pharmacy", entitlements: { maxLocations: 1, maxDoctors: 0 } } });
    expect(String(subscription!.planId)).toBe(f.plan.id);
    expect(subscription!.trialEndsAt!.getTime() - subscription!.trialStartedAt!.getTime()).toBe(f.plan.trialDays * 86400000);
    expect(await Doctor.countDocuments({ organizationId })).toBe(0);
    expect(await SubscriptionPayment.countDocuments({ organizationId })).toBe(0);
    const catalogue = await app.inject({ method: "GET", url: "/api/organizations", headers });
    const record = catalogue.json().data.find((row: any) => row.id === organizationId);
    expect(record).toMatchObject({ workspaceProfile: "pharmacy", primaryAdmin: { twoFactorEnabled: false, isActive: true } });
    await OrgMember.updateOne({ organizationId, role: "admin" }, { $set: { userId: new mongoose.Types.ObjectId() } });
    const missingOwner = await app.inject({ method: "GET", url: "/api/organizations", headers });
    expect(missingOwner.json().data.find((row: any) => row.id === organizationId).primaryAdmin).toBeNull();
  });
  it("rejects stale published terms without creating an owner, organization or subscription", async () => {
    const { f, payload, headers } = await assistedInput();
    await SaaSPlan.updateOne({ _id: f.plan.id }, { $set: { trialDays: f.plan.trialDays + 1 } });
    const response = await app.inject({ method: "POST", url: "/api/onboarding/organization", headers, payload });
    expect(response.statusCode, response.body).toBe(409);
    expect(await Organization.exists({ name: payload.org_name })).toBeNull();
    expect(await User.exists({ email: payload.admin_email })).toBeNull();
  });
  it("shows a Root-only trial to platform Root and refuses public signup with the same terms", async () => {
    const { f, payload, headers } = await assistedInput();
    const saved = await app.inject({ method: "POST", url: "/api/admin/billing/plans", headers, payload: {
      name: "Valsad pharmacy", slug: `valsad-pharmacy-${crypto.randomUUID()}`, description: "Single branch pharmacy trial",
      currency: "INR", commercialFamily: "location_products", legacyTier: "starter", status: "active",
      selfServicePharmacy: false, rootOnlyPharmacy: true, trialDays: 15,
      limits: { maxLocations: 1, maxStaff: 5, maxDoctors: 0 }, commercialPricing: { revision: 1, monthly: {
        clinicPaise: 0, pharmacyPaise: 99900, pharmacyAddonPaise: 0, extraDoctorPaise: 0, additionalPharmacyPaise: null,
      }, taxMode: "inclusive", taxRateBps: 0, includedDoctors: 0, doctorsPerAdditionalClinic: 0 },
    } });
    expect(saved.statusCode, saved.body).toBe(200);
    const planId = saved.json().data.id;
    const restrictedUrl = `/api/admin/pharmacy/onboarding/options?planId=${planId}`;
    expect((await app.inject({ method: "GET", url: restrictedUrl, remoteAddress: f.ip })).statusCode).toBe(401);
    const publicOptions = await app.inject({ method: "GET", url: "/api/pharmacy/onboarding/options", remoteAddress: f.ip });
    expect(publicOptions.json().data.items).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: planId })]));
    const publicCatalogue = await app.inject({ method: "GET", url: "/api/billing/plans?kind=location_products", remoteAddress: f.ip });
    expect(publicCatalogue.statusCode, publicCatalogue.body).toBe(200);
    expect(publicCatalogue.json().data).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: planId })]));
    const options = await app.inject({ method: "GET", url: restrictedUrl, headers, remoteAddress: f.ip });
    expect(options.statusCode, options.body).toBe(200);
    const option = options.json().data.items[0];
    expect(option).toMatchObject({ id: planId, trialDays: 15, maxStaff: 5, monthlyTotalPaise: 99900 });
    expect((await post(f, "start", { ...f.input, planId, planFingerprint: option.fingerprint })).statusCode).toBe(409);
    const created = await app.inject({ method: "POST", url: "/api/onboarding/organization", headers,
      payload: { ...payload, pharmacyPlanId: planId, pharmacyPlanFingerprint: option.fingerprint } });
    expect(created.statusCode, created.body).toBe(201);
    const organizationId = created.json().data.organization.id;
    expect(await Subscription.findOne({ organizationId })).toMatchObject({ status: "trialing", entitlementSource: "trial",
      commercialQuote: { totalPaise: 99900, entitlements: { maxLocations: 1, maxStaff: 5, maxDoctors: 0 } } });
    expect(await SubscriptionPayment.countDocuments({ organizationId })).toBe(0);
    const owner = await User.findOne({ email: payload.admin_email });
    const ownerHeaders = { authorization: `Bearer ${await fixtureAccessToken({ id: owner!.id, email: payload.admin_email, role: "admin", organization_id: organizationId })}` };
    expect((await app.inject({ method: "GET", url: restrictedUrl, headers: ownerHeaders })).statusCode).toBe(403);
    const current = await app.inject({ method: "GET", url: "/api/billing/subscription", headers: ownerHeaders });
    expect(current.statusCode, current.body).toBe(200);
    expect(current.json().data.planId).toMatchObject({ id: planId, name: "Valsad pharmacy" });
    const tenantCatalogue = "/api/billing/plans/for-organization";
    expect((await app.inject({ method: "GET", url: tenantCatalogue, remoteAddress: f.ip })).statusCode).toBe(401);
    for (const actorHeaders of [headers, ownerHeaders]) {
      const list = await app.inject({ method: "GET", url: `${tenantCatalogue}?organizationId=${organizationId}`, headers: actorHeaders });
      expect(list.statusCode, list.body).toBe(200);
      expect(list.headers["cache-control"]).toBe("no-store");
      expect(list.json().data).toEqual(expect.arrayContaining([expect.objectContaining({ id: planId }), expect.objectContaining({ id: f.plan.id })]));
    }
    const otherEmail = `${crypto.randomUUID()}@example.test`;
    const foreign = await app.inject({ method: "POST", url: "/api/onboarding/organization", headers,
      payload: { ...payload, org_name: `Other pharmacy ${crypto.randomUUID()}`, admin_email: otherEmail } });
    expect(foreign.statusCode, foreign.body).toBe(201);
    const foreignId = foreign.json().data.organization.id;
    const foreignList = await app.inject({ method: "GET", url: `${tenantCatalogue}?organizationId=${foreignId}`, headers });
    expect(foreignList.statusCode, foreignList.body).toBe(200);
    expect(foreignList.json().data).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: planId })]));
    const crossTenant = await app.inject({ method: "GET", url: `${tenantCatalogue}?organizationId=${foreignId}`, headers: ownerHeaders });
    expect(crossTenant.statusCode).toBe(403);
  });
  it("rejects missing product review, custom trial overrides, and incomplete branch details", async () => {
    const { payload, headers } = await assistedInput();
    for (const changes of [{ pharmacyPlanFingerprint: undefined }, { trialDays: 100 }, { address: "" }, { org_phone: "" }, { countryCode: "US", currency: "USD", timezone: "America/New_York" }]) {
      const response = await app.inject({ method: "POST", url: "/api/onboarding/organization", headers, payload: { ...payload, ...changes } });
      expect(response.statusCode, response.body).toBe(400);
      expect(await Organization.exists({ name: payload.org_name })).toBeNull();
    }
  });
  it("does not let organization updates impose mandatory authenticator enrollment", async () => {
    const { payload, headers } = await assistedInput();
    const created = await app.inject({ method: "POST", url: "/api/onboarding/organization", headers, payload });
    expect(created.statusCode, created.body).toBe(201);
    const organizationId = created.json().data.organization.id;
    const owner = await User.findOne({ email: payload.admin_email });
    const ownerHeaders = { authorization: `Bearer ${await fixtureAccessToken({ id: owner!.id, email: payload.admin_email, role: "admin", organization_id: organizationId })}` };
    for (const actorHeaders of [headers, ownerHeaders]) {
      const update = await app.inject({ method: "PUT", url: `/api/organizations/${organizationId}`, headers: actorHeaders, payload: { staffMfaRequired: true } });
      expect(update.statusCode, update.body).toBe(200);
      expect(update.json().data).not.toHaveProperty("staffMfaRequired");
      expect(await Organization.collection.findOne({ _id: new mongoose.Types.ObjectId(organizationId) })).not.toHaveProperty("staffMfaRequired");
    }
    // Previously generated development flags must not lock existing users out.
    await Organization.collection.updateOne({ _id: new mongoose.Types.ObjectId(organizationId) }, { $set: { staffMfaRequired: true } });
    const me = await app.inject({ method: "GET", url: "/api/auth/me", headers: ownerHeaders });
    expect(me.statusCode, me.body).toBe(200);
    expect(me.json().data.user.mfaEnrollmentRequired).toBe(false);
    const operational = await app.inject({ method: "GET", url: "/api/onboarding/locations", headers: ownerHeaders });
    expect(operational.statusCode, operational.body).toBe(200);
  });
});
beforeAll(async () => {
  await app.ready(); await Promise.all(Object.values(mongoose.models).map(model => model.init()));
  vi.spyOn(emailProvider, "sendEmail").mockResolvedValue(true);
  const request = otpService.requestOtp.bind(otpService);
  vi.spyOn(otpService, "requestOtp").mockImplementation(async (target, purpose, context) => {
    const result = await request(target, purpose, context); const email = typeof target === "string" ? target : target.email;
    if (email && purpose === "business_onboarding" && result.devOtp) codeByEmail.set(email, result.devOtp); return result;
  });
});
afterAll(() => vi.restoreAllMocks());
async function fixture(email = `${crypto.randomUUID()}@example.test`) {
  const plan = await SaaSPlan.create({ name: "Synthetic pharmacy trial", slug: `pharmacy-${crypto.randomUUID()}`, description: "Synthetic public catalogue", commercialFamily: "location_products", legacyTier: "starter", selfServicePharmacy: true, currency: "INR", trialDays: 7,
    limits: { maxLocations: 2, maxDoctors: 2, maxStaff: 5 }, commercialPricing: { revision: 1, monthly: { clinicPaise: 79900, pharmacyPaise: 49900, pharmacyAddonPaise: 29900, extraDoctorPaise: 29900, additionalPharmacyPaise: 49900 }, taxMode: "inclusive", taxRateBps: 1800, includedDoctors: 1, doctorsPerAdditionalClinic: 1 } });
  const ip = `10.72.0.${++ipSequence}`;
  const options = await app.inject({ method: "GET", url: "/api/pharmacy/onboarding/options", remoteAddress: ip });
  const option = options.json().data.items.find((row: any) => row.id === plan.id); expect(option, options.body).toBeDefined();
  const input = { email, ownerName: "Synthetic business owner", password, businessName: `Synthetic pharmacy ${crypto.randomUUID()}`, city: "Pune", address: "Actual synthetic branch address, Pune", planId: plan.id, planFingerprint: option.fingerprint };
  return { plan, option, ip, input };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const post = (f: Fixture, stage: string, payload: object, key: string = crypto.randomUUID()) => app.inject({ method: "POST", url: `/api/pharmacy/onboarding/${stage}`, remoteAddress: f.ip, headers: { "idempotency-key": key }, payload });
async function started(f: Fixture) {
  const response = await post(f, "start", f.input); expect(response.statusCode, response.body).toBe(201);
  const { requestId, setupToken } = response.json().data; return { requestId, setupToken };
}
async function verified(f: Fixture) {
  const proof = await started(f); const response = await post(f, "verify", { ...proof, otp: codeByEmail.get(f.input.email) }); expect(response.statusCode, response.body).toBe(200); return proof;
}
const cookies = (response: { cookies: Array<{ name: string; value: string }> }) => response.cookies.filter(row => row.value && ["access_token", "refresh_token"].includes(row.name)).map(row => `${row.name}=${row.value}`).join("; ");
async function enroll(cookie: string) {
  const setup = await app.inject({ method: "POST", url: "/api/onboarding/totp/setup", headers: { cookie } }); expect(setup.statusCode, setup.body).toBe(200);
  const secret = setup.json().data.secret;
  const response = await app.inject({ method: "POST", url: "/api/onboarding/totp/verify", headers: { cookie }, payload: { token: speakeasy.totp({ secret, encoding: "base32" }) } });
  expect(response.statusCode, response.body).toBe(200); return { cookie: cookies(response), secret };
}
describe("Independent verified pharmacy business setup", () => {
  it.each(["tracked", "billing_only"] as const)("reaches a first ordinary sale in %s through owner routes without a clinical profile", async inventoryMode => {
    const billingOnly = inventoryMode === "billing_only";
    const f = await fixture(), proof = await verified(f), completed = await post(f, "complete", proof);
    expect(completed.statusCode, completed.body).toBe(200);
    const { organization, locationId } = completed.json().data.onboarding, active = await enroll(cookies(completed));
    const request = (method: "GET" | "POST" | "PUT" | "PATCH", url: string, payload?: object) => app.inject({ method, url: `/api${url}`, headers: { cookie: active.cookie, "idempotency-key": crypto.randomUUID() }, ...(payload ? { payload } : {}) });
    const readiness = async (step: string) => {
      const result = await request("GET", `/onboarding/locations/${locationId}/readiness`);
      expect(result.statusCode, result.body).toBe(200);
      expect(result.headers["cache-control"]).toBe("no-store");
      expect(result.json().data).toMatchObject({ organizationId: organization.id, locationId, profile: "pharmacy", step });
    };
    await readiness("issuer");
    const issuer = await request("PUT", `/pharmacy/locations/${locationId}/tax-profile`, { expectedRevision: 0, registration: "unregistered", legalName: f.input.businessName,
      address: f.input.address, stateCode: "27", drugLicenceNumbers: ["SYNTHETIC-TEST-LICENCE"],
      drugLicences: [
        { formType: "20", number: "SYNTHETIC-20", validUntil: "2099-12-31", stateCode: "27", status: "active" },
        { formType: "21", number: "SYNTHETIC-21", validUntil: "2099-12-31", stateCode: "27", status: "active" },
      ],
      authorisedSignatory: f.input.ownerName,
      reviewReference: "Synthetic first-sale review, no professional approval", pricesIncludeTax: true, minimumHsnDigits: 4, electronicReportingRequired: false });
    expect(issuer.statusCode, issuer.body).toBe(200);
    await readiness("enable_retail");
    const enabled = await request("PATCH", `/pharmacy/locations/${locationId}/settings`, { enabled: true, inventoryMode, expectedRevision: 0, reviewReference: "Synthetic activation review" }); expect(enabled.statusCode, enabled.body).toBe(200);
    const capabilities = await request("GET", `/pharmacy/locations/${locationId}/capabilities`); expect(capabilities.statusCode, capabilities.body).toBe(200);
    await readiness("product");
    expect(capabilities.json().data.actions).toMatchObject({ viewRxQueue: false, dispense: false, recoverDispense: false });
    const product = await request("POST", "/medicines", { locationId, name: "Synthetic ordinary product", genericName: "Synthetic generic", price: 10, stockQuantity: 0, scheduleType: "general", hsnCode: "300490", gstRate: 0,
      ...(billingOnly
        ? { category: "other", retailNonLot: true, unitDefinition: { baseUnit: "piece", packUnit: "piece", unitsPerPack: 1 } }
        : { category: "tablet", unitDefinition: { baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 } }),
    }); expect(product.statusCode, product.body).toBe(201);
    const medicineId = product.json().data.id || product.json().data._id;
    if (billingOnly) expect(await Medicine.findById(medicineId).lean()).toMatchObject({ retailNonLot: true, stockQuantity: 0 });
    const tax = await request("PUT", `/pharmacy/medicines/${medicineId}/tax-classification`, { expectedRevision: 0, hsnCode: "300490", unitCode: "NOS", gstRate: 0, treatment: "nil_rated", reviewReference: "Synthetic product tax review" }); expect(tax.statusCode, tax.body).toBe(200);
    const classification = await request("PUT", `/pharmacy/medicines/${medicineId}/dispensing-classification`, { expectedRevision: 0, scheduleType: "general", reviewReference: "Synthetic ordinary classification review" }); expect(classification.statusCode, classification.body).toBe(200);
    if (!billingOnly) {
      const receipt = await request("POST", "/pharmacy/stock-receipts", { locationId, medicineId, kind: "opening", receiptLineId: crypto.randomUUID(), expectedUnitVersion: 1, packs: 1, looseUnits: 0,
        batchNumber: "SYNTHETIC-INITIAL-LOT", expiry: { precision: "month", value: "2099-12" }, purchaseTotalPaise: 101, sellingPricePaise: 1000, mrpPaise: 1200, openingSourceReference: "Synthetic actual opening count" });
      expect(receipt.statusCode, receipt.body).toBe(201);
    }
    const input = { locationId, expectedProfileRevision: 1, expectedTotalPaise: 2000, lines: [{ lineId: crypto.randomUUID(), medicineId, quantity: 2, expectedUnitVersion: 1, expectedStockRevision: 1, discountPaise: 0 }] };
    const quote = await request("POST", "/pharmacy/sales/quote", { locationId, expectedInventoryMode: inventoryMode, lines: input.lines.map(({ expectedStockRevision: _revision, ...line }) => { void _revision; return line; }) }); expect(quote.statusCode, quote.body).toBe(200);
    await readiness("first_bill");
    const sale = await request("POST", "/pharmacy/sales", quote.json().data.issueInput); expect(sale.statusCode, sale.body).toBe(201);
    await readiness("complete");
    expect(await Invoice.findById(sale.json().data.invoiceId)).toMatchObject({ kind: "pharmacy", status: "unpaid", totalAmount: 20 });
    expect((await Medicine.findById(medicineId))!.stockQuantity).toBe(billingOnly ? 0 : 8);
    expect(await Patient.countDocuments({ organizationId: organization.id })).toBe(0); expect(await Doctor.countDocuments({ organizationId: organization.id })).toBe(0); expect(await Encounter.countDocuments({ organizationId: organization.id })).toBe(0);
    expect(await SubscriptionPayment.countDocuments({ organizationId: organization.id })).toBe(0);
  });
  it("expires setup proofs and rotates the OTP context without granting a new trial", async () => {
    const f = await fixture(), old = await started(f), oldCode = codeByEmail.get(f.input.email);
    expect((await post(f, "resend", old)).statusCode).toBe(429);
    await PharmacyOnboardingRequest.updateOne({ _id: old.requestId }, { $set: { lastSentAt: new Date(Date.now() - 120000) } });
    const next = await started(f); expect(next.requestId).toBe(old.requestId); expect(next.setupToken).not.toBe(old.setupToken);
    expect((await post(f, "verify", { ...old, otp: oldCode })).statusCode).toBe(401);
    await PharmacyOnboardingRequest.updateOne({ _id: next.requestId }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await post(f, "verify", { ...next, otp: codeByEmail.get(f.input.email) })).statusCode).toBe(401);
    expect((await post(f, "complete", next)).statusCode).toBe(401); expect(await User.exists({ email: f.input.email })).toBeNull();
  });
  it("rolls back all provisioning when the required audit cannot be written, then resumes the same reference", async () => {
    const f = await fixture(), proof = await verified(f), key = crypto.randomUUID();
    const create = AuditLog.create.bind(AuditLog);
    const fail = vi.spyOn(AuditLog, "create").mockImplementationOnce((...args: any[]) => {
      if (Array.isArray(args[0]) && args[0][0]?.action === "PHARMACY_SELF_SERVICE_PROVISIONED") throw Error("Synthetic audit failure");
      return (create as any)(...args);
    });
    const rejected = await post(f, "complete", proof, key); fail.mockRestore(); expect(rejected.statusCode, rejected.body).toBe(500);
    expect(await Organization.exists({ email: f.input.email })).toBeNull(); expect((await PharmacyOnboardingRequest.findById(proof.requestId))!.state).toBe("verified");
    const retry = await post(f, "complete", proof, key); expect(retry.statusCode, retry.body).toBe(200); expect(await Organization.countDocuments({ email: f.input.email })).toBe(1);
  });
  it("publishes configured trial prices without a purchase token, account or clinical enrollment", async () => {
    const f = await fixture(); expect(f.option).toMatchObject({ monthlyTotalPaise: 49900, currency: "INR", trialDays: 7, maxStaff: 5 }); expect(f.option).not.toHaveProperty("quoteToken");
    expect(await User.exists({ email: f.input.email })).toBeNull(); expect(await Organization.exists({ email: f.input.email })).toBeNull();
    await SaaSPlan.updateOne({ _id: f.plan._id }, { $set: { selfServicePharmacy: false } });
    expect((await post(f, "start", f.input)).statusCode).toBe(409);
  });
  it("keeps the verified provisional identity unprivileged, provisions one pharmacy trial and permits operations before optional MFA enrollment", async () => {
    const f = await fixture(), proof = await started(f);
    expect(await User.exists({ email: f.input.email })).toBeNull(); expect(await Organization.exists({ email: f.input.email })).toBeNull();
    const response = await post(f, "verify", { ...proof, otp: codeByEmail.get(f.input.email) }); expect(response.statusCode, response.body).toBe(200);
    const applicant = await User.findOne({ email: f.input.email }); expect(applicant).toMatchObject({ role: "pharmacy_applicant", isEmailVerified: true });
    const verifiedClaim = await PharmacyOnboardingRequest.findById(proof.requestId).select("+intentCiphertext");
    expect(JSON.parse(decryptField(verifiedClaim!.intentCiphertext))).not.toHaveProperty("passwordHash");
    expect(await OrgMember.countDocuments({ userId: applicant!._id })).toBe(0); expect(await Patient.countDocuments({ userId: applicant!._id })).toBe(0);
    expect((await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: f.input.email, password } })).statusCode).toBe(403);
    const key = crypto.randomUUID(), completed = await post(f, "complete", proof, key); expect(completed.statusCode, completed.body).toBe(200);
    const data = completed.json().data, organizationId = data.onboarding.organization.id, locationId = data.onboarding.locationId;
    expect(data.user).toMatchObject({ role: "admin", workspaceProfile: "pharmacy", mfaEnrollmentRequired: false, organization_id: organizationId });
    expect(await Organization.findById(organizationId)).toMatchObject({ workspaceProfile: "pharmacy", isOnboarded: true, maxDoctors: 0, maxLocations: 1 });
    expect(await Subscription.findOne({ organizationId })).toMatchObject({ status: "trialing", entitlementSource: "trial", commercialQuote: { commercialFamily: "pharmacy", totalPaise: 49900 } });
    const enabled = (await ModuleRegistry.find({ organizationId, enabled: true })).map(row => row.moduleKey);
    expect(enabled).toContain("pharmacy"); expect(enabled).not.toContain("patients"); expect(enabled).not.toContain("consultations"); expect(enabled).not.toContain("appointments");
    expect(await Patient.countDocuments({ organizationId })).toBe(0); expect(await Doctor.countDocuments({ organizationId })).toBe(0); expect(await SubscriptionPayment.countDocuments({ organizationId })).toBe(0);
    const pending = cookies(completed), accessible = await app.inject({ method: "GET", url: `/api/pharmacy/locations/${locationId}/capabilities`, headers: { cookie: pending } }); expect(accessible.statusCode, accessible.body).toBe(200);
    const active = await enroll(pending), me = await app.inject({ method: "GET", url: "/api/auth/me", headers: { cookie: active.cookie } }); expect(me.json().data.user).toMatchObject({ role: "admin", mfaEnrollmentRequired: false, workspaceProfile: "pharmacy" });
    const replay = await post(f, "complete", proof, key); expect(replay.statusCode).toBe(200); expect(replay.json().data.twoFactorRequired).toBe(true);
    expect(await Organization.countDocuments({ email: f.input.email })).toBe(1); expect(await Location.countDocuments({ organizationId })).toBe(1); expect(await Subscription.countDocuments({ organizationId })).toBe(1);
    expect(await AuditLog.countDocuments({ organizationId, action: "PHARMACY_SELF_SERVICE_PROVISIONED" })).toBe(1);
  });
  it("commits failed OTP attempts and never treats a business code as patient authentication", async () => {
    const f = await fixture(), proof = await started(f), code = codeByEmail.get(f.input.email)!;
    const bypass = await app.inject({ method: "POST", url: "/api/auth/otp/verify", payload: { email: f.input.email, otp: code, purpose: "business_onboarding" } }); expect(bypass.statusCode).toBe(400);
    for (let index = 0; index < 5; index++) expect((await post(f, "verify", { ...proof, otp: "000000" })).statusCode).toBe(400);
    expect((await OtpVerification.findOne({ email: f.input.email, purpose: "business_onboarding" }))!.attempts).toBe(5);
    expect((await post(f, "verify", { ...proof, otp: code })).statusCode).toBe(400); expect(await User.exists({ email: f.input.email })).toBeNull();
  });
  it("refuses proof mutation, unverified completion and client-supplied roles, quotas or trial duration", async () => {
    const f = await fixture();
    expect((await post(f, "start", { ...f.input, trialDays: 365, maxDoctors: 999, role: "root" })).statusCode).toBe(400);
    const proof = await started(f);
    expect((await post(f, "complete", proof)).statusCode).toBe(403);
    expect((await post(f, "verify", { ...proof, setupToken: "0".repeat(64), otp: codeByEmail.get(f.input.email) })).statusCode).toBe(401);
    expect(await Organization.exists({ email: f.input.email })).toBeNull();
  });
  it("rolls back business creation when published terms change after verification", async () => {
    const f = await fixture(), proof = await verified(f);
    await SaaSPlan.updateOne({ _id: f.plan._id }, { $inc: { "commercialPricing.revision": 1, "commercialPricing.monthly.pharmacyPaise": 100 } });
    expect((await post(f, "complete", proof)).statusCode).toBe(409); expect(await Organization.exists({ email: f.input.email })).toBeNull();
    expect((await User.findOne({ email: f.input.email }))!.role).toBe("pharmacy_applicant");
  });
  it("serializes different completion keys into one business and one trial", async () => {
    const f = await fixture(), proof = await verified(f);
    const results = await Promise.all([post(f, "complete", proof), post(f, "complete", proof)]); for (const result of results) expect(result.statusCode, result.body).toBe(200);
    const ids = results.map(row => row.json().data.onboarding.organization.id); expect(new Set(ids).size).toBe(1);
    expect(await Organization.countDocuments({ email: f.input.email })).toBe(1); expect(await OrgMember.countDocuments({ organizationId: ids[0] })).toBe(1); expect(await Subscription.countDocuments({ organizationId: ids[0] })).toBe(1);
    expect((await post(f, "start", f.input)).statusCode).toBe(409);
  });
  it("preserves an existing patient identity and credentials across scoped staff MFA, refresh and future workspace selection", async () => {
    const email = `${crypto.randomUUID()}@example.test`, originalHash = await bcrypt.hash(password, 4);
    const user = await User.create({ name: "Existing care identity", email, password: originalHash, role: "patient", isEmailVerified: true });
    const clinic = await Organization.create({ name: "Existing patient clinic", city: "Pune" }), patient = await Patient.create({ organizationId: clinic.id, userId: user.id, name: "Original patient record" });
    const f = await fixture(email), proof = await verified(f), completed = await post(f, "complete", proof); expect(completed.statusCode, completed.body).toBe(200);
    const organizationId = completed.json().data.onboarding.organization.id;
    const rotated = await app.inject({ method: "POST", url: "/api/auth/refresh", headers: { cookie: cookies(completed) } }); expect(rotated.statusCode, rotated.body).toBe(200);
    const active = await enroll(cookies(rotated));
    expect(await User.findById(user.id)).toMatchObject({ role: "patient", password: originalHash }); expect(await Patient.findById(patient.id)).toMatchObject({ organizationId: clinic._id, userId: user._id, name: "Original patient record" });
    const personalLogin = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password } }); expect(personalLogin.json().data.twoFactorRequired).toBe(true);
    const personal = await app.inject({ method: "POST", url: "/api/auth/login/verify-2fa", payload: { twoFactorToken: personalLogin.json().data.twoFactorToken, otp: speakeasy.totp({ secret: active.secret, encoding: "base32" }) } });
    expect(personal.statusCode, personal.body).toBe(200); expect(personal.json().data.user).toMatchObject({ role: "patient", hasStaffWorkspaces: true });
    const switched = await app.inject({ method: "POST", url: "/api/auth/switch-org", headers: { cookie: cookies(personal) }, payload: { organizationId } }); expect(switched.statusCode, switched.body).toBe(200);
    const me = await app.inject({ method: "GET", url: "/api/auth/me", headers: { cookie: cookies(switched) } }); expect(me.json().data.user).toMatchObject({ role: "admin", organization_id: organizationId, workspaceProfile: "pharmacy", mfaEnrollmentRequired: false });
  });
  it("binds an existing account's MFA challenge to its newly provisioned business", async () => {
    const email = `${crypto.randomUUID()}@example.test`, secret = "JBSWY3DPEHPK3PXP";
    await User.create({ name: "Verified existing account", email, role: "patient", password: await bcrypt.hash(password, 4), twoFactorEnabled: true, twoFactorSecret: encryptField(secret), isEmailVerified: true });
    const f = await fixture(email), proof = await verified(f), completed = await post(f, "complete", proof);
    expect(completed.statusCode, completed.body).toBe(200); const challenge = completed.json().data.twoFactorToken, bound = verifyTwoFactorChallenge(challenge);
    const claim = await PharmacyOnboardingRequest.findById(proof.requestId); expect(bound.organizationId).toBe(String(claim!.organizationId)); expect(cookies(completed)).toBe("");
    const signedIn = await app.inject({ method: "POST", url: "/api/auth/login/verify-2fa", payload: { twoFactorToken: challenge, otp: speakeasy.totp({ secret, encoding: "base32" }) } });
    expect(signedIn.statusCode, signedIn.body).toBe(200); expect(signedIn.json().data.user).toMatchObject({ organization_id: bound.organizationId, role: "admin", workspaceProfile: "pharmacy" });
  });
  it("does not claim production email delivery or grant a verified identity when the provider declines", async () => {
    const f = await fixture(); vi.mocked(emailProvider.sendEmail).mockResolvedValueOnce(false); vi.stubEnv("NODE_ENV", "production");
    try {
      const response = await post(f, "start", f.input); expect(response.statusCode, response.body).toBe(201); expect(response.json().data.deliveryAvailable).toBe(false); expect(response.json().data).not.toHaveProperty("devOtp");
      expect(await User.exists({ email: f.input.email })).toBeNull(); expect(await OtpVerification.countDocuments({ email: f.input.email, expiresAt: { $gt: new Date() } })).toBe(0);
    } finally { vi.unstubAllEnvs(); }
  });
});
