import { CommandError } from "../services/CommandReceiptService.ts";
import { medicineSearchAnchor, medicineSearchFields, normalizeMedicineSearch } from "./medicineSearchIndex.ts";

export const normalizePharmacySearch = normalizeMedicineSearch;
export const escapePharmacySearch = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Literal terms (with separator-tolerant hyphen/letter-digit matching), never fuzzy substitution or dispensing authority. */
export function medicineSearchFilter(search: string) {
  const terms = [...new Set(normalizePharmacySearch(search).split(" ").filter(Boolean))];
  if (terms.length > 8) throw new CommandError(400, "Search medicines with up to eight words");
  return terms.length ? { $and: terms.map(term => {
    const flexSource = escapePharmacySearch(term).replace(
      /-|([a-z])(\d)|(\d)([a-z])/g,
      (_m, a1, d1, d2, a2) => (a1 ? `${a1}[-\\s]*${d1}` : d2 ? `${d2}[-\\s]*${a2}` : "[-\\s]*"),
    );
    const match = new RegExp(flexSource);
    const anchorSource = term.replace(/-/g, "");
    return { $or: medicineSearchFields.map(field => ({ [`searchIndex.${field}.grams`]: medicineSearchAnchor(anchorSource || term), [`searchIndex.${field}.value`]: match })) };
  }) } : {};
}

export function customerSearchFilter(search: string) {
  const normalized = normalizePharmacySearch(search);
  if (!normalized) return {};
  const digits = normalized.replace(/\D/g, "");
  if (/^[+\d\s().-]+$/.test(normalized) && digits.length >= 3) {
    // Match formatted stored numbers without dropping leading zeroes or requiring a country code.
    return { $or: [{ normalizedName: { $regex: `^${escapePharmacySearch(normalized)}` } }, { phone: { $regex: digits.split("").join("[\\s()+.\\-]*") } }] };
  }
  return { normalizedName: { $regex: `^${escapePharmacySearch(normalized)}` } };
}
