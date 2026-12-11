import mongoose from "mongoose";
import { AuditLog } from "../models/AuditLog.ts";
import { Location } from "../models/Location.ts";
import { ModuleRegistry } from "../models/ModuleRegistry.ts";
import { Organization } from "../models/Organization.ts";
import { Role } from "../models/Role.ts";
import { User } from "../models/User.ts";
import { CRM_ROLE_PERMISSIONS } from "../utilities/crmPermissions.ts";
import { BUILTIN_ROLE_PERMISSIONS, invalidateRoleCache } from "../utilities/permissions.ts";
import { PHARMACY_ROLE_PRESETS } from "../utilities/pharmacyPermissions.ts";
import { withTransaction } from "../utilities/transaction.ts";

const LEGACY_LOCATION_MANAGER_PRE_CRM = [
  "VIEW_PATIENTS",
  "MANAGE_PATIENTS",
  "VIEW_APPOINTMENTS",
  "MANAGE_APPOINTMENTS",
  "MANAGE_QUEUE",
  "VIEW_LOCATIONS",
  "VIEW_BILLING",
  "MANAGE_BILLING",
  "MANAGE_MEDICINES",
  "VIEW_EHR",
  "MANAGE_ORDERS",
];

const LEGACY_BASELINES: Record<string, string[][]> = {
  pharmacist: [["VIEW_STAFF", "VIEW_LOCATIONS", "VIEW_PATIENTS", "VIEW_EHR", "MANAGE_MEDICINES"]],
  cashier: [["VIEW_STAFF", "VIEW_LOCATIONS", "VIEW_PATIENTS", "VIEW_BILLING", "MANAGE_BILLING"]],
  location_manager: [
    LEGACY_LOCATION_MANAGER_PRE_CRM,
    [...new Set([...LEGACY_LOCATION_MANAGER_PRE_CRM, ...(CRM_ROLE_PERMISSIONS.location_manager || [])])],
  ],
};

const samePermissions = (actual: string[], expected: string[]) => {
  const unique = new Set(actual);
  return unique.size === expected.length && expected.every(code => unique.has(code));
};

export interface PharmacyRbacMigrationResult {
  scope: "global" | "organization";
  organizationId?: string;
  role: string;
  state: "eligible" | "updated" | "up_to_date" | "preserved";
}

/**
 * Safely migrates unmodified built-in pharmacy defaults and seeds missing pharmacy
 * presets for existing qualifying organizations while preserving custom roles and
 * explicit overrides. Preview (apply = false) performs zero writes.
 */
export async function migratePharmacyRbacDefaults(
  actorId: string,
  apply = false,
): Promise<PharmacyRbacMigrationResult[]> {
  if (!await User.exists({ _id: actorId, role: "root", isActive: true })) {
    throw new Error("An active platform root is required");
  }
  const topology = (Role.db as any).client?.topology?.description?.type;
  if (apply && !["ReplicaSetWithPrimary", "Sharded"].includes(topology)) {
    throw new Error("Applying role migrations requires a transaction-capable database");
  }

  const results: PharmacyRbacMigrationResult[] = [];

  for (const [name, baselines] of Object.entries(LEGACY_BASELINES)) {
    const roleDoc = await Role.findOne({ name, organizationId: null, isSystemRole: true }).lean();
    if (!roleDoc) {
      results.push({ scope: "global", role: name, state: "preserved" });
      continue;
    }
    if (samePermissions(roleDoc.permissions, BUILTIN_ROLE_PERMISSIONS[name])) {
      results.push({ scope: "global", role: name, state: "up_to_date" });
      continue;
    }
    const matchesLegacy = (roleDoc.version || 1) <= 2 && baselines.some(baseline => samePermissions(roleDoc.permissions, baseline));
    if (!matchesLegacy) {
      results.push({ scope: "global", role: name, state: "preserved" });
      continue;
    }
    if (!apply) {
      results.push({ scope: "global", role: name, state: "eligible" });
      continue;
    }

    const changed = await withTransaction(async session => {
      const target = await Role.findOne({ _id: roleDoc._id, name, organizationId: null, isSystemRole: true }).session(session);
      if (!target || samePermissions(target.permissions, BUILTIN_ROLE_PERMISSIONS[name])) return false;
      const updated = await Role.updateOne(
        { _id: target._id, version: target.version, permissions: target.permissions },
        { $set: { permissions: BUILTIN_ROLE_PERMISSIONS[name] }, $inc: { version: 1 } },
      ).session(session);
      if (updated.modifiedCount !== 1) throw new Error(`Role '${name}' changed during migration; review again`);
      await AuditLog.create(
        [
          {
            userId: actorId,
            action: "PHARMACY_RBAC_DEFAULT_ROLE_UPGRADE",
            targetId: target._id,
            targetModel: "Role",
            category: "ADMIN",
            details: { role: name, fromVersion: target.version || 1, toVersion: (target.version || 1) + 1 },
          },
        ],
        { session },
      );
      return true;
    });

    if (changed) {
      await invalidateRoleCache(name);
      results.push({ scope: "global", role: name, state: "updated" });
    } else {
      results.push({ scope: "global", role: name, state: "preserved" });
    }
  }

  const [pharmacyOrgs, enabledLocs, enabledModules, disabledModules] = await Promise.all([
    Organization.find({ workspaceProfile: "pharmacy" }).select("_id").lean(),
    Location.find({ "pharmacyCapability.enabled": true }).select("organizationId").lean(),
    ModuleRegistry.find({ moduleKey: "pharmacy", enabled: true }).select("organizationId").lean(),
    ModuleRegistry.find({ moduleKey: "pharmacy", enabled: false }).select("organizationId").lean(),
  ]);

  const disabledOrgSet = new Set(disabledModules.map(row => String(row.organizationId)));
  const qualifyingOrgIds = new Set<string>([
    ...pharmacyOrgs.map(org => String(org._id)),
    ...enabledLocs.map(loc => String(loc.organizationId)).filter(id => !disabledOrgSet.has(id)),
    ...enabledModules.map(mod => String(mod.organizationId)),
  ]);

  for (const organizationId of qualifyingOrgIds) {
    if (!mongoose.Types.ObjectId.isValid(organizationId)) continue;
    const [existingRoles, deletedAudits] = await Promise.all([
      Role.find({ organizationId, name: { $in: PHARMACY_ROLE_PRESETS.map(preset => preset.name) } }).select("name").lean(),
      AuditLog.find({ organizationId, action: "ROLE_DELETED" }).select("details").lean(),
    ]);
    const existingNames = new Set(existingRoles.map(role => role.name));
    const deletedNames = new Set(
      deletedAudits
        .map(audit => {
          const details = audit.details as { role?: string; roleName?: string } | undefined;
          return details?.role || details?.roleName;
        })
        .filter((name): name is string => typeof name === "string" && name.length > 0 && name !== "[REDACTED]"),
    );

    const pendingPresets = PHARMACY_ROLE_PRESETS.filter(preset => !existingNames.has(preset.name) && !deletedNames.has(preset.name));
    for (const preset of PHARMACY_ROLE_PRESETS) {
      if (existingNames.has(preset.name) || deletedNames.has(preset.name)) {
        results.push({ scope: "organization", organizationId, role: preset.name, state: "preserved" });
      }
    }

    if (!pendingPresets.length) continue;
    if (!apply) {
      for (const preset of pendingPresets) {
        results.push({ scope: "organization", organizationId, role: preset.name, state: "eligible" });
      }
      continue;
    }

    const seeded = await withTransaction(async session => {
      const inserted: Array<{ id: mongoose.Types.ObjectId; name: string }> = [];
      for (const preset of pendingPresets) {
        const existing = await Role.findOne({ name: preset.name, organizationId }).select("_id").session(session).lean();
        if (existing) continue;
        const created = await Role.findOneAndUpdate(
          { name: preset.name, organizationId },
          {
            $setOnInsert: {
              name: preset.name,
              organizationId,
              description: preset.description,
              isSystemRole: false,
              permissions: preset.permissions,
            },
          },
          { upsert: true, returnDocument: "after", session },
        );
        if (created) inserted.push({ id: created._id, name: preset.name });
      }
      if (inserted.length > 0) {
        await AuditLog.create(
          [
            {
              userId: actorId,
              organizationId,
              action: "PHARMACY_RBAC_PRESET_MIGRATION",
              targetId: inserted[0].id,
              targetModel: "Role",
              category: "ADMIN",
              details: { seededRoles: inserted.map(row => row.name) },
            },
          ],
          { session },
        );
      }
      return inserted.map(row => row.name);
    });

    for (const roleName of seeded) {
      await invalidateRoleCache(roleName, organizationId);
      results.push({ scope: "organization", organizationId, role: roleName, state: "updated" });
    }
    for (const preset of pendingPresets) {
      if (!seeded.includes(preset.name)) {
        results.push({ scope: "organization", organizationId, role: preset.name, state: "preserved" });
      }
    }
  }

  return results;
}
