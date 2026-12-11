import { describe, expect, it, vi } from "vitest";
import { AuditLog } from "../models/AuditLog.ts";
import { Location } from "../models/Location.ts";
import { Organization } from "../models/Organization.ts";
import { Role } from "../models/Role.ts";
import { User } from "../models/User.ts";
import { migratePharmacyRbacDefaults } from "../services/PharmacyRbacMigrationService.ts";
import { CASHIER_PERMISSIONS, LOCATION_MANAGER_PERMISSIONS, PHARMACIST_PERMISSIONS, getEffectivePermissions } from "../utilities/permissions.ts";
import { PHARMACY_ROLE_PRESETS } from "../utilities/pharmacyPermissions.ts";

describe("Pharmacy RBAC safe migration for existing organizations", () => {
  it("previews then safely migrates unmodified built-in defaults and missing org presets while preserving custom/emptied/deleted roles", async () => {
    const root = await User.create({ name: "Migration root", role: "root", email: "pharmacy-rbac-root@example.test" });
    await Role.deleteMany({ name: { $in: ["pharmacist", "cashier", "location_manager"] }, organizationId: null });

    const legacyPharmacist = await Role.create({
      name: "pharmacist",
      isSystemRole: true,
      permissions: ["VIEW_STAFF", "VIEW_LOCATIONS", "VIEW_PATIENTS", "VIEW_EHR", "MANAGE_MEDICINES"],
    });
    const customCashier = await Role.create({
      name: "cashier",
      isSystemRole: true,
      permissions: ["VIEW_BILLING"],
      version: 2,
    });
    const emptiedManager = await Role.create({
      name: "location_manager",
      isSystemRole: true,
      permissions: [],
    });

    const pharmacyOrg = await Organization.create({
      name: "Existing Pharmacy Shop",
      city: "Surat",
      workspaceProfile: "pharmacy",
      countryCode: "IN",
      currency: "INR",
    });
    const clinicWithPharmacy = await Organization.create({
      name: "Existing Clinic With Dispensary",
      city: "Pune",
      workspaceProfile: "clinic",
      countryCode: "IN",
      currency: "INR",
    });
    await Location.create({
      organizationId: clinicWithPharmacy._id,
      name: "Clinic Dispensary",
      city: "Pune",
      pharmacyCapability: { enabled: true, revision: 1 },
    });
    const clinicOnlyOrg = await Organization.create({
      name: "Pure Outpatient Clinic",
      city: "Mumbai",
      workspaceProfile: "clinic",
      countryCode: "IN",
      currency: "INR",
    });

    // Existing custom override & intentionally deleted optional preset on pharmacyOrg
    const existingCustomCashier = await Role.create({
      name: "pharmacy_cashier",
      organizationId: pharmacyOrg._id,
      permissions: ["PHARMACY_SELL"],
    });
    await AuditLog.create({
      userId: root._id,
      organizationId: pharmacyOrg._id,
      action: "ROLE_DELETED",
      targetId: pharmacyOrg._id,
      targetModel: "Role",
      category: "ADMIN",
      details: { role: "pharmacy_wholesale_operator", roleName: "pharmacy_wholesale_operator" },
    });

    // Dry-run preview mutates nothing
    const preview = await migratePharmacyRbacDefaults(root.id, false);
    expect(preview).toContainEqual({ scope: "global", role: "pharmacist", state: "eligible" });
    expect(preview).toContainEqual({ scope: "global", role: "cashier", state: "preserved" });
    expect(preview).toContainEqual({ scope: "global", role: "location_manager", state: "preserved" });
    expect(preview).toContainEqual({ scope: "organization", organizationId: pharmacyOrg.id, role: "pharmacy_owner", state: "eligible" });
    expect(preview).toContainEqual({ scope: "organization", organizationId: clinicWithPharmacy.id, role: "pharmacy_owner", state: "eligible" });
    expect(preview.some(row => row.organizationId === clinicOnlyOrg.id)).toBe(false);
    expect((await Role.findById(legacyPharmacist.id))!.permissions).toContain("VIEW_EHR");

    // Apply migration
    const applied = await migratePharmacyRbacDefaults(root.id, true);
    expect(applied).toContainEqual({ scope: "global", role: "pharmacist", state: "updated" });
    expect(applied).toContainEqual({ scope: "organization", organizationId: pharmacyOrg.id, role: "pharmacy_owner", state: "updated" });
    expect(applied).toContainEqual({ scope: "organization", organizationId: clinicWithPharmacy.id, role: "pharmacy_pharmacist", state: "updated" });

    expect(new Set((await Role.findById(legacyPharmacist.id))!.permissions)).toEqual(new Set(PHARMACIST_PERMISSIONS));
    expect((await Role.findById(customCashier.id))!.permissions).toEqual(["VIEW_BILLING"]);
    expect((await Role.findById(emptiedManager.id))!.permissions).toEqual([]);
    expect((await Role.findById(existingCustomCashier.id))!.permissions).toEqual(["PHARMACY_SELL"]);
    expect(await Role.exists({ organizationId: pharmacyOrg._id, name: "pharmacy_wholesale_operator" })).toBeFalsy();
    expect(await Role.exists({ organizationId: clinicOnlyOrg._id })).toBeFalsy();

    // Idempotent re-run performs zero additional updates
    const secondRun = await migratePharmacyRbacDefaults(root.id, true);
    expect(secondRun.filter(row => row.state === "updated")).toEqual([]);
    expect(secondRun).toContainEqual({ scope: "global", role: "pharmacist", state: "up_to_date" });

    // Verified cache/live permissions updated immediately
    expect(await getEffectivePermissions("pharmacist", pharmacyOrg.id, 1, true)).toEqual(new Set(PHARMACIST_PERMISSIONS));
    expect(CASHIER_PERMISSIONS).toContain("PHARMACY_SELL");
    expect(LOCATION_MANAGER_PERMISSIONS).toContain("PHARMACY_TRANSFER");
    expect(PHARMACY_ROLE_PRESETS.length).toBe(6);
  });

  it("rejects non-root callers and rolls back default role upgrades if audit fails", async () => {
    const staff = await User.create({ name: "Pharmacist", role: "pharmacist", email: "pharmacy-rbac-denied@example.test" });
    await expect(migratePharmacyRbacDefaults(staff.id, true)).rejects.toThrow("platform root");

    const root = await User.findOne({ role: "root", email: "pharmacy-rbac-root@example.test" });
    await Role.deleteMany({ name: "cashier", organizationId: null });
    const legacyCashier = await Role.create({
      name: "cashier",
      isSystemRole: true,
      permissions: ["VIEW_STAFF", "VIEW_LOCATIONS", "VIEW_PATIENTS", "VIEW_BILLING", "MANAGE_BILLING"],
    });
    const spy = vi.spyOn(AuditLog, "create").mockRejectedValueOnce(new Error("audit unavailable"));
    try {
      await expect(migratePharmacyRbacDefaults(root!.id, true)).rejects.toThrow("audit unavailable");
    } finally {
      spy.mockRestore();
    }
    expect((await Role.findById(legacyCashier.id))!.permissions).toEqual([
      "VIEW_STAFF",
      "VIEW_LOCATIONS",
      "VIEW_PATIENTS",
      "VIEW_BILLING",
      "MANAGE_BILLING",
    ]);
  });
});
