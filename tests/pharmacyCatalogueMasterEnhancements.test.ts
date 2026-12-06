import crypto from "node:crypto";
import mongoose from "mongoose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { app } from "../index.ts";
import { Encounter } from "../models/Encounter.ts";
import { Location } from "../models/Location.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { Organization } from "../models/Organization.ts";
import { Patient } from "../models/Patient.ts";
import { PharmacyDpcoCeiling } from "../models/PharmacyDpcoCeiling.ts";
import { PharmacyGlobalProduct } from "../models/PharmacyGlobalProduct.ts";
import { Prescription } from "../models/Prescription.ts";
import { ClinicalNote } from "../models/ClinicalNote.ts";
import { PrescriptionSealingService } from "../services/PrescriptionSealingService.ts";
import { Role } from "../models/Role.ts";
import { User } from "../models/User.ts";
import { createAuthSession } from "../utilities/helpers.ts";
import { checkDpcoCeiling } from "../services/PharmacyDpcoService.ts";
import { pharmacyRetailFixture } from "./helpers/pharmacyRetailFixture.ts";
import { pharmacyTaxFixture } from "./helpers/pharmacyTaxFixture.ts";

const uid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);

beforeAll(async () => {
  await app.ready();
  await Promise.all(Object.values(mongoose.models).map(m => m.init()));
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function createPharmacyStaff(organizationId: string, locationId: string, permissions: string[]) {
  const roleName = `role_${uid()}`;
  await Role.create({ organizationId, name: roleName, permissions });
  const user = await User.create({ name: "Staff", email: `${uid()}@example.test`, role: roleName });
  await OrgMember.create({ organizationId, userId: user.id, role: roleName, locationAccess: { mode: "selected", locationIds: [locationId] } });
  const session = await createAuthSession({ id: user.id, role: roleName, email: user.email!, organization_id: organizationId });
  return { user, headers: { authorization: `Bearer ${session.accessToken}` } };
}

describe("Shared medicine catalogue, product master, DPCO & regulatory compliance enhancements", () => {
  it("flags 12% GST on Chapter 30 HSN w.e.f. 2025-09-22 per CBIC Notification 9/2025 without warning pre-2025-09-22 rates", async () => {
    const f = await pharmacyRetailFixture([
      "MANAGE_ORGANIZATION",
      "MANAGE_MEDICINES",
      "PHARMACY_VIEW_STOCK",
      "PHARMACY_SELL",
    ]);

    const medRes = await app.inject({
      method: "POST",
      url: "/api/medicines",
      headers: f.headers,
      payload: {
        locationId: f.locationId,
        name: `Amoxyclav ${uid()}`,
        genericName: "Amoxicillin + Clavulanic Acid",
        composition: "Amoxicillin 500mg + Clavulanic Acid 125mg",
        marketer: "Ekavyu Pharma Marketing",
        manufacturer: "Ekavyu Labs",
        strength: "625mg",
        category: "tablet",
        scheduleType: "otc",
        price: 20,
        reorderLevel: 10,
        barcodes: [],
        unitDefinition: { baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
      },
    });
    expect(medRes.statusCode, medRes.body).toBe(201);
    const createdId = medRes.json().data.id;

    // Duplicate uncoded catalogue identity at same branch must be rejected 409
    const dupRes = await app.inject({
      method: "POST",
      url: "/api/medicines",
      headers: f.headers,
      payload: {
        locationId: f.locationId,
        name: medRes.json().data.name,
        genericName: "Amoxicillin + Clavulanic Acid",
        manufacturer: "Ekavyu Labs",
        marketer: "Ekavyu Pharma Marketing",
        strength: "625mg",
        category: "tablet",
        price: 20,
        reorderLevel: 10,
        barcodes: [],
        unitDefinition: { baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
      },
    });
    expect(dupRes.statusCode).toBe(409);

    // Pre-2025-09-22 historical 12% GST on 3004 produces no post-Sept advisory
    const histTax = await app.inject({
      method: "PUT",
      url: `/api/pharmacy/medicines/${createdId}/tax-classification`,
      headers: f.headers,
      payload: {
        expectedRevision: 0,
        hsnCode: "30049099",
        unitCode: "TAB",
        gstRate: 12,
        treatment: "taxable",
        effectiveFrom: "2024-06-01",
        reviewReference: "HIST-12PCT",
      },
    });
    expect(histTax.statusCode, histTax.body).toBe(200);
    expect(histTax.json().data.gstRateAdvisory).toBeUndefined();

    // Post-2025-09-22 12% GST on HSN 3004 returns Notification 9/2025 advisory
    const currTax = await app.inject({
      method: "PUT",
      url: `/api/pharmacy/medicines/${createdId}/tax-classification`,
      headers: f.headers,
      payload: {
        expectedRevision: 1,
        hsnCode: "30049099",
        unitCode: "TAB",
        gstRate: 12,
        treatment: "taxable",
        effectiveFrom: "2025-10-01",
        reviewReference: "REV-TEST-12",
      },
    });
    expect(currTax.statusCode, currTax.body).toBe(200);
    expect(currTax.json().data.gstRateAdvisory).toContain("12% to 5%");
  });

  it("enforces strength/form-specific NPPA DPCO ceiling (GST-inclusive MRP check), deactivates superseded & deleted ceilings, and enforces RBAC", async () => {
    const f = await pharmacyRetailFixture([
      "MANAGE_ORGANIZATION",
      "MANAGE_MEDICINES",
      "MANAGE_PHARMACY_INVENTORY",
      "PHARMACY_MANAGE_CATALOG",
      "PHARMACY_VIEW_STOCK",
      "PHARMACY_SELL",
      "PHARMACY_SELL_WHOLESALE",
      "PHARMACY_COLLECT_PAYMENT",
      "PHARMACY_VIEW_COST",
    ]);
    await Location.updateOne(
      { _id: f.locationId },
      { $set: { pharmacyCapability: { enabled: true, retailEnabled: true, wholesaleEnabled: true, inventoryMode: "tracked", revision: 1 } } },
    );
    const cashier = await createPharmacyStaff(f.organizationId, f.locationId, ["PHARMACY_SELL", "PHARMACY_VIEW_STOCK"]);

    const generic = `Glimepiride Test ${uid()}`;
    const dpco1 = await app.inject({
      method: "POST",
      url: "/api/pharmacy/dpco-ceilings",
      headers: f.headers,
      payload: {
        locationId: f.locationId,
        genericName: generic,
        strength: "2mg",
        dosageForm: "tablet",
        ceilingPricePaise: 400, // INR 4.00 excl. GST -> max INR 4.20 incl 5% GST
        gstRatePercent: 5,
        notificationRef: "S.O. TEST-1",
        effectiveFrom: "2025-10-01",
      },
    });
    expect(dpco1.statusCode, dpco1.body).toBe(201);
    const ceiling1Id = dpco1.json().data.id;

    // Adding non-matching strength (1mg) is not blocked by 2mg ceiling
    const check1mg = await checkDpcoCeiling({
      organizationId: f.organizationId,
      genericName: generic,
      strength: "1mg",
      dosageForm: "tablet",
      unitSellingPaiseInclTax: 600,
      gstRatePercent: 5,
    });
    expect(check1mg.violated).toBe(false);

    // Creating 2mg tablet above INR 4.20 incl GST is rejected 409
    const blockedCreate = await app.inject({
      method: "POST",
      url: "/api/medicines",
      headers: f.headers,
      payload: {
        locationId: f.locationId,
        name: `Glim-2 ${uid()}`,
        genericName: generic,
        strength: "2mg",
        category: "tablet",
        price: 5.0, // 500 paise > 420 paise maxWithGstPaise
        hsnCode: "30049099",
        gstRate: 5,
        barcodes: ["890999888001"],
        unitDefinition: { baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
      },
    });
    expect(blockedCreate.statusCode).toBe(409);

    // Quick-create counter product above DPCO ceiling is also rejected 409
    const blockedQuick = await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales/quick-product",
      headers: { ...f.headers, "idempotency-key": crypto.randomUUID() },
      payload: {
        locationId: f.locationId,
        name: `Quick Glim-2 ${uid()}`,
        genericName: generic,
        strength: "2mg",
        category: "tablet",
        price: 4.5,
        hsnCode: "30049099",
        gstRate: 5,
        taxTreatment: "taxable",
        unitDefinition: { baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
      },
    });
    expect(blockedQuick.statusCode).toBe(409);

    // Upserting revised DPCO ceiling for same generic+strength+form+date deactivates prior ceiling and updates allowed limit
    const dpco2 = await app.inject({
      method: "POST",
      url: "/api/pharmacy/dpco-ceilings",
      headers: f.headers,
      payload: {
        locationId: f.locationId,
        genericName: generic,
        strength: "2mg",
        dosageForm: "tablet",
        ceilingPricePaise: 500, // max 525 paise incl 5% GST
        gstRatePercent: 5,
        notificationRef: "S.O. TEST-2",
        effectiveFrom: "2025-10-01",
      },
    });
    expect(dpco2.statusCode).toBe(201);
    const oldRow = await PharmacyDpcoCeiling.findById(ceiling1Id).lean();
    expect(oldRow?.active).toBe(false);

    // Cashier cannot delete DPCO ceiling (403); admin can (200)
    const delDenied = await app.inject({
      method: "DELETE",
      url: `/api/pharmacy/dpco-ceilings/${dpco2.json().data.id}?locationId=${f.locationId}`,
      headers: cashier.headers,
    });
    expect(delDenied.statusCode).toBe(403);

    const listRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/dpco-ceilings?locationId=${f.locationId}&search=${encodeURIComponent(generic)}&limit=1`,
      headers: f.headers,
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().data.items.length).toBe(1);

    const delOk = await app.inject({
      method: "DELETE",
      url: `/api/pharmacy/dpco-ceilings/${dpco2.json().data.id}?locationId=${f.locationId}`,
      headers: f.headers,
    });
    expect(delOk.statusCode).toBe(200);
    const checkAfterDelete = await checkDpcoCeiling({
      organizationId: f.organizationId,
      genericName: generic,
      strength: "2mg",
      dosageForm: "tablet",
      unitSellingPaiseInclTax: 600,
    });
    expect(checkAfterDelete.violated).toBe(false);
  });

  it("supports compact hyphen/space search, server barcode suggest, reviewStatus queue, reference drift, paginated alternatives, and Rule 65(11A) dispense guard", async () => {
    const f = await pharmacyRetailFixture([
      "MANAGE_ORGANIZATION",
      "MANAGE_MEDICINES",
      "MANAGE_PHARMACY_INVENTORY",
      "PHARMACY_MANAGE_CATALOG",
      "PHARMACY_VIEW_STOCK",
      "PHARMACY_SELL",
      "PHARMACY_DISPENSE",
      "PHARMACY_IMPORT",
      "VIEW_EHR",
    ]);
    await Location.updateOne(
      { _id: f.locationId },
      { $set: { pharmacyCapability: { enabled: true, retailEnabled: true, wholesaleEnabled: true, inventoryMode: "tracked", revision: 1 } } },
    );

    // Suggest collision-free barcode via server endpoint
    const suggestRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/barcodes/assign",
      headers: f.headers,
      payload: { locationId: f.locationId, mode: "suggest" },
    });
    expect(suggestRes.statusCode, suggestRes.body).toBe(200);
    expect(suggestRes.json().data.barcode).toMatch(/^EKV\d{8}$/);

    // Global CDCI entry with marketer & composition: CDCI adoption must NOT copy GST/HSN
    const gProd = await PharmacyGlobalProduct.create({
      provider: "cdci",
      sourceId: `CDCI-${uid()}`,
      name: "Dolo-650 Tablet",
      genericName: "Paracetamol",
      composition: "Paracetamol IP 650 mg",
      strength: "650mg",
      dosageForm: "Tablet",
      manufacturer: "Micro Labs",
      marketer: "Micro Labs Marketing",
      barcodes: ["8901234500650"],
      active: true,
      revision: 1,
      source: {
        release: "2026-11",
        reference: "CDCI",
        licenceSha256: "a".repeat(64),
        reviewReference: "TEST-ONLY",
        fileSha256: "b".repeat(64),
        rowSha256: "c".repeat(64),
        importedAt: new Date(),
      },
    });

    const adoptRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/catalogue/global/${gProd.id}/adopt`,
      headers: f.headers,
      payload: {
        locationId: f.locationId,
        expectedRevision: 1,
        sellingPricePaise: 300,
        category: "tablet",
        unitDefinition: { baseUnit: "tablet", packUnit: "strip", unitsPerPack: 15 },
        confirmedIdentity: true,
      },
    });
    expect(adoptRes.statusCode, adoptRes.body).toBe(200);
    const adoptedMed = adoptRes.json().data.medicine;
    expect(adoptedMed.composition).toBe("Paracetamol IP 650 mg");
    expect(adoptedMed.marketer).toBe("Micro Labs Marketing");
    expect(adoptedMed.dispensingRevision).toBe(0);
    expect(adoptedMed.taxRevision).toBe(0);

    // Compact search "dolo650" matches "Dolo-650 Tablet"
    const searchRes = await app.inject({
      method: "GET",
      url: `/api/medicines?locationId=${f.locationId}&search=dolo650&reviewStatus=pending_tax`,
      headers: f.headers,
    });
    expect(searchRes.statusCode).toBe(200);
    const items = searchRes.json().data as any[];
    expect(items.some(m => m.id === adoptedMed.id)).toBe(true);

    // Incrementing global product revision triggers referenceStatus = "reference_updated" & reference_drift filter
    await PharmacyGlobalProduct.updateOne({ _id: gProd._id }, { $inc: { revision: 1 } });
    const driftRes = await app.inject({
      method: "GET",
      url: `/api/medicines?locationId=${f.locationId}&reviewStatus=reference_drift`,
      headers: f.headers,
    });
    expect(driftRes.statusCode).toBe(200);
    const driftRow = (driftRes.json().data as any[]).find(m => m.id === adoptedMed.id);
    expect(driftRow).toBeTruthy();
    expect(driftRow.referenceStatus).toBe("reference_updated");
    expect(driftRow.latestGlobalRevision).toBe(2);

    // Create 30 deleted/inactive generic matches + 1 active same-salt tablet -> alternatives still returns the active match
    const baseMed = await Medicine.create({
      locationId: f.locationId,
      name: "Pcm Source 650",
      genericName: "Paracetamol",
      strength: "650mg",
      category: "tablet",
      price: 2,
      stockQuantity: 10,
      unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
      scheduleType: "schedule_g",
      dispensingRevision: 1,
      dispensingReview: { scheduleType: "schedule_g", confirmedAt: new Date(), confirmedBy: f.user.id, reviewReference: "REV-G" },
    });
    await pharmacyTaxFixture(f.locationId, [baseMed.id], f.user.id);

    const bulkNoise = Array.from({ length: 30 }, (_, idx) => ({
      locationId: f.locationId,
      name: `Noise Deleted ${idx}`,
      genericName: "Paracetamol",
      strength: "650mg",
      category: "tablet",
      price: 2,
      stockQuantity: 10,
      deletedAt: new Date(),
    }));
    await Medicine.insertMany(bulkNoise);
    const activeAlt = await Medicine.create({
      locationId: f.locationId,
      name: "Calpol 650 Alt",
      genericName: "Paracetamol",
      strength: "650mg",
      category: "tablet",
      price: 2.5,
      stockQuantity: 20,
      unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
      scheduleType: "otc",
      dispensingRevision: 1,
      dispensingReview: { scheduleType: "otc", confirmedAt: new Date(), confirmedBy: f.user.id, reviewReference: "REV-OTC" },
    });

    await MedicineBatch.create({
      medicineId: activeAlt._id,
      organizationId: f.organizationId,
      locationId: f.locationId,
      batchNumber: "ALT-LOT-1",
      expiryDate: new Date("2099-12-31"),
      quantity: 20,
      purchaseCost: 1.5,
      sellingPrice: 2.5,
      mrp: 3,
    });
    await pharmacyTaxFixture(f.locationId, [activeAlt.id], f.user.id);

    const altRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/medicines/${baseMed.id}/alternatives?locationId=${f.locationId}`,
      headers: f.headers,
    });
    expect(altRes.statusCode, altRes.body).toBe(200);
    expect(altRes.json().data.items.some((r: any) => r.id === activeAlt.id)).toBe(true);
    expect(altRes.json().data.basis).toContain("65(11A)");

    // Ordinary counter products include reviewed "otc" and "schedule_g"
    const counterRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/sales/products?locationId=${f.locationId}&search=Calpol`,
      headers: f.headers,
    });
    expect(counterRes.statusCode).toBe(200);
    expect(counterRes.json().data.items.some((r: any) => r.id === activeAlt.id && r.eligible === true)).toBe(true);

    // Rule 65(11A): clinical dispense rejects substituting another medicine even on "general"/"otc"
    const patient = await Patient.create({ organizationId: f.organizationId, name: "Rx Patient", phone: "9000011111" });
    const doctor = await User.create({ name: "Dr Rx", email: `${uid()}@example.test`, role: "doctor" });
    const enc = await Encounter.create({ organizationId: f.organizationId, locationId: f.locationId, patientId: patient.id, doctorId: doctor.id, status: "completed" });
    const rx = await Prescription.create({
      organizationId: f.organizationId,
      locationId: f.locationId,
      encounterId: enc.id,
      patientId: patient.id,
      doctorId: doctor.id,
      medicineId: baseMed._id,
      medicineName: baseMed.name,
      dosage: "1-0-1",
      frequency: "Daily",
      duration: "5 days",
      authorizedQuantity: 2,
      authorizedBaseUnit: "tablet",
      suppliedQuantity: 0,
    });
    await PrescriptionSealingService.sealPrescription(rx.id, doctor.id);

    await MedicineBatch.create({
      medicineId: adoptedMed._id || adoptedMed.id,
      organizationId: f.organizationId,
      locationId: f.locationId,
      batchNumber: "ADOPT-LOT-1",
      expiryDate: new Date("2099-12-31"),
      quantity: 20,
      purchaseCost: 2,
      sellingPrice: 3,
      mrp: 4,
    });
    await Medicine.updateOne({ _id: adoptedMed.id }, { $set: { stockQuantity: 20 } });
    const unrevRx = await Prescription.create({
      organizationId: f.organizationId,
      locationId: f.locationId,
      encounterId: enc.id,
      patientId: patient.id,
      doctorId: doctor.id,
      medicineId: adoptedMed.id,
      medicineName: adoptedMed.name,
      dosage: "1-0-1",
      frequency: "Daily",
      duration: "3 days",
      authorizedQuantity: 2,
      authorizedBaseUnit: "tablet",
      suppliedQuantity: 0,
    });
    await PrescriptionSealingService.sealPrescription(unrevRx.id, doctor.id);

    await ClinicalNote.create({
      organizationId: f.organizationId,
      locationId: f.locationId,
      patientId: patient.id,
      encounterId: enc.id,
      doctorId: doctor.id,
      subjective: { chiefComplaint: "Fever" },
      status: "signed",
      plan: { prescriptionIds: [rx.id, unrevRx.id] },
      signature: { signerId: doctor.id, signerName: "Dr Rx", signedAt: new Date() },
    });

    const subRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/dispense",
      headers: { ...f.headers, "idempotency-key": crypto.randomUUID() },
      payload: {
        patientId: patient.id,
        doctorId: doctor.id,
        encounterId: enc.id,
        locationId: f.locationId,
        prescriptionIds: [rx.id],
        items: [{ medicineId: activeAlt.id, quantity: 2 }],
        prescriptionAllocations: [{ prescriptionId: rx.id, medicineId: activeAlt.id, quantity: 2, expectedFulfillmentRevision: 0, expectedRemainingQuantity: 2 }],
      },
    });
    expect([400, 409]).toContain(subRes.statusCode);
    expect(subRes.json().message).toMatch(/Rule 65\(11A\)|prescribed|does not match/i);

    // Unreviewed adopted global product (dispensingRevision === 0) is also blocked from clinical dispense
    const unrevDispense = await app.inject({
      method: "POST",
      url: "/api/pharmacy/dispense",
      headers: { ...f.headers, "idempotency-key": crypto.randomUUID() },
      payload: {
        patientId: patient.id,
        doctorId: doctor.id,
        encounterId: enc.id,
        locationId: f.locationId,
        prescriptionIds: [unrevRx.id],
        items: [{ medicineId: adoptedMed.id, quantity: 2 }],
        prescriptionAllocations: [{ prescriptionId: unrevRx.id, medicineId: adoptedMed.id, quantity: 2, expectedFulfillmentRevision: 0, expectedRemainingQuantity: 2 }],
      },
    });
    expect([400, 409]).toContain(unrevDispense.statusCode);
    expect(unrevDispense.json().message).toMatch(/review|dispensing/i);
  });
});
