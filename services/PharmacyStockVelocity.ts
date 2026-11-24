import type { ReportRow } from "./PharmacyReportTypes.ts";
import { reportNumber } from "./PharmacyReportTypes.ts";
type Movement = { kind: string; revision: number; beforeQuantity: number; afterQuantity: number; quantityDelta: number; createdAt: Date };
/** Absent or incomplete history never establishes zero demand. */
export function stockVelocity(medicine: { stockQuantity: number; stockRevision?: number }, history: Movement[], asOf: Date, days: number, eligible: number | null, oldest: Date | null): ReportRow {
  const cutoff = asOf.getTime() - days * 86400000;
  const blank = { id: "velocity", dispensedUnits: null, estimatedCoverDays: null, trackingDays: null, oldestStockDays: oldest ? Math.max(0, Math.floor((asOf.getTime() - oldest.getTime()) / 86400000)) : null, activity: "History needs review" };
  if (!history.length || history[0].kind !== "opening_baseline" || history[0].quantityDelta !== 0 || history[0].afterQuantity !== history[0].beforeQuantity || eligible === null) return blank;
  let previous = history[0];
  for (let index = 0; index < history.length; index++) {
    const row = history[index];
    if (![row.beforeQuantity, row.afterQuantity, row.revision].every(value => Number.isSafeInteger(value) && value >= 0) || !Number.isSafeInteger(row.quantityDelta) || BigInt(row.afterQuantity) - BigInt(row.beforeQuantity) !== BigInt(row.quantityDelta) || !Number.isFinite(row.createdAt?.getTime()) || row.createdAt > asOf || index > 0 && (row.revision !== previous.revision + 1 || row.beforeQuantity !== previous.afterQuantity || row.createdAt < previous.createdAt) || row.kind === "dispense" && row.quantityDelta >= 0) return blank;
    previous = row;
  }
  if (previous.revision !== medicine.stockRevision || previous.afterQuantity !== medicine.stockQuantity) return blank;
  const dispensedUnits = reportNumber(history.filter(row => row.kind === "dispense" && row.createdAt.getTime() >= cutoff).reduce((sum, row) => sum - BigInt(row.quantityDelta), 0n));
  const trackingDays = Math.max(0, Math.floor((asOf.getTime() - history[0].createdAt.getTime()) / 86400000));
  if (history[0].createdAt.getTime() > cutoff) return { ...blank, dispensedUnits, trackingDays, activity: "Tracking shorter than selected window" };
  const estimatedCoverDays = dispensedUnits > 0 ? reportNumber(BigInt(eligible) * BigInt(days) / BigInt(dispensedUnits)) : null;
  const activity = blank.oldestStockDays === null ? "Receipt age unknown" : blank.oldestStockDays < days ? "Recent stock" : dispensedUnits === 0 ? "No recorded supply in window" : estimatedCoverDays !== null && estimatedCoverDays >= 90 ? "Slow: at least 90 days estimated cover" : "Recorded supply in window";
  return { ...blank, dispensedUnits, trackingDays, estimatedCoverDays, activity };
}
