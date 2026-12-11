import crypto from "node:crypto";
import mongoose from "mongoose";
import { beforeAll, describe, expect, it } from "vitest";
import { app } from "../index.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { Location } from "../models/Location.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { ModuleRegistry } from "../models/ModuleRegistry.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { Organization } from "../models/Organization.ts";
import { Patient } from "../models/Patient.ts";
import { PharmacyRecall } from "../models/PharmacyRecall.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { Role } from "../models/Role.ts";
import { User } from "../models/User.ts";
import { handleClinicalWebSocket } from "../notifications/websocket.ts";
import { PHARMACY_ROLE_PRESETS } from "../utilities/pharmacyPermissions.ts";
import { CASHIER_PERMISSIONS, LOCATION_MANAGER_PERMISSIONS, PHARMACIST_PERMISSIONS, getEffectivePermissions } from "../utilities/permissions.ts";
import { provisionOrganization } from "../services/OrganizationProvisioningService.ts";
import { fixtureAccessToken } from "./helpers/sessionFixture.ts";
import { pharmacyTaxFixture } from "./helpers/pharmacyTaxFixture.ts";

const uid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);

async function makeStaff(
  role: string,
  organizationId: string,
  locationAccess: { mode: "all" } | { mode: "selected"; locationIds: string[] } = { mode: "all" },
) {
  const email = `${role}-${uid()}@example.test`;
  const user = await User.create({ name: `Staff ${role}`, email, role });
  await OrgMember.create({ organizationId, userId: user._id, role, locationAccess });
  const token = await fixtureAccessToken({ id: user.id, role, email, organization_id: organizationId });
  return { user, headers: { cookie: `access_token=${token}` } };
}

describe("Pharmacy RBAC and authorization remediation", () => {
  let clinicOrgId: string;
  let otherOrgId: string;
  let mainLocId: string;
  let siblingLocId: string;
  let otherLocId: string;
  let medicineId: string;
  let doctorHeaders: { cookie: string };
  let nurseHeaders: { cookie: string };
  let labTechHeaders: { cookie: string };
  let customEhrHeaders: { cookie: string };
  let pharmacistHeaders: { cookie: string };
  let cashierHeaders: { cookie: string };
  let pharmacyOwnerHeaders: { cookie: string };
  let pharmacyOwnerSiblingDeniedHeaders: { cookie: string };
  let locationManagerHeaders: { cookie: string };
  let rootHeaders: { cookie: string };

  beforeAll(async () => {
    await app.ready();
    await Promise.all(Object.values(mongoose.models).map(model => model.init()));

    const clinicOrg = await Organization.create({
      name: `Hospital ${uid()}`,
      city: "Surat",
      countryCode: "IN",
      currency: "INR",
      workspaceProfile: "clinic",
      maxLocations: 10,
      maxStaff: 50,
    });
    const otherOrg = await Organization.create({
      name: `Foreign Pharmacy ${uid()}`,
      city: "Pune",
      countryCode: "IN",
      currency: "INR",
      workspaceProfile: "pharmacy",
    });
    clinicOrgId = clinicOrg.id;
    otherOrgId = otherOrg.id;

    const mainLoc = await Location.create({
      organizationId: clinicOrgId,
      name: "Hospital Pharmacy Wing",
      city: "Surat",
      facilityType: "pharmacy",
      pharmacyCapability: { enabled: true, retailEnabled: true, wholesaleEnabled: true, inventoryMode: "tracked", revision: 1 },
    });
    const siblingLoc = await Location.create({
      organizationId: clinicOrgId,
      name: "Sibling Wing",
      city: "Surat",
      facilityType: "pharmacy",
      pharmacyCapability: { enabled: true, retailEnabled: true, wholesaleEnabled: false, inventoryMode: "tracked", revision: 1 },
    });
    const otherLoc = await Location.create({
      organizationId: otherOrgId,
      name: "Foreign Branch",
      city: "Pune",
      facilityType: "pharmacy",
      pharmacyCapability: { enabled: true, retailEnabled: true, wholesaleEnabled: false, inventoryMode: "tracked", revision: 1 },
    });
    mainLocId = mainLoc.id;
    siblingLocId = siblingLoc.id;
    otherLocId = otherLoc.id;

    const med = await Medicine.create({
      locationId: mainLocId,
      name: `Paracetamol ${uid()}`,
      genericName: "Paracetamol",
      stockQuantity: 25,
      price: 40,
      costPrice: 18,
      batchNumber: "RBAC-01",
      expiryDate: new Date("2099-12-31"),
    });
    await MedicineBatch.create({
      organizationId: clinicOrgId,
      locationId: mainLocId,
      medicineId: med._id,
      batchNumber: "RBAC-01",
      quantity: 25,
      purchaseCost: 18,
      sellingPrice: 40,
      expiryDate: new Date("2099-12-31"),
    });
    medicineId = med.id;

    const admin = await makeStaff("admin", clinicOrgId);
    await pharmacyTaxFixture(mainLocId, [medicineId], admin.user.id);
    await PharmacyTaxProfile.updateOne(
      { locationId: mainLocId },
      { $set: { wholesaleDrugLicenceNumbers: ["GJ-20B-123"], wholesaleAuthorisedSignatory: "Owner" } },
    );

    await Role.create({
      name: "custom_clinical_ehr",
      organizationId: clinicOrgId,
      permissions: ["VIEW_PATIENTS", "VIEW_EHR", "MANAGE_CLINICAL_NOTES"],
    });
    const ownerPreset = PHARMACY_ROLE_PRESETS.find(preset => preset.name === "pharmacy_owner")!;
    await Role.create({
      name: "pharmacy_owner",
      organizationId: clinicOrgId,
      permissions: [...ownerPreset.permissions],
    });

    doctorHeaders = (await makeStaff("doctor", clinicOrgId, { mode: "selected", locationIds: [mainLocId] })).headers;
    nurseHeaders = (await makeStaff("nurse", clinicOrgId, { mode: "selected", locationIds: [mainLocId] })).headers;
    labTechHeaders = (await makeStaff("lab_tech", clinicOrgId, { mode: "selected", locationIds: [mainLocId] })).headers;
    customEhrHeaders = (await makeStaff("custom_clinical_ehr", clinicOrgId, { mode: "selected", locationIds: [mainLocId] })).headers;
    pharmacistHeaders = (await makeStaff("pharmacist", clinicOrgId, { mode: "selected", locationIds: [mainLocId] })).headers;
    cashierHeaders = (await makeStaff("cashier", clinicOrgId, { mode: "selected", locationIds: [mainLocId] })).headers;
    pharmacyOwnerHeaders = (await makeStaff("pharmacy_owner", clinicOrgId, { mode: "all" })).headers;
    pharmacyOwnerSiblingDeniedHeaders = (await makeStaff("pharmacy_owner", clinicOrgId, { mode: "selected", locationIds: [mainLocId] })).headers;
    locationManagerHeaders = (await makeStaff("location_manager", clinicOrgId, { mode: "selected", locationIds: [mainLocId] })).headers;

    const rootUser = await User.create({ name: "Root", email: `root-${uid()}@example.test`, role: "root" });
    rootHeaders = { cookie: `access_token=${await fixtureAccessToken({ id: rootUser.id, role: "root", email: rootUser.email! })}` };
  });

  it("blocks clinical VIEW_EHR roles from pharmacy stock, Rx queues, files, and statutory registers", async () => {
    const blockedUrls = [
      `/api/medicines?locationId=${mainLocId}`,
      `/api/pharmacy/medicines/${medicineId}/batches`,
      `/api/pharmacy/expiring?locationId=${mainLocId}&days=365`,
      `/api/pharmacy/pending-prescriptions?locationId=${mainLocId}`,
      `/api/pharmacy/prescriptions/pending?locationId=${mainLocId}`,
      `/api/pharmacy/prescription-files?locationId=${mainLocId}`,
      `/api/pharmacy/schedule-h1-register?locationId=${mainLocId}`,
      `/api/pharmacy/schedule-x-register?locationId=${mainLocId}`,
      `/api/pharmacy/ndps-register?locationId=${mainLocId}`,
    ];
    for (const headers of [doctorHeaders, nurseHeaders, labTechHeaders, customEhrHeaders]) {
      for (const url of blockedUrls) {
        const res = await app.inject({ method: "GET", url, headers });
        expect(res.statusCode, `${url} -> ${res.body}`).toBe(403);
      }
      const caps = await app.inject({ method: "GET", url: `/api/pharmacy/locations/${mainLocId}/capabilities`, headers });
      expect(caps.statusCode, caps.body).toBe(200);
      expect(caps.json().data.actions).toMatchObject({
        viewStock: false,
        viewRxQueue: false,
        readRegister: false,
        readFiles: false,
      });
    }
  });

  it("gives built-in pharmacist full operational pharmacy access without clinical EHR exposure", async () => {
    expect(PHARMACIST_PERMISSIONS).not.toContain("VIEW_EHR");
    const patient = await Patient.create({ organizationId: clinicOrgId, name: "Hospital Patient", phone: "9876501111" });
    const medHistory = await app.inject({ method: "GET", url: `/api/patients/${patient.id}/timeline`, headers: pharmacistHeaders });
    expect(medHistory.statusCode).toBe(403);

    const caps = await app.inject({ method: "GET", url: `/api/pharmacy/locations/${mainLocId}/capabilities`, headers: pharmacistHeaders });
    expect(caps.statusCode, caps.body).toBe(200);
    expect(caps.json().data.actions).toMatchObject({
      viewStock: true,
      viewCost: true,
      manageCatalog: true,
      receiveStock: true,
      adjustStock: true,
      viewRxQueue: true,
      dispense: true,
      readRegister: true,
      exportRegister: true,
      sell: true,
      collect: true,
      viewSales: true,
      manageCustomers: true,
      viewPurchases: true,
      managePurchases: true,
      processReturn: true,
      approveReturn: true,
      openTill: true,
      closeTill: true,
      viewReports: true,
      manageSettings: false,
    });

    const salesProductsRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/sales/products?locationId=${mainLocId}`,
      headers: pharmacistHeaders,
    });
    expect(salesProductsRes.statusCode, salesProductsRes.body).toBe(200);
    const purchasesRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/purchases?locationId=${mainLocId}`,
      headers: pharmacistHeaders,
    });
    expect(purchasesRes.statusCode, purchasesRes.body).toBe(200);
    expect((await app.inject({ method: "GET", url: `/api/pharmacy/medicines/${medicineId}/recall-impact?locationId=${mainLocId}`, headers: pharmacistHeaders })).statusCode).toBe(403);
  });

  it("gives built-in cashier pharmacy POS and till access while blocking cost, register, Rx queue, and EHR", async () => {
    expect(CASHIER_PERMISSIONS).not.toContain("VIEW_EHR");
    expect(LOCATION_MANAGER_PERMISSIONS).not.toContain("VIEW_EHR");

    const caps = await app.inject({ method: "GET", url: `/api/pharmacy/locations/${mainLocId}/capabilities`, headers: cashierHeaders });
    expect(caps.statusCode, caps.body).toBe(200);
    expect(caps.json().data.actions).toMatchObject({
      viewStock: true,
      viewSales: true,
      sell: true,
      collect: true,
      manageCustomers: true,
      viewTill: true,
      openTill: true,
      closeTill: true,
      moveTillCash: true,
      viewCost: false,
      viewRxQueue: false,
      dispense: false,
      readRegister: false,
      exportRegister: false,
      manageCatalog: false,
      receiveStock: false,
      managePurchases: false,
      manageSettings: false,
    });

    const stockRes = await app.inject({ method: "GET", url: `/api/medicines?locationId=${mainLocId}`, headers: cashierHeaders });
    expect(stockRes.statusCode).toBe(200);
    expect(stockRes.json().data[0]).not.toHaveProperty("costPrice");
    expect((await app.inject({ method: "GET", url: `/api/pharmacy/schedule-h1-register?locationId=${mainLocId}`, headers: cashierHeaders })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: `/api/pharmacy/pending-prescriptions?locationId=${mainLocId}`, headers: cashierHeaders })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: `/api/billing/till/drawers?locationId=${mainLocId}`, headers: cashierHeaders })).statusCode).toBe(200);
  });

  it("allows pharmacy_owner across statutory settings, tax, gateway, recalls, DPCO, and billing enablement while preserving branch/org isolation", async () => {
    const allowedGets = [
      `/api/pharmacy/locations/${mainLocId}/tax-profile`,
      `/api/pharmacy/locations/${mainLocId}/invoice-numbering`,
      `/api/pharmacy/locations/${mainLocId}/offline-device`,
      `/api/pharmacy/compliance-gateway?locationId=${mainLocId}`,
      `/api/pharmacy/merchant-gateway?locationId=${mainLocId}`,
      `/api/pharmacy/medicines/${medicineId}/recall-impact?locationId=${mainLocId}`,
    ];
    for (const url of allowedGets) {
      const res = await app.inject({ method: "GET", url, headers: pharmacyOwnerHeaders });
      expect(res.statusCode, `${url} -> ${res.body}`).toBe(200);
    }

    const dpcoRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/dpco-ceilings",
      headers: pharmacyOwnerHeaders,
      payload: { locationId: mainLocId, genericName: "Paracetamol", strength: "500mg", dosageForm: "tablet", ceilingPricePaise: 500, notificationRef: "NPPA-2026-1", effectiveFrom: "2026-01-01" },
    });
    expect([200, 201]).toContain(dpcoRes.statusCode);

    const customerCreditRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/parties",
      headers: { ...pharmacyOwnerHeaders, "idempotency-key": crypto.randomUUID() },
      payload: {
        locationId: mainLocId,
        name: "Owner Credit Customer",
        address: "Station Road",
        kinds: ["customer"],
        gstRegistration: "unregistered",
        creditPolicy: { limitPaise: 50000, termsDays: 15, blockOverdue: true },
        memberDiscountBps: 250,
      },
    });
    expect(customerCreditRes.statusCode, customerCreditRes.body).toBe(201);
    expect((await app.inject({
      method: "POST",
      url: "/api/pharmacy/parties",
      headers: { ...pharmacistHeaders, "idempotency-key": crypto.randomUUID() },
      payload: {
        locationId: mainLocId,
        name: "Unauthorized Credit Customer",
        address: "Station Road",
        kinds: ["customer"],
        gstRegistration: "unregistered",
        creditPolicy: { limitPaise: 50000, termsDays: 15, blockOverdue: true },
      },
    })).statusCode).toBe(403);

    // Non-pharmacy org routes stay closed to pharmacy_owner
    expect((await app.inject({ method: "GET", url: "/api/roles", headers: pharmacyOwnerHeaders })).statusCode).toBe(403);
    // Multi-branch restriction: branch-scoped pharmacy_owner cannot configure sibling or foreign branch
    expect((await app.inject({ method: "GET", url: `/api/pharmacy/locations/${siblingLocId}/tax-profile`, headers: pharmacyOwnerSiblingDeniedHeaders })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: `/api/pharmacy/locations/${otherLocId}/tax-profile`, headers: pharmacyOwnerHeaders })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: `/api/pharmacy/locations/${otherLocId}/tax-profile`, headers: rootHeaders })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: `/api/pharmacy/locations/${siblingLocId}/capabilities`, headers: locationManagerHeaders })).statusCode).toBe(404);
  });

  it("applies requireModule('pharmacy') to storefront and stock-reconciliation while leaving settings/capabilities accessible", async () => {
    const toggle = await ModuleRegistry.create({ organizationId: clinicOrgId, moduleKey: "pharmacy", enabled: false, priority: "P1", label: "Pharmacy" });
    try {
      expect((await app.inject({ method: "GET", url: `/api/pharmacy/locations/${mainLocId}/storefront`, headers: pharmacyOwnerHeaders })).statusCode).toBe(403);
      expect((await app.inject({ method: "GET", url: `/api/pharmacy/locations/${mainLocId}/stock-reconciliation`, headers: pharmacyOwnerHeaders })).statusCode).toBe(403);
      expect((await app.inject({ method: "GET", url: `/api/pharmacy/locations/${mainLocId}/settings`, headers: pharmacyOwnerHeaders })).statusCode).toBe(200);
      expect((await app.inject({ method: "GET", url: `/api/pharmacy/locations/${mainLocId}/capabilities`, headers: pharmacyOwnerHeaders })).statusCode).toBe(200);
    } finally {
      await ModuleRegistry.deleteOne({ _id: toggle._id });
    }
  });

  it("seeds pharmacy role presets when provisioning pharmacy organizations without overwriting custom overrides", async () => {
    const email = `owner-${uid()}@example.test`;
    const provisioned = await provisionOrganization(
      { org_name: `Standalone Shop ${uid()}`, city: "Surat", admin_name: "Shop Owner", admin_email: email, admin_password: "Password123!", facilityType: "pharmacy" },
      { workspaceProfile: "pharmacy" },
    );
    const seededRoles = await Role.find({ organizationId: provisioned.organization.id }).lean();
    for (const preset of PHARMACY_ROLE_PRESETS) {
      const match = seededRoles.find(role => role.name === preset.name);
      expect(match, `Missing seeded preset ${preset.name}`).toBeTruthy();
      expect(match!.permissions).toEqual(preset.permissions);
    }

    // Custom role permissions must stay preserved across pharmacy operations
    await Role.updateOne({ organizationId: provisioned.organization.id, name: "pharmacy_cashier" }, { $set: { permissions: ["VIEW_LOCATIONS", "PHARMACY_SELL"] } });
    expect((await getEffectivePermissions("pharmacy_cashier", provisioned.organization.id, 1, true))).toEqual(new Set(["VIEW_LOCATIONS", "PHARMACY_SELL"]));
    expect((await app.inject({ method: "GET", url: `/api/pharmacy/locations/${mainLocId}/capabilities`, headers: pharmacistHeaders })).json().data.actions.manageSettings).toBe(false);
    expect(await AuditLog.countDocuments({ organizationId: clinicOrgId })).toBeGreaterThanOrEqual(0);
  });

  it("enforces branch-scoped members lookup, multi-branch recall/DPCO/gateway isolation, and preset seeding after prior non-enabled saves", async () => {
    const membersOk = await app.inject({ method: "GET", url: `/api/pharmacy/locations/${mainLocId}/members`, headers: pharmacyOwnerHeaders });
    expect(membersOk.statusCode, membersOk.body).toBe(200);
    expect(membersOk.json().data.members.some((m: { role: string }) => m.role === "pharmacist")).toBe(true);
    expect((await app.inject({ method: "GET", url: `/api/pharmacy/locations/${siblingLocId}/members`, headers: pharmacyOwnerSiblingDeniedHeaders })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: `/api/pharmacy/locations/${mainLocId}/members`, headers: cashierHeaders })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: `/api/pharmacy/locations/${mainLocId}/members`, headers: pharmacistHeaders })).statusCode).toBe(403);

    // Multi-branch restriction: Branch-A-only pharmacy_owner cannot alter org-wide DPCO ceilings or merchant gateway
    expect((await app.inject({
      method: "POST",
      url: "/api/pharmacy/dpco-ceilings",
      headers: pharmacyOwnerSiblingDeniedHeaders,
      payload: { locationId: mainLocId, genericName: "Metformin", ceilingPricePaise: 400, notificationRef: "NPPA-2", effectiveFrom: "2026-01-01" },
    })).statusCode).toBe(403);
    expect((await app.inject({
      method: "GET",
      url: `/api/pharmacy/merchant-gateway?locationId=${mainLocId}`,
      headers: pharmacyOwnerSiblingDeniedHeaders,
    })).statusCode).toBe(403);

    // Multi-branch recall visibility & closure bounds
    const siblingMed = await Medicine.create({
      locationId: siblingLocId,
      name: `Sibling Med ${uid()}`,
      genericName: "Sibling",
      stockQuantity: 5,
      price: 10,
      batchNumber: "SIB-1",
      expiryDate: new Date("2099-12-31"),
    });
    const ownerActor = (await User.findOne({ role: "pharmacy_owner" }))!._id;
    const siblingRecallNum = `RCL-${uid()}`;
    const siblingRecall = await PharmacyRecall.create({
      organizationId: clinicOrgId,
      recallNumber: siblingRecallNum,
      normalizedRecallNumber: siblingRecallNum.toUpperCase(),
      medicineId: siblingMed._id,
      productName: siblingMed.name,
      initiatedLocationId: siblingLocId,
      createdBy: ownerActor,
      updatedBy: ownerActor,
      severity: "class_ii",
      reason: "Batch quality check",
      noticeReference: "QA-REF-1",
      branchScopes: [{ locationId: siblingLocId, branchName: "Sibling Wing", medicineId: siblingMed._id, batchIds: [], physicalUnitsAtStart: 5, quarantinedUnits: 5, holdApplied: true }],
      affectedSupplies: [],
    });
    const scopedRecallList = await app.inject({ method: "GET", url: `/api/pharmacy/recalls?locationId=${mainLocId}`, headers: pharmacyOwnerSiblingDeniedHeaders });
    expect(scopedRecallList.statusCode).toBe(200);
    expect(scopedRecallList.json().data.items.some((r: { id: string }) => r.id === siblingRecall.id)).toBe(false);
    expect((await app.inject({ method: "GET", url: `/api/pharmacy/recalls/${siblingRecall.id}?locationId=${mainLocId}`, headers: pharmacyOwnerSiblingDeniedHeaders })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: `/api/pharmacy/recalls/${siblingRecall.id}?locationId=${mainLocId}`, headers: pharmacyOwnerHeaders })).statusCode).toBe(200);

    // Re-spanning recall across both branches cannot be closed by single-branch owner
    const sharedRecallNum = `RCL-${uid()}`;
    const sharedRecall = await PharmacyRecall.create({
      organizationId: clinicOrgId,
      recallNumber: sharedRecallNum,
      normalizedRecallNumber: sharedRecallNum.toUpperCase(),
      medicineId,
      productName: "Shared Product",
      initiatedLocationId: mainLocId,
      createdBy: ownerActor,
      updatedBy: ownerActor,
      severity: "class_i",
      reason: "Multi-branch hold",
      noticeReference: "QA-REF-2",
      branchScopes: [
        { locationId: mainLocId, branchName: "Hospital Pharmacy Wing", medicineId, batchIds: [], physicalUnitsAtStart: 1, quarantinedUnits: 1, holdApplied: true },
        { locationId: siblingLocId, branchName: "Sibling Wing", medicineId: siblingMed._id, batchIds: [], physicalUnitsAtStart: 1, quarantinedUnits: 1, holdApplied: true },
      ],
      affectedSupplies: [],
    });
    expect((await app.inject({
      method: "POST",
      url: `/api/pharmacy/recalls/${sharedRecall.id}/close`,
      headers: pharmacyOwnerSiblingDeniedHeaders,
      payload: { locationId: mainLocId, expectedRevision: 0, closureReference: "CLOSE-1", dispositionSummary: "Disposed", confirmedZeroRemaining: true },
    })).statusCode).toBe(403);

    // Clinical WebSocket accepts pharmacist on granted branch, denies ungranted sibling & cashier
    const connectWs = async (cookieHeader: string, locId: string) => {
      const sent: any[] = [];
      const closed: Array<{ code: number; reason: string }> = [];
      const sock: any = {
        readyState: 1,
        bufferedAmount: 0,
        send: (msg: string) => sent.push(JSON.parse(msg)),
        close: (code: number, reason: string) => closed.push({ code, reason }),
        on: () => {},
      };
      await handleClinicalWebSocket(sock, { headers: { cookie: cookieHeader }, query: { locationId: locId } } as any);
      return { sent, closed };
    };
    const pharmOk = await connectWs(pharmacistHeaders.cookie, mainLocId);
    expect(pharmOk.sent.some(msg => msg.type === "CONNECTED")).toBe(true);
    const pharmSiblingDenied = await connectWs(pharmacistHeaders.cookie, siblingLocId);
    expect(pharmSiblingDenied.closed[0]?.code).toBe(4003);
    const cashierDenied = await connectWs(cashierHeaders.cookie, mainLocId);
    expect(cashierDenied.closed[0]?.code).toBe(4003);

    // Clinic enabling pharmacy after prior disabled save (revision >= 1) seeds missing presets and honors ROLE_DELETED
    const clinicEmail = `clinic-${uid()}@example.test`;
    const clinicProv = await provisionOrganization(
      { org_name: `Clinic Late Pharmacy ${uid()}`, city: "Pune", admin_name: "Clinic Admin", admin_email: clinicEmail, admin_password: "Password123!" },
      { workspaceProfile: "clinic" },
    );
    const clinicOwner = await makeStaff("pharmacy_owner", clinicProv.organization.id, { mode: "all" });
    await Organization.updateOne({ _id: clinicProv.organization.id }, { $set: { countryCode: "IN", currency: "INR" } });
    await PharmacyTaxProfile.create({
      organizationId: clinicProv.organization.id,
      locationId: clinicProv.location.id,
      revision: 1,
      registration: "unregistered",
      legalName: "Clinic Dispensary",
      address: "Main Road",
      city: "Pune",
      pincode: "411001",
      stateCode: "27",
      drugLicenceNumbers: ["MH-20-123"],
      drugLicences: [{ formType: "20", number: "MH-20-123", validUntil: "2099-12-31", stateCode: "27", status: "active" }],
      authorisedSignatory: "Clinic Owner",
      reviewReference: "Verified clinic issuer",
      pricesIncludeTax: true,
      electronicReportingRequired: false,
      minimumHsnDigits: 4,
      confirmedBy: clinicOwner.user._id,
      confirmedAt: new Date(),
    });
    const clinicAdminToken = await fixtureAccessToken({ id: clinicProv.user.id, role: "admin", email: clinicEmail, organization_id: clinicProv.organization.id });
    const clinicAdminHeaders = { cookie: `access_token=${clinicAdminToken}` };
    expect((await app.inject({
      method: "PATCH",
      url: `/api/pharmacy/locations/${clinicProv.location.id}/settings`,
      headers: clinicAdminHeaders,
      payload: { enabled: false, expectedRevision: 0, reviewReference: "Prepare facility before opening" },
    })).statusCode).toBe(200);
    await AuditLog.create({
      userId: clinicProv.user.id,
      organizationId: clinicProv.organization.id,
      action: "ROLE_DELETED",
      targetId: new mongoose.Types.ObjectId(),
      targetModel: "Role",
      category: "ADMIN",
      details: { role: "pharmacy_wholesale_operator", roleName: "pharmacy_wholesale_operator" },
    });
    const enabledRes = await app.inject({
      method: "PATCH",
      url: `/api/pharmacy/locations/${clinicProv.location.id}/settings`,
      headers: clinicAdminHeaders,
      payload: { enabled: true, expectedRevision: 1, reviewReference: "Enable pharmacy after revision bump" },
    });
    expect(enabledRes.statusCode, enabledRes.body).toBe(200);
    expect(await Role.exists({ organizationId: clinicProv.organization.id, name: "pharmacy_owner" })).toBeTruthy();
    expect(await Role.exists({ organizationId: clinicProv.organization.id, name: "pharmacy_wholesale_operator" })).toBeFalsy();
    expect(clinicOwner.user.id).toBeTruthy();
  });
});
