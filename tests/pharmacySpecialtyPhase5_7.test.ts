import crypto from "node:crypto";
import mongoose from "mongoose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { app } from "../index.ts";
import { CashierShift } from "../models/CashierShift.ts";
import { Location } from "../models/Location.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { Organization } from "../models/Organization.ts";
import { PharmacyExternalPrescription } from "../models/PharmacyExternalPrescription.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyProfessionalReview } from "../models/PharmacyProfessionalReview.ts";
import { PharmacyScheduleXRecord } from "../models/PharmacyScheduleXRecord.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { Role } from "../models/Role.ts";
import { User } from "../models/User.ts";
import { encryptField } from "../utilities/cryptoEnvelope.ts";
import * as storage from "../utilities/r2.ts";
import { createAuthSession } from "../utilities/helpers.ts";
import { withTransaction } from "../utilities/transaction.ts";
import { lotExpiry } from "../utilities/pharmacyLot.ts";
import { prepareRestrictedSupply, recordRestrictedSupply } from "../services/PharmacyRestrictedSupply.ts";

const uid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);

beforeAll(async () => {
  await app.ready();
  await Promise.all(Object.values(mongoose.models).map(m => m.init()));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function setupOrg() {
  const organizationId = (
    await Organization.create({ name: `Specialty Org ${uid()}`, city: "Ahmedabad", countryCode: "IN", currency: "INR" })
  ).id;
  const locationId = (
    await Location.create({
      organizationId,
      name: "Specialty Branch",
      city: "Ahmedabad",
      facilityType: "pharmacy",
      pharmacyCapability: { enabled: true, retailEnabled: true, wholesaleEnabled: true, inventoryMode: "tracked", revision: 1 },
    })
  ).id;
  const permissions = [
    "MANAGE_ORGANIZATION",
    "MANAGE_MEDICINES",
    "MANAGE_PHARMACY_INVENTORY",
    "PHARMACY_VIEW_PURCHASES",
    "PHARMACY_MANAGE_PURCHASES",
    "PHARMACY_MANAGE_CATALOG",
    "PHARMACY_VIEW_SALES",
    "PHARMACY_SELL",
    "PHARMACY_DISPENSE_RESTRICTED",
    "PHARMACY_COLLECT_PAYMENT",
    "PHARMACY_ADJUST_STOCK",
    "PHARMACY_SELL_WHOLESALE",
    "PHARMACY_VIEW_WHOLESALE",
    "PHARMACY_MANAGE_B2B_PARTIES",
    "PHARMACY_VIEW_STOCK",
  ];
  const roleName = `spec_role_${uid()}`;
  await Role.create({ organizationId, name: roleName, permissions });
  const user = await User.create({
    name: "Specialty Tester",
    email: `spec_${uid()}@example.com`,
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
    registration: "regular",
    legalName: "Specialty Pharmacy",
    gstin: "24AABCU9603R1ZM",
    stateCode: "24",
    address: "100 MG Road",
    city: "Ahmedabad",
    pincode: "380001",
    drugLicenceNumbers: ["GJ-20F-100"],
    wholesaleDrugLicenceNumbers: ["GJ-20B-100", "GJ-20G-100"],
    drugLicences: [
      { formType: "20", number: "GJ-20-100", validUntil: "2030-12-31", stateCode: "24", status: "active" },
      { formType: "21", number: "GJ-21-100", validUntil: "2030-12-31", stateCode: "24", status: "active" },
      { formType: "20B", number: "GJ-20B-100", validUntil: "2030-12-31", stateCode: "24", status: "active" },
      { formType: "21B", number: "GJ-21B-100", validUntil: "2030-12-31", stateCode: "24", status: "active" },
      { formType: "20F", number: "GJ-20F-100", validUntil: "2030-12-31", stateCode: "24", status: "active" },
      { formType: "20G", number: "GJ-20G-100", validUntil: "2030-12-31", stateCode: "24", status: "active" },
    ],
    authorisedSignatory: "Specialty Signatory",
    reviewReference: "REV-SPEC-1",
    minimumHsnDigits: 6,
    electronicReportingRequired: false,
    pricesIncludeTax: true,
    confirmedAt: new Date(),
    confirmedBy: user._id,
    revision: 1,
  });

  await PharmacyProfessionalReview.create({
    organizationId,
    locationId,
    userId: user.id,
    profession: "pharmacist",
    registrationNumber: "GJ-SPEC-PH-1",
    council: "Gujarat Pharmacy Council",
    address: "100 MG Road, Ahmedabad",
    reviewReference: "REV-SPEC-PH-1",
    validUntil: new Date("2030-12-31"),
    active: true,
    revision: 1,
    confirmedBy: user.id,
    confirmedAt: new Date(),
  });

  return { organizationId, locationId, userId: user.id, token: session.accessToken };
}

describe("Phase 5 & 7 Specialty Pharmacy Workflows", () => {
  it("compounding BOM blocks unvalidated formulas and produces traceable batches when professionally validated", async () => {
    const ctx = await setupOrg();
    const auth = { authorization: `Bearer ${ctx.token}` };

    const rawMed = await Medicine.create({
      locationId: ctx.locationId,
      name: `Base Cream ${uid()}`,
      genericName: "Emulsifying Ointment",
      category: "ointment",
      price: 50,
      stockQuantity: 10,
      unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
    });
    await MedicineBatch.create({
      organizationId: ctx.organizationId,
      locationId: ctx.locationId,
      medicineId: rawMed._id,
      batchNumber: "RAW-01",
      expiryDate: new Date("2028-12-31"),
      quantity: 10,
      sellingPrice: 50,
      purchaseCost: 20,
      receiptKind: "receipt",
      status: "active",
    });

    const finishedMed = await Medicine.create({
      locationId: ctx.locationId,
      name: `Compounded Cream ${uid()}`,
      genericName: "Custom Compound",
      category: "ointment",
      price: 200,
      stockQuantity: 0,
      unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
    });

    const unvalRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/specialty/compounding",
      headers: auth,
      payload: {
        locationId: ctx.locationId,
        formulaName: "Unvalidated Formula",
        finishedMedicineId: finishedMed.id,
        beyondUseHours: 48,
        ingredients: [{ medicineId: rawMed.id, qtyPerBatch: 3 }],
        validated: false,
      },
    });
    expect(unvalRes.statusCode).toBe(201);

    const blockedProd = await app.inject({
      method: "POST",
      url: `/api/pharmacy/specialty/compounding/${unvalRes.json().data._id}/produce`,
      headers: auth,
      payload: { locationId: ctx.locationId, batchNumber: "CMP-BLK", producedQty: 1 },
    });
    expect(blockedProd.statusCode).toBe(409);

    const valRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/specialty/compounding",
      headers: auth,
      payload: {
        locationId: ctx.locationId,
        formulaName: "Approved Hydrocortisone Compound",
        finishedMedicineId: finishedMed.id,
        beyondUseHours: 72,
        ingredients: [{ medicineId: rawMed.id, qtyPerBatch: 3 }],
        validated: true,
        validatedByRef: "RPh-GJ-9981",
      },
    });
    expect(valRes.statusCode).toBe(201);

    const prodRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/specialty/compounding/${valRes.json().data._id}/produce`,
      headers: auth,
      payload: { locationId: ctx.locationId, batchNumber: "CMP-2026-01", producedQty: 2 },
    });
    expect(prodRes.statusCode).toBe(201);
    expect(prodRes.json().data.rawLotAllocations[0].quantity).toBe(6);
    expect((await Medicine.findById(rawMed.id).lean())?.stockQuantity).toBe(4);
    expect((await Medicine.findById(finishedMed.id).lean())?.stockQuantity).toBe(2);
  });

  it("blocks unvalidated radiopharmacy dispensing, allows validated, and records LTC cycles & Schedule X retail Rx custody", async () => {
    const ctx = await setupOrg();
    const auth = { authorization: `Bearer ${ctx.token}` };

    const radioMed = await Medicine.create({
      locationId: ctx.locationId,
      name: `FDG F-18 ${uid()}`,
      genericName: "Fludeoxyglucose",
      category: "injection",
      price: 5000,
      stockQuantity: 5,
      unitDefinition: { version: 1, baseUnit: "ml", packUnit: "vial", unitsPerPack: 10 },
      specialtyProfile: {
        mode: "radiopharmacy",
        isotopeHalfLifeHours: 1.83,
        initialActivityMbq: 370,
        professionalValidation: { validated: false },
      },
    });

    await expect(
      withTransaction(() => prepareRestrictedSupply(radioMed.id, ctx.locationId, 1, { organizationId: ctx.organizationId })),
    ).rejects.toThrow(/professional and nuclear-pharmacy validation/i);

    const profRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/specialty/medicines/${radioMed.id}/profile`,
      headers: auth,
      payload: {
        locationId: ctx.locationId,
        mode: "radiopharmacy",
        isotopeHalfLifeHours: 1.83,
        initialActivityMbq: 370,
        validated: true,
        validatedByRef: "AERB-NUC-2026",
      },
    });
    expect(profRes.statusCode).toBe(200);

    await expect(
      withTransaction(() => prepareRestrictedSupply(radioMed.id, ctx.locationId, 1, { organizationId: ctx.organizationId })),
    ).resolves.toBeNull();

    const ltcRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/specialty/ltc-cycles",
      headers: auth,
      payload: {
        locationId: ctx.locationId,
        residentName: "Resident Sharma",
        residentCode: "LTC-R09",
        cycleNumber: 4,
        cycleDays: 28,
        medicineId: radioMed.id,
        quantity: 28,
      },
    });
    expect(ltcRes.statusCode).toBe(201);

    vi.spyOn(storage.s3Client, "send").mockResolvedValue({} as never);
    vi.stubEnv("R2_BUCKET_NAME", "test-only-fake-bucket");
    vi.stubEnv("PHARMACY_CONTROLLED_WORKFLOWS_ENABLED", "true");
    await Location.updateOne(
      { _id: ctx.locationId },
      {
        $set: {
          "pharmacyCapability.scheduleXEnabled": true,
          "pharmacyCapability.controlledQualification": {
            reviewReference: "QUAL-SPEC-1",
            verifiedAt: new Date(),
            verifiedBy: ctx.userId,
          },
        },
      },
    );

    const sxMed = await Medicine.create({
      locationId: ctx.locationId,
      name: `Ketamine 50mg ${uid()}`,
      genericName: "Ketamine",
      category: "injection",
      scheduleType: "schedule_x",
      dispensingRevision: 1,
      dispensingReview: { scheduleType: "schedule_x", confirmedAt: new Date(), confirmedBy: ctx.userId, reviewReference: "DISP-KT-1" },
      price: 120,
      stockQuantity: 10,
      unitDefinition: { version: 1, baseUnit: "ml", packUnit: "ampoule", unitsPerPack: 2 },
    });

    const extRx = await PharmacyExternalPrescription.create({
      organizationId: ctx.organizationId,
      locationId: ctx.locationId,
      sourceKey: crypto.randomUUID(),
      evidenceCiphertext: encryptField(JSON.stringify({
        reference: "RX-SPEC-KT",
        issuedOn: new Date().toISOString().slice(0, 10),
        patientName: "Patient Patel",
        patientAddress: "Navrangpura, Ahmedabad",
        prescriberName: "Dr. Patel",
        prescriberAddress: "Navrangpura Clinic, Ahmedabad",
        prescriberRegistration: "MCI-4412",
        prescriberCouncil: "Gujarat Medical Council",
        prescriberReviewReference: "REV-RMP-KT",
        sourceReference: "Retained signed Schedule X Rx",
        products: [{ medicineId: sxMed.id, name: sxMed.name, baseUnit: "ml" }],
        lines: [{ medicineId: sxMed.id, quantity: 4, supplied: 0, expectedUnitVersion: 1, expectedDispensingRevision: 1, instructions: "1 amp" }],
      })),
      reviewedBy: ctx.userId,
      reviewedAt: new Date(),
      validUntil: new Date("2030-12-31"),
      revision: 0,
      status: "approved",
      supplies: [],
    });
    const up = await app.inject({
      method: "POST",
      remoteAddress: "127.11.0.1",
      url: `/api/pharmacy/external-prescriptions/${extRx.id}/files`,
      headers: { ...auth, "idempotency-key": `spec-kt-${uid()}` },
      payload: {
        locationId: ctx.locationId,
        name: "ketamine-rx.pdf",
        contentType: "application/pdf",
        base64Data: Buffer.from("%PDF-1.4\nSigned Ketamine Rx\n%%EOF").toString("base64"),
        confirmed: true,
      },
    });
    expect(up.statusCode, up.body).toBe(201);

    await withTransaction(async () => {
      const prepared = await prepareRestrictedSupply(sxMed.id, ctx.locationId, 1, {
        organizationId: ctx.organizationId,
        invoiceId: new mongoose.Types.ObjectId(),
        dispensedBy: ctx.userId,
        vaultCustodyVerified: true,
        externalPrescriptionId: extRx.id,
        externalPrescriptionRevision: 0,
        prescriptionCopyRef: "RX-DUP-2026-55",
      });
      await recordRestrictedSupply(prepared, [{ batchNumber: "SX-SPEC-1", expiryDate: new Date("2030-12-31"), quantity: 1 }]);
    });
    expect(await PharmacyScheduleXRecord.countDocuments({ organizationId: ctx.organizationId, channel: "retail" })).toBe(1);
  });

  it("executes HTTP E2E for cold-chain excursion quarantine and retail/wholesale Schedule X checkout with fail-closed gates", async () => {
    const ctx = await setupOrg();
    const auth = { authorization: `Bearer ${ctx.token}` };
    const drawer = await CashierShift.create({
      kind: "drawer",
      organizationId: ctx.organizationId,
      organizationName: "Specialty Pharmacy",
      locationId: ctx.locationId,
      locationName: "Specialty Branch",
      timezone: "Asia/Kolkata",
      cashierId: ctx.userId,
      cashierName: "Specialty Tester",
      shiftDate: new Date().toISOString().slice(0, 10),
      collectionBasis: "drawer_v1",
      drawerCode: "DRWSX1",
      currency: "INR",
      openingFloatPaise: 0,
      startedAt: new Date(),
      status: "active",
    });

    const sxMed = await Medicine.create({
      locationId: ctx.locationId,
      name: `Morphine Amp ${uid()}`,
      genericName: "Morphine",
      category: "injection",
      scheduleType: "schedule_x",
      dispensingRevision: 1,
      dispensingReview: { confirmedAt: new Date(), confirmedBy: ctx.userId, reviewReference: "DISP-SX-1", scheduleType: "schedule_x" },
      hsnCode: "300490",
      gstRate: 12,
      taxRevision: 1,
      taxClassification: { confirmedAt: new Date(), confirmedBy: ctx.userId, reviewReference: "TAX-SX-1", hsnCode: "300490", unitCode: "AMP", gstRate: 12, treatment: "taxable" },
      price: 100,
      wholesalePricing: { defaultRatePaise: 8000, ptrPaise: 8000 },
      stockQuantity: 10,
      stockRevision: 0,
      unitDefinition: { version: 1, baseUnit: "ml", packUnit: "box", unitsPerPack: 5 },
      specialtyProfile: { mode: "veterinary", species: "Canine", withdrawalPeriodDays: 7, professionalValidation: { validated: true } },
    });

    const expirySx = lotExpiry({ precision: "month", value: "2029-12" }, "Asia/Kolkata");
    const sxBatch = await MedicineBatch.create({
      organizationId: ctx.organizationId,
      locationId: ctx.locationId,
      medicineId: sxMed._id,
      batchNumber: "SX-LOT-1",
      expiryDate: expirySx.cutoff,
      expirySnapshot: expirySx,
      lotVersion: 1,
      receiptLineId: `line_${uid()}`,
      receiptKind: "receipt",
      receivedAt: new Date(),
      receivedQuantity: 10,
      quantity: 10,
      costBasis: { totalPaise: 60000, receivedBaseUnits: 10, currency: "INR" },
      sellingPrice: 100,
      sellingPricePaise: 10000,
      mrp: 120,
      mrpPaise: 12000,
      ptrPaise: 8000,
      purchaseCost: 60,
      hsnCode: "300490",
      gstRate: 12,
      unitSnapshot: { version: 1, baseUnit: "ml", packUnit: "box", unitsPerPack: 5 },
      status: "active",
    });

    const coldMed = await Medicine.create({
      locationId: ctx.locationId,
      name: `Insulin Cold ${uid()}`,
      genericName: "Insulin",
      category: "injection",
      price: 300,
      stockQuantity: 5,
      unitDefinition: { version: 1, baseUnit: "ml", packUnit: "vial", unitsPerPack: 5 },
    });
    const coldBatch = await MedicineBatch.create({
      organizationId: ctx.organizationId,
      locationId: ctx.locationId,
      medicineId: coldMed._id,
      batchNumber: "COLD-LOT-2",
      expiryDate: new Date("2029-12-31"),
      quantity: 5,
      sellingPrice: 100,
      mrp: 120,
      purchaseCost: 60,
      receiptKind: "receipt",
      status: "active",
    });

    const coldRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/batches/${coldBatch.id}/cold-chain-excursion`,
      headers: auth,
      payload: { locationId: ctx.locationId, temperatureCelsius: 14.5, minAllowedCelsius: 2, maxAllowedCelsius: 8, notes: "Freezer alarm" },
    });
    expect(coldRes.statusCode, coldRes.body).toBe(200);
    expect(coldRes.json().data.outOfRange).toBe(true);
    expect(coldRes.json().data.status).toBe("quarantined");
    const updatedCold = await MedicineBatch.findById(coldBatch.id).lean();
    expect(updatedCold?.coldChainExcursions?.[0]?.recordedTempC).toBe(14.5);

    const searchRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/sales/products?locationId=${ctx.locationId}&search=Morphine`,
      headers: auth,
    });
    expect(searchRes.statusCode).toBe(200);
    expect(searchRes.json().data.items[0].scheduleType).toBe("schedule_x");
    expect(searchRes.json().data.items[0].specialtyProfile.withdrawalPeriodDays).toBe(7);

    vi.spyOn(storage.s3Client, "send").mockResolvedValue({} as never);
    vi.stubEnv("R2_BUCKET_NAME", "test-only-fake-bucket");
    const plainLine = [{ lineId: "line_e2e_1", medicineId: sxMed.id, quantity: 1, expectedUnitVersion: 1, discountPaise: 0 }];
    // Walk-in POS counter ALWAYS rejects Schedule X (no client vaultCustodyVerified bypass)
    const blockedWalkInQuote = await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales/quote",
      headers: auth,
      payload: {
        locationId: ctx.locationId,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        scheduleXControl: { vaultCustodyVerified: true, prescriptionCopyRef: "RX-BYPASS-TRY" },
        lines: plainLine,
      },
    });
    expect(blockedWalkInQuote.statusCode).toBe(409);

    // Qualified external Rx flow still fails closed when env/branch gate is disabled
    const extRxCreate = await app.inject({
      method: "POST",
      url: "/api/pharmacy/external-prescriptions",
      headers: { ...auth, "idempotency-key": `spec_ext_${uid()}` },
      payload: {
        locationId: ctx.locationId,
        reference: `RX-SPEC-${uid()}`,
        issuedOn: new Date().toISOString().slice(0, 10),
        validUntil: "2030-12-31",
        patientName: "Patient Menon",
        patientAddress: "14 Navrangpura, Ahmedabad",
        patientPhone: "9876543210",
        prescriberName: "Dr. Menon",
        prescriberAddress: "Menon Clinic, Ahmedabad",
        prescriberRegistration: "KMC-9981",
        prescriberCouncil: "Gujarat Medical Council",
        prescriberReviewReference: "REV-MENON-1",
        sourceReference: "Retained signed Schedule X duplicate",
        reviewConfirmed: true,
        lines: [{ medicineId: sxMed.id, quantity: 2, expectedUnitVersion: 1, expectedDispensingRevision: 1, instructions: "1 ml slow IV" }],
      },
    });
    expect(extRxCreate.statusCode, extRxCreate.body).toBe(409);

    // Qualify server gate + branch scheduleXEnabled -> create Rx, require retained copy before dispensing
    vi.stubEnv("PHARMACY_CONTROLLED_WORKFLOWS_ENABLED", "true");
    await Location.updateOne(
      { _id: ctx.locationId },
      {
        $set: {
          "pharmacyCapability.scheduleXEnabled": true,
          "pharmacyCapability.controlledQualification": {
            reviewReference: "QUAL-SPEC-E2E",
            verifiedAt: new Date(),
            verifiedBy: ctx.userId,
          },
        },
      },
    );
    const qualifiedRxRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/external-prescriptions",
      headers: { ...auth, "idempotency-key": `spec_ext_q_${uid()}` },
      payload: {
        locationId: ctx.locationId,
        reference: `RX-SPEC-${uid()}`,
        issuedOn: new Date().toISOString().slice(0, 10),
        validUntil: "2030-12-31",
        patientName: "Patient Menon",
        patientAddress: "14 Navrangpura, Ahmedabad",
        patientPhone: "9876543210",
        prescriberName: "Dr. Menon",
        prescriberAddress: "Menon Clinic, Ahmedabad",
        prescriberRegistration: "KMC-9981",
        prescriberCouncil: "Gujarat Medical Council",
        prescriberReviewReference: "REV-MENON-1",
        sourceReference: "Retained signed Schedule X duplicate",
        reviewConfirmed: true,
        lines: [{ medicineId: sxMed.id, quantity: 2, expectedUnitVersion: 1, expectedDispensingRevision: 1, instructions: "1 ml slow IV" }],
      },
    });
    expect(qualifiedRxRes.statusCode, qualifiedRxRes.body).toBe(201);
    const extRx = qualifiedRxRes.json().data;

    // Without an uploaded retained copy, quoting & supply must fail closed
    const noFileQuote = await app.inject({
      method: "POST",
      url: "/api/pharmacy/external-prescriptions/quote",
      headers: auth,
      payload: {
        locationId: ctx.locationId,
        externalPrescription: { id: extRx.id, revision: extRx.revision },
        lines: [{ lineId: "ext_sx_1", medicineId: sxMed.id, quantity: 1, expectedUnitVersion: 1 }],
      },
    });
    expect(noFileQuote.statusCode, noFileQuote.body).toBe(409);

    const fileUp = await app.inject({
      method: "POST",
      remoteAddress: "127.11.0.2",
      url: `/api/pharmacy/external-prescriptions/${extRx.id}/files`,
      headers: { ...auth, "idempotency-key": `spec_file_${uid()}` },
      payload: {
        locationId: ctx.locationId,
        name: "menon-schx.pdf",
        contentType: "application/pdf",
        base64Data: Buffer.from("%PDF-1.4\nSigned Menon SchX\n%%EOF").toString("base64"),
        confirmed: true,
      },
    });
    expect(fileUp.statusCode, fileUp.body).toBe(201);

    const extQuote = await app.inject({
      method: "POST",
      url: "/api/pharmacy/external-prescriptions/quote",
      headers: auth,
      payload: {
        locationId: ctx.locationId,
        externalPrescription: { id: extRx.id, revision: extRx.revision },
        lines: [{ lineId: "ext_sx_1", medicineId: sxMed.id, quantity: 1, expectedUnitVersion: 1 }],
      },
    });
    expect(extQuote.statusCode, extQuote.body).toBe(200);
    const extIssueInput = extQuote.json().data.issueInput;

    const extSupply = await app.inject({
      method: "POST",
      url: "/api/pharmacy/external-prescriptions/supply",
      headers: { ...auth, "idempotency-key": `sx_ret_${uid()}` },
      payload: { ...extIssueInput, scheduleXControl: { vaultCustodyVerified: true, prescriptionCopyRef: "RX-DUP-E2E-99" } },
    });
    expect(extSupply.statusCode, extSupply.body).toBe(201);
    expect(drawer._id).toBeDefined();
    expect(await PharmacyScheduleXRecord.countDocuments({ organizationId: ctx.organizationId, channel: "retail" })).toBe(1);

    // Wholesale Schedule X: disable controlled gate -> fail closed without deducting stock
    vi.stubEnv("PHARMACY_CONTROLLED_WORKFLOWS_ENABLED", "false");
    const buyer = await PharmacyParty.create({
      organizationId: ctx.organizationId,
      locationIds: [ctx.locationId],
      name: "Schedule X Licensed Buyer",
      normalizedName: "schedule x licensed buyer",
      kinds: ["customer"],
      customerType: "chemist",
      address: "CG Road, Ahmedabad",
      stateCode: "24",
      gstRegistration: "registered",
      gstin: "24AABCS1111F1Z5",
      licence: { number: "GJ-20G-BUY-1", formType: "20F", validUntil: "2030-12-31", stateCode: "24", status: "active" },
      revision: 0,
      createdBy: ctx.userId,
      updatedBy: ctx.userId,
    });

    const whlLines = [{ lineId: "whl_sx_1", medicineId: sxMed.id, expectedUnitVersion: 1, packs: 0, looseUnits: 1, priceBasis: "ptr", rateUnit: "base", tradeDiscountBps: 0, discountPaise: 0 }];
    const blockedWhl = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: auth,
      payload: { locationId: ctx.locationId, customerId: buyer.id, invoiceDiscountPaise: 0, roundOffPaise: 0, lines: whlLines },
    });
    expect(blockedWhl.statusCode).toBe(409);
    expect(blockedWhl.body).toContain("disabled pending statutory");
    expect(await PharmacyScheduleXRecord.countDocuments({ organizationId: ctx.organizationId, channel: "wholesale" })).toBe(0);
    expect((await MedicineBatch.findById(sxBatch._id))?.quantity).toBe(9);
  });
});
