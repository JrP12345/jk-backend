export type SpecialtyMode = "standard" | "compounding" | "ltc_blister" | "veterinary" | "ayush" | "radiopharmacy";

export interface SpecialtyProfileInput {
  mode?: SpecialtyMode;
  beyondUseHours?: number;
  blisterCycleDays?: number;
  withdrawalPeriodDays?: number;
  species?: string;
  ayushSystem?: "ayurveda" | "unani" | "siddha" | "homeopathy";
  isotopeHalfLifeHours?: number;
  initialActivityMbq?: number;
  professionalValidation?: {
    validated?: boolean;
    validatedByRef?: string;
    validatedAt?: Date | string;
  };
}

/** Exponential radiopharmacy decay: A(t) = A0 * 2^(-t / t_half). */
export function computeRemainingActivityMbq(
  initialActivityMbq: number,
  halfLifeHours: number,
  elapsedHours: number,
): number {
  if (initialActivityMbq <= 0 || halfLifeHours <= 0 || elapsedHours < 0) return 0;
  return Number((initialActivityMbq * Math.pow(0.5, elapsedHours / halfLifeHours)).toFixed(4));
}

export function evaluateSpecialtyDispenseRules(
  profile: SpecialtyProfileInput | undefined,
  opts: { elapsedHours?: number; minimumRequiredMbq?: number } = {},
) {
  const mode = profile?.mode || "standard";
  const warnings: string[] = [];
  let blockedReason: string | undefined;

  if (mode === "compounding") {
    if (!profile?.professionalValidation?.validated) {
      blockedReason = "Compounding dispensing is disabled pending professional and regulatory validation";
    } else if (typeof profile?.beyondUseHours === "number") {
      const elapsed = opts.elapsedHours ?? 0;
      if (elapsed > profile.beyondUseHours) {
        blockedReason = `Compounded preparation exceeded Beyond-Use Date (${profile.beyondUseHours}h BUD)`;
      }
    }
  } else if (mode === "veterinary" && typeof profile?.withdrawalPeriodDays === "number") {
    warnings.push(
      `Veterinary withdrawal period: ${profile.withdrawalPeriodDays} days${profile.species ? ` (${profile.species})` : ""}`,
    );
  } else if (mode === "ltc_blister" && typeof profile?.blisterCycleDays === "number") {
    warnings.push(`LTC blister cycle pack: ${profile.blisterCycleDays} days`);
  } else if (mode === "ayush" && profile?.ayushSystem) {
    warnings.push(`AYUSH (${profile.ayushSystem}) formulation slab`);
  } else if (mode === "radiopharmacy") {
    if (!profile?.professionalValidation?.validated) {
      blockedReason = "Radiopharmacy dispensing is disabled pending professional and nuclear-pharmacy validation";
    } else if (typeof profile?.initialActivityMbq === "number" && typeof profile?.isotopeHalfLifeHours === "number") {
      const remaining = computeRemainingActivityMbq(
        profile.initialActivityMbq,
        profile.isotopeHalfLifeHours,
        opts.elapsedHours ?? 0,
      );
      warnings.push(`Remaining activity: ${remaining} MBq`);
      if (typeof opts.minimumRequiredMbq === "number" && remaining < opts.minimumRequiredMbq) {
        blockedReason = `Decayed isotope activity (${remaining} MBq) is below required ${opts.minimumRequiredMbq} MBq`;
      }
    }
  }

  return { mode, warnings, blockedReason };
}
