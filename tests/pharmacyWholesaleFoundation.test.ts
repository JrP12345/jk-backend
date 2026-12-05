import crypto from "node:crypto";
import mongoose from "mongoose";
import { beforeAll, describe, expect, it } from "vitest";
import { app } from "../index.ts";
import { Organization } from "../models/Organization.ts";
import { Location } from "../models/Location.ts";
import { User } from "../models/User.ts";
import { Role } from "../models/Role.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { createAuthSession } from "../utilities/helpers.ts";

const key = () => crypto.randomUUID();
beforeAll(async () => {
  await app.ready();
  await Promise.all(Object.values(mongoose.models).map(model => model.init()));
});

async function setup(permissions = ["MANAGE_ORGANIZATION"]) {
  const organizationId = (await Organization.create({ name: "Wholesale Test Org", city: "Ahmedabad", countryCode: "IN", currency: "INR" })).id;
  const locationId = (await Location.create({ organizationId, name: "Main Wholesale Branch", city: "Ahmedabad" })).id;
  const role = `wholesale_role_${key()}`;
  await Role.create({ name: role, organizationId, permissions });
  const user = await User.create({ name: "Operator", email: `${key()}@example.test`, role });
  await OrgMember.create({ organizationId, userId: user.id, role, locationAccess: { mode: "selected", locationIds: [locationId] } });
  const session = await createAuthSession({ id: user.id, role, email: user.email!, organization_id: organizationId });
  return { organizationId, locationId, user, role, headers: { authorization: `Bearer ${session.accessToken}` } };
}

describe("Pharmacy outbound B2B / wholesale foundation", () => {
  it("supports distributor, stockist, chemist, institution, and dual supplier/customer roles with state and shipping details", async () => {
    const f = await setup(["PHARMACY_MANAGE_B2B_PARTIES", "PHARMACY_VIEW_WHOLESALE", "MANAGE_ORGANIZATION"]);

    const distributorRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/parties",
      headers: { ...f.headers, "idempotency-key": key() },
      payload: {
        locationId: f.locationId,
        name: "Apex Pharma Distributors",
        kinds: ["supplier", "customer"],
        customerType: "distributor",
        address: "Plot 14, GIDC, Ahmedabad",
        stateCode: "24",
        shippingAddress: "Warehouse 9, Sarkhej, Ahmedabad",
        shippingStateCode: "24",
        phone: "9898989898",
        email: "apex@example.test",
        gstRegistration: "registered",
        gstin: "24AABCU9603R1ZM",
        licence: { number: "GJ-20B-112233", validUntil: "2099-12-31", formType: "20B_21B", stateCode: "24" },
        creditPolicy: { limitPaise: 500_000_00, termsDays: 30, blockOverdue: true },
      },
    });
    expect(distributorRes.statusCode, distributorRes.body).toBe(201);
    const distributor = distributorRes.json().data;
    expect(distributor).toMatchObject({
      kinds: ["customer", "supplier"],
      customerType: "distributor",
      stateCode: "24",
      shippingAddress: "Warehouse 9, Sarkhej, Ahmedabad",
      shippingStateCode: "24",
      gstin: "24AABCU9603R1ZM",
      licence: { number: "GJ-20B-112233", formType: "20B_21B" },
    });

    // Reject retail-only Form 20/21 for a stockist
    const invalidStockist = await app.inject({
      method: "POST",
      url: "/api/pharmacy/parties",
      headers: { ...f.headers, "idempotency-key": key() },
      payload: {
        locationId: f.locationId,
        name: "Bad Stockist",
        kinds: ["customer"],
        customerType: "stockist",
        address: "Ring Road, Surat",
        gstRegistration: "registered",
        gstin: "24AABCU9603R1ZN",
        licence: { number: "GJ-20-4455", formType: "20_21" },
      },
    });
    expect(invalidStockist.statusCode).toBe(400);

    // Reject GSTIN prefix mismatch with stateCode
    const mismatchState = await app.inject({
      method: "POST",
      url: "/api/pharmacy/parties",
      headers: { ...f.headers, "idempotency-key": key() },
      payload: {
        locationId: f.locationId,
        name: "State Mismatch Chemist",
        kinds: ["customer"],
        customerType: "chemist",
        address: "MG Road, Mumbai",
        stateCode: "24",
        gstRegistration: "registered",
        gstin: "27AABCU9603R1ZM",
        licence: { number: "MH-20-7788", formType: "20_21" },
      },
    });
    expect(mismatchState.statusCode).toBe(400);

    // Eligible institution (hospital/clinic) with institutional registration
    const institutionRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/parties",
      headers: { ...f.headers, "idempotency-key": key() },
      payload: {
        locationId: f.locationId,
        name: "City Surgical Hospital",
        kinds: ["customer"],
        customerType: "institution",
        address: "Bandra West, Mumbai",
        stateCode: "27",
        gstRegistration: "unregistered",
        licence: { number: "CLINIC-REG-2026-99", formType: "institutional", validUntil: "2099-12-31", stateCode: "27" },
      },
    });
    expect(institutionRes.statusCode, institutionRes.body).toBe(201);

    // Filter B2B parties cleanly
    const b2bList = await app.inject({
      method: "GET",
      url: `/api/pharmacy/parties?locationId=${f.locationId}&customerType=b2b`,
      headers: f.headers,
    });
    expect(b2bList.statusCode).toBe(200);
    expect(b2bList.json().data.items.map((row: any) => row.name)).toEqual(["Apex Pharma Distributors", "City Surgical Hospital"]);
  });

  it("validates seller wholesale authorisation, settings gating, RBAC, and buyer eligibility", async () => {
    const f = await setup(["MANAGE_ORGANIZATION", "PHARMACY_MANAGE_SETTINGS"]);

    // Configure tax profile WITHOUT wholesale drug licence numbers first
    const retailProfileRes = await app.inject({
      method: "PUT",
      url: `/api/pharmacy/locations/${f.locationId}/tax-profile`,
      headers: f.headers,
      payload: {
        expectedRevision: 0,
        registration: "regular",
        legalName: "Ekavyu Wholesale Pharmacy",
        address: "SG Highway, Ahmedabad",
        stateCode: "24",
        gstin: "24AAACE1234F1Z5",
        drugLicenceNumbers: ["GJ-RET-20-1001"],
        drugLicences: [
          { formType: "20", number: "GJ-RET-20-1001", validUntil: "2099-12-31", stateCode: "24", status: "active" },
          { formType: "21", number: "GJ-RET-21-1002", validUntil: "2099-12-31", stateCode: "24", status: "active" },
        ],
        authorisedSignatory: "Jay Prajapati",
        reviewReference: "REV-001",
        pricesIncludeTax: true,
        electronicReportingRequired: false,
        minimumHsnDigits: 4,
      },
    });
    expect(retailProfileRes.statusCode, retailProfileRes.body).toBe(200);
    expect(retailProfileRes.json().data.wholesaleSupported).toBe(false);

    // Enabling wholesale without Form 20B/21B wholesale licence must be blocked
    const blockedEnable = await app.inject({
      method: "PATCH",
      url: `/api/pharmacy/locations/${f.locationId}/settings`,
      headers: f.headers,
      payload: { enabled: true, wholesaleEnabled: true, expectedRevision: 0, reviewReference: "Enable B2B check" },
    });
    expect(blockedEnable.statusCode).toBe(409);

    // Add wholesale drug licence numbers (Form 20B / 21B)
    const wholesaleProfileRes = await app.inject({
      method: "PUT",
      url: `/api/pharmacy/locations/${f.locationId}/tax-profile`,
      headers: f.headers,
      payload: {
        expectedRevision: 1,
        registration: "regular",
        legalName: "Ekavyu Wholesale Pharmacy",
        address: "SG Highway, Ahmedabad",
        stateCode: "24",
        gstin: "24AAACE1234F1Z5",
        drugLicenceNumbers: ["GJ-RET-20-1001"],
        wholesaleDrugLicenceNumbers: ["GJ-WHL-20B-2001", "GJ-WHL-21B-2002"],
        drugLicences: [
          { formType: "20", number: "GJ-RET-20-1001", validUntil: "2099-12-31", stateCode: "24", status: "active" },
          { formType: "21", number: "GJ-RET-21-1002", validUntil: "2099-12-31", stateCode: "24", status: "active" },
          { formType: "20B", number: "GJ-WHL-20B-2001", validUntil: "2099-12-31", stateCode: "24", status: "active" },
          { formType: "21B", number: "GJ-WHL-21B-2002", validUntil: "2099-12-31", stateCode: "24", status: "active" },
        ],
        authorisedSignatory: "Jay Prajapati",
        reviewReference: "REV-002",
        pricesIncludeTax: true,
        electronicReportingRequired: false,
        minimumHsnDigits: 4,
      },
    });
    expect(wholesaleProfileRes.statusCode, wholesaleProfileRes.body).toBe(200);
    expect(wholesaleProfileRes.json().data.wholesaleSupported).toBe(true);

    // Now enabling wholesale succeeds
    const enabledRes = await app.inject({
      method: "PATCH",
      url: `/api/pharmacy/locations/${f.locationId}/settings`,
      headers: f.headers,
      payload: { enabled: true, wholesaleEnabled: true, expectedRevision: 0, reviewReference: "Approved B2B 20B/21B" },
    });
    expect(enabledRes.statusCode, enabledRes.body).toBe(200);
    expect(enabledRes.json().data.wholesaleEnabled).toBe(true);
    expect(enabledRes.json().data.actions.sellWholesale).toBe(true);

    // Create an inter-state chemist buyer (Maharashtra 27) and an expired-licence buyer
    const interStateChemist = await PharmacyParty.create({
      organizationId: f.organizationId,
      locationIds: [f.locationId],
      name: "Pune Chemist",
      normalizedName: "pune chemist",
      kinds: ["customer"],
      customerType: "chemist",
      address: "FC Road, Pune",
      stateCode: "27",
      gstRegistration: "registered",
      gstin: "27AAACP1234F1Z5",
      licence: { number: "MH-20-9001", validUntil: "2099-12-31", formType: "20_21", stateCode: "27" },
      createdBy: f.user.id,
      updatedBy: f.user.id,
    });
    const expiredBuyer = await PharmacyParty.create({
      organizationId: f.organizationId,
      locationIds: [f.locationId],
      name: "Expired Distributor",
      normalizedName: "expired distributor",
      kinds: ["customer"],
      customerType: "distributor",
      address: "Navrangpura, Ahmedabad",
      stateCode: "24",
      gstRegistration: "registered",
      gstin: "24AAACD1234F1Z5",
      licence: { number: "GJ-20B-OLD", validUntil: "2020-01-01", formType: "20B_21B" },
      createdBy: f.user.id,
      updatedBy: f.user.id,
    });

    const okEligibility = await app.inject({
      method: "GET",
      url: `/api/pharmacy/parties/${interStateChemist.id}/wholesale-eligibility?locationId=${f.locationId}`,
      headers: f.headers,
    });
    expect(okEligibility.statusCode).toBe(200);
    expect(okEligibility.json().data).toMatchObject({
      sellerEligible: true,
      buyerEligible: true,
      eligible: true,
      placeOfSupplyMode: "inter_state",
      buyerStateCode: "27",
    });

    const badEligibility = await app.inject({
      method: "GET",
      url: `/api/pharmacy/parties/${expiredBuyer.id}/wholesale-eligibility?locationId=${f.locationId}`,
      headers: f.headers,
    });
    expect(badEligibility.statusCode).toBe(200);
    expect(badEligibility.json().data.eligible).toBe(false);
    expect(badEligibility.json().data.buyerEligible).toBe(false);
    expect(badEligibility.json().data.buyerReasons[0]).toContain("expired");

    // Verify dedicated RBAC: retail-only cashier cannot manage B2B parties or sell wholesale
    const cashier = await setup(["PHARMACY_SELL"]);
    const capsRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/locations/${cashier.locationId}/capabilities`,
      headers: cashier.headers,
    });
    expect(capsRes.statusCode).toBe(200);
    expect(capsRes.json().data.actions.sellWholesale).toBe(false);
    expect(capsRes.json().data.actions.manageWholesaleParties).toBe(false);
    const deniedParties = await app.inject({
      method: "GET",
      url: `/api/pharmacy/parties?locationId=${cashier.locationId}`,
      headers: cashier.headers,
    });
    expect(deniedParties.statusCode).toBe(403);
  });
});
