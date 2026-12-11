import { resolveEffectiveMedicineTax, toPaise } from "./pharmacyTax.ts";
import { isOrdinaryCounterSchedule } from "./pharmacyControlledPolicy.ts";
import { normalizeBillingSupply } from "./pharmacyInventoryMode.ts";

export const COUNTER_PRODUCT_FIELDS = "name genericName composition strength manufacturer marketer supplierName dosageFormText packSizeText rackLocation barcodes packBarcodes unitDefinition stockQuantity price scheduleType requiresScheduleC dispensingRevision dispensingReview saleControl specialtyProfile globalProductId globalProductRevision hsnCode gstRate taxClassification billingSupply retailNonLot";
type Product = { _id: unknown; name: string; genericName: string; composition?: string | null; strength?: string | null; manufacturer?: string | null; marketer?: string | null; supplierName?: string | null; dosageFormText?: string | null; packSizeText?: string | null; rackLocation?: string | null; barcodes?: string[] | null; packBarcodes?: { baseBarcode?: string | null; packBarcode?: string | null; outerPackBarcode?: string | null } | null;
  stockQuantity: number; price: number; scheduleType?: string | null; dispensingRevision?: number | null; retailNonLot?: boolean | null; requiresScheduleC?: boolean | null;
  saleControl?: { blocked?: boolean | null; reason?: string | null } | null;
  specialtyProfile?: Record<string, unknown> | null;
  globalProductId?: unknown; globalProductRevision?: number | null;
  hsnCode?: string | null; gstRate?: number | null; taxClassification?: unknown; billingSupply?: { batchNumber?: unknown; expiry?: { precision?: unknown; value?: unknown } | null; mrpPaise?: unknown } | null;
  unitDefinition?: { version: number; baseUnit: string; packUnit: string; unitsPerPack: number; outerPackUnit?: string | null; packsPerOuter?: number | null } | null;
  dispensingReview?: { scheduleType?: string | null; confirmedAt?: Date | null; confirmedBy?: unknown; reviewReference?: string | null } | null };

export function hasOrdinaryCounterReview(row: Pick<Product, "scheduleType" | "dispensingRevision" | "dispensingReview">) {
  const review = row.dispensingReview;
  return Boolean(isOrdinaryCounterSchedule(row.scheduleType || "") && review?.scheduleType === row.scheduleType &&
    review?.confirmedAt && review.confirmedBy && review.reviewReference && (row.dispensingRevision || 0) >= 1);
}

export function isNonLotRetailProduct(row: Pick<Product, "retailNonLot" | "scheduleType" | "requiresScheduleC" | "specialtyProfile" | "globalProductId" | "billingSupply" | "stockQuantity">) {
  const specialty = row.specialtyProfile?.mode;
  return row.retailNonLot === true && row.scheduleType === "general" && !row.requiresScheduleC &&
    (specialty === undefined || specialty === "standard") && !row.globalProductId && !row.billingSupply && row.stockQuantity === 0;
}

export type CounterSetupBlocker = "sale_hold" | "units" | "restricted" | "sale_review" | "tax_review" | "billing_supply" | "price_mrp";

/** Product facts that can be checked without a cart, stock allocation or write. */
export function counterSetupBlockers(row: Product): CounterSetupBlocker[] {
  const blockers: CounterSetupBlocker[] = [];
  if (row.saleControl?.blocked) blockers.push("sale_hold");
  if (!row.unitDefinition) blockers.push("units");
  if (!isOrdinaryCounterSchedule(row.scheduleType || "")) blockers.push("restricted");
  else if (!hasOrdinaryCounterReview(row)) blockers.push("sale_review");

  try {
    const tax = resolveEffectiveMedicineTax(row);
    if (!/^\d{4}(\d{2})?(\d{2})?$/.test(tax.hsnCode) || (tax.treatment === "taxable" && tax.gstRate <= 0)) blockers.push("tax_review");
  } catch {
    blockers.push("tax_review");
  }

  if (isNonLotRetailProduct(row)) return blockers;
  try {
    const stored = row.billingSupply;
    const supply = normalizeBillingSupply({
      batchNumber: stored?.batchNumber,
      expiry: { precision: stored?.expiry?.precision, value: stored?.expiry?.value },
      mrpPaise: stored?.mrpPaise,
    });
    if (toPaise(row.price) > supply.mrpPaise) blockers.push("price_mrp");
  } catch {
    blockers.push("billing_supply");
  }
  return blockers;
}
/** Same anonymous, sale-preparation projection for lookup and offline catalogue pages. */
export function counterProduct(row: Product) {
  let retailPricePaise: number | undefined;
  try { retailPricePaise = toPaise(row.price); } catch { /* Unknown display price still requires an online quote. */ }
  const scheduleType = row.scheduleType || "general";
  const reviewedOrdinary = isOrdinaryCounterSchedule(scheduleType) && row.dispensingReview?.scheduleType === scheduleType;
  return { id: String(row._id), name: row.name, genericName: row.genericName,
    ...(row.composition ? { composition: row.composition } : {}),
    strength: row.strength, manufacturer: row.manufacturer,
    ...(row.marketer ? { marketer: row.marketer } : {}),
    ...(row.supplierName ? { supplierName: row.supplierName } : {}),
    ...(row.dosageFormText ? { dosageFormText: row.dosageFormText } : {}),
    ...(row.packSizeText ? { packSizeText: row.packSizeText } : {}),
    scheduleType,
    ...(isNonLotRetailProduct(row) ? { retailNonLot: true } : {}),
    requiresScheduleC: Boolean((row as any).requiresScheduleC),
    ...(row.specialtyProfile ? { specialtyProfile: row.specialtyProfile } : {}),
    ...(row.rackLocation ? { rackLocation: row.rackLocation } : {}),
    barcodes: row.barcodes || [],
    ...(row.packBarcodes ? { packBarcodes: row.packBarcodes } : {}),
    ...(row.globalProductId ? { globalProductId: String(row.globalProductId), ...(row.globalProductRevision ? { globalProductRevision: row.globalProductRevision } : {}) } : {}),
    unitDefinition: row.unitDefinition, stockQuantity: row.stockQuantity, retailPricePaise,
    ...(row.saleControl?.blocked ? { saleBlocked: true, saleBlockReason: row.saleControl.reason || "Sale hold" } : {}),
    eligible: Boolean(!row.saleControl?.blocked && row.unitDefinition && reviewedOrdinary && row.dispensingReview?.confirmedAt && row.dispensingReview.confirmedBy && row.dispensingReview.reviewReference && (row.dispensingRevision || 0) >= 1),
    counterSetupBlockers: counterSetupBlockers(row) };
}
