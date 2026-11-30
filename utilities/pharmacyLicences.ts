import { CommandError } from "../services/CommandReceiptService.ts";

export type DrugLicenceFormCode = "20" | "21" | "20B" | "21B" | "20A" | "21A" | "20F" | "20G" | "other";

export interface SellerLicenceRecord {
  formType: DrugLicenceFormCode;
  number: string;
  validUntil?: string | null;
  stateCode?: string | null;
}

export function validateSellerLicences(
  profile: { drugLicences?: SellerLicenceRecord[] | null } | null | undefined,
  todayKey: string,
  opts: { isWholesale?: boolean; scheduleType?: string } = {},
) {
  const licences = profile?.drugLicences ?? [];
  const schedule = opts.scheduleType || "general";
  const controlled = schedule === "schedule_x" || schedule === "narcotic";
  if (licences.length === 0 && !controlled) return;
  const active = licences.filter(l => !l.validUntil || l.validUntil >= todayKey);
  if (licences.length > 0 && active.length === 0) {
    throw new CommandError(409, "All configured seller drug licences have expired; renew before billing or dispensing");
  }

  const hasFullLicence = active.some(l => ["20", "21", "20B", "21B", "20F", "20G"].includes(l.formType));
  const hasRestrictedOnly = !hasFullLicence && active.some(l => l.formType === "20A" || l.formType === "21A");

  if (hasRestrictedOnly && schedule !== "general") {
    throw new CommandError(
      409,
      "Form 20A/21A restricted vendor cannot supply scheduled drugs (Rule 62A)",
    );
  }

  if (controlled) {
    const requiredForm = opts.isWholesale ? "20G" : "20F";
    const hasForm = active.some(l => l.formType === requiredForm);
    if (!hasForm) {
      throw new CommandError(
        409,
        `Active Form ${requiredForm} licence is required for ${opts.isWholesale ? "wholesale" : "retail"} Schedule X / narcotic supply`,
      );
    }
  }
}
