import crypto from "node:crypto";
import mongoose from "mongoose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { app } from "../index.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { ClinicalNote } from "../models/ClinicalNote.ts";
import { Doctor } from "../models/Doctor.ts";
import { Encounter } from "../models/Encounter.ts";
import { Location } from "../models/Location.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { Organization } from "../models/Organization.ts";
import { Patient } from "../models/Patient.ts";
import { PharmacyNdpsRecord } from "../models/PharmacyNdpsRecord.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyProfessionalReview } from "../models/PharmacyProfessionalReview.ts";
import { PharmacyScheduleXRecord } from "../models/PharmacyScheduleXRecord.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { Prescription } from "../models/Prescription.ts";
import { Role } from "../models/Role.ts";
import { ScheduleH1Register } from "../models/ScheduleH1Register.ts";
import { User } from "../models/User.ts";
import { PrescriptionSealingService } from "../services/PrescriptionSealingService.ts";
import { createAuthSession } from "../utilities/helpers.ts";
import { lotExpiry } from "../utilities/pharmacyLot.ts";
import { publicSlug } from "../utilities/publicLinks.ts";
import * as storage from "../utilities/r2.ts";
import { PharmacyFileCustody } from "../models/PharmacyFileCustody.ts";
import { PharmacyPrescriptionAttachment } from "../models/PharmacyPrescriptionAttachment.ts";

const uid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);

beforeAll(async () => {
  await app.ready();
  await Promise.all(Object.values(mongoose.models).map(m => m.init()));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

interface LicenceSpec {
  formType: "20" | "21" | "20B" | "21B" | "20A" | "21A" | "20F" | "20G" | "ndps_chemist" | "ndps_dealer" | "ndps_rmi";
  number: string;
  validUntil?: string;
  stateCode?: string;
  locationId?: string;
  retentionPaidAt?: string;
  retentionReceiptRef?: string;
  nextRetentionDue?: string;
  continuationKind?: "retention_fee_paid" | "renewal_submitted";
  continuationRef?: string;
  continuationSubmittedOn?: string;
  status?: "active" | "suspended" | "cancelled";
}

async function setupComplianceBranch(opts: {
  workspaceProfile?: "pharmacy" | "clinic";
  stateCode?: string;
  gstin?: string;
  drugLicences?: LicenceSpec[];
  dispensaryMode?: "licensed_pharmacy" | "schedule_k_practitioner";
  medicalPractitionerRegNo?: string;
  inventoryMode?: "tracked" | "billing_only";
  retailEnabled?: boolean;
  wholesaleEnabled?: boolean;
  scheduleXEnabled?: boolean;
  ndpsEnabled?: boolean;
  createTaxProfile?: boolean;
} = {}) {
  const stateCode = opts.stateCode ?? "24";
  const workspaceProfile = opts.workspaceProfile ?? "pharmacy";
  const organizationId = (
    await Organization.create({
      name: `Compliance Branch ${uid()}`,
      city: "Ahmedabad",
      countryCode: "IN",
      currency: "INR",
      workspaceProfile,
    })
  ).id;

  const branchA = (
    await Location.create({
      organizationId,
      name: "Branch Alpha",
      city: "Ahmedabad",
      facilityType: workspaceProfile === "clinic" ? "clinic" : "pharmacy",
      pharmacyCapability: {
        enabled: true,
        retailEnabled: opts.retailEnabled ?? true,
        wholesaleEnabled: opts.wholesaleEnabled ?? true,
        inventoryMode: opts.inventoryMode ?? "tracked",
        scheduleXEnabled: opts.scheduleXEnabled ?? false,
        ndpsEnabled: opts.ndpsEnabled ?? false,
        ...(opts.scheduleXEnabled || opts.ndpsEnabled
          ? { controlledQualification: { reviewReference: "QUAL-TEST-1", verifiedAt: new Date() } }
          : {}),
        revision: 1,
      },
    })
  ).id;

  const branchB = (
    await Location.create({
      organizationId,
      name: "Branch Beta",
      city: "Surat",
      facilityType: workspaceProfile === "clinic" ? "clinic" : "pharmacy",
      pharmacyCapability: {
        enabled: true,
        retailEnabled: true,
        wholesaleEnabled: true,
        inventoryMode: "tracked",
        revision: 1,
      },
    })
  ).id;

  const fullPermissions = [
    "MANAGE_ORGANIZATION",
    "MANAGE_MEDICINES",
    "MANAGE_PHARMACY_INVENTORY",
    "PHARMACY_MANAGE_SETTINGS",
    "PHARMACY_MANAGE_CATALOG",
    "PHARMACY_SELL",
    "PHARMACY_SELL_WHOLESALE",
    "PHARMACY_VIEW_WHOLESALE",
    "PHARMACY_MANAGE_B2B_PARTIES",
    "PHARMACY_DISPENSE_RESTRICTED",
    "PHARMACY_VIEW_RX_QUEUE",
    "PHARMACY_COLLECT_PAYMENT",
    "PHARMACY_VIEW_STOCK",
    "PHARMACY_RECEIVE_STOCK",
    "PHARMACY_TRANSFER",
    "PHARMACY_EXPORT_REGISTER",
    "PHARMACY_READ_PRESCRIPTION_FILES",
    "PHARMACY_MANAGE_RECORDS",
    "PHARMACY_VIEW_REPORTS",
  ];
  const roleName = `comp_role_${uid()}`;
  await Role.create({ organizationId, name: roleName, permissions: fullPermissions });
  const user = await User.create({
    name: "Compliance Pharmacist",
    email: `comp_${uid()}@example.test`,
    role: roleName,
  });
  await OrgMember.create({ organizationId, userId: user.id, role: roleName, locationAccess: { mode: "all", locationIds: [] } });
  const session = await createAuthSession({
    id: user.id,
    role: roleName,
    email: user.email!,
    organization_id: organizationId,
  });
  const headers = { authorization: `Bearer ${session.accessToken}` };

  const cashierRole = `cashier_role_${uid()}`;
  await Role.create({ organizationId, name: cashierRole, permissions: ["PHARMACY_SELL", "PHARMACY_VIEW_STOCK"] });
  const cashier = await User.create({ name: "Limited Cashier", email: `cash_${uid()}@example.test`, role: cashierRole });
  await OrgMember.create({ organizationId, userId: cashier.id, role: cashierRole, locationAccess: { mode: "all", locationIds: [] } });
  const cashierSession = await createAuthSession({
    id: cashier.id,
    role: cashierRole,
    email: cashier.email!,
    organization_id: organizationId,
  });
  const cashierHeaders = { authorization: `Bearer ${cashierSession.accessToken}` };

  const doctorRole = `doc_role_${uid()}`;
  await Role.create({ organizationId, name: doctorRole, permissions: ["MANAGE_PATIENTS", "MANAGE_CLINICAL_NOTES"] });
  const doctorUser = await User.create({ name: "Dr. Compliance", email: `doc_${uid()}@example.test`, role: doctorRole });
  await OrgMember.create({ organizationId, userId: doctorUser.id, role: doctorRole, locationAccess: { mode: "all", locationIds: [] } });
  await Doctor.create({
    organizationId,
    userId: doctorUser._id,
    specialization: "General Medicine",
    qualification: "MBBS",
    registrationNumber: "GMC-COMP-9901",
    isActive: true,
  });

  await PharmacyProfessionalReview.create([
    {
      organizationId,
      locationId: branchA,
      userId: user.id,
      profession: "pharmacist",
      registrationNumber: "GJ-PHARM-COMP-1",
      council: "Gujarat State Pharmacy Council",
      address: "Navrangpura, Ahmedabad",
      reviewReference: "REV-PHARM-COMP",
      validUntil: new Date("2099-12-31"),
      active: true,
      revision: 1,
      confirmedBy: user.id,
      confirmedAt: new Date(),
    },
    {
      organizationId,
      locationId: branchA,
      userId: doctorUser.id,
      profession: "prescriber",
      registrationNumber: "GMC-COMP-9901",
      council: "Gujarat Medical Council",
      address: "Ashram Road Clinic, Ahmedabad",
      reviewReference: "REV-RMP-COMP",
      validUntil: new Date("2099-12-31"),
      active: true,
      revision: 1,
      confirmedBy: user.id,
      confirmedAt: new Date(),
    },
  ]);

  if (opts.createTaxProfile !== false) {
    await PharmacyTaxProfile.create({
      organizationId,
      locationId: branchA,
      revision: 1,
      registration: "regular",
      dispensaryMode: opts.dispensaryMode ?? "licensed_pharmacy",
      ...(opts.dispensaryMode === "schedule_k_practitioner" ? { medicalPractitionerRegNo: opts.medicalPractitionerRegNo ?? "GMC-COMP-9901" } : {}),
      legalName: "Compliance Pharmacy Entity",
      address: "CG Road, Ahmedabad",
      city: "Ahmedabad",
      pincode: "380009",
      stateCode,
      gstin: opts.gstin ?? `${stateCode}AAACE1234F1Z5`,
      drugLicenceNumbers: (opts.drugLicences || []).map(l => l.number),
      drugLicences: opts.drugLicences ?? [
        { formType: "20", number: "GJ-20-COMP", validUntil: "2099-12-31", stateCode, status: "active" },
        { formType: "21", number: "GJ-21-COMP", validUntil: "2099-12-31", stateCode, status: "active" },
        { formType: "20B", number: "GJ-20B-COMP", validUntil: "2099-12-31", stateCode, status: "active" },
        { formType: "21B", number: "GJ-21B-COMP", validUntil: "2099-12-31", stateCode, status: "active" },
      ],
      authorisedSignatory: "Compliance Pharmacist",
      reviewReference: "REV-TAX-COMP",
      minimumHsnDigits: 4,
      electronicReportingRequired: false,
      pricesIncludeTax: true,
      confirmedBy: user._id,
      confirmedAt: new Date(),
    });
  }

  return { organizationId, locationId: branchA, branchB, user, headers, cashierHeaders, doctorUser, stateCode };
}

async function seedMedicineWithBatch(opts: {
  organizationId: string;
  locationId: string;
  actorId: string;
  name: string;
  scheduleType: "general" | "schedule_h" | "schedule_h1" | "schedule_x" | "narcotic";
  requiresScheduleC?: boolean;
}) {
  const med = await Medicine.create({
    locationId: opts.locationId,
    name: `${opts.name} ${uid()}`,
    genericName: opts.name,
    manufacturer: "Test Pharma",
    category: "tablet",
    price: 100,
    costPrice: 60,
    wholesalePricing: { defaultRatePaise: 8000, ptrPaise: 8000, ptsPaise: 7500 },
    stockQuantity: 20,
    stockRevision: 0,
    hsnCode: "3004",
    gstRate: 12,
    taxRevision: 1,
    taxClassification: {
      confirmedAt: new Date(),
      confirmedBy: opts.actorId,
      reviewReference: `TAX-${uid()}`,
      hsnCode: "3004",
      unitCode: "TAB",
      gstRate: 12,
      treatment: "taxable",
    },
    scheduleType: opts.scheduleType,
    requiresScheduleC: Boolean(opts.requiresScheduleC),
    dispensingRevision: 1,
    dispensingReview: {
      confirmedAt: new Date(),
      confirmedBy: opts.actorId,
      reviewReference: `DISP-${uid()}`,
      scheduleType: opts.scheduleType,
      requiresScheduleC: Boolean(opts.requiresScheduleC),
    },
    unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
  });
  const exp = lotExpiry({ precision: "day", value: "2099-12-31" }, "Asia/Kolkata");
  const batch = await MedicineBatch.create({
    organizationId: opts.organizationId,
    locationId: opts.locationId,
    medicineId: med._id,
    batchNumber: `LOT-${uid()}`,
    expiryDate: exp.cutoff,
    expirySnapshot: exp,
    lotVersion: 1,
    receiptLineId: `line_${uid()}`,
    receiptKind: "opening",
    openingSourceReference: "OPEN-COMP",
    receivedAt: new Date(Date.now() - 86400000),
    receivedQuantity: 20,
    quantity: 20,
    costBasis: { totalPaise: 120000, receivedBaseUnits: 20, currency: "INR" },
    purchaseCost: 60,
    mrp: 120,
    mrpPaise: 12000,
    sellingPrice: 100,
    sellingPricePaise: 10000,
    ptrPaise: 8000,
    ptsPaise: 7500,
    hsnCode: "3004",
    gstRate: 12,
    unitSnapshot: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
    status: "active",
  });
  return { med, batch };
}

describe("Pharmacy Drug Licensing, Schedule C/H/H1/X/NDPS & File Custody Adversarial Compliance", () => {
  it("enforces mandatory seller drug licences, state/location premises, channel separation, Schedule C/C1, Rule 62A, and Schedule K RMP clinic limits", async () => {
    // 1. Missing tax profile blocks counter retail, wholesale, billing_only, IPD, transfer
    const noProf = await setupComplianceBranch({ createTaxProfile: false });
    const genNoProf = await seedMedicineWithBatch({ organizationId: noProf.organizationId, locationId: noProf.locationId, actorId: noProf.user.id, name: "Para", scheduleType: "general" });

    const counterNoProf = await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales/quote",
      headers: noProf.headers,
      payload: { locationId: noProf.locationId, invoiceDiscountPaise: 0, roundOffPaise: 0, lines: [{ lineId: "line-noprf-1", medicineId: genNoProf.med.id, quantity: 1, expectedUnitVersion: 1, discountPaise: 0 }] },
    });
    expect(counterNoProf.statusCode).toBe(409);

    const billingOnlyNoProf = await setupComplianceBranch({ createTaxProfile: false, inventoryMode: "billing_only" });
    const billingMed = await Medicine.create({
      locationId: billingOnlyNoProf.locationId,
      name: "BillingPara",
      genericName: "Paracetamol",
      price: 50,
      stockQuantity: 0,
      hsnCode: "3004",
      gstRate: 5,
      taxRevision: 1,
      taxClassification: { confirmedAt: new Date(), confirmedBy: billingOnlyNoProf.user.id, reviewReference: "T1", hsnCode: "3004", unitCode: "TAB", gstRate: 5, treatment: "taxable" },
      scheduleType: "general",
      dispensingRevision: 1,
      dispensingReview: { confirmedAt: new Date(), confirmedBy: billingOnlyNoProf.user.id, reviewReference: "D1", scheduleType: "general" },
      unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
    });
    const billingOnlyQuote = await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales/quote",
      headers: billingOnlyNoProf.headers,
      payload: { locationId: billingOnlyNoProf.locationId, expectedInventoryMode: "billing_only", invoiceDiscountPaise: 0, roundOffPaise: 0, lines: [{ lineId: "line-bill-01", medicineId: billingMed.id, quantity: 1, expectedUnitVersion: 1, discountPaise: 0 }] },
    });
    expect(billingOnlyQuote.statusCode).toBe(409);

    // 2. Premises state mismatch or foreign locationId on licence is rejected
    const badState = await setupComplianceBranch({
      stateCode: "24",
      drugLicences: [{ formType: "20", number: "MH-20-WRONG-STATE", validUntil: "2099-12-31", stateCode: "27", status: "active" }],
    });
    const medState = await seedMedicineWithBatch({ organizationId: badState.organizationId, locationId: badState.locationId, actorId: badState.user.id, name: "ParaState", scheduleType: "general" });
    expect((await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales/quote",
      headers: badState.headers,
      payload: { locationId: badState.locationId, invoiceDiscountPaise: 0, roundOffPaise: 0, lines: [{ lineId: "line-state-1", medicineId: medState.med.id, quantity: 1, expectedUnitVersion: 1, discountPaise: 0 }] },
    })).statusCode).toBe(409);

    await PharmacyTaxProfile.updateOne(
      { locationId: badState.locationId },
      { $set: { drugLicences: [{ formType: "20", number: "GJ-20-OTHER-BRANCH", validUntil: "2099-12-31", stateCode: "24", locationId: badState.branchB, status: "active" }] } },
    );
    expect((await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales/quote",
      headers: badState.headers,
      payload: { locationId: badState.locationId, invoiceDiscountPaise: 0, roundOffPaise: 0, lines: [{ lineId: "line-state-1", medicineId: medState.med.id, quantity: 1, expectedUnitVersion: 1, discountPaise: 0 }] },
    })).statusCode).toBe(409);

    // 3. Channel separation (20/21 cannot sell wholesale; 20B/21B cannot sell retail; 21/21B required for Schedule C/C1; 20A restricted to general retail)
    const retailOnly = await setupComplianceBranch({
      drugLicences: [{ formType: "20", number: "GJ-20-ONLY", validUntil: "2099-12-31", stateCode: "24", status: "active" }],
      wholesaleEnabled: false,
    });
    const genRetail = await seedMedicineWithBatch({ organizationId: retailOnly.organizationId, locationId: retailOnly.locationId, actorId: retailOnly.user.id, name: "GenTab", scheduleType: "general" });
    const schCRetail = await seedMedicineWithBatch({ organizationId: retailOnly.organizationId, locationId: retailOnly.locationId, actorId: retailOnly.user.id, name: "Insulin", scheduleType: "general", requiresScheduleC: true });
    const validBuyer = await PharmacyParty.create({
      organizationId: retailOnly.organizationId,
      locationIds: [retailOnly.locationId],
      kinds: ["customer"],
      customerType: "chemist",
      name: "Authorized Chemist",
      normalizedName: "authorized chemist",
      address: "CG Road, Ahmedabad",
      stateCode: "24",
      gstRegistration: "registered",
      gstin: "24AABCA1234F1Z5",
      licence: { number: "GJ-20-BUY", formType: "20_21", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      createdBy: retailOnly.user.id,
      updatedBy: retailOnly.user.id,
    });

    // Form 20 succeeds on general retail, blocks requiresScheduleC (needs Form 21)
    expect((await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales/quote",
      headers: retailOnly.headers,
      payload: { locationId: retailOnly.locationId, invoiceDiscountPaise: 0, roundOffPaise: 0, lines: [{ lineId: "line-retgen1", medicineId: genRetail.med.id, quantity: 1, expectedUnitVersion: 1, discountPaise: 0 }] },
    })).statusCode).toBe(200);
    expect((await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales/quote",
      headers: retailOnly.headers,
      payload: { locationId: retailOnly.locationId, invoiceDiscountPaise: 0, roundOffPaise: 0, lines: [{ lineId: "line-retschc", medicineId: schCRetail.med.id, quantity: 1, expectedUnitVersion: 1, discountPaise: 0 }] },
    })).statusCode).toBe(409);
    // Wholesale blocked without Form 20B/21B
    await Location.updateOne({ _id: retailOnly.locationId }, { $set: { "pharmacyCapability.wholesaleEnabled": true } });
    expect((await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: retailOnly.headers,
      payload: { locationId: retailOnly.locationId, customerId: validBuyer.id, invoiceDiscountPaise: 0, roundOffPaise: 0, lines: [{ lineId: "whl-nosell-1", medicineId: genRetail.med.id, expectedUnitVersion: 1, packs: 0, looseUnits: 1, priceBasis: "ptr", rateUnit: "base", tradeDiscountBps: 0, discountPaise: 0 }] },
    })).statusCode).toBe(409);

    // 4. Rule 62A Form 20A restricts to general retail only; wholesale Form 20B blocks retail
    const ruralShop = await setupComplianceBranch({
      drugLicences: [{ formType: "20A", number: "GJ-20A-RURAL", validUntil: "2099-12-31", stateCode: "24", status: "active" }],
    });
    const ruralGen = await seedMedicineWithBatch({ organizationId: ruralShop.organizationId, locationId: ruralShop.locationId, actorId: ruralShop.user.id, name: "RuralPara", scheduleType: "general" });
    const ruralH1 = await seedMedicineWithBatch({ organizationId: ruralShop.organizationId, locationId: ruralShop.locationId, actorId: ruralShop.user.id, name: "RuralH1", scheduleType: "schedule_h1" });
    expect((await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales/quote",
      headers: ruralShop.headers,
      payload: { locationId: ruralShop.locationId, invoiceDiscountPaise: 0, roundOffPaise: 0, lines: [{ lineId: "line-rural01", medicineId: ruralGen.med.id, quantity: 1, expectedUnitVersion: 1, discountPaise: 0 }] },
    })).statusCode).toBe(200);
    const ruralExt = await app.inject({
      method: "POST",
      url: "/api/pharmacy/external-prescriptions",
      headers: { ...ruralShop.headers, "idempotency-key": `rur_${uid()}` },
      payload: {
        locationId: ruralShop.locationId,
        reference: `RX-RUR-${uid()}`,
        issuedOn: new Date().toISOString().slice(0, 10),
        validUntil: "2099-12-31",
        patientName: "Rural Patient",
        patientAddress: "Village Road",
        prescriberName: "Dr. Rural",
        prescriberAddress: "PHC Center",
        prescriberRegistration: "GMC-771",
        prescriberCouncil: "Gujarat Medical Council",
        prescriberReviewReference: "REV-RUR",
        sourceReference: "Rural Rx",
        reviewConfirmed: true,
        lines: [{ medicineId: ruralH1.med.id, quantity: 2, expectedUnitVersion: 1, expectedDispensingRevision: 1, instructions: "1 tab OD" }],
      },
    });
    expect(ruralExt.statusCode).toBe(409);

    // 5. Schedule K practitioner clinic: clinical own-patient allowed, walk-in POS / external Rx / storefront / offline / transfer blocked
    const clinic = await setupComplianceBranch({
      workspaceProfile: "clinic",
      dispensaryMode: "schedule_k_practitioner",
      medicalPractitionerRegNo: "GMC-COMP-9901",
      drugLicences: [],
      wholesaleEnabled: false,
    });
    const clinicMed = await seedMedicineWithBatch({ organizationId: clinic.organizationId, locationId: clinic.locationId, actorId: clinic.user.id, name: "ClinicAmox", scheduleType: "schedule_h" });
    const destClinic = await seedMedicineWithBatch({ organizationId: clinic.organizationId, locationId: clinic.branchB, actorId: clinic.user.id, name: "ClinicAmox", scheduleType: "general" });
    expect((await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales/quote",
      headers: clinic.headers,
      payload: { locationId: clinic.locationId, invoiceDiscountPaise: 0, roundOffPaise: 0, lines: [{ lineId: "line-clinic1", medicineId: clinicMed.med.id, quantity: 1, expectedUnitVersion: 1, discountPaise: 0 }] },
    })).statusCode).toBe(409);
    expect((await app.inject({
      method: "POST",
      url: "/api/pharmacy/transfers",
      headers: { ...clinic.headers, "idempotency-key": `trf_${uid()}` },
      payload: {
        locationId: clinic.locationId,
        destinationLocationId: clinic.branchB,
        sourceMedicineId: clinicMed.med.id,
        destinationMedicineId: destClinic.med.id,
        sourceBatchId: clinicMed.batch.id,
        quantity: 1,
        reviewReference: "Clinic transfer attempt",
        transportReference: "TRF-CLINIC-TRY",
      },
    })).statusCode).toBe(409);

    const clinicPatient = await Patient.create({ organizationId: clinic.organizationId, name: "Clinic Own Patient", address: "CG Road, Ahmedabad" });
    const encounter = await Encounter.create({ organizationId: clinic.organizationId, locationId: clinic.locationId, patientId: clinicPatient.id, doctorId: clinic.doctorUser.id, status: "completed" });
    const rx = await Prescription.create({
      organizationId: clinic.organizationId,
      locationId: clinic.locationId,
      patientId: clinicPatient.id,
      encounterId: encounter.id,
      doctorId: clinic.doctorUser.id,
      medicineId: clinicMed.med.id,
      medicineName: clinicMed.med.name,
      doctorRegistrationNumber: "GMC-COMP-9901",
      dosage: "1",
      frequency: "BD",
      duration: "3 days",
    });
    await PrescriptionSealingService.sealPrescription(rx.id, clinic.doctorUser.id);
    await ClinicalNote.create({
      organizationId: clinic.organizationId,
      locationId: clinic.locationId,
      patientId: clinicPatient.id,
      encounterId: encounter.id,
      doctorId: clinic.doctorUser.id,
      subjective: { chiefComplaint: "Fever" },
      status: "signed",
      signature: { signerId: clinic.doctorUser.id, signerName: "Dr. Compliance", signedAt: new Date() },
      plan: { prescriptionIds: [rx._id] },
    });
    const clinicDispense = await app.inject({
      method: "POST",
      url: "/api/pharmacy/dispense",
      headers: { ...clinic.headers, "idempotency-key": `cl_disp_${uid()}` },
      payload: {
        locationId: clinic.locationId,
        patientId: clinicPatient.id,
        doctorId: clinic.doctorUser.id,
        encounterId: encounter.id,
        prescriptionIds: [rx.id],
        items: [{ medicineId: clinicMed.med.id, quantity: 2 }],
        prescriptionAllocations: [{ prescriptionId: rx.id, medicineId: clinicMed.med.id, quantity: 2 }],
      },
    });
    expect(clinicDispense.statusCode, clinicDispense.body).toBe(201);
  });

  it("enforces licence validity, Rule 63 retention, 6-month continuation window, suspension, and buyer wholesale bypass rejections", async () => {
    const f = await setupComplianceBranch({
      drugLicences: [{ formType: "20", number: "GJ-20-EXP", validUntil: "2020-01-01", stateCode: "24", status: "active" }],
    });
    const med = await seedMedicineWithBatch({ organizationId: f.organizationId, locationId: f.locationId, actorId: f.user.id, name: "Amox500", scheduleType: "general" });
    const schCMed = await seedMedicineWithBatch({ organizationId: f.organizationId, locationId: f.locationId, actorId: f.user.id, name: "Serum", scheduleType: "general", requiresScheduleC: true });

    // Expired without retention/continuation -> blocked
    expect((await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales/quote",
      headers: f.headers,
      payload: { locationId: f.locationId, invoiceDiscountPaise: 0, roundOffPaise: 0, lines: [{ lineId: "line-quote-v1", medicineId: med.med.id, quantity: 1, expectedUnitVersion: 1, discountPaise: 0 }] },
    })).statusCode).toBe(409);

    // Suspended with future date -> blocked
    await PharmacyTaxProfile.updateOne(
      { locationId: f.locationId },
      { $set: { drugLicences: [{ formType: "20", number: "GJ-20-SUSP", validUntil: "2099-12-31", stateCode: "24", status: "suspended" }] } },
    );
    expect((await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales/quote",
      headers: f.headers,
      payload: { locationId: f.locationId, invoiceDiscountPaise: 0, roundOffPaise: 0, lines: [{ lineId: "line-quote-v1", medicineId: med.med.id, quantity: 1, expectedUnitVersion: 1, discountPaise: 0 }] },
    })).statusCode).toBe(409);

    // Expired within 6-month Rule 63(3) continuation -> allowed; past 6 months -> blocked
    const recentExpiry = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const recentSub = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    await PharmacyTaxProfile.updateOne(
      { locationId: f.locationId },
      {
        $set: {
          drugLicences: [{
            formType: "20",
            number: "GJ-20-GRACE",
            validUntil: recentExpiry,
            stateCode: "24",
            continuationKind: "retention_pending",
            continuationRef: "CHALLAN-R63-1",
            continuationSubmittedOn: recentSub,
            status: "active",
          }],
        },
      },
    );
    expect((await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales/quote",
      headers: f.headers,
      payload: { locationId: f.locationId, invoiceDiscountPaise: 0, roundOffPaise: 0, lines: [{ lineId: "line-quote-v1", medicineId: med.med.id, quantity: 1, expectedUnitVersion: 1, discountPaise: 0 }] },
    })).statusCode).toBe(200);

    const staleExpiry = new Date(Date.now() - 220 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    await PharmacyTaxProfile.updateOne(
      { locationId: f.locationId },
      {
        $set: {
          drugLicences: [{
            formType: "20",
            number: "GJ-20-STALE",
            validUntil: staleExpiry,
            stateCode: "24",
            continuationKind: "renewal_pending",
            continuationRef: "REN-OLD",
            continuationSubmittedOn: staleExpiry,
            status: "active",
          }],
        },
      },
    );
    expect((await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales/quote",
      headers: f.headers,
      payload: { locationId: f.locationId, invoiceDiscountPaise: 0, roundOffPaise: 0, lines: [{ lineId: "line-quote-v1", medicineId: med.med.id, quantity: 1, expectedUnitVersion: 1, discountPaise: 0 }] },
    })).statusCode).toBe(409);

    // Restore valid seller retail + wholesale licences including 20B & 21B
    await PharmacyTaxProfile.updateOne(
      { locationId: f.locationId },
      {
        $set: {
          drugLicences: [
            { formType: "20", number: "GJ-20-OK", validUntil: "2020-01-01", retentionPaidAt: "2025-01-01", retentionReceiptRef: "R63-RCPT-1", nextRetentionDue: "2099-12-31", stateCode: "24", status: "active" },
            { formType: "20B", number: "GJ-20B-OK", validUntil: "2099-12-31", stateCode: "24", status: "active" },
            { formType: "21B", number: "GJ-21B-OK", validUntil: "2099-12-31", stateCode: "24", status: "active" },
          ],
        },
      },
    );
    expect((await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales/quote",
      headers: f.headers,
      payload: { locationId: f.locationId, invoiceDiscountPaise: 0, roundOffPaise: 0, lines: [{ lineId: "line-quote-v1", medicineId: med.med.id, quantity: 1, expectedUnitVersion: 1, discountPaise: 0 }] },
    })).statusCode).toBe(200);

    // Wholesale buyer API creation rejects missing validity or invalid formType ("other" / "20A")
    for (const badLicence of [
      { number: "GJ-NO-DATE", formType: "20B_21B", stateCode: "24" },
      { number: "GJ-OTHER", formType: "other", validUntil: "2099-12-31", stateCode: "24" },
      { number: "GJ-20A-B2B", formType: "20A", validUntil: "2099-12-31", stateCode: "24" },
    ]) {
      const partyRes = await app.inject({
        method: "POST",
        url: "/api/pharmacy/parties",
        headers: { ...f.headers, "idempotency-key": `bp_${uid()}` },
        payload: {
          locationId: f.locationId,
          name: `Bad Buyer ${uid()}`,
          kinds: ["customer"],
          customerType: "distributor",
          address: "MG Road",
          stateCode: "24",
          gstRegistration: "registered",
          gstin: "24AABCB1234F1Z5",
          licence: badLicence,
        },
      });
      expect([400, 409]).toContain(partyRes.statusCode);
    }

    // Buyer with mismatched licence state vs shipping state or wrong customer form is blocked on wholesale quote
    const mismatchBuyer = await PharmacyParty.create({
      organizationId: f.organizationId,
      locationIds: [f.locationId],
      kinds: ["customer"],
      customerType: "distributor",
      name: "Wrong State Dist",
      normalizedName: "wrong state dist",
      address: "CG Road",
      stateCode: "24",
      shippingStateCode: "27",
      gstRegistration: "registered",
      gstin: "24AABCM1234F1Z5",
      licence: { number: "GJ-20B-MISMATCH", formType: "20B_21B", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      createdBy: f.user.id,
      updatedBy: f.user.id,
    });
    expect((await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: f.headers,
      payload: { locationId: f.locationId, customerId: mismatchBuyer.id, invoiceDiscountPaise: 0, roundOffPaise: 0, lines: [{ lineId: "whl-mismatch1", medicineId: med.med.id, expectedUnitVersion: 1, packs: 0, looseUnits: 1, priceBasis: "ptr", rateUnit: "base", tradeDiscountBps: 0, discountPaise: 0 }] },
    })).statusCode).toBe(409);

    // Chemist with Form 20 only cannot buy requiresScheduleC medicine
    const form20Chemist = await PharmacyParty.create({
      organizationId: f.organizationId,
      locationIds: [f.locationId],
      kinds: ["customer"],
      customerType: "chemist",
      name: "Form 20 Only Chemist",
      normalizedName: "form 20 only chemist",
      address: "Ellisbridge",
      stateCode: "24",
      gstRegistration: "registered",
      gstin: "24AABCF1234F1Z5",
      licence: { number: "GJ-20-NO21", formType: "20", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      createdBy: f.user.id,
      updatedBy: f.user.id,
    });
    expect((await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: f.headers,
      payload: { locationId: f.locationId, customerId: form20Chemist.id, invoiceDiscountPaise: 0, roundOffPaise: 0, lines: [{ lineId: "whl-no21-01", medicineId: schCMed.med.id, expectedUnitVersion: 1, packs: 0, looseUnits: 1, priceBasis: "ptr", rateUnit: "base", tradeDiscountBps: 0, discountPaise: 0 }] },
    })).statusCode).toBe(409);
  });

  it("fails closed for Schedule X & NDPS by default, segregates Form 20F/20G vs NDPS, enforces registers, exports, and statutory file retention floors", async () => {
    vi.spyOn(storage.s3Client, "send").mockResolvedValue({} as never);
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "test-account");
    vi.stubEnv("R2_ACCESS_KEY_ID", "test-key");
    vi.stubEnv("R2_SECRET_ACCESS_KEY", "test-secret");
    vi.stubEnv("R2_BUCKET_NAME", "test-only-fake-bucket");

    const f = await setupComplianceBranch({
      drugLicences: [
        { formType: "20", number: "GJ-20-C", validUntil: "2099-12-31", stateCode: "24", status: "active" },
        { formType: "21", number: "GJ-21-C", validUntil: "2099-12-31", stateCode: "24", status: "active" },
        { formType: "20B", number: "GJ-20B-C", validUntil: "2099-12-31", stateCode: "24", status: "active" },
        { formType: "21B", number: "GJ-21B-C", validUntil: "2099-12-31", stateCode: "24", status: "active" },
        { formType: "20F", number: "GJ-20F-C", validUntil: "2099-12-31", stateCode: "24", status: "active" },
        { formType: "ndps_chemist", number: "GJ-NDPS-CHM", validUntil: "2099-12-31", stateCode: "24", status: "active" },
        { formType: "ndps_dealer", number: "GJ-NDPS-DLR", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      ],
    });
    const sxMed = await seedMedicineWithBatch({ organizationId: f.organizationId, locationId: f.locationId, actorId: f.user.id, name: "KetamineSx", scheduleType: "schedule_x" });
    const ndpsMed = await seedMedicineWithBatch({ organizationId: f.organizationId, locationId: f.locationId, actorId: f.user.id, name: "MorphineNdps", scheduleType: "narcotic" });
    const h1Med = await seedMedicineWithBatch({ organizationId: f.organizationId, locationId: f.locationId, actorId: f.user.id, name: "CefiximeH1", scheduleType: "schedule_h1" });

    // 1. Default fail-closed: cannot activate controlled workflows via PATCH /settings when env gate is disabled
    expect((await app.inject({
      method: "PATCH",
      url: `/api/pharmacy/locations/${f.locationId}/settings`,
      headers: f.headers,
      payload: { enabled: true, scheduleXEnabled: true, expectedRevision: 1, reviewReference: "Try enabling SX" },
    })).statusCode).toBe(409);

    // Counter POS client spoofed vaultCustodyVerified bypass blocked
    expect((await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales/quote",
      headers: f.headers,
      payload: { locationId: f.locationId, invoiceDiscountPaise: 0, roundOffPaise: 0, scheduleXControl: { vaultCustodyVerified: true, prescriptionCopyRef: "FAKE" }, lines: [{ lineId: "line-sxspof1", medicineId: sxMed.med.id, quantity: 1, expectedUnitVersion: 1, discountPaise: 0 }] },
    })).statusCode).toBe(409);

    // Courier wave-pick rejects controlled medicines & rejects unprescribed pharmacistApproved boolean
    expect((await app.inject({
      method: "POST",
      url: "/api/pharmacy/courier/wave-pick",
      headers: f.headers,
      payload: { locationId: f.locationId, waveCode: "W-NDPS", recipientName: "Patient", recipientPincode: "380009", pharmacistApproved: true, lines: [{ medicineId: ndpsMed.med.id, quantity: 1 }] },
    })).statusCode).toBe(409);
    expect((await app.inject({
      method: "POST",
      url: "/api/pharmacy/courier/wave-pick",
      headers: f.headers,
      payload: { locationId: f.locationId, waveCode: "W-H1", recipientName: "Patient", recipientPincode: "380009", pharmacistApproved: true, lines: [{ medicineId: h1Med.med.id, quantity: 1 }] },
    })).statusCode).toBe(409);

    // IPD crash cart replenish blocks controlled drug
    const cartRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/ipd/crash-carts",
      headers: f.headers,
      payload: { locationId: f.locationId, cartCode: "ICU-CART-1", wardOrOtName: "ICU-1", items: [{ medicineId: ndpsMed.med.id, parLevelQty: 5, currentQty: 1 }] },
    });
    expect(cartRes.statusCode).toBe(201);
    expect((await app.inject({
      method: "POST",
      url: `/api/pharmacy/ipd/crash-carts/${cartRes.json().data._id}/replenish`,
      headers: f.headers,
      payload: { locationId: f.locationId, sealNumber: "SEAL-1" },
    })).statusCode).toBe(409);

    // Transfer rejects controlled drugs
    const dstNdps = await seedMedicineWithBatch({ organizationId: f.organizationId, locationId: f.branchB, actorId: f.user.id, name: "MorphineNdps", scheduleType: "narcotic" });
    expect((await app.inject({
      method: "POST",
      url: "/api/pharmacy/transfers",
      headers: { ...f.headers, "idempotency-key": `trf_nd_${uid()}` },
      payload: {
        locationId: f.locationId,
        destinationLocationId: f.branchB,
        sourceMedicineId: ndpsMed.med.id,
        destinationMedicineId: dstNdps.med.id,
        sourceBatchId: ndpsMed.batch.id,
        quantity: 1,
        reviewReference: "Controlled transfer block test",
        transportReference: "TRF-NDPS-BLOCK",
      },
    })).statusCode).toBe(409);

    // 2. Enable env gate + branch ndpsEnabled (missing Form 20G blocks Schedule X wholesale, missing ndps blocks narcotic)
    vi.stubEnv("PHARMACY_CONTROLLED_WORKFLOWS_ENABLED", "true");
    const actRes = await app.inject({
      method: "PATCH",
      url: `/api/pharmacy/locations/${f.locationId}/settings`,
      headers: f.headers,
      payload: { enabled: true, retailEnabled: true, wholesaleEnabled: true, ndpsEnabled: true, expectedRevision: 1, reviewReference: "NDPS-QUAL-2026" },
    });
    expect(actRes.statusCode, actRes.body).toBe(200);
    expect(actRes.json().data.ndpsEnabled).toBe(true);
    expect(actRes.json().data.scheduleXEnabled).toBe(false);

    // Cross-control segregation: branch enabled ONLY for NDPS (scheduleXEnabled=false) still rejects Schedule X
    expect((await app.inject({
      method: "POST",
      url: "/api/pharmacy/external-prescriptions",
      headers: { ...f.headers, "idempotency-key": `sx_blk_${uid()}` },
      payload: {
        locationId: f.locationId,
        reference: `RX-SX-BLK-${uid()}`,
        issuedOn: new Date().toISOString().slice(0, 10),
        validUntil: "2099-12-31",
        patientName: "P1",
        patientAddress: "Ahmedabad",
        prescriberName: "Dr. A",
        prescriberAddress: "Clinic A",
        prescriberRegistration: "GMC-1",
        prescriberCouncil: "GMC",
        prescriberReviewReference: "REV-A",
        sourceReference: "Sch X blocked when branch scheduleXEnabled=false",
        reviewConfirmed: true,
        lines: [{ medicineId: sxMed.med.id, quantity: 1, expectedUnitVersion: 1, expectedDispensingRevision: 1, instructions: "1 amp" }],
      },
    })).statusCode).toBe(409);

    // Seller with ONLY Form 20F cannot activate ndpsEnabled
    const sxOnlyBranch = await setupComplianceBranch({
      drugLicences: [{ formType: "20F", number: "GJ-20F-ONLY", validUntil: "2099-12-31", stateCode: "24", status: "active" }],
    });
    expect((await app.inject({
      method: "PATCH",
      url: `/api/pharmacy/locations/${sxOnlyBranch.locationId}/settings`,
      headers: sxOnlyBranch.headers,
      payload: { enabled: true, retailEnabled: true, wholesaleEnabled: false, ndpsEnabled: true, expectedRevision: 1, reviewReference: "TRY-NDPS-20F" },
    })).statusCode).toBe(409);

    // 3. Qualified NDPS external Rx + retained attachment succeeds & writes append-only PharmacyNdpsRecord ONLY
    const ndpsRxRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/external-prescriptions",
      headers: { ...f.headers, "idempotency-key": `ndps_rx_${uid()}` },
      payload: {
        locationId: f.locationId,
        reference: `RX-NDPS-${uid()}`,
        issuedOn: new Date().toISOString().slice(0, 10),
        validUntil: "2099-12-31",
        patientName: "Palliative Patient",
        patientAddress: "15 Satellite Road, Ahmedabad",
        prescriberName: "Dr. Shah",
        prescriberAddress: "Pain Clinic, Ahmedabad",
        prescriberRegistration: "GMC-8821",
        prescriberCouncil: "Gujarat Medical Council",
        prescriberReviewReference: "REV-SHAH",
        sourceReference: "Signed NDPS Form 3E Rx",
        reviewConfirmed: true,
        lines: [{ medicineId: ndpsMed.med.id, quantity: 4, expectedUnitVersion: 1, expectedDispensingRevision: 1, instructions: "1 tab q12h" }],
      },
    });
    expect(ndpsRxRes.statusCode, ndpsRxRes.body).toBe(201);
    const ndpsRx = ndpsRxRes.json().data;
    const ndpsFileRes = await app.inject({
      method: "POST",
      remoteAddress: "127.15.0.1",
      url: `/api/pharmacy/external-prescriptions/${ndpsRx.id}/files`,
      headers: { ...f.headers, "idempotency-key": `ndps_file_${uid()}` },
      payload: {
        locationId: f.locationId,
        name: "ndps-rx.pdf",
        contentType: "application/pdf",
        base64Data: Buffer.from("%PDF-1.4\nSigned NDPS Rx\n%%EOF").toString("base64"),
        confirmed: true,
      },
    });
    expect(ndpsFileRes.statusCode, ndpsFileRes.body).toBe(201);
    const ndpsFileId = ndpsFileRes.json().data.id;

    const ndpsQuote = await app.inject({
      method: "POST",
      url: "/api/pharmacy/external-prescriptions/quote",
      headers: f.headers,
      payload: { locationId: f.locationId, externalPrescription: { id: ndpsRx.id, revision: ndpsRx.revision }, lines: [{ lineId: "line-ndps-01", medicineId: ndpsMed.med.id, quantity: 2, expectedUnitVersion: 1 }] },
    });
    expect(ndpsQuote.statusCode, ndpsQuote.body).toBe(200);
    const ndpsSupply = await app.inject({
      method: "POST",
      url: "/api/pharmacy/external-prescriptions/supply",
      headers: { ...f.headers, "idempotency-key": `ndps_sup_${uid()}` },
      payload: { ...ndpsQuote.json().data.issueInput, scheduleXControl: { vaultCustodyVerified: true, prescriptionCopyRef: "3E-RET-01" } },
    });
    expect(ndpsSupply.statusCode, ndpsSupply.body).toBe(201);
    expect(await PharmacyNdpsRecord.countDocuments({ organizationId: f.organizationId, channel: "retail" })).toBe(1);
    expect(await PharmacyScheduleXRecord.countDocuments({ organizationId: f.organizationId })).toBe(0);
    expect(await ScheduleH1Register.countDocuments({ organizationId: f.organizationId })).toBe(0);

    // Verify PharmacyNdpsRecord is append-only / immutable
    const ndpsDoc = (await PharmacyNdpsRecord.findOne({ organizationId: f.organizationId }))!;
    ndpsDoc.quantityDispensed = 99;
    await expect(ndpsDoc.save()).rejects.toThrow(/immutable/);
    await expect(PharmacyNdpsRecord.updateOne({ _id: ndpsDoc._id }, { $set: { quantityDispensed: 99 } })).rejects.toThrow(/append-only/);
    await expect(ndpsDoc.deleteOne()).rejects.toThrow(/append-only/);
    await expect(PharmacyNdpsRecord.bulkWrite([{ deleteOne: { filter: { _id: ndpsDoc._id } } }])).rejects.toThrow(/append-only/);

    // 4. Wholesale NDPS requires Rule 52D consignment note & buyer ndps_dealer
    const ndpsBuyer = await PharmacyParty.create({
      organizationId: f.organizationId,
      locationIds: [f.locationId],
      kinds: ["customer"],
      customerType: "distributor",
      name: "NDPS Licensed Dealer",
      normalizedName: "ndps licensed dealer",
      address: "Sanand",
      stateCode: "24",
      gstRegistration: "registered",
      gstin: "24AABCN1234F1Z5",
      licence: { number: "GJ-NDPS-DLR-BUY", formType: "ndps_dealer", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      createdBy: f.user.id,
      updatedBy: f.user.id,
    });
    const whlNdpsQuote = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: f.headers,
      payload: {
        locationId: f.locationId,
        customerId: ndpsBuyer.id,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        scheduleXControl: { vaultCustodyVerified: true, signedIndentRef: "INDENT-ND-1", buyerLicenceNumber: "GJ-NDPS-DLR-BUY" },
        lines: [{ lineId: "whl-ndps-01", medicineId: ndpsMed.med.id, expectedUnitVersion: 1, packs: 0, looseUnits: 2, priceBasis: "ptr", rateUnit: "base", tradeDiscountBps: 0, discountPaise: 0 }],
      },
    });
    expect(whlNdpsQuote.statusCode, whlNdpsQuote.body).toBe(200);
    const whlQuoteData = whlNdpsQuote.json().data;
    const whlBaseIssue = {
      locationId: f.locationId,
      customerId: ndpsBuyer.id,
      expectedCustomerRevision: 0,
      expectedProfileRevision: whlQuoteData.seller.revision,
      expectedInventoryMode: "tracked",
      expectedTotalPaise: whlQuoteData.calculation.totals.payablePaise,
      expectedQuoteHash: whlQuoteData.quoteHash,
      invoiceDiscountPaise: 0,
      roundOffPaise: 0,
      lines: [{ lineId: "whl-ndps-01", medicineId: ndpsMed.med.id, expectedUnitVersion: 1, expectedStockRevision: 1, packs: 0, looseUnits: 2, priceBasis: "ptr", rateUnit: "base", tradeDiscountBps: 0, discountPaise: 0, expectedLineTotalPaise: whlQuoteData.calculation.lines[0].grossAmountPaise }],
    };
    // Missing consignmentNoteRef fails closed
    expect((await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...f.headers, "idempotency-key": `wn_nocn_${uid()}` },
      payload: { ...whlBaseIssue, scheduleXControl: { vaultCustodyVerified: true, signedIndentRef: "INDENT-ND-1", buyerLicenceNumber: "GJ-NDPS-DLR-BUY" } },
    })).statusCode).toBe(409);
    // With Rule 52D consignmentNoteRef succeeds
    const whlNdpsOk = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...f.headers, "idempotency-key": `wn_ok_${uid()}` },
      payload: { ...whlBaseIssue, scheduleXControl: { vaultCustodyVerified: true, signedIndentRef: "INDENT-ND-1", buyerLicenceNumber: "GJ-NDPS-DLR-BUY", consignmentNoteRef: "R52D-CN-2026-01" } },
    });
    expect(whlNdpsOk.statusCode, whlNdpsOk.body).toBe(201);
    expect(await PharmacyNdpsRecord.countDocuments({ organizationId: f.organizationId, channel: "wholesale" })).toBe(1);

    // 5. Register endpoints: schedule-h1-register rejects schedule_x/narcotic; NDPS export requires PHARMACY_EXPORT_REGISTER, sets no-store & audits
    expect((await app.inject({ method: "GET", url: `/api/pharmacy/schedule-h1-register?locationId=${f.locationId}&scheduleType=schedule_x`, headers: f.headers })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: `/api/pharmacy/schedule-h1-register?locationId=${f.locationId}&scheduleType=narcotic`, headers: f.headers })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: `/api/pharmacy/ndps-register/export?locationId=${f.locationId}`, headers: f.cashierHeaders })).statusCode).toBe(403);
    const ndpsExport = await app.inject({ method: "GET", url: `/api/pharmacy/ndps-register/export?locationId=${f.locationId}`, headers: f.headers });
    expect(ndpsExport.statusCode, ndpsExport.body).toBe(200);
    expect(ndpsExport.headers["cache-control"]).toBe("no-store");
    expect(ndpsExport.json().data.totalRecords).toBe(2);
    expect(await AuditLog.countDocuments({ organizationId: f.organizationId, action: "PHARMACY_REGISTER_EXPORTED", targetModel: "PharmacyNdpsRecord" })).toBe(1);

    // 6. Statutory minimum file custody retention: 2 years for NDPS, 3 years for Schedule H1
    const ndpsCustody = await app.inject({ method: "GET", url: `/api/pharmacy/prescription-files/${ndpsFileId}/custody?locationId=${f.locationId}`, headers: f.headers });
    expect(ndpsCustody.statusCode).toBe(200);
    expect(ndpsCustody.json().data.statutoryMinimumYears).toBe(2);
    const sixMonthsAhead = new Date(Date.now() + 180 * 24 * 60 * 60 * 1000).toISOString();
    expect((await app.inject({
      method: "PUT",
      url: `/api/pharmacy/prescription-files/${ndpsFileId}/custody`,
      headers: f.headers,
      payload: { locationId: f.locationId, expectedRevision: ndpsCustody.json().data.revision, retainUntil: sixMonthsAhead, legalHold: false, holdReason: "", policyReference: "Short policy", reviewReference: "Rev 1", confirmed: true },
    })).statusCode).toBe(409);

    const h1RxRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/external-prescriptions",
      headers: { ...f.headers, "idempotency-key": `h1_rx_${uid()}` },
      payload: {
        locationId: f.locationId,
        reference: `RX-H1-${uid()}`,
        issuedOn: new Date().toISOString().slice(0, 10),
        validUntil: "2099-12-31",
        patientName: "H1 Patient",
        patientAddress: "Navrangpura",
        prescriberName: "Dr. Patel",
        prescriberAddress: "Clinic Patel",
        prescriberRegistration: "GMC-7712",
        prescriberCouncil: "Gujarat Medical Council",
        prescriberReviewReference: "REV-H1",
        sourceReference: "Signed H1 Rx",
        reviewConfirmed: true,
        lines: [{ medicineId: h1Med.med.id, quantity: 2, expectedUnitVersion: 1, expectedDispensingRevision: 1, instructions: "1 tab BD" }],
      },
    });
    expect(h1RxRes.statusCode, h1RxRes.body).toBe(201);
    const h1FileRes = await app.inject({
      method: "POST",
      remoteAddress: "127.15.0.2",
      url: `/api/pharmacy/external-prescriptions/${h1RxRes.json().data.id}/files`,
      headers: { ...f.headers, "idempotency-key": `h1_file_${uid()}` },
      payload: {
        locationId: f.locationId,
        name: "h1-rx.pdf",
        contentType: "application/pdf",
        base64Data: Buffer.from("%PDF-1.4\nSigned H1 Rx\n%%EOF").toString("base64"),
        confirmed: true,
      },
    });
    expect(h1FileRes.statusCode).toBe(201);
    const h1FileId = h1FileRes.json().data.id;
    const h1Custody = await app.inject({ method: "GET", url: `/api/pharmacy/prescription-files/${h1FileId}/custody?locationId=${f.locationId}`, headers: f.headers });
    expect(h1Custody.json().data.statutoryMinimumYears).toBe(3);
    const twoYearsAhead = new Date(Date.now() + 730 * 24 * 60 * 60 * 1000).toISOString();
    expect((await app.inject({
      method: "PUT",
      url: `/api/pharmacy/prescription-files/${h1FileId}/custody`,
      headers: f.headers,
      payload: { locationId: f.locationId, expectedRevision: h1Custody.json().data.revision, retainUntil: twoYearsAhead, legalHold: false, holdReason: "", policyReference: "Short H1 policy", reviewReference: "Rev H1", confirmed: true },
    })).statusCode).toBe(409);
    const purgeEarly = await app.inject({
      method: "POST",
      url: `/api/pharmacy/prescription-files/${h1FileId}/remove-bytes`,
      headers: { ...f.headers, "idempotency-key": `purge_${uid()}` },
      payload: { locationId: f.locationId, expectedRevision: h1Custody.json().data.revision, confirmedIrreversibleRemoval: true, reviewReference: "Try early purge" },
    });
    expect(purgeEarly.statusCode).toBe(409);
  });

  it("closes clinical vault, shipping override, buyer licence spoofing, IPD prescriber fallback, duplicate wave-pick, transfer Schedule C, storefront suspension, and dispensedAt custody bypasses", async () => {
    vi.stubEnv("PHARMACY_CONTROLLED_WORKFLOWS_ENABLED", "true");
    vi.spyOn(storage.s3Client, "send").mockResolvedValue({} as never);
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "test-account");
    vi.stubEnv("R2_ACCESS_KEY_ID", "test-key");
    vi.stubEnv("R2_SECRET_ACCESS_KEY", "test-secret");
    vi.stubEnv("R2_BUCKET_NAME", "test-only-fake-bucket");

    const f = await setupComplianceBranch({
      drugLicences: [
        { formType: "20", number: "GJ-20-C2", validUntil: "2099-12-31", stateCode: "24", status: "active" },
        { formType: "21", number: "GJ-21-C2", validUntil: "2099-12-31", stateCode: "24", status: "active" },
        { formType: "20B", number: "GJ-20B-C2", validUntil: "2099-12-31", stateCode: "24", status: "active" },
        { formType: "21B", number: "GJ-21B-C2", validUntil: "2099-12-31", stateCode: "24", status: "active" },
        { formType: "20F", number: "GJ-20F-C2", validUntil: "2099-12-31", stateCode: "24", status: "active" },
        { formType: "20G", number: "GJ-20G-C2", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      ],
      scheduleXEnabled: true,
    });
    const sxMed = await seedMedicineWithBatch({ organizationId: f.organizationId, locationId: f.locationId, actorId: f.user.id, name: "ClinicalKetamine", scheduleType: "schedule_x" });
    const h1Med = await seedMedicineWithBatch({ organizationId: f.organizationId, locationId: f.locationId, actorId: f.user.id, name: "WaveH1", scheduleType: "schedule_h1" });
    const schCMed = await seedMedicineWithBatch({ organizationId: f.organizationId, locationId: f.locationId, actorId: f.user.id, name: "BiologicVaccine", scheduleType: "general", requiresScheduleC: true });
    const dstSchCMed = await seedMedicineWithBatch({ organizationId: f.organizationId, locationId: f.branchB, actorId: f.user.id, name: "BiologicVaccine", scheduleType: "general", requiresScheduleC: true });

    // 1. Clinical EMR Schedule X dispense: fails without vaultCustodyVerified, succeeds with vaultCustodyVerified=true
    const clinicFx = await setupComplianceBranch({
      workspaceProfile: "clinic",
      drugLicences: [
        { formType: "20", number: "GJ-20-CL", validUntil: "2099-12-31", stateCode: "24", status: "active" },
        { formType: "20F", number: "GJ-20F-CL", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      ],
      scheduleXEnabled: true,
    });
    const clinicSxMed = await seedMedicineWithBatch({ organizationId: clinicFx.organizationId, locationId: clinicFx.locationId, actorId: clinicFx.user.id, name: "ClinicalKetamine", scheduleType: "schedule_x" });
    const clinicPatient = await Patient.create({ organizationId: clinicFx.organizationId, name: "EMR SX Patient", address: "12 CG Road, Ahmedabad" });
    const encounter = await Encounter.create({ organizationId: clinicFx.organizationId, locationId: clinicFx.locationId, patientId: clinicPatient.id, doctorId: clinicFx.doctorUser.id, status: "completed" });
    const rx = await Prescription.create({
      organizationId: clinicFx.organizationId,
      locationId: clinicFx.locationId,
      patientId: clinicPatient.id,
      encounterId: encounter.id,
      doctorId: clinicFx.doctorUser.id,
      medicineId: clinicSxMed.med.id,
      medicineName: clinicSxMed.med.name,
      doctorRegistrationNumber: "GMC-COMP-9901",
      dosage: "1",
      frequency: "STAT",
      duration: "1 day",
    });
    await PrescriptionSealingService.sealPrescription(rx.id, clinicFx.doctorUser.id);
    await ClinicalNote.create({
      organizationId: clinicFx.organizationId,
      locationId: clinicFx.locationId,
      patientId: clinicPatient.id,
      encounterId: encounter.id,
      doctorId: clinicFx.doctorUser.id,
      subjective: { chiefComplaint: "Procedural sedation" },
      status: "signed",
      signature: { signerId: clinicFx.doctorUser.id, signerName: "Dr. Compliance", signedAt: new Date() },
      plan: { prescriptionIds: [rx._id] },
    });
    const noVaultDispense = await app.inject({
      method: "POST",
      url: "/api/pharmacy/dispense",
      headers: { ...clinicFx.headers, "idempotency-key": `emr_nv_${uid()}` },
      payload: {
        locationId: clinicFx.locationId,
        patientId: clinicPatient.id,
        doctorId: clinicFx.doctorUser.id,
        encounterId: encounter.id,
        prescriptionIds: [rx.id],
        items: [{ medicineId: clinicSxMed.med.id, quantity: 1 }],
        prescriptionAllocations: [{ prescriptionId: rx.id, medicineId: clinicSxMed.med.id, quantity: 1 }],
      },
    });
    expect(noVaultDispense.statusCode).toBe(409);

    const vaultDispense = await app.inject({
      method: "POST",
      url: "/api/pharmacy/dispense",
      headers: { ...clinicFx.headers, "idempotency-key": `emr_v_${uid()}` },
      payload: {
        locationId: clinicFx.locationId,
        patientId: clinicPatient.id,
        doctorId: clinicFx.doctorUser.id,
        encounterId: encounter.id,
        vaultCustodyVerified: true,
        prescriptionIds: [rx.id],
        items: [{ medicineId: clinicSxMed.med.id, quantity: 1 }],
        prescriptionAllocations: [{ prescriptionId: rx.id, medicineId: clinicSxMed.med.id, quantity: 1 }],
      },
    });
    expect(vaultDispense.statusCode, vaultDispense.body).toBe(201);
    const sxRegRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/schedule-x-register?locationId=${clinicFx.locationId}`,
      headers: clinicFx.headers,
    });
    expect(sxRegRes.statusCode, sxRegRes.body).toBe(200);
    expect(sxRegRes.json().data[0]).toMatchObject({
      channel: "clinical",
      medicineName: clinicSxMed.med.name,
      requiresReview: false,
      missingEvidence: [],
    });

    // 2. External-prescriptions/products exposes controlled medicine when branch flag enabled
    const extProds = await app.inject({
      method: "GET",
      url: `/api/pharmacy/external-prescriptions/products?locationId=${f.locationId}`,
      headers: f.headers,
    });
    expect(extProds.statusCode).toBe(200);
    expect(extProds.json().data.items.some((i: any) => i.id === sxMed.med.id)).toBe(true);

    // 3. Wholesale shippingStateCode / dispatch.shippingStateCode override & buyerLicenceNumber spoofing rejected
    const sxBuyer = await PharmacyParty.create({
      organizationId: f.organizationId,
      locationIds: [f.locationId],
      kinds: ["customer"],
      customerType: "chemist",
      name: "Gujarat 20F Buyer",
      normalizedName: "gujarat 20f buyer",
      address: "Ashram Rd",
      stateCode: "24",
      gstRegistration: "registered",
      gstin: "24AABCS2222F1Z5",
      licence: { number: "GJ-20F-BUYER", formType: "20F", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      createdBy: f.user.id,
      updatedBy: f.user.id,
    });
    expect((await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: f.headers,
      payload: {
        locationId: f.locationId,
        customerId: sxBuyer.id,
        shippingStateCode: "27",
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "override-state-1", medicineId: sxMed.med.id, expectedUnitVersion: 1, packs: 0, looseUnits: 1, priceBasis: "ptr", rateUnit: "base", tradeDiscountBps: 0, discountPaise: 0 }],
      },
    })).statusCode).toBe(409);

    const sxWhlQuote = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: f.headers,
      payload: {
        locationId: f.locationId,
        customerId: sxBuyer.id,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        scheduleXControl: { vaultCustodyVerified: true, signedIndentRef: "IND-SX-1" },
        lines: [{ lineId: "sx-wholesale-1", medicineId: sxMed.med.id, expectedUnitVersion: 1, packs: 0, looseUnits: 1, priceBasis: "ptr", rateUnit: "base", tradeDiscountBps: 0, discountPaise: 0 }],
      },
    });
    expect(sxWhlQuote.statusCode, sxWhlQuote.body).toBe(200);
    const sxQData = sxWhlQuote.json().data;
    const baseWhlIssue = {
      locationId: f.locationId,
      customerId: sxBuyer.id,
      expectedCustomerRevision: 0,
      expectedProfileRevision: sxQData.seller.revision,
      expectedInventoryMode: "tracked",
      expectedTotalPaise: sxQData.calculation.totals.payablePaise,
      expectedQuoteHash: sxQData.quoteHash,
      invoiceDiscountPaise: 0,
      roundOffPaise: 0,
      lines: [{ lineId: "sx-wholesale-1", medicineId: sxMed.med.id, expectedUnitVersion: 1, expectedStockRevision: 1, packs: 0, looseUnits: 1, priceBasis: "ptr", rateUnit: "base", tradeDiscountBps: 0, discountPaise: 0, expectedLineTotalPaise: sxQData.calculation.lines[0].grossAmountPaise }],
    };
    expect((await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...f.headers, "idempotency-key": `spoof_lic_${uid()}` },
      payload: { ...baseWhlIssue, scheduleXControl: { vaultCustodyVerified: true, signedIndentRef: "IND-SX-1", buyerLicenceNumber: "SPOOFED-999" } },
    })).statusCode).toBe(409);
    expect((await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...f.headers, "idempotency-key": `disp_st_${uid()}` },
      payload: { ...baseWhlIssue, dispatch: { mode: "delivery", shippingStateCode: "27", shippingAddress: "Mumbai Depot", shippingPinCode: "400001" }, scheduleXControl: { vaultCustodyVerified: true, signedIndentRef: "IND-SX-1" } },
    })).statusCode).toBe(409);

    // 4. IPD controlled issue without doctorId must reject (no actor fallback)
    const ipdPatient = await Patient.create({ organizationId: f.organizationId, name: "IPD SX Patient", address: "Ward 1, Ahmedabad" });
    const ipdReq = await app.inject({
      method: "POST",
      url: "/api/pharmacy/ipd/requisitions",
      headers: f.headers,
      payload: { locationId: f.locationId, patientId: ipdPatient.id, admissionRef: "IPD-SX-99", wardName: "OT-1", lines: [{ medicineId: sxMed.med.id, requestedQty: 1 }] },
    });
    expect(ipdReq.statusCode).toBe(201);
    expect((await app.inject({
      method: "POST",
      url: `/api/pharmacy/ipd/requisitions/${ipdReq.json().data._id}/issue`,
      headers: f.headers,
      payload: { locationId: f.locationId, vaultCustodyVerified: true },
    })).statusCode).toBe(409);

    // 5. Courier wave-pick duplicate medicine lines & unvalidated invoiceId
    const h1RxRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/external-prescriptions",
      headers: { ...f.headers, "idempotency-key": `wv_rx_${uid()}` },
      payload: {
        locationId: f.locationId,
        reference: `RX-WV-${uid()}`,
        issuedOn: new Date().toISOString().slice(0, 10),
        validUntil: "2099-12-31",
        patientName: "Wave Patient",
        patientAddress: "Navrangpura",
        prescriberName: "Dr. Patel",
        prescriberAddress: "Clinic Patel",
        prescriberRegistration: "GMC-7712",
        prescriberCouncil: "Gujarat Medical Council",
        prescriberReviewReference: "REV-WV",
        sourceReference: "Signed H1 Rx",
        reviewConfirmed: true,
        lines: [{ medicineId: h1Med.med.id, quantity: 3, expectedUnitVersion: 1, expectedDispensingRevision: 1, instructions: "1 tab BD" }],
      },
    });
    expect(h1RxRes.statusCode, h1RxRes.body).toBe(201);
    const waveExtId = h1RxRes.json().data.id;
    expect((await app.inject({
      method: "POST",
      url: "/api/pharmacy/courier/wave-pick",
      headers: f.headers,
      payload: {
        locationId: f.locationId,
        waveCode: "W-DUP",
        recipientName: "Wave Patient",
        recipientPincode: "380009",
        pharmacistApproved: true,
        externalPrescriptionId: waveExtId,
        lines: [{ medicineId: h1Med.med.id, quantity: 2 }, { medicineId: h1Med.med.id, quantity: 2 }],
      },
    })).statusCode).toBe(409);
    expect((await app.inject({
      method: "POST",
      url: "/api/pharmacy/courier/shipments",
      headers: f.headers,
      payload: { locationId: f.locationId, invoiceId: new mongoose.Types.ObjectId().toString(), provider: "manual", awbNumber: "AWB-X1", recipientName: "P1", recipientPincode: "380009" },
    })).statusCode).toBe(404);

    // 6. Transfer Schedule C licence verified at dispatch when Form 21 suspends after approval
    await PharmacyTaxProfile.create({
      organizationId: f.organizationId,
      locationId: f.branchB,
      revision: 1,
      registration: "regular",
      dispensaryMode: "licensed_pharmacy",
      legalName: "Compliance Pharmacy Entity",
      address: "Ring Road, Surat",
      city: "Surat",
      pincode: "395002",
      stateCode: "24",
      gstin: "24AAACE1234F1Z5",
      drugLicenceNumbers: ["GJ-20-BB", "GJ-21-BB"],
      drugLicences: [
        { formType: "20", number: "GJ-20-BB", validUntil: "2099-12-31", stateCode: "24", status: "active" },
        { formType: "21", number: "GJ-21-BB", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      ],
      authorisedSignatory: "Branch B Pharmacist",
      reviewReference: "REV-TAX-BB",
      minimumHsnDigits: 4,
      electronicReportingRequired: false,
      pricesIncludeTax: true,
      confirmedBy: f.user.id,
      confirmedAt: new Date(),
    });
    await Medicine.updateOne({ _id: dstSchCMed.med._id }, { $set: { name: schCMed.med.name } });
    const trfCreate = await app.inject({
      method: "POST",
      url: "/api/pharmacy/transfers",
      headers: { ...f.headers, "idempotency-key": `trfc_${uid()}` },
      payload: {
        locationId: f.locationId,
        destinationLocationId: f.branchB,
        sourceMedicineId: schCMed.med.id,
        destinationMedicineId: dstSchCMed.med.id,
        sourceBatchId: schCMed.batch.id,
        quantity: 1,
        reviewReference: "Sch C transfer check",
        transportReference: "TRF-SCHC-1",
      },
    });
    expect(trfCreate.statusCode, trfCreate.body).toBe(201);
    const trfId = trfCreate.json().data.id;
    expect((await app.inject({
      method: "POST",
      url: `/api/pharmacy/transfers/${trfId}/approve`,
      headers: { ...f.headers, "idempotency-key": `trfa_${uid()}` },
      payload: { locationId: f.locationId, expectedRevision: 0, reviewReference: "Sch C transfer approval review" },
    })).statusCode).toBe(200);
    await PharmacyTaxProfile.updateOne(
      { locationId: f.locationId, "drugLicences.formType": "21" },
      { $set: { "drugLicences.$.status": "suspended", "drugLicences.$.formType": "21", "drugLicences.$.number": "GJ-21-C2" } },
    );
    await PharmacyTaxProfile.updateOne(
      { locationId: f.locationId },
      { $pull: { drugLicences: { formType: "21B" } } },
    );
    expect((await app.inject({
      method: "POST",
      url: `/api/pharmacy/transfers/${trfId}/dispatch`,
      headers: { ...f.headers, "idempotency-key": `trfd_${uid()}` },
      payload: { locationId: f.locationId, expectedRevision: 1, reviewReference: "Sch C transfer dispatch review" },
    })).statusCode).toBe(409);

    // 7. Storefront hides requiresScheduleC when Form 21 missing/suspended & returns 404 when retail licences suspend
    await Location.updateOne({ _id: f.locationId }, { $set: { isPublished: true, "publicPharmacy.catalogueEnabled": true, "publicPharmacy.pickupEnabled": true, "publicPharmacy.revision": 1 } });
    const slug = await publicSlug("location", f.locationId, "Compliance Storefront");
    const pubWithout21 = await app.inject({ method: "GET", url: `/api/public/locations/${slug}/medicines` });
    expect(pubWithout21.statusCode, pubWithout21.body).toBe(200);
    expect(pubWithout21.json().data.items.some((i: any) => i.id === schCMed.med.id)).toBe(false);
    await PharmacyTaxProfile.updateOne({ locationId: f.locationId }, { $set: { "drugLicences.$[].status": "suspended" } });
    expect((await app.inject({ method: "GET", url: `/api/public/locations/${slug}/medicines` })).statusCode).toBe(404);

    // 8. File custody statutory floor anchors to max(attachedAt, register dispensedAt)
    const oldAttachedAt = new Date("2025-01-10T00:00:00.000Z");
    const recentDispenseAt = new Date("2026-11-01T00:00:00.000Z");
    const attDoc = await PharmacyPrescriptionAttachment.create({
      organizationId: f.organizationId,
      locationId: f.locationId,
      sourceKind: "outside",
      prescriptionId: new mongoose.Types.ObjectId(waveExtId),
      state: "attached",
      attachedAt: oldAttachedAt,
      actorId: f.user.id,
      requestKey: `att_req_${uid()}`,
      requestHash: "b".repeat(64),
      nameCiphertext: "enc:v1:stub",
      contentType: "application/pdf",
      size: 100,
      sha256: "a".repeat(64),
      objectKeyCiphertext: "enc:v1:stub-key",
    });
    await PharmacyFileCustody.create({
      organizationId: f.organizationId,
      locationId: f.locationId,
      fileId: attDoc._id,
      revision: 0,
      state: "retained",
      retainUntil: new Date("2028-02-01T00:00:00.000Z"),
      legalHold: false,
      uploadLeases: [],
    });
    await ScheduleH1Register.create({
      organizationId: f.organizationId,
      locationId: f.locationId,
      recordVersion: 2,
      externalPrescriptionId: waveExtId,
      externalPrescriptionRevision: 1,
      medicineId: h1Med.med.id,
      medicineName: h1Med.med.name,
      scheduleType: "schedule_h1",
      batchKey: "aggregate",
      batchNumber: "H1-LATE",
      expiryDate: new Date("2029-01-01T00:00:00.000Z"),
      quantityDispensed: 1,
      patientName: "Wave Patient",
      patientAddress: "Navrangpura",
      doctorName: "Dr. Patel",
      doctorAddress: "Clinic Patel",
      doctorRegNumber: "GMC-7712",
      doctorCouncil: "Gujarat Medical Council",
      doctorReviewReference: "REV-WV",
      doctorReviewRevision: 1,
      dispensedBy: f.user.id,
      dispensedByName: f.user.name,
      pharmacistRegNumber: "RPH-1",
      pharmacistCouncil: "Gujarat State Pharmacy Council",
      pharmacistReviewReference: "REV-PH-1",
      pharmacistReviewRevision: 1,
      classificationReviewReference: "REV-CLASS-H1",
      signatureMode: "reviewed_electronic_record",
      dispenseId: new mongoose.Types.ObjectId(),
      invoiceId: new mongoose.Types.ObjectId(),
      dispensedAt: recentDispenseAt,
      retentionUntil: new Date("2029-12-01T00:00:00.000Z"),
    });
    const custodyTryShort = await app.inject({
      method: "PUT",
      url: `/api/pharmacy/prescription-files/${attDoc._id}/custody`,
      headers: f.headers,
      payload: {
        locationId: f.locationId,
        expectedRevision: 0,
        retainUntil: "2029-01-15T00:00:00.000Z", // > oldAttachedAt + 3y (2028-01-10), < recentDispenseAt + 3y (2029-11-01)
        legalHold: false,
        policyReference: "Short H1 try",
        reviewReference: "Rev late dispense",
        confirmed: true,
      },
    });
    expect(custodyTryShort.statusCode, custodyTryShort.body).toBe(409);
  });
});
