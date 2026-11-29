import crypto from "node:crypto";
import mongoose from "mongoose";
import { beforeAll, describe, expect, it } from "vitest";
import { app } from "../index.ts";
import { Location } from "../models/Location.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { Organization } from "../models/Organization.ts";
import { PharmacyCashEvent } from "../models/PharmacyCashEvent.ts";
import { Role } from "../models/Role.ts";
import { User } from "../models/User.ts";
import { createAuthSession } from "../utilities/helpers.ts";
import { calculateInternationalTax, getCurrencySpec } from "../utilities/internationalTaxEngine.ts";

const uid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);

beforeAll(async () => {
  await app.ready();
  await Promise.all(Object.values(mongoose.models).map(m => m.init()));
});

async function setupOrg(
  countryCode: "IN" | "AE" | "GB" | "US" | "CA",
  currency: "INR" | "USD" | "CAD" | "GBP" | "AED" | "EUR",
) {
  const createdOrg = await Organization.create({
    name: `Intl ${countryCode} ${uid()}`,
    city: countryCode === "AE" ? "Dubai" : "London",
    countryCode,
    currency,
  });
  const organizationId = String(createdOrg._id);
  const locationId = (
    await Location.create({
      organizationId,
      name: `${countryCode} Branch`,
      city: countryCode === "AE" ? "Dubai" : "London",
      facilityType: "pharmacy",
      pharmacyCapability: { enabled: true, retailEnabled: true, wholesaleEnabled: true, inventoryMode: "tracked", revision: 1 },
    })
  ).id;
  const permissions = [
    "MANAGE_ORGANIZATION",
    "MANAGE_MEDICINES",
    "PHARMACY_MANAGE_SETTINGS",
    "PHARMACY_VIEW_PURCHASES",
    "PHARMACY_MANAGE_PURCHASES",
    "PHARMACY_VIEW_SALES",
    "PHARMACY_SELL",
    "PHARMACY_PROCESS_RETURN",
    "PHARMACY_VIEW_REPORTS",
  ];
  const roleName = `intl_role_${uid()}`;
  await Role.create({ organizationId, name: roleName, permissions });
  const user = await User.create({
    name: "International Tester",
    email: `intl_${uid()}@example.com`,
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

describe("International Pharmacy Multi-Currency & Jurisdiction Workflows", () => {
  it("keeps Indian IN/INR organizations blocked from non-IN international VAT flows while handling 3-decimal & rounding math accurately", async () => {
    const inOrg = await setupOrg("IN", "INR");
    const blockedProfile = await app.inject({
      method: "POST",
      url: "/api/pharmacy/international/profile",
      headers: { authorization: `Bearer ${inOrg.token}` },
      payload: { locationId: inOrg.locationId, internationalTaxId: "TEST-123" },
    });
    expect(blockedProfile.statusCode).toBe(409);

    expect(getCurrencySpec("BHD").minorUnitExponent).toBe(3);
    const bhd = calculateInternationalTax({ countryCode: "BH", currency: "BHD", netMinorUnits: 10000, taxRateBps: 1000 });
    expect(bhd.taxMinorUnits).toBe(1000);
    expect(bhd.grossMinorUnits).toBe(11000);

    const caRound = calculateInternationalTax({
      countryCode: "CA",
      currency: "CAD",
      netMinorUnits: 1003,
      taxRateBps: 0,
      cashRounding: true,
    });
    expect(caRound.grossMinorUnits).toBe(1005);
    expect(caRound.roundingAdjustmentMinor).toBe(2);
  });

  it("gates unsupported statutory filings/PBM/serialization/controlled meds, executes AE/AED checkout with FEFO & idempotency, refunds, and reports", async () => {
    const ae = await setupOrg("AE", "AED");
    const auth = { authorization: `Bearer ${ae.token}` };

    const gatedFiling = await app.inject({
      method: "POST",
      url: "/api/pharmacy/international/profile",
      headers: auth,
      payload: { locationId: ae.locationId, internationalTaxId: "100123456789003", requestStatutoryFiling: true },
    });
    expect(gatedFiling.statusCode).toBe(503);

    const profRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/international/profile",
      headers: auth,
      payload: { locationId: ae.locationId, internationalTaxId: "100123456789003" },
    });
    expect(profRes.statusCode).toBe(200);
    expect(profRes.json().data.gates.statutoryFilingEnabled).toBe(false);
    expect(profRes.json().data.gates.pbmIntegrationEnabled).toBe(false);

    const otcMed = await Medicine.create({
      locationId: ae.locationId,
      name: `Panadol Extra ${uid()}`,
      genericName: "Paracetamol + Caffeine",
      category: "tablet",
      gstRate: 5,
      price: 20,
      stockQuantity: 10,
      unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
    });
    await MedicineBatch.create({
      organizationId: ae.organizationId,
      locationId: ae.locationId,
      medicineId: otcMed._id,
      batchNumber: "DXB-01",
      expiryDate: new Date("2028-12-31"),
      quantity: 10,
      sellingPrice: 20,
      purchaseCost: 10,
      receiptKind: "receipt",
      status: "active",
    });

    const controlledMed = await Medicine.create({
      locationId: ae.locationId,
      name: `Narcotic Restricted ${uid()}`,
      genericName: "Morphine",
      category: "tablet",
      scheduleType: "schedule_x",
      price: 50,
      stockQuantity: 5,
      unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
    });

    const blockedSx = await app.inject({
      method: "POST",
      url: "/api/pharmacy/international/quote",
      headers: auth,
      payload: { locationId: ae.locationId, lines: [{ medicineId: controlledMed.id, quantity: 1 }] },
    });
    expect(blockedSx.statusCode).toBe(409);

    const idemKey = `dxb_${uid()}`;
    const checkoutRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/international/checkout",
      headers: auth,
      payload: {
        locationId: ae.locationId,
        idempotencyKey: idemKey,
        paymentMethod: "card",
        lines: [{ medicineId: otcMed.id, quantity: 2, unitMinorUnits: 2000, taxRateBps: 500 }],
      },
    });
    expect(checkoutRes.statusCode).toBe(201);
    expect(checkoutRes.json().data.internationalTaxSnapshot.netMinorUnits).toBe(4000);
    expect(checkoutRes.json().data.internationalTaxSnapshot.taxMinorUnits).toBe(200);
    expect(checkoutRes.json().data.internationalTaxSnapshot.grossMinorUnits).toBe(4200);
    expect((await Medicine.findById(otcMed.id).lean())?.stockQuantity).toBe(8);

    const replayRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/international/checkout",
      headers: auth,
      payload: {
        locationId: ae.locationId,
        idempotencyKey: idemKey,
        paymentMethod: "card",
        lines: [{ medicineId: otcMed.id, quantity: 2, unitMinorUnits: 2000, taxRateBps: 500 }],
      },
    });
    expect(replayRes.statusCode).toBe(200);
    expect(replayRes.json().data.replayed).toBe(true);
    expect((await Medicine.findById(otcMed.id).lean())?.stockQuantity).toBe(8);

    const invoiceId = checkoutRes.json().data.invoiceId;
    expect(await PharmacyCashEvent.countDocuments({ organizationId: ae.organizationId, currency: "AED" })).toBe(1);

    const repRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/international/reports/tax-summary?locationId=${ae.locationId}`,
      headers: auth,
    });
    expect(repRes.statusCode).toBe(200);
    expect(repRes.json().data.totalGrossMinorUnits).toBe(4200);

    const refRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/international/refund",
      headers: auth,
      payload: { locationId: ae.locationId, invoiceId, refundMinorUnits: 4200, reason: "Customer return" },
    });
    expect(refRes.statusCode).toBe(200);
    expect(refRes.json().data.status).toBe("refunded");
  });
});
