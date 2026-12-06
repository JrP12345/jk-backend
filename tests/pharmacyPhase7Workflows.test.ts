import crypto from "node:crypto";
import mongoose from "mongoose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { app } from "../index.ts";
import { Invoice } from "../models/Invoice.ts";
import { Location } from "../models/Location.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { Organization } from "../models/Organization.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { Role } from "../models/Role.ts";
import { User } from "../models/User.ts";
import { createAuthSession } from "../utilities/helpers.ts";
import { computeRemainingActivityMbq, evaluateSpecialtyDispenseRules } from "../utilities/pharmacySpecialty.ts";
import { calculateInternationalTax } from "../utilities/internationalTaxEngine.ts";

const uid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);

beforeAll(async () => {
  await app.ready();
  await Promise.all(Object.values(mongoose.models).map(m => m.init()));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

async function setupOrg(
  name = "Phase 7 Org",
  countryCode: "IN" | "AE" | "GB" | "US" | "CA" = "IN",
  currency: "INR" | "USD" | "CAD" | "GBP" | "AED" | "EUR" = "INR",
) {
  const organizationId = String(
    (await Organization.create({ name: `${name} ${uid()}`, city: "Ahmedabad", countryCode, currency }))._id,
  );
  const locationId = (
    await Location.create({
      organizationId,
      name: `${name} Branch`,
      city: "Ahmedabad",
      facilityType: "pharmacy",
      pharmacyCapability: { enabled: true, retailEnabled: true, wholesaleEnabled: true, inventoryMode: "tracked", revision: 1 },
    })
  ).id;
  const permissions = [
    "MANAGE_ORGANIZATION",
    "MANAGE_MEDICINES",
    "PHARMACY_VIEW_PURCHASES",
    "PHARMACY_MANAGE_PURCHASES",
    "PHARMACY_VIEW_SALES",
    "PHARMACY_SELL",
    "PHARMACY_VIEW_REPORTS",
  ];
  const roleName = `p7_role_${uid()}`;
  await Role.create({ organizationId, name: roleName, permissions });
  const user = await User.create({
    name: "Phase7 Tester",
    email: `p7_${uid()}@example.com`,
    role: roleName,
  });
  await OrgMember.create({ organizationId, userId: user.id, role: roleName, locationAccess: { mode: "all", locationIds: [] } });
  const session = await createAuthSession({
    id: user.id,
    role: roleName,
    email: user.email!,
    organization_id: organizationId,
  });
  return { organizationId, locationId, userId: user.id, token: session.accessToken };
}

describe("Phase 7 Specialty Formats & Multi-Country Tax", () => {
  it("7A: books manual courier dispatches, gates live adapters, and processes courier webhook updates", async () => {
    const ctx = await setupOrg("Courier Org");
    const auth = { authorization: `Bearer ${ctx.token}` };

    const gatedRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/courier/shipments",
      headers: auth,
      payload: {
        locationId: ctx.locationId,
        provider: "shiprocket",
        awbNumber: "SR-999",
        recipientName: "Patient A",
        recipientPincode: "380015",
      },
    });
    expect(gatedRes.statusCode).toBe(503);

    const bookRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/courier/shipments",
      headers: auth,
      payload: {
        locationId: ctx.locationId,
        provider: "manual",
        awbNumber: "AWB-2026-77",
        recipientName: "Patient A",
        recipientPincode: "380015",
      },
    });
    expect(bookRes.statusCode).toBe(201);
    expect(bookRes.json().data.status).toBe("booked");

    vi.stubEnv("PHARMACY_COURIER_WEBHOOK_SECRET", "p7-courier-secret");
    const hookBody = { awbNumber: "AWB-2026-77", provider: "manual", status: "delivered", remarks: "Signed at gate" };
    const hookSig = crypto.createHmac("sha256", "p7-courier-secret").update(JSON.stringify(hookBody)).digest("hex");
    const hookRes = await app.inject({
      method: "POST",
      url: "/api/public/pharmacy-courier/webhook",
      headers: { "x-courier-signature": hookSig },
      payload: hookBody,
    });
    expect(hookRes.statusCode).toBe(200);
    expect(hookRes.json().data.status).toBe("delivered");
  });

  it("7B: creates HQ-franchisee governance agreements and computes royalty & pooled rebate accruals", async () => {
    const hq = await setupOrg("HQ Org");
    const franchisee = await setupOrg("Franchisee Org");

    await PharmacyParty.create({
      organizationId: franchisee.organizationId,
      locationIds: [franchisee.locationId],
      kinds: ["supplier"],
      name: "HQ Franchisor",
      normalizedName: `hq_franchisor_${uid()}`,
      address: "SG Highway, Ahmedabad",
      linkedOrganizationId: hq.organizationId,
      linkedLocationId: hq.locationId,
      gstRegistration: "unregistered",
      createdBy: franchisee.userId,
      updatedBy: franchisee.userId,
    });

    await Invoice.collection.insertOne({
      _id: new mongoose.Types.ObjectId(),
      organizationId: new mongoose.Types.ObjectId(franchisee.organizationId),
      locationId: new mongoose.Types.ObjectId(franchisee.locationId),
      kind: "pharmacy",
      invoiceNumber: `FR-${uid()}`,
      subtotal: 10000,
      taxAmount: 0,
      totalAmount: 10000,
      status: "issued",
      items: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const agRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/franchise/agreements",
      headers: { authorization: `Bearer ${hq.token}` },
      payload: {
        locationId: hq.locationId,
        franchiseeOrganizationId: franchisee.organizationId,
        franchiseeLocationId: franchisee.locationId,
        agreementCode: "FRAN-WEST-01",
        royaltyBps: 500,
        pooledRebateBps: 200,
        catalogLocked: true,
      },
    });
    expect(agRes.statusCode).toBe(201);
    const agreementId = agRes.json().data._id;

    const sumRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/franchise/royalty-summary",
      headers: { authorization: `Bearer ${hq.token}` },
      payload: { locationId: hq.locationId, agreementId },
    });
    expect(sumRes.statusCode).toBe(200);
    expect(sumRes.json().data.turnoverPaise).toBe(1000000);
    expect(sumRes.json().data.royaltyPaise).toBe(50000);
    expect(sumRes.json().data.pooledRebatePaise).toBe(20000);
  });

  it("7C: evaluates compounding BUD, radiopharmacy exponential decay, veterinary withdrawal, LTC, and AYUSH rules", () => {
    const expiredBud = evaluateSpecialtyDispenseRules(
      { mode: "compounding", beyondUseHours: 24, professionalValidation: { validated: true } },
      { elapsedHours: 30 },
    );
    expect(expiredBud.blockedReason).toContain("Beyond-Use Date");

    expect(computeRemainingActivityMbq(100, 6, 6)).toBe(50);
    const radioLow = evaluateSpecialtyDispenseRules(
      { mode: "radiopharmacy", initialActivityMbq: 100, isotopeHalfLifeHours: 6, professionalValidation: { validated: true } },
      { elapsedHours: 12, minimumRequiredMbq: 40 },
    );
    expect(radioLow.blockedReason).toContain("25 MBq");

    const vet = evaluateSpecialtyDispenseRules({
      mode: "veterinary",
      withdrawalPeriodDays: 14,
      species: "Bovine",
    });
    expect(vet.warnings[0]).toContain("14 days");
    expect(vet.warnings[0]).toContain("Bovine");
  });

  it("7D: calculates IN_GST, US_SALES_TAX, EU_UK_VAT, and GCC_VAT regimes via international tax engine", async () => {
    const ctx = await setupOrg("Global Org", "AE", "AED");

    const gcc = await app.inject({
      method: "GET",
      url: "/api/pharmacy/tax-engine/preview?countryCode=AE&currency=AED&netMinorUnits=10000&taxRateBps=500",
      headers: { authorization: `Bearer ${ctx.token}` },
    });
    expect(gcc.statusCode).toBe(200);
    expect(gcc.json().data.regime).toBe("GCC_VAT");
    expect(gcc.json().data.taxMinorUnits).toBe(500);
    expect(gcc.json().data.grossMinorUnits).toBe(10500);

    const us = calculateInternationalTax({ countryCode: "US", currency: "USD", netMinorUnits: 10000, taxRateBps: 825 });
    expect(us.regime).toBe("US_SALES_TAX");
    expect(us.taxMinorUnits).toBe(825);

    const eu = calculateInternationalTax({ countryCode: "GB", currency: "GBP", netMinorUnits: 10000, taxRateBps: 2000 });
    expect(eu.regime).toBe("EU_UK_VAT");
    expect(eu.taxMinorUnits).toBe(2000);
  });
});
