import { CommandError } from "../services/CommandReceiptService.ts";

export const DRUG_LICENCE_FORM_CODES = [
  "20",
  "21",
  "20B",
  "21B",
  "20A",
  "21A",
  "20F",
  "20G",
  "ndps_chemist",
  "ndps_dealer",
  "ndps_rmi",
  "other",
] as const;
export type DrugLicenceFormCode = (typeof DRUG_LICENCE_FORM_CODES)[number];

export const LICENCE_STATUS_VALUES = ["active", "suspended", "cancelled"] as const;
export type LicenceStatus = (typeof LICENCE_STATUS_VALUES)[number];

export const LICENCE_CONTINUATION_KINDS = ["retention_pending", "renewal_pending"] as const;
export type LicenceContinuationKind = (typeof LICENCE_CONTINUATION_KINDS)[number];

export type PharmacyBusinessChannel =
  | "retail"
  | "wholesale"
  | "clinical"
  | "hospital_ipd"
  | "offline"
  | "transfer";

export interface SellerLicenceRecord {
  formType: DrugLicenceFormCode;
  number: string;
  validUntil?: string | null;
  retentionPaidAt?: string | null;
  retentionReceiptRef?: string | null;
  nextRetentionDue?: string | null;
  continuationKind?: LicenceContinuationKind | null;
  continuationRef?: string | null;
  continuationSubmittedOn?: string | null;
  stateCode?: string | null;
  locationId?: string | null;
  premisesAddress?: string | null;
  status?: LicenceStatus | null;
}

export interface LicenceDateEvaluation {
  valid: boolean;
  inGracePeriod: boolean;
  effectiveValidUntil: string | null;
  graceUntil: string | null;
  reason?: string;
}

export interface SellerLicenceValidationResult {
  eligible: boolean;
  reasons: string[];
  matchedLicence?: SellerLicenceRecord;
  scheduleKExempt?: boolean;
  inGracePeriod: boolean;
  effectiveValidUntil?: string | null;
  graceUntil?: string | null;
}

export interface SellerLicenceInputLike {
  formType: DrugLicenceFormCode | string;
  number: string;
  validUntil?: string | null;
  retentionPaidAt?: string | null;
  retentionReceiptRef?: string | null;
  nextRetentionDue?: string | null;
  continuationKind?: LicenceContinuationKind | string | null;
  continuationRef?: string | null;
  continuationSubmittedOn?: string | null;
  stateCode?: string | null;
  locationId?: unknown;
  premisesAddress?: string | null;
  status?: LicenceStatus | string | null;
}

export interface SellerProfileLike {
  dispensaryMode?: string | null;
  medicalPractitionerRegNo?: string | null;
  stateCode?: string | null;
  locationId?: unknown;
  drugLicences?: SellerLicenceInputLike[] | null;
}
export interface SellerLicenceCheckOptions {
  channel?: PharmacyBusinessChannel;
  isWholesale?: boolean;
  scheduleType?: string;
  requiresScheduleC?: boolean;
  workspaceProfile?: string | null;
  locationId?: string | null;
  stateCode?: string | null;
  transferDistinctGstin?: boolean;
}

export function normalizeStateCode(value?: string | null): string {
  return String(value ?? "").trim().toUpperCase();
}

export function isCalendarDateKey(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function addCalendarMonths(dateKey: string, months: number): string {
  const [year, month, day] = dateKey.split("-").map(Number);
  const targetZeroMonth = month - 1 + months;
  const targetYear = year + Math.floor(targetZeroMonth / 12);
  const normalizedMonth = ((targetZeroMonth % 12) + 12) % 12;
  const lastDayOfTargetMonth = new Date(Date.UTC(targetYear, normalizedMonth + 1, 0)).getUTCDate();
  const clampedDay = Math.min(day, lastDayOfTargetMonth);
  return `${String(targetYear).padStart(4, "0")}-${String(normalizedMonth + 1).padStart(2, "0")}-${String(clampedDay).padStart(2, "0")}`;
}

export function evaluateLicenceDateStatus(
  licence: {
    number?: string | null;
    validUntil?: string | null;
    retentionPaidAt?: string | null;
    retentionReceiptRef?: string | null;
    nextRetentionDue?: string | null;
    continuationKind?: string | null;
    continuationRef?: string | null;
    continuationSubmittedOn?: string | null;
    status?: string | null;
  } | null | undefined,
  todayKey: string,
): LicenceDateEvaluation {
  if (!isCalendarDateKey(todayKey)) {
    return {
      valid: false,
      inGracePeriod: false,
      effectiveValidUntil: null,
      graceUntil: null,
      reason: "Verification date key is invalid",
    };
  }
  if (!licence || typeof licence.number !== "string" || licence.number.trim().length < 3) {
    return {
      valid: false,
      inGracePeriod: false,
      effectiveValidUntil: null,
      graceUntil: null,
      reason: "Drug licence number is required",
    };
  }
  const status = licence.status ?? "active";
  if (!LICENCE_STATUS_VALUES.includes(status as LicenceStatus)) {
    return {
      valid: false,
      inGracePeriod: false,
      effectiveValidUntil: null,
      graceUntil: null,
      reason: "Drug licence status is invalid",
    };
  }
  if (status === "suspended" || status === "cancelled") {
    return {
      valid: false,
      inGracePeriod: false,
      effectiveValidUntil: licence.validUntil ?? null,
      graceUntil: null,
      reason: `Drug licence ${licence.number} is ${status}`,
    };
  }

  const rawValidUntil = typeof licence.validUntil === "string" ? licence.validUntil.trim() : "";
  if (rawValidUntil && !isCalendarDateKey(rawValidUntil)) {
    return {
      valid: false,
      inGracePeriod: false,
      effectiveValidUntil: null,
      graceUntil: null,
      reason: `Drug licence ${licence.number} has an invalid expiry date`,
    };
  }

  let effectiveValidUntil: string | null = rawValidUntil || null;

  const rawRetentionDue = typeof licence.nextRetentionDue === "string" ? licence.nextRetentionDue.trim() : "";
  const rawRetentionPaidAt = typeof licence.retentionPaidAt === "string" ? licence.retentionPaidAt.trim() : "";
  const rawRetentionReceipt = typeof licence.retentionReceiptRef === "string" ? licence.retentionReceiptRef.trim() : "";

  if (rawRetentionPaidAt && !isCalendarDateKey(rawRetentionPaidAt)) {
    return {
      valid: false,
      inGracePeriod: false,
      effectiveValidUntil,
      graceUntil: null,
      reason: `Drug licence ${licence.number} has an invalid Rule 63 retention payment date`,
    };
  }
  if (rawRetentionDue) {
    if (!isCalendarDateKey(rawRetentionDue) || !rawRetentionPaidAt || rawRetentionReceipt.length < 3 || rawRetentionDue <= rawRetentionPaidAt) {
      return {
        valid: false,
        inGracePeriod: false,
        effectiveValidUntil,
        graceUntil: null,
        reason: `Drug licence ${licence.number} retention due date requires valid payment date and challan receipt reference`,
      };
    }
    if (!effectiveValidUntil || rawRetentionDue > effectiveValidUntil) {
      effectiveValidUntil = rawRetentionDue;
    }
  }

  if (!effectiveValidUntil) {
    return {
      valid: false,
      inGracePeriod: false,
      effectiveValidUntil: null,
      graceUntil: null,
      reason: `Drug licence ${licence.number} requires an explicit validity or Rule 63 retention due date`,
    };
  }

  const graceUntil = addCalendarMonths(effectiveValidUntil, 6);
  if (effectiveValidUntil >= todayKey) {
    return {
      valid: true,
      inGracePeriod: false,
      effectiveValidUntil,
      graceUntil,
    };
  }

  const kind = typeof licence.continuationKind === "string" ? licence.continuationKind.trim() : "";
  const contRef = typeof licence.continuationRef === "string" ? licence.continuationRef.trim() : "";
  const submittedOn = typeof licence.continuationSubmittedOn === "string" ? licence.continuationSubmittedOn.trim() : "";

  if (!kind && !contRef && !submittedOn) {
    return {
      valid: false,
      inGracePeriod: false,
      effectiveValidUntil,
      graceUntil,
      reason: `Drug licence ${licence.number} expired on ${effectiveValidUntil}; record Rule 63 retention payment or 6-month continuation evidence`,
    };
  }

  if (
    !LICENCE_CONTINUATION_KINDS.includes(kind as LicenceContinuationKind) ||
    contRef.length < 3 ||
    !isCalendarDateKey(submittedOn) ||
    submittedOn > todayKey ||
    submittedOn > graceUntil
  ) {
    return {
      valid: false,
      inGracePeriod: false,
      effectiveValidUntil,
      graceUntil,
      reason: `Drug licence ${licence.number} continuation application evidence is incomplete or invalid`,
    };
  }

  if (todayKey > graceUntil) {
    return {
      valid: false,
      inGracePeriod: false,
      effectiveValidUntil,
      graceUntil,
      reason: `Drug licence ${licence.number} 6-month Rule 63(3) continuation period ended on ${graceUntil}; licence is deemed cancelled`,
    };
  }

  return {
    valid: true,
    inGracePeriod: true,
    effectiveValidUntil,
    graceUntil,
  };
}

export function requiredSellerFormsForSupply(opts: {
  channel: PharmacyBusinessChannel;
  scheduleType: string;
  requiresScheduleC?: boolean;
  transferDistinctGstin?: boolean;
}): DrugLicenceFormCode[] {
  const { channel, scheduleType, requiresScheduleC, transferDistinctGstin } = opts;

  if (scheduleType === "narcotic") {
    if (channel === "retail") return ["ndps_chemist"];
    if (channel === "wholesale") return ["ndps_dealer"];
    if (channel === "clinical" || channel === "hospital_ipd") return ["ndps_rmi", "ndps_chemist"];
    return [];
  }

  if (scheduleType === "schedule_x") {
    if (channel === "wholesale") return ["20G"];
    if (channel === "retail" || channel === "clinical" || channel === "hospital_ipd") return ["20F"];
    return [];
  }

  if (scheduleType === "schedule_h" || scheduleType === "schedule_h1") {
    if (channel === "wholesale") return requiresScheduleC ? ["21B"] : ["20B"];
    if (channel === "transfer") {
      if (transferDistinctGstin) return requiresScheduleC ? ["21B"] : ["20B"];
      return requiresScheduleC ? ["21", "21B"] : ["20", "20B"];
    }
    return requiresScheduleC ? ["21"] : ["20"];
  }

  if (scheduleType === "general" || scheduleType === "otc" || scheduleType === "schedule_g") {
    if (channel === "wholesale") return requiresScheduleC ? ["21B"] : ["20B"];
    if (channel === "transfer") {
      if (transferDistinctGstin) return requiresScheduleC ? ["21B"] : ["20B"];
      return requiresScheduleC ? ["21", "21B"] : ["20", "20B"];
    }
    return requiresScheduleC ? ["21", "21A"] : ["20", "20A"];
  }

  return [];
}

export function evaluateSellerLicences(
  profile: SellerProfileLike | null | undefined,
  todayKey: string,
  opts: SellerLicenceCheckOptions = {},
): SellerLicenceValidationResult {
  const channel: PharmacyBusinessChannel = opts.channel ?? (opts.isWholesale ? "wholesale" : "retail");
  const schedule = opts.scheduleType || "general";
  if (!["general", "otc", "schedule_g", "schedule_h", "schedule_h1", "schedule_x", "narcotic"].includes(schedule)) {
    return {
      eligible: false,
      reasons: ["Explicit reviewed schedule classification is required before dispensing"],
      inGracePeriod: false,
    };
  }

  if (profile?.dispensaryMode === "schedule_k_practitioner") {
    if (opts.workspaceProfile && opts.workspaceProfile !== "clinic") {
      return {
        eligible: false,
        reasons: ["Schedule K Item 5 practitioner exemption is restricted to clinic workspaces"],
        inGracePeriod: false,
      };
    }
    if (!profile.medicalPractitionerRegNo || profile.medicalPractitionerRegNo.trim().length < 3) {
      return {
        eligible: false,
        reasons: ["Registered Medical Practitioner registration number is required for Schedule K dispensing"],
        inGracePeriod: false,
      };
    }
    if (channel !== "clinical" && channel !== "hospital_ipd") {
      return {
        eligible: false,
        reasons: [
          "Schedule K practitioner exemption covers own-patient clinical dispensing only; counter retail, external prescriptions, offline sales, transfers, and wholesale require licensed pharmacy drug licences",
        ],
        inGracePeriod: false,
      };
    }
    if (schedule === "schedule_x" || schedule === "narcotic") {
      return {
        eligible: false,
        reasons: ["Schedule K practitioner mode cannot dispense Schedule X or NDPS controlled medicines"],
        inGracePeriod: false,
      };
    }
    return { eligible: true, reasons: [], scheduleKExempt: true, inGracePeriod: false };
  }

  const licences = profile?.drugLicences ?? [];
  if (!Array.isArray(licences) || licences.length === 0) {
    return {
      eligible: false,
      reasons: ["Configured seller drug licences with form type, state, and validity date are required before billing or dispensing"],
      inGracePeriod: false,
    };
  }

  const expectedState = normalizeStateCode(opts.stateCode ?? profile?.stateCode);
  const expectedLocationId = opts.locationId ?? (profile?.locationId ? String(profile.locationId) : undefined);

  const dateValidEntries: Array<{ licence: SellerLicenceRecord; evalResult: LicenceDateEvaluation }> = [];
  const dateFailures: string[] = [];

  for (const licence of licences) {
    if (!(DRUG_LICENCE_FORM_CODES as readonly string[]).includes(licence.formType)) {
      dateFailures.push(`Drug licence ${licence.number || ""} has an unrecognized formType`);
      continue;
    }
    const evalResult = evaluateLicenceDateStatus(licence, todayKey);
    if (evalResult.valid) {
      dateValidEntries.push({ licence: licence as unknown as SellerLicenceRecord, evalResult });
    } else if (evalResult.reason) {
      dateFailures.push(evalResult.reason);
    }
  }

  if (dateValidEntries.length === 0) {
    return {
      eligible: false,
      reasons: [dateFailures[0] || "All configured seller drug licences are expired or invalid; renew or submit Rule 63 retention evidence before dispensing"],
      inGracePeriod: false,
    };
  }

  const premisesMatched = dateValidEntries.filter(({ licence }) => {
    if (expectedLocationId && licence.locationId && String(licence.locationId) !== String(expectedLocationId)) {
      return false;
    }
    const licenceState = normalizeStateCode(licence.stateCode);
    if (!expectedState || licenceState !== expectedState) {
      return false;
    }
    return true;
  });

  if (premisesMatched.length === 0) {
    return {
      eligible: false,
      reasons: [
        `No active seller drug licence is endorsed for this branch premises/state (${expectedState || "unconfigured"})`,
      ],
      inGracePeriod: false,
    };
  }

  const requiredForms = requiredSellerFormsForSupply({
    channel,
    scheduleType: schedule,
    requiresScheduleC: opts.requiresScheduleC,
    transferDistinctGstin: opts.transferDistinctGstin,
  });

  if (requiredForms.length === 0) {
    return {
      eligible: false,
      reasons: [`Supply channel '${channel}' is not permitted for ${schedule} medicines`],
      inGracePeriod: false,
    };
  }

  const matched =
    premisesMatched.find(({ licence, evalResult }) => requiredForms.includes(licence.formType as DrugLicenceFormCode) && !evalResult.inGracePeriod) ||
    premisesMatched.find(({ licence }) => requiredForms.includes(licence.formType as DrugLicenceFormCode));

  if (!matched) {
    const heldForms = [...new Set(premisesMatched.map(({ licence }) => licence.formType))].join(", ");
    if (schedule === "narcotic") {
      return {
        eligible: false,
        reasons: [
          `Active NDPS authority (${requiredForms.join(" / ")}) is required for ${channel} narcotic supply; held forms (${heldForms}) do not authorize NDPS medicines`,
        ],
        inGracePeriod: false,
      };
    }
    if (schedule === "schedule_x") {
      return {
        eligible: false,
        reasons: [
          `Active Form ${requiredForms.join(" / ")} licence is required for ${channel} Schedule X supply`,
        ],
        inGracePeriod: false,
      };
    }
    return {
      eligible: false,
      reasons: [
        `Active Form ${requiredForms.join(" / ")} drug licence for branch state ${expectedState || "-"} is required for ${channel} ${opts.requiresScheduleC ? "Schedule C/C1 " : ""}${schedule} supply (held: ${heldForms})`,
      ],
      inGracePeriod: false,
    };
  }

  return {
    eligible: true,
    reasons: [],
    matchedLicence: matched.licence as unknown as SellerLicenceRecord,
    inGracePeriod: matched.evalResult.inGracePeriod,
    effectiveValidUntil: matched.evalResult.effectiveValidUntil,
    graceUntil: matched.evalResult.graceUntil,
  };
}

export function validateSellerLicences(
  profile: SellerProfileLike | null | undefined,
  todayKey: string,
  opts: SellerLicenceCheckOptions = {},
): SellerLicenceValidationResult {
  const result = evaluateSellerLicences(profile, todayKey, opts);
  if (!result.eligible) {
    throw new CommandError(409, result.reasons[0] || "Seller drug licence validation failed");
  }
  return result;
}

/** Resolves human-readable drug licence numbers from legacy strings, structured licences, or Schedule K RMP ref. */
export function resolveSellerDrugLicenceNumbers(profile: {
  dispensaryMode?: string | null;
  medicalPractitionerRegNo?: string | null;
  drugLicenceNumbers?: string[] | null;
  drugLicences?: Array<{ number?: string | null }> | null;
}): string[] {
  if (profile.drugLicenceNumbers?.length) return [...profile.drugLicenceNumbers];
  if (profile.dispensaryMode === "schedule_k_practitioner" && profile.medicalPractitionerRegNo?.trim()) {
    return [`Schedule K Item 5 — RMP (${profile.medicalPractitionerRegNo.trim()})`];
  }
  return (profile.drugLicences || []).map(item => String(item?.number || "").trim()).filter(Boolean);
}

/** Resolves wholesale/NDPS-dealer licence numbers from wholesale string list or structured 20B/21B/20G/ndps_dealer licences. */
export function resolveSellerWholesaleLicenceNumbers(profile: {
  wholesaleDrugLicenceNumbers?: string[] | null;
  drugLicences?: Array<{ formType?: string | null; number?: string | null }> | null;
}): string[] {
  if (profile.wholesaleDrugLicenceNumbers?.length) return [...profile.wholesaleDrugLicenceNumbers];
  return (profile.drugLicences || [])
    .filter(item => ["20B", "21B", "20G", "ndps_dealer"].includes(String(item?.formType || "")))
    .map(item => String(item?.number || "").trim())
    .filter(Boolean);
}
