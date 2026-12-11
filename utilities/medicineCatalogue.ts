import { CommandError } from "../services/CommandReceiptService.ts";

export const MEDICINE_FORMS = ["tablet", "capsule", "syrup", "injection", "ointment", "drops", "inhaler", "other"] as const;
export const MEDICINE_BASE_UNITS = ["tablet", "capsule", "ml", "g", "piece", "dose"] as const;
export const PHARMACY_DOCUMENT_UNIT_CODES: Record<typeof MEDICINE_BASE_UNITS[number], string> = { tablet: "TAB", capsule: "CAP", ml: "MLT", g: "GRM", piece: "PCS", dose: "DOU" };
export const MEDICINE_PACK_UNITS = ["strip", "box", "bottle", "vial", "tube", "ampoule", "sachet", "pack", "piece"] as const;
export interface WholesaleSchemeDefinition {
  label: string;
  buyQuantity: number;
  freeQuantity: number;
  unit: "base" | "pack";
  active: boolean;
}

export function normalizeWholesaleSchemes(input: unknown): WholesaleSchemeDefinition[] {
  if (!Array.isArray(input) || input.length > 10) {
    throw new CommandError(400, "Provide up to 10 same-product wholesale schemes");
  }
  const seenLabels = new Set<string>();
  return input.map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new CommandError(400, "Each wholesale scheme must be an object");
    }
    const row = item as Record<string, unknown>;
    const rawLabel = typeof row.label === "string" ? row.label.trim() : "";
    if (!rawLabel || rawLabel.length > 40 || /[\p{Cc}\p{Cf}]/u.test(rawLabel)) {
      throw new CommandError(400, "Wholesale scheme label must be 1 to 40 visible characters");
    }
    const labelKey = rawLabel.toLowerCase();
    if (seenLabels.has(labelKey)) {
      throw new CommandError(400, "Wholesale scheme labels on a product must be distinct");
    }
    seenLabels.add(labelKey);
    const buyQuantity = row.buyQuantity;
    const freeQuantity = row.freeQuantity;
    if (typeof buyQuantity !== "number" || !Number.isSafeInteger(buyQuantity) || buyQuantity < 1 || buyQuantity > 1_000_000) {
      throw new CommandError(400, "Scheme buy quantity must be a whole integer between 1 and 1,000,000");
    }
    if (typeof freeQuantity !== "number" || !Number.isSafeInteger(freeQuantity) || freeQuantity < 1 || freeQuantity > 1_000_000) {
      throw new CommandError(400, "Scheme free quantity must be a whole integer between 1 and 1,000,000");
    }
    const unit = row.unit === undefined ? "base" : row.unit;
    if (unit !== "base" && unit !== "pack") {
      throw new CommandError(400, "Wholesale scheme unit must be base or pack");
    }
    if (row.active !== undefined && typeof row.active !== "boolean") {
      throw new CommandError(400, "Wholesale scheme active flag must be boolean");
    }
    return {
      label: rawLabel,
      buyQuantity,
      freeQuantity,
      unit,
      active: row.active ?? true,
    };
  });
}

/** Run before schema coercion: null or numeric strings cannot become stock or money. */
export function assertMedicineBodyTypes(input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new CommandError(400, "A medicine object is required");
  const body = input as Record<string, unknown>;
  if (body.billingSupply !== undefined && (!body.billingSupply || typeof body.billingSupply !== "object" || Array.isArray(body.billingSupply) || typeof (body.billingSupply as Record<string, unknown>).mrpPaise !== "number")) throw new CommandError(400, "Billing supply MRP must be numeric paise");
  for (const key of ["stockQuantity", "price", "costPrice", "reorderLevel", "gstRate", "expectedUnitVersion"]) {
    if (body[key] !== undefined && (typeof body[key] !== "number" || !Number.isFinite(body[key]))) throw new CommandError(400, `${key} must be a finite number`);
  }
  for (const key of ["name", "genericName", "composition", "manufacturer", "marketer", "supplierName", "dosageFormText", "packSizeText", "strength", "rackLocation", "category", "scheduleType", "hsnCode", "expiryDate", "batchNumber"]) {
    if (body[key] !== undefined && typeof body[key] !== "string") throw new CommandError(400, `${key} must be a string`);
  }
  if (body.barcodes !== undefined) normalizeBarcodes(body.barcodes);
  if (body.packBarcodes !== undefined) normalizePackBarcodes(body.packBarcodes);
  if (body.wholesalePricing !== undefined) {
    if (!body.wholesalePricing || typeof body.wholesalePricing !== "object" || Array.isArray(body.wholesalePricing)) throw new CommandError(400, "Wholesale pricing must be an object");
    const pricing = body.wholesalePricing as Record<string, unknown>;
    for (const rateKey of ["defaultRatePaise", "ptrPaise", "ptsPaise"]) {
      if (pricing[rateKey] !== undefined && (typeof pricing[rateKey] !== "number" || !Number.isSafeInteger(pricing[rateKey]) || (pricing[rateKey] as number) < 0 || (pricing[rateKey] as number) > 100_000_000_000)) {
        throw new CommandError(400, `${rateKey} must be a non-negative integer paise value`);
      }
    }
    if (pricing.schemes !== undefined) normalizeWholesaleSchemes(pricing.schemes);
  }
  if (body.unitDefinition !== undefined) {
    if (!body.unitDefinition || typeof body.unitDefinition !== "object" || Array.isArray(body.unitDefinition)) throw new CommandError(400, "An explicit unit definition is required");
    const unit = body.unitDefinition as Record<string, unknown>;
    if (typeof unit.unitsPerPack !== "number") throw new CommandError(400, "Units per pack must be numeric");
    if (unit.packsPerOuter !== undefined && typeof unit.packsPerOuter !== "number") throw new CommandError(400, "Packs per outer pack must be numeric");
  }
}
export function normalizeBarcodes(input: unknown): string[] {
  if (!Array.isArray(input) || input.length > 20 || input.some(value => typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/.test(value.trim()))) throw new CommandError(400, "Provide up to 20 nonempty barcode aliases, each at most 64 characters");
  const result = input.map(value => (value as string).trim());
  if (new Set(result).size !== result.length) throw new CommandError(400, "Barcode aliases must be distinct");
  return result;
}
export function toBaseUnits(packs: number, unitsPerPack: number) {
  const result = packs * unitsPerPack;
  if (!Number.isSafeInteger(packs) || packs < 0 || !Number.isSafeInteger(unitsPerPack) || unitsPerPack < 1 || unitsPerPack > 1_000_000 || !Number.isSafeInteger(result)) throw new CommandError(400, "Unit conversion must use bounded positive factors and safe whole quantities");
  return result;
}
export function normalizeUnitDefinition(input: unknown, version: number) {
  const unit = input as { baseUnit?: string; packUnit?: string; unitsPerPack?: number; outerPackUnit?: string; packsPerOuter?: number } | null;
  if (!unit || !MEDICINE_BASE_UNITS.includes(unit.baseUnit as typeof MEDICINE_BASE_UNITS[number]) || !MEDICINE_PACK_UNITS.includes(unit.packUnit as typeof MEDICINE_PACK_UNITS[number])) throw new CommandError(400, "Select an explicit base unit and pack unit");
  if (!Number.isSafeInteger(version) || version < 1) throw new CommandError(400, "A positive unit revision is required");
  toBaseUnits(1, unit.unitsPerPack!);
  const outer = unit.outerPackUnit !== undefined || unit.packsPerOuter !== undefined;
  if (outer && (!MEDICINE_PACK_UNITS.includes(unit.outerPackUnit as typeof MEDICINE_PACK_UNITS[number]) || unit.outerPackUnit === unit.packUnit || unit.outerPackUnit === unit.baseUnit || !Number.isSafeInteger(unit.packsPerOuter) || unit.packsPerOuter! < 2 || toBaseUnits(unit.packsPerOuter!, unit.unitsPerPack!) > 1_000_000)) throw new CommandError(400, "Record a distinct outer pack and an exact whole factor of at least two; at most 1,000,000 base units per outer pack");
  return { version, baseUnit: unit.baseUnit as typeof MEDICINE_BASE_UNITS[number], packUnit: unit.packUnit as typeof MEDICINE_PACK_UNITS[number], unitsPerPack: unit.unitsPerPack!, ...(outer ? { outerPackUnit: unit.outerPackUnit as typeof MEDICINE_PACK_UNITS[number], packsPerOuter: unit.packsPerOuter! } : {}) };
}
export function normalizePackBarcodes(input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new CommandError(400, "Pack barcodes must be an object");
  }
  const row = input as Record<string, unknown>;
  const out: { baseBarcode?: string; packBarcode?: string; outerPackBarcode?: string } = {};
  for (const key of ["baseBarcode", "packBarcode", "outerPackBarcode"] as const) {
    if (row[key] !== undefined && row[key] !== "") {
      out[key] = normalizeBarcodes([row[key]])[0];
    }
  }
  const vals = Object.values(out);
  if (new Set(vals).size !== vals.length) {
    throw new CommandError(400, "Pack-tier barcodes (base, pack, outer pack) must be distinct");
  }
  return out;
}

export function catalogueFields(body: Record<string, unknown>) {
  const result: Record<string, unknown> = {};
  for (const [key, max] of [
    ["name", 200],
    ["genericName", 500],
    ["composition", 500],
    ["manufacturer", 200],
    ["marketer", 200],
    ["supplierName", 200],
    ["dosageFormText", 100],
    ["packSizeText", 200],
    ["strength", 80],
    ["rackLocation", 60],
  ] as const) if (body[key] !== undefined) {
    const value = body[key];
    if (typeof value !== "string" || value.trim().length > max || key === "rackLocation" && /[\p{Cc}\p{Cf}]/u.test(value) || ["name", "genericName"].includes(key) && !value.trim()) throw new CommandError(400, `Invalid ${key}`);
    result[key] = value.trim();
  }
  if (body.category !== undefined) {
    if (!MEDICINE_FORMS.includes(body.category as typeof MEDICINE_FORMS[number])) throw new CommandError(400, "Invalid medicine form");
    result.category = body.category;
  }
  if (body.reorderLevel !== undefined) {
    if (!Number.isSafeInteger(body.reorderLevel) || (body.reorderLevel as number) < 0) throw new CommandError(400, "Reorder level must be a non-negative safe integer");
    result.reorderLevel = body.reorderLevel;
  }
  const explicitBarcodes = body.barcodes !== undefined ? normalizeBarcodes(body.barcodes) : undefined;
  const packBarcodes = body.packBarcodes !== undefined ? normalizePackBarcodes(body.packBarcodes) : undefined;
  if (packBarcodes !== undefined) result.packBarcodes = packBarcodes;
  if (explicitBarcodes !== undefined || (packBarcodes && Object.values(packBarcodes).length)) {
    const merged = [...new Set([...(explicitBarcodes || []), ...Object.values(packBarcodes || {})])];
    if (merged.length > 20) throw new CommandError(400, "Each product supports up to 20 barcode aliases");
    result.barcodes = merged;
  }
  if (body.wholesalePricing !== undefined) {
    const pricing = body.wholesalePricing as Record<string, unknown>;
    const normalized: Record<string, unknown> = {};
    for (const rateKey of ["defaultRatePaise", "ptrPaise", "ptsPaise"] as const) {
      if (typeof pricing[rateKey] === "number" && Number.isSafeInteger(pricing[rateKey]) && (pricing[rateKey] as number) >= 0) {
        normalized[rateKey] = pricing[rateKey] as number;
      }
    }
    if (pricing.schemes !== undefined) {
      normalized.schemes = normalizeWholesaleSchemes(pricing.schemes);
    }
    result.wholesalePricing = normalized;
  }
  return result;
}
