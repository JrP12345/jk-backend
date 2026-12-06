import { CommandError } from "../services/CommandReceiptService.ts";
import { evaluateSellerLicences, type PharmacyBusinessChannel, type SellerLicenceRecord, type SellerProfileLike } from "./pharmacyLicences.ts";

export interface ControlledCapabilityLike {
  enabled?: boolean | null;
  retailEnabled?: boolean | null;
  wholesaleEnabled?: boolean | null;
  inventoryMode?: string | null;
  scheduleXEnabled?: boolean | null;
  ndpsEnabled?: boolean | null;
  controlledQualification?: {
    reviewReference?: string | null;
    verifiedAt?: Date | string | null;
    verifiedBy?: unknown;
  } | null;
}

export const MEDICINE_SCHEDULE_TYPES = ["general", "otc", "schedule_g", "schedule_h", "schedule_h1", "schedule_x", "narcotic"] as const;
export type MedicineScheduleType = (typeof MEDICINE_SCHEDULE_TYPES)[number];

export function isControlledWorkflowEnvEnabled(): boolean {
  return process.env.PHARMACY_CONTROLLED_WORKFLOWS_ENABLED === "true";
}

export function isControlledSchedule(scheduleType?: string | null): scheduleType is "schedule_x" | "narcotic" {
  return scheduleType === "schedule_x" || scheduleType === "narcotic";
}

export function isOrdinaryCounterSchedule(scheduleType?: string | null): scheduleType is "general" | "otc" | "schedule_g" {
  return scheduleType === "general" || scheduleType === "otc" || scheduleType === "schedule_g";
}

export function requiresPrescriptionSchedule(scheduleType?: string | null): boolean {
  return scheduleType === "schedule_h" || scheduleType === "schedule_h1" || scheduleType === "schedule_x" || scheduleType === "narcotic";
}

export function requiresMedicalSupervisionSchedule(scheduleType?: string | null): boolean {
  return scheduleType === "schedule_g";
}

/**
 * Evaluates whether Schedule X (Form 20F/20G, Drugs Rules Rule 65(9)) or
 * NDPS Essential Narcotic Drug (NDPS Rules 1985 Ch. VA) supply is permitted
 * at a branch. Fails closed unless server env qualification, tracked inventory,
 * verified qualification metadata, seller drug/NDPS licence, and permitted
 * business channel all hold.
 */
export function assertControlledWorkflowAllowed(params: {
  scheduleType: "schedule_x" | "narcotic";
  channel: PharmacyBusinessChannel;
  capability?: ControlledCapabilityLike | null;
  profile?: SellerProfileLike | null;
  workspaceProfile?: string | null;
  todayKey: string;
  locationId?: string;
}): SellerLicenceRecord {
  const { scheduleType, channel, capability, profile, workspaceProfile, todayKey, locationId } = params;
  const label = scheduleType === "narcotic" ? "NDPS narcotic" : "Schedule X";

  if (!isControlledWorkflowEnvEnabled()) {
    throw new CommandError(
      409,
      `${label} controlled medicine workflow is disabled pending statutory and operational qualification`,
    );
  }

  if (!capability || capability.enabled === false) {
    throw new CommandError(409, "Branch pharmacy capability is disabled");
  }
  if (capability.inventoryMode === "billing_only") {
    throw new CommandError(409, `${label} controlled medicines require tracked batch inventory (billing-only mode is prohibited)`);
  }
  if (channel === "offline" || channel === "transfer") {
    throw new CommandError(409, `${label} controlled medicines cannot be supplied via offline or standard branch transfer workflows`);
  }
  if (channel === "wholesale" && capability.wholesaleEnabled !== true) {
    throw new CommandError(409, "Wholesale capability must be enabled for wholesale controlled supply");
  }
  if (channel === "retail" && capability.retailEnabled === false) {
    throw new CommandError(409, "Retail capability is disabled at this branch");
  }

  const branchFlag = scheduleType === "schedule_x" ? capability.scheduleXEnabled : capability.ndpsEnabled;
  if (branchFlag !== true || !capability.controlledQualification?.reviewReference?.trim()) {
    throw new CommandError(
      409,
      `${label} workflow is disabled at this branch until verified qualification and licensing evidence are confirmed`,
    );
  }

  const verified = evaluateSellerLicences(profile, todayKey, {
    channel,
    scheduleType,
    workspaceProfile,
    locationId: locationId ?? (profile?.locationId ? String(profile.locationId) : undefined),
    stateCode: profile?.stateCode,
  });

  if (!verified.eligible || !verified.matchedLicence) {
    throw new CommandError(409, verified.reasons[0] || `Active ${label} licence is required`);
  }

  return verified.matchedLicence;
}
