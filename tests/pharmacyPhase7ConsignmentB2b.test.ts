import crypto from "node:crypto";
import mongoose from "mongoose";
import { beforeAll, describe, expect, it } from "vitest";
import { app } from "../index.ts";
import { Location } from "../models/Location.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { Organization } from "../models/Organization.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { Role } from "../models/Role.ts";
import { User } from "../models/User.ts";
import { createAuthSession } from "../utilities/helpers.ts";

const uid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);

beforeAll(async () => {
  await app.ready();
  await Promise.all(Object.values(mongoose.models).map(m => m.init()));
});

async function setupOrg() {
  const organizationId = (
    await Organization.create({ name: `C&F B2B Org ${uid()}`, city: "Ahmedabad", countryCode: "IN", currency: "INR" })
  ).id;
  const locationId = (
    await Location.create({
      organizationId,
      name: "C&F Depot",
      city: "Ahmedabad",
      facilityType: "pharmacy",
      pharmacyCapability: { enabled: true, retailEnabled: false, wholesaleEnabled: true, inventoryMode: "tracked", revision: 1 },
    })
  ).id;
  const permissions = [
    "MANAGE_ORGANIZATION",
    "MANAGE_MEDICINES",
    "MANAGE_PHARMACY_INVENTORY",
    "PHARMACY_VIEW_PURCHASES",
    "PHARMACY_MANAGE_PURCHASES",
    "PHARMACY_RECEIVE_STOCK",
    "PHARMACY_VIEW_STOCK",
    "PHARMACY_SELL",
  ];
  const roleName = `cf_role_${uid()}`;
  await Role.create({ organizationId, name: roleName, permissions });
  const user = await User.create({
    name: "C&F Tester",
    email: `cf_${uid()}@example.com`,
    role: roleName,
  });
  await OrgMember.create({ organizationId, userId: user.id, role: roleName, locationAccess: { mode: "all", locationIds: [] } });
  const session = await createAuthSession({
    id: user.id,
    role: roleName,
    email: user.email!,
    organization_id: organizationId,
  });
  await PharmacyTaxProfile.create({
    organizationId,
    locationId,
    revision: 1,
    registration: "regular",
    legalName: "C&F Consignment Pharmacy",
    address: "C&F Park, Ahmedabad",
    city: "Ahmedabad",
    pincode: "380015",
    stateCode: "24",
    gstin: "24AAACE1234F1Z5",
    drugLicenceNumbers: ["GJ-20B-910", "GJ-21B-911"],
    wholesaleDrugLicenceNumbers: ["GJ-20B-910", "GJ-21B-911"],
    drugLicences: [
      { formType: "20", number: "GJ-20-909", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      { formType: "21", number: "GJ-21-909", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      { formType: "20B", number: "GJ-20B-910", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      { formType: "21B", number: "GJ-21B-911", validUntil: "2099-12-31", stateCode: "24", status: "active" },
    ],
    authorisedSignatory: "C&F Signatory",
    wholesaleAuthorisedSignatory: "C&F Signatory",
    reviewReference: "REV-CF-1",
    minimumHsnDigits: 4,
    electronicReportingRequired: false,
    pricesIncludeTax: true,
    confirmedAt: new Date(),
    confirmedBy: user._id,
  });
  return { organizationId, locationId, userId: user.id, token: session.accessToken };
}

describe("Phase 7 C&F Consignment & Third-Party B2B Exchange", () => {
  it("tracks principal-owned C&F consignment stock separately from owned valuation and enforces authorised outward release", async () => {
    const ctx = await setupOrg();
    const auth = { authorization: `Bearer ${ctx.token}` };

    const principal = await PharmacyParty.create({
      organizationId: ctx.organizationId,
      locationIds: [ctx.locationId],
      name: "Cipla Principal Mfg",
      normalizedName: "cipla principal mfg",
      kinds: ["supplier"],
      address: "Mumbai",
      gstRegistration: "registered",
      revision: 1,
      createdBy: ctx.userId,
      updatedBy: ctx.userId,
    });

    const med = await Medicine.create({
      locationId: ctx.locationId,
      name: `Owned + Consignment Med ${uid()}`,
      genericName: "Azithromycin",
      category: "tablet",
      price: 100,
      stockQuantity: 5,
      unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
    });
    await MedicineBatch.create({
      organizationId: ctx.organizationId,
      locationId: ctx.locationId,
      medicineId: med._id,
      batchNumber: "OWN-01",
      expiryDate: new Date("2028-12-31"),
      quantity: 5,
      sellingPrice: 100,
      purchaseCost: 60,
      stockOwnership: "owned",
      receiptKind: "receipt",
      status: "active",
    });

    const inRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/consignment/inward",
      headers: auth,
      payload: {
        locationId: ctx.locationId,
        principalPartyId: principal.id,
        medicineId: med.id,
        batchNumber: "CF-CIP-01",
        expiryDate: "2028-12-31",
        quantity: 20,
        consignmentAuthRef: "CHALLAN-CIP-2026",
      },
    });
    expect(inRes.statusCode).toBe(201);
    const cfBatchId = inRes.json().data.batchId;

    const unauthOut = await app.inject({
      method: "POST",
      url: "/api/pharmacy/consignment/outward",
      headers: auth,
      payload: { locationId: ctx.locationId, batchId: cfBatchId, eventType: "outward", quantity: 5 },
    });
    expect(unauthOut.statusCode).toBe(409);

    const outRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/consignment/outward",
      headers: auth,
      payload: {
        locationId: ctx.locationId,
        batchId: cfBatchId,
        eventType: "outward",
        quantity: 10,
        principalAuthorisedInvoiceRef: "PRIN-INV-88",
        grossValuePaise: 100000,
        commissionBps: 500,
      },
    });
    expect(outRes.statusCode).toBe(200);
    expect(outRes.json().data.commissionPaise).toBe(5000);

    const repRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/consignment/report?locationId=${ctx.locationId}`,
      headers: auth,
    });
    expect(repRes.statusCode).toBe(200);
    expect(repRes.json().data.ownedUnits).toBe(5);
    expect(repRes.json().data.ownedValuationPaise).toBe(30000);
    expect(repRes.json().data.consignmentUnits).toBe(10);
    expect(repRes.json().data.pendingCommissionPaise).toBe(5000);

    const settleRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/consignment/settle-commission",
      headers: auth,
      payload: { locationId: ctx.locationId, principalPartyId: principal.id, settledPaise: 5000 },
    });
    expect(settleRes.statusCode).toBe(201);
  });

  it("gates unconfigured private B2B providers and ingests generic CSV and EDI X12 850 idempotently", async () => {
    const ctx = await setupOrg();
    const auth = { authorization: `Bearer ${ctx.token}` };

    const gatedRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/b2b-exchange/ingest",
      headers: auth,
      payload: {
        locationId: ctx.locationId,
        provider: "pharmarack",
        messageType: "order",
        externalMessageId: "PR-1",
        idempotencyKey: "pr_1",
      },
    });
    expect(gatedRes.statusCode).toBe(503);

    const ediRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/b2b-exchange/ingest",
      headers: auth,
      payload: {
        locationId: ctx.locationId,
        provider: "edi_x12_850_810",
        messageType: "order",
        externalMessageId: "EDI-850-900",
        idempotencyKey: "edi_900",
        rawText: "ST*850*0001~PO1*1*15*EA*100**VP*SKU-900~",
      },
    });
    expect(ediRes.statusCode).toBe(201);
    expect(ediRes.json().data.replayed).toBe(false);
    expect(ediRes.json().data.productMappings[0].quantity).toBe(15);

    const replayRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/b2b-exchange/ingest",
      headers: auth,
      payload: {
        locationId: ctx.locationId,
        provider: "edi_x12_850_810",
        messageType: "order",
        externalMessageId: "EDI-850-900",
        idempotencyKey: "edi_900",
        rawText: "ST*850*0001~PO1*1*15*EA*100**VP*SKU-900~",
      },
    });
    expect(replayRes.statusCode).toBe(200);
    expect(replayRes.json().data.replayed).toBe(true);
  });
});
