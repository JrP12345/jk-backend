import type { FastifyRequest } from "fastify";
import { PharmacyPurchase } from "../models/PharmacyPurchase.ts";
import { Medicine } from "../models/Medicine.ts";
import { Organization } from "../models/Organization.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { pharmacyRequestAllows } from "./PharmacyCapabilityService.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { calendarDate, identifier, object } from "../schemas/pharmacyPurchases.ts";
import { withTransaction } from "../utilities/transaction.ts";
import { requireStockTransaction } from "../utilities/pharmacyInventory.ts";
import { getLocationTimezone, locationDateKey } from "../utilities/locationTime.ts";

const whole = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const review = () => new CommandError(409, "Captured purchase amounts or units need review before comparing rates");
export async function readSupplierRates(req: FastifyRequest) {
  const query = object(req.query, ["locationId", "medicineId", "startDate", "endDate"]);
  const scope = await purchaseScope(req, query.locationId), medicineId = identifier(query.medicineId);
  if (!await pharmacyRequestAllows(req, "viewPurchases") || !await pharmacyRequestAllows(req, "viewCost")) throw new CommandError(403, "Purchase and acquisition-cost access are required");
  const timezone = await getLocationTimezone(scope.locationId), asOf = new Date(), today = locationDateKey(asOf, timezone);
  const endDate = query.endDate === undefined ? today : calendarDate(query.endDate);
  const startDate = query.startDate === undefined ? new Date(Date.parse(`${endDate}T12:00:00Z`) - 365 * 86400000).toISOString().slice(0, 10) : calendarDate(query.startDate);
  if (startDate > endDate || endDate > today || Date.parse(endDate) - Date.parse(startDate) > 365 * 86400000) throw new CommandError(400, "Select a past purchase-date range of at most 366 calendar days");
  return withTransaction(async session => {
    requireStockTransaction(session);
    const organization = await Organization.findById(scope.organizationId).select("countryCode currency").session(session).lean();
    if (organization?.countryCode !== "IN" || organization.currency !== "INR") throw new CommandError(409, "Rate comparison requires an India/INR organization");
    const medicine = await Medicine.findOne({ _id: medicineId, locationId: scope.locationId, deletedAt: null }).select("name unitDefinition").session(session).lean();
    if (!medicine) throw new CommandError(404, "Product not found at this branch");
    const purchases = await PharmacyPurchase.find({ organizationId: scope.organizationId, locationId: scope.locationId, status: "posted", currency: "INR", "lines.medicineId": medicineId,
      invoiceDate: { $gte: startDate, $lte: endDate }, "posting.postedAt": { $lte: asOf } }).sort({ invoiceDate: -1, "posting.postedAt": -1, _id: -1 }).limit(501).maxTimeMS(5000).session(session).lean();
    if (purchases.length > 500 || purchases.reduce((sum, row) => sum + row.lines.length, 0) > 10000) throw new CommandError(409, "Purchase history exceeds the comparison limit; choose a shorter date range");
    const items: Array<{ supplierId: string; supplierName: string; purchaseId: string; invoiceNumber: string; invoiceDate: string; costTreatment: string;
      baseUnit: string; unitVersion: number | null; billedUnits: number; freeUnits: number; netPaise: number; grossPaise: number; receivedUnits: number;
      state: "comparable" | "needs_review"; note: string }> = [];
    const seen = new Set<string>();
    for (const purchase of purchases) {
      const supplierId = String(purchase.supplierId); if (seen.has(supplierId)) continue; seen.add(supplierId);
      if (!purchase.posting || purchase.posting.calculation.policy !== "pharmacy-paise-v2" || purchase.posting.calculation.currency !== "INR" || !["include_tax", "exclude_tax"].includes(purchase.posting.costTreatment)) throw review();
      let billed = 0n, free = 0n, net = 0n, gross = 0n, received = 0n, comparable = Boolean(medicine.unitDefinition), baseUnit = "", unitVersion: number | null = null;
      for (const line of purchase.lines.filter(row => String(row.medicineId) === medicineId)) {
        const amounts = purchase.posting.calculation.lines.filter(row => row.lineId === line.lineId);
        if (amounts.length !== 1 || !whole(line.billedBaseUnits) || !whole(line.freeBaseUnits) || line.billedBaseUnits + line.freeBaseUnits <= 0) throw review();
        const amount = amounts[0];
        if (!whole(amount.baseAmountPaise) || !whole(amount.grossAmountPaise) || amount.grossAmountPaise < amount.baseAmountPaise || amount.quantity !== line.billedBaseUnits + line.freeBaseUnits) throw review();
        const unit = line.unitSnapshot, current = medicine.unitDefinition;
        if (!unit || !current || (["version", "baseUnit", "packUnit", "unitsPerPack", "outerPackUnit", "packsPerOuter"] as const).some(key => unit[key] !== current[key])) comparable = false;
        if (baseUnit && baseUnit !== unit?.baseUnit || unitVersion !== null && unitVersion !== unit?.version) comparable = false;
        baseUnit = unit?.baseUnit || "Unknown"; unitVersion = whole(unit?.version) ? unit!.version! : null;
        billed += BigInt(line.billedBaseUnits); free += BigInt(line.freeBaseUnits); net += BigInt(amount.baseAmountPaise); gross += BigInt(amount.grossAmountPaise);
        const progress = purchase.receiptProgress?.find(row => row.lineId === line.lineId);
        if (progress) { if (!whole(progress.billedBaseUnits) || !whole(progress.freeBaseUnits) || progress.billedBaseUnits > line.billedBaseUnits || progress.freeBaseUnits > line.freeBaseUnits) throw review(); received += BigInt(progress.billedBaseUnits) + BigInt(progress.freeBaseUnits); }
      }
      if ([billed, free, billed + free, net, gross, received].some(value => value > BigInt(Number.MAX_SAFE_INTEGER))) throw review();
      items.push({ supplierId, supplierName: purchase.supplierSnapshot.name, purchaseId: String(purchase._id), invoiceNumber: purchase.supplierInvoiceNumber, invoiceDate: purchase.invoiceDate,
        costTreatment: purchase.posting.costTreatment, baseUnit, unitVersion, billedUnits: Number(billed), freeUnits: Number(free), netPaise: Number(net), grossPaise: Number(gross), receivedUnits: Number(received),
        state: comparable ? "comparable" : "needs_review", note: comparable ? "Latest posted invoice in this date range. Free quantities are included in the denominator; receipt progress is separate." : "Captured units differ from the current product definition; this rate is excluded from ranking." });
    }
    items.sort((a, b) => {
      if (a.state !== b.state) return a.state === "comparable" ? -1 : 1;
      if (a.state !== "comparable") return a.supplierName.localeCompare(b.supplierName);
      const difference = BigInt(a.netPaise) * BigInt(b.billedUnits + b.freeUnits) - BigInt(b.netPaise) * BigInt(a.billedUnits + a.freeUnits);
      return difference < 0n ? -1 : difference > 0n ? 1 : a.supplierId.localeCompare(b.supplierId);
    });
    return { locationId: scope.locationId, medicineId, productName: medicine.name, currency: "INR", timezone, asOf: asOf.toISOString(), startDate, endDate,
      basis: "net_excluding_gst", sourcePurchases: purchases.length, items,
      note: "Historical invoice rates, not current quotes or supplier availability. Net rates exclude GST and invoice round-off, include recorded discounts and spread cost over billed plus free units. Free goods may not yet be received. Returns do not rewrite the original rate." };
  }, { readConcern: { level: "snapshot" } });
}
