import mongoose from "mongoose";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { StockMovement } from "../models/StockMovement.ts";
import { Organization } from "../models/Organization.ts";
import { Location } from "../models/Location.ts";
import { User } from "../models/User.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { AuditChainHead } from "../models/AuditChainHead.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { inspectDatabaseIndexes } from "../services/DatabaseIndexService.ts";
import { receivePharmacyOpeningGroup, requireReceiptIndexes } from "../services/PharmacyStockReceiptService.ts";
import { withTransaction, createWithSession } from "../utilities/transaction.ts";
import { requireStockTransaction } from "../utilities/pharmacyInventory.ts";
import { pinActivePharmacyLocation } from "../utilities/pharmacyCapability.ts";
import type { StockReceiptInput } from "../utilities/pharmacyLot.ts";
import type { MEDICINE_BASE_UNITS, MEDICINE_PACK_UNITS } from "../utilities/medicineCatalogue.ts";

export const DEMO_SOURCE = "ekavyu_development_demo_v1";
type DemoProduct = { sku: string; name: string; category: string; baseUnit: typeof MEDICINE_BASE_UNITS[number]; packUnit: typeof MEDICINE_PACK_UNITS[number];
  unitsPerPack: number; pricePaise: number; gstRate: number; lots: Array<{ quantity: number; days: number; pricePaise?: number }>; scenario: string; reorderLevel?: number; held?: boolean; unreviewed?: boolean };
export const demoProducts: readonly DemoProduct[] = [
  { sku: "COTTON", name: "TEST Cotton Roll", category: "other", baseUnit: "piece", packUnit: "box", unitsPerPack: 10, pricePaise: 1500, gstRate: 0, lots: [{ quantity: 40, days: 365 }], scenario: "Ordinary cash / UPI sale; 3 pieces cost INR 45" },
  { sku: "TABLET", name: "TEST Tablet Strip 10", category: "tablet", baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10, pricePaise: 250, gstRate: 5, lots: [{ quantity: 100, days: 365 }], scenario: "Strip/tablet conversion: 1 strip is 10 tablets" },
  { sku: "CAPSULE", name: "TEST Capsule Strip 6", category: "capsule", baseUnit: "capsule", packUnit: "strip", unitsPerPack: 6, pricePaise: 425, gstRate: 12, lots: [{ quantity: 60, days: 365 }], scenario: "Different pack conversion and synthetic tax rate" },
  { sku: "SYRUP", name: "TEST Syrup Bottle 100", category: "syrup", baseUnit: "ml", packUnit: "bottle", unitsPerPack: 100, pricePaise: 50, gstRate: 0, lots: [{ quantity: 500, days: 365 }], scenario: "1 bottle is 100 ml and costs INR 50" },
  { sku: "OINTMENT", name: "TEST Ointment Tube 20", category: "ointment", baseUnit: "g", packUnit: "tube", unitsPerPack: 20, pricePaise: 175, gstRate: 18, lots: [{ quantity: 100, days: 365 }], scenario: "1 tube is 20 g and costs INR 35" },
  { sku: "LOW", name: "TEST Low Stock", category: "other", baseUnit: "piece", packUnit: "pack", unitsPerPack: 10, pricePaise: 500, gstRate: 0, reorderLevel: 10, lots: [{ quantity: 3, days: 365 }], scenario: "Low-stock warning and insufficient-stock rejection" },
  { sku: "EMPTY", name: "TEST Out of Stock", category: "other", baseUnit: "piece", packUnit: "box", unitsPerPack: 10, pricePaise: 1000, gstRate: 0, lots: [], scenario: "Zero stock: should not sell in tracked mode" },
  { sku: "EXPIRY", name: "TEST Expiring Soon", category: "tablet", baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10, pricePaise: 200, gstRate: 0, lots: [{ quantity: 20, days: 21 }], scenario: "Expiry alert in 21 days from first setup" },
  { sku: "FEFO", name: "TEST FEFO Two Batches", category: "tablet", baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10, pricePaise: 200, gstRate: 0, lots: [{ quantity: 20, days: 60 }, { quantity: 30, days: 365, pricePaise: 220 }], scenario: "Earlier-expiring lot first; 25 tablets total INR 51" },
  { sku: "PAISE", name: "TEST Fractional Price", category: "tablet", baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10, pricePaise: 29, gstRate: 0, lots: [{ quantity: 90, days: 365 }], scenario: "Paise calculation: 3 tablets total INR 0.87 before any invoice round-off" },
  { sku: "HOLD", name: "TEST Sale Hold", category: "other", baseUnit: "piece", packUnit: "pack", unitsPerPack: 1, pricePaise: 1000, gstRate: 0, lots: [{ quantity: 5, days: 365 }], held: true, scenario: "Sale hold must block billing despite available stock" },
  { sku: "REVIEW", name: "TEST Review Required", category: "tablet", baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10, pricePaise: 100, gstRate: 0, lots: [{ quantity: 20, days: 365 }], unreviewed: true, scenario: "Classification review must block ordinary counter sale" },
];

export interface DemoSeedScope { organizationId: string; locationId: string; actorId: string; confirmedDatabase: string }
export const demoMedicineId = (locationId: string, sku: string) => new mongoose.Types.ObjectId(createHash("sha256").update(`${DEMO_SOURCE}:${locationId}:${sku}`).digest("hex").slice(0, 24));
const barcode = (sku: string) => `EKTEST1-${sku}`;
const expiryDay = (now: Date, days: number) => new Date(now.getTime() + days * 86_400_000).toISOString().slice(0, 10);

function assertDevelopment(scope: DemoSeedScope) {
  if (process.env.NODE_ENV !== "development") throw new CommandError(403, "Sample products require NODE_ENV=development; production and test environments are refused");
  if (!scope.confirmedDatabase || scope.confirmedDatabase !== mongoose.connection.name) throw new CommandError(400, "Confirm the exact connected development database name");
  for (const id of [scope.organizationId, scope.locationId, scope.actorId]) if (!/^[a-f\d]{24}$/i.test(id)) throw new CommandError(400, "Explicit organization, location and actor IDs are required");
}

async function target(scope: DemoSeedScope, session: mongoose.ClientSession | null = null) {
  assertDevelopment(scope);
  const organization = await Organization.findOne({ _id: scope.organizationId, isActive: { $ne: false }, status: { $ne: "inactive" }, countryCode: "IN", currency: "INR" }).session(session).lean();
  const location = await Location.findOne({ _id: scope.locationId, organizationId: scope.organizationId, isActive: { $ne: false } }).session(session).lean();
  const actor = await User.findOne({ _id: scope.actorId, deletedAt: null, isActive: { $ne: false } }).select("role").session(session).lean();
  if (!organization || !location || !actor) throw new CommandError(404, "An active India/INR organization, owned branch and actor are required");
  if (actor.role !== "root" && !await OrgMember.exists({ organizationId: scope.organizationId, userId: scope.actorId, role: "admin" }).session(session)) throw new CommandError(403, "Use the selected pharmacy's administrator or an active platform root");
  if (location.pharmacyCapability?.enabled === false || location.pharmacyOfflineOwner) throw new CommandError(409, "Enable this branch and close/reconcile any offline billing ownership before sample setup");
  return { organization, location, mode: location.pharmacyCapability?.inventoryMode || "tracked" };
}

export async function seedPharmacyDemo(scope: DemoSeedScope, apply = false) {
  const selected = await target(scope), now = new Date();
  const issuer = await PharmacyTaxProfile.findOne({ organizationId: scope.organizationId, locationId: scope.locationId }).select("registration confirmedAt revision").lean();
  const plan = demoProducts.map(product => ({ ...product, id: String(demoMedicineId(scope.locationId, product.sku)), barcode: barcode(product.sku),
    openingQuantity: selected.mode === "tracked" ? product.lots.reduce((n, lot) => n + lot.quantity, 0) : 0 }));
  if (!apply) return { preview: true, databaseChanged: false, organization: selected.organization.name, branch: selected.location.name, inventoryMode: selected.mode,
    issuerRegistration: issuer?.registration || "not_configured", products: plan, note: "Synthetic test data only. Apply adds missing demo products and skips existing ones; never resets stock or configures an issuer, subscriptions, users or cash drawers." };
  const indexes = await inspectDatabaseIndexes([Medicine, MedicineBatch, StockMovement, AuditLog, AuditChainHead]);
  if (!indexes.ready) throw new CommandError(503, `Prepare required database indexes separately before demo setup: ${JSON.stringify(indexes.issues)}`);
  const results = [];
  for (const product of plan) {
    const lots: StockReceiptInput[] = product.lots.map((lot, index) => ({ medicineId: product.id, locationId: scope.locationId, kind: "opening", expectedUnitVersion: 1,
      receiptLineId: `${DEMO_SOURCE}_${product.sku}_${index}`, packs: Math.floor(lot.quantity / product.unitsPerPack), looseUnits: lot.quantity % product.unitsPerPack,
      batchNumber: `TEST-${product.sku}-${index + 1}`, expiry: { precision: "day", value: expiryDay(now, lot.days) },
      purchaseTotalPaise: Math.max(1, Math.floor(lot.quantity * (lot.pricePaise ?? product.pricePaise) * 0.6)), sellingPricePaise: lot.pricePaise ?? product.pricePaise,
      mrpPaise: Math.ceil((lot.pricePaise ?? product.pricePaise) * 1.2), openingSourceReference: `SYNTHETIC DEVELOPMENT ONLY ${DEMO_SOURCE}` }));
    if (selected.mode === "tracked") for (const lot of lots) await requireReceiptIndexes(lot);
    const result = await withTransaction(async session => {
      requireStockTransaction(session);
      const current = await target(scope, session);
      await pinActivePharmacyLocation(scope.locationId, session);
      const existing = await Medicine.findById(product.id).session(session).lean();
      if (existing) {
        if (String(existing.locationId) !== scope.locationId || existing.catalogueSource?.provider !== DEMO_SOURCE || existing.catalogueSource?.sourceId !== product.sku) throw new CommandError(409, "Demo identity conflicts with an existing record; no existing product will be overwritten");
        return { name: existing.name, id: product.id, status: "existing", stockQuantity: existing.stockQuantity };
      }
      const review = { confirmedAt: now, confirmedBy: scope.actorId, reviewReference: "Synthetic development-only fixture; not a real medicine classification" };
      await createWithSession(Medicine, { _id: product.id, locationId: scope.locationId, name: product.name, genericName: "Synthetic test formulation - not a real medicine", manufacturer: "Ekavyu Development Fixtures",
        category: product.category, price: product.pricePaise / 100, stockQuantity: 0, barcodes: [product.barcode], rackLocation: "TEST SHELF", reorderLevel: product.reorderLevel ?? 10,
        unitDefinition: { version: 1, baseUnit: product.baseUnit, packUnit: product.packUnit, unitsPerPack: product.unitsPerPack },
        scheduleType: "general", ...(!product.unreviewed ? { dispensingRevision: 1, dispensingReview: { ...review, scheduleType: "general" } } : {}),
        hsnCode: "3004", gstRate: product.gstRate, taxRevision: 1, taxClassification: { ...review, hsnCode: "3004", unitCode: product.baseUnit === "ml" ? "MLT" : product.baseUnit === "g" ? "GMS" : "NOS", gstRate: product.gstRate, treatment: product.gstRate ? "taxable" : "nil_rated" },
        catalogueSource: { provider: DEMO_SOURCE, sourceId: product.sku, release: "v1" },
        ...(current.mode === "billing_only" ? { billingSupply: { batchNumber: `TEST-${product.sku}`, expiry: { precision: "day", value: expiryDay(now, 365) }, mrpPaise: Math.ceil(product.pricePaise * 1.2) } } : {}),
      }, session);
      if (current.mode !== selected.mode) throw new CommandError(409, "Branch inventory mode changed; rerun preview before setup");
      if (current.mode === "tracked" && lots.length) await receivePharmacyOpeningGroup(scope, `${DEMO_SOURCE}_${product.sku}`, lots, session);
      if (product.held) await Medicine.updateOne({ _id: product.id }, { $set: { saleControl: { revision: 1, blocked: true, reason: "Synthetic test sale hold", reviewReference: DEMO_SOURCE, changedAt: now, blockedAt: now, changedBy: scope.actorId } } }, { session });
      await createWithSession(AuditLog, { userId: scope.actorId, organizationId: scope.organizationId, action: "DEVELOPMENT_PHARMACY_PRODUCT_CREATED", category: "ADMIN", targetModel: "Medicine", targetId: product.id,
        details: { fixture: DEMO_SOURCE, sku: product.sku, openingQuantity: product.openingQuantity, syntheticOnly: true } }, session);
      return { name: product.name, id: product.id, status: "created", stockQuantity: product.openingQuantity };
    }, { writeConcern: { w: "majority" } });
    results.push(result);
  }
  return { preview: false, organization: selected.organization.name, branch: selected.location.name, inventoryMode: selected.mode,
    created: results.filter(row => row.status === "created").length, existing: results.filter(row => row.status === "existing").length, products: results,
    note: "Synthetic products only. Existing products and consumed demo stock are never reset. Issuer settings, bills, payments, users and cash drawers are unchanged. GST appears only where the existing issuer supports it." };
}

export async function runDemoSeed(args = process.argv.slice(2)) {
  if (!args.length || args.includes("--help")) { console.log("Usage: npm run seed:pharmacy-demo -- --organization=<id> --location=<id> --actor=<id> --confirm-database=<exact-name> [--apply]. NODE_ENV=development required. Preview by default. Adds 12 clearly synthetic products to one existing pharmacy; opening stock uses the normal receipt/movement workflow. Repeats skip existing products. No reset, CDCI import, issuer setup or automatic payments."); return; }
  const flags = new Map<string, string>();
  for (const arg of args) { const match = /^--(organization|location|actor|confirm-database)=(.+)$/.exec(arg), key = arg === "--apply" ? "apply" : match?.[1];
    if (!key || flags.has(key)) throw new CommandError(400, "Unsupported or repeated demo argument"); flags.set(key, arg === "--apply" ? "true" : match![2]); }
  if (process.env.NODE_ENV !== "development" || !process.env.MONGODB_URI) throw new CommandError(403, "Configure NODE_ENV=development and the intended MONGODB_URI privately");
  const scope = { organizationId: flags.get("organization") || "", locationId: flags.get("location") || "", actorId: flags.get("actor") || "", confirmedDatabase: flags.get("confirm-database") || "" };
  try { await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false, maxPoolSize: 2, serverSelectionTimeoutMS: 10000, connectTimeoutMS: 10000 });
    const report = await seedPharmacyDemo(scope, flags.has("apply")); console.log(JSON.stringify(report, null, 2)); return report;
  } finally { await mongoose.disconnect(); }
}
// Normal audit services may open Redis subscribers. All database work and disconnect
// finish before this one-shot CLI exits; flush its report before terminating sockets.
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) runDemoSeed().then(
  () => { process.stdout.write("", () => process.exit(0)); },
  error => { process.stderr.write(`${error instanceof CommandError ? error.message : "Demo setup failed. Check configuration privately; rerun the same command to resume without resetting any stock."}\n`, () => process.exit(1)); },
);
