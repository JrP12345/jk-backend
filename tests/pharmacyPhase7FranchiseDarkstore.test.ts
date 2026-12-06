import crypto from "node:crypto";
import mongoose from "mongoose";
import { beforeAll, describe, expect, it } from "vitest";
import { app } from "../index.ts";
import { Invoice } from "../models/Invoice.ts";
import { Location } from "../models/Location.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { Organization } from "../models/Organization.ts";
import { PharmacyGlobalProduct } from "../models/PharmacyGlobalProduct.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyProfessionalReview } from "../models/PharmacyProfessionalReview.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { Role } from "../models/Role.ts";
import { User } from "../models/User.ts";
import { createAuthSession } from "../utilities/helpers.ts";

const uid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);

beforeAll(async () => {
  await app.ready();
  await Promise.all(Object.values(mongoose.models).map(m => m.init()));
});

async function setupOrg(name: string) {
  const organizationId = (
    await Organization.create({ name: `${name} ${uid()}`, city: "Ahmedabad", countryCode: "IN", currency: "INR" })
  ).id;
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
    "PHARMACY_MANAGE_CATALOG",
    "PHARMACY_VIEW_PURCHASES",
    "PHARMACY_MANAGE_PURCHASES",
    "PHARMACY_VIEW_SALES",
    "PHARMACY_SELL",
    "PHARMACY_DISPENSE_RESTRICTED",
    "PHARMACY_VIEW_REPORTS",
  ];
  const roleName = `fd_role_${uid()}`;
  await Role.create({ organizationId, name: roleName, permissions });
  const user = await User.create({
    name: "Franchise Darkstore Tester",
    email: `fd_${uid()}@example.com`,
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
    legalName: `${name} Pharmacy`,
    address: "SG Highway, Ahmedabad",
    city: "Ahmedabad",
    pincode: "380015",
    stateCode: "24",
    gstin: "24AAACE1234F1Z5",
    drugLicenceNumbers: ["GJ-20-700", "GJ-21-701"],
    drugLicences: [
      { formType: "20", number: "GJ-20-700", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      { formType: "21", number: "GJ-21-701", validUntil: "2099-12-31", stateCode: "24", status: "active" },
    ],
    authorisedSignatory: "Darkstore Signatory",
    reviewReference: "REV-FD-1",
    minimumHsnDigits: 4,
    electronicReportingRequired: false,
    pricesIncludeTax: true,
    confirmedAt: new Date(),
    confirmedBy: user._id,
  });
  await PharmacyProfessionalReview.create({
    organizationId,
    locationId,
    userId: user.id,
    profession: "pharmacist",
    registrationNumber: "GJ-PHARM-7701",
    council: "Gujarat Pharmacy Council",
    address: "Ahmedabad, Gujarat",
    reviewReference: "REV-PHARM-FD-1",
    validUntil: new Date("2099-12-31"),
    active: true,
    revision: 1,
    confirmedBy: user.id,
    confirmedAt: new Date(),
  });
  return { organizationId, locationId, userId: user.id, token: session.accessToken };
}

describe("Phase 7 Franchise Governance & Dark-Store Fulfilment", () => {
  it("enforces HQ catalog lock on franchisee adoption and reconciles royalty/pooled rebates", async () => {
    const hq = await setupOrg("HQ");
    const franchisee = await setupOrg("Franchisee");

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

    const agRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/franchise/agreements",
      headers: { authorization: `Bearer ${hq.token}` },
      payload: {
        locationId: hq.locationId,
        franchiseeOrganizationId: franchisee.organizationId,
        franchiseeLocationId: franchisee.locationId,
        agreementCode: "FR-LOCK-01",
        royaltyBps: 400,
        pooledRebateBps: 150,
        catalogLocked: true,
        approvedCatalogItems: [{ genericName: "Paracetamol", maxPricePaise: 3500, allowPriceOverride: false }],
      },
    });
    expect(agRes.statusCode).toBe(201);
    const agreementId = agRes.json().data._id;

    const unapprovedGlobal = await PharmacyGlobalProduct.create({
      provider: "reviewed",
      sourceId: `UNAPP-${uid()}`,
      name: `Unapproved Drug ${uid()}`,
      genericName: "Azithromycin",
      source: { release: "2026", reference: "CDCI", licenceSha256: "a", reviewReference: "r", fileSha256: "b", rowSha256: "c", importedAt: new Date() },
    });

    const blockedAdopt = await app.inject({
      method: "POST",
      url: `/api/pharmacy/catalogue/global/${unapprovedGlobal.id}/adopt`,
      headers: { authorization: `Bearer ${franchisee.token}` },
      payload: {
        locationId: franchisee.locationId,
        expectedRevision: 1,
        sellingPricePaise: 2000,
        category: "tablet",
        unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
        confirmedIdentity: true,
      },
    });
    expect(blockedAdopt.statusCode).toBe(409);
    expect(blockedAdopt.json().message).toContain("Franchise catalog lock");

    const approvedGlobal = await PharmacyGlobalProduct.create({
      provider: "reviewed",
      sourceId: `APP-${uid()}`,
      name: `Approved Para ${uid()}`,
      genericName: "Paracetamol",
      source: { release: "2026", reference: "CDCI", licenceSha256: "a", reviewReference: "r", fileSha256: "b", rowSha256: "c", importedAt: new Date() },
    });

    const okAdopt = await app.inject({
      method: "POST",
      url: `/api/pharmacy/catalogue/global/${approvedGlobal.id}/adopt`,
      headers: { authorization: `Bearer ${franchisee.token}` },
      payload: {
        locationId: franchisee.locationId,
        expectedRevision: 1,
        sellingPricePaise: 3000,
        category: "tablet",
        unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
        confirmedIdentity: true,
      },
    });
    expect(okAdopt.statusCode).toBe(200);

    await Invoice.collection.insertOne({
      _id: new mongoose.Types.ObjectId(),
      organizationId: new mongoose.Types.ObjectId(franchisee.organizationId),
      locationId: new mongoose.Types.ObjectId(franchisee.locationId),
      kind: "pharmacy",
      invoiceNumber: `FR-INV-${uid()}`,
      subtotal: 20000,
      taxAmount: 0,
      totalAmount: 20000,
      status: "unpaid",
      items: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const recRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/franchise/royalty-reconcile",
      headers: { authorization: `Bearer ${hq.token}` },
      payload: { locationId: hq.locationId, agreementId, periodLabel: "2026-11", reference: "NOV-SETTLE-1" },
    });
    expect(recRes.statusCode).toBe(201);
    expect(recRes.json().data.royaltyPaise).toBe(80000);
    expect(recRes.json().data.pooledRebatePaise).toBe(30000);
  });

  it("executes dark-store bin/wave picking, pharmacist approval gate, pack verify, handover, and RTO failure resolution", async () => {
    const ctx = await setupOrg("DarkStore");
    const auth = { authorization: `Bearer ${ctx.token}` };

    const medA = await Medicine.create({
      locationId: ctx.locationId,
      name: `Med A ${uid()}`,
      genericName: "Amox",
      category: "tablet",
      scheduleType: "schedule_h",
      dispensingRevision: 1,
      dispensingReview: { scheduleType: "schedule_h", confirmedAt: new Date(), confirmedBy: ctx.userId, reviewReference: "DISP-FD-A" },
      binLocation: "B-04",
      price: 100,
      expiryDate: new Date("2028-12-31"),
      stockQuantity: 10,
      unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
    });
    await MedicineBatch.create({
      organizationId: ctx.organizationId,
      locationId: ctx.locationId,
      medicineId: medA._id,
      batchNumber: "DS-A1",
      expiryDate: new Date("2028-12-31"),
      quantity: 10,
      sellingPrice: 100,
      purchaseCost: 60,
      receiptKind: "receipt",
      status: "active",
    });
    const medB = await Medicine.create({
      locationId: ctx.locationId,
      name: `Med B ${uid()}`,
      genericName: "Para",
      category: "tablet",
      scheduleType: "general",
      binLocation: "A-01",
      price: 50,
      expiryDate: new Date("2028-12-31"),
      stockQuantity: 10,
      unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
    });
    await MedicineBatch.create({
      organizationId: ctx.organizationId,
      locationId: ctx.locationId,
      medicineId: medB._id,
      batchNumber: "DS-B1",
      expiryDate: new Date("2028-12-31"),
      quantity: 10,
      sellingPrice: 50,
      purchaseCost: 25,
      receiptKind: "receipt",
      status: "active",
    });

    const unapprovedWave = await app.inject({
      method: "POST",
      url: "/api/pharmacy/courier/wave-pick",
      headers: auth,
      payload: {
        locationId: ctx.locationId,
        waveCode: "W01",
        recipientName: "Online Customer",
        recipientPincode: "380015",
        pharmacistApproved: false,
        lines: [
          { medicineId: medA.id, quantity: 2 },
          { medicineId: medB.id, quantity: 1 },
        ],
      },
    });
    expect(unapprovedWave.statusCode).toBe(409);

    // Client-side boolean alone without an approved prescription must fail closed
    const missingRxWave = await app.inject({
      method: "POST",
      url: "/api/pharmacy/courier/wave-pick",
      headers: auth,
      payload: {
        locationId: ctx.locationId,
        waveCode: "W01-BYPASS",
        recipientName: "Online Customer",
        recipientPincode: "380015",
        pharmacistApproved: true,
        lines: [
          { medicineId: medA.id, quantity: 2 },
          { medicineId: medB.id, quantity: 1 },
        ],
      },
    });
    expect(missingRxWave.statusCode).toBe(409);

    const extRxRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/external-prescriptions",
      headers: { ...auth, "idempotency-key": `rx-${uid()}` },
      payload: {
        locationId: ctx.locationId,
        reference: `RX-DS-${uid()}`,
        issuedOn: new Date().toISOString().slice(0, 10),
        validUntil: "2099-12-31",
        patientName: "Online Customer",
        patientAddress: "Navrangpura, Ahmedabad",
        patientPhone: "9876543210",
        prescriberName: "Dr. Desai",
        prescriberAddress: "Ellisbridge Clinic, Ahmedabad",
        prescriberRegistration: "GMC-44120",
        prescriberCouncil: "Gujarat Medical Council",
        prescriberReviewReference: "REV-RMP-DS1",
        sourceReference: "Scanned signed Rx RX-DS-1",
        reviewConfirmed: true,
        lines: [{ medicineId: medA.id, quantity: 5, expectedUnitVersion: 1, expectedDispensingRevision: 1, instructions: "1 tab BD" }],
      },
    });
    expect(extRxRes.statusCode, extRxRes.body).toBe(201);
    const externalPrescriptionId = extRxRes.json().data.id;

    const waveRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/courier/wave-pick",
      headers: auth,
      payload: {
        locationId: ctx.locationId,
        waveCode: "W01",
        recipientName: "Online Customer",
        recipientPincode: "380015",
        pharmacistApproved: true,
        externalPrescriptionId,
        lines: [
          { medicineId: medA.id, quantity: 2 },
          { medicineId: medB.id, quantity: 1 },
        ],
      },
    });
    expect(waveRes.statusCode, waveRes.body).toBe(201);
    expect(waveRes.json().data.pickLines[0].binLocation).toBe("A-01");
    expect(waveRes.json().data.pickLines[1].binLocation).toBe("B-04");
    expect((await Medicine.findById(medA.id).lean())?.stockQuantity).toBe(8);
    expect((await Medicine.findById(medB.id).lean())?.stockQuantity).toBe(9);
    const shipmentId = waveRes.json().data._id;

    const packRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/courier/shipments/${shipmentId}/pack-verify`,
      headers: auth,
      payload: { locationId: ctx.locationId },
    });
    expect(packRes.statusCode).toBe(200);
    expect(packRes.json().data.status).toBe("packed");

    const handRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/courier/shipments/${shipmentId}/handover`,
      headers: auth,
      payload: { locationId: ctx.locationId, riderHandoverRef: "RIDER-88", provider: "manual" },
    });
    expect(handRes.statusCode).toBe(200);
    expect(handRes.json().data.status).toBe("booked");

    const failRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/courier/shipments/${shipmentId}/resolve-failure`,
      headers: auth,
      payload: { locationId: ctx.locationId, status: "rto", remarks: "Customer unavailable", returnRestocked: true, paymentReconciled: true },
    });
    expect(failRes.statusCode).toBe(200);
    expect(failRes.json().data.status).toBe("rto");
    expect(failRes.json().data.returnRestocked).toBe(true);
    expect(failRes.json().data.paymentReconciled).toBe(true);
    expect((await Medicine.findById(medA.id).lean())?.stockQuantity).toBe(10);
    expect((await Medicine.findById(medB.id).lean())?.stockQuantity).toBe(10);
  });
});
