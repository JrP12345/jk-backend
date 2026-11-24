import type { FastifyRequest } from "fastify";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { Medicine } from "../models/Medicine.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { purchaseReturnSource } from "./PharmacyPurchaseReturnService.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { object } from "../schemas/pharmacyPurchases.ts";
import { withTransaction } from "../utilities/transaction.ts";
import { requireStockTransaction } from "../utilities/pharmacyInventory.ts";
export async function prepareExpiryReturns(req: FastifyRequest) {
  const query = object(req.query, ["locationId", "days"]), scope = await purchaseScope(req, query.locationId);
  const days = query.days === undefined ? 60 : Number(query.days);
  if (!/^[1-9]\d*$/.test(String(query.days ?? 60)) || !Number.isSafeInteger(days) || days > 365) throw new CommandError(400, "Choose an expiry window from 1 to 365 elapsed days");
  const asOf = new Date(), cutoff = new Date(asOf.getTime() + days * 86400000), deadline = Date.now() + 15000;
  return withTransaction(async session => {
    requireStockTransaction(session);
    const lots = await MedicineBatch.find({ organizationId: scope.organizationId, locationId: scope.locationId, quantity: { $gt: 0 }, expiryDate: { $lte: cutoff } }).sort({ expiryDate: 1, _id: 1 }).limit(201).maxTimeMS(5000).session(session).lean();
    if (lots.length > 200) throw new CommandError(409, "More than 200 near-expiry lots require review; choose a shorter window or use the expiry report");
    const purchases = [...new Set(lots.flatMap(lot => lot.purchaseSource?.purchaseId ? [String(lot.purchaseSource.purchaseId)] : []))];
    if (purchases.length > 25) throw new CommandError(409, "More than 25 original purchases require review; choose a shorter expiry window");
    const products = await Medicine.find({ locationId: scope.locationId, _id: { $in: lots.map(lot => lot.medicineId) } }).select("name").limit(200).maxTimeMS(5000).session(session).lean();
    const review: Array<{ batchId: string; product: string; batch: string; units: number; reason: string }> = [], documents = [];
    const describe = (lot: typeof lots[number], reason: string) => ({ batchId: String(lot._id), product: products.find(product => String(product._id) === String(lot.medicineId))?.name || "Unavailable product", batch: lot.batchNumber, units: lot.quantity, reason });
    for (const lot of lots.filter(lot => !lot.purchaseSource?.purchaseId)) review.push(describe(lot, "No original supplier purchase linkage. Review opening or returned stock separately."));
    const budget = { rows: 2000, deadline };
    for (const purchaseId of purchases) {
      if (Date.now() > deadline) throw new CommandError(409, "Expiry preparation exceeded its read budget; narrow the window");
      const source = await purchaseReturnSource(scope, purchaseId, session, budget);
      const candidates = lots.filter(lot => String(lot.purchaseSource?.purchaseId) === purchaseId), batchIds = new Set(candidates.filter(lot => ["active", "expired"].includes(lot.status)).map(lot => String(lot._id)));
      const rows = source.rows.filter(row => batchIds.has(row.batchId) && row.remainingQuantity > 0);
      for (const lot of candidates) if (!rows.some(row => row.batchId === String(lot._id))) review.push(describe(lot, ["active", "expired"].includes(lot.status) ? "No remaining return allowance is available from this original received source." : "This lot's stock disposition requires review before a supplier goods return."));
      if (rows.length) documents.push({ purchaseId, locationId: scope.locationId, supplierId: String(source.purchase.supplierId), supplierName: source.purchase.supplierSnapshot.name, supplierInvoiceNumber: source.purchase.supplierInvoiceNumber,
        purchaseRevision: source.purchase.revision, settlementRevision: source.purchase.settlementRevision, currency: "INR", lines: rows.map(({ creditBudgetPaise: _credit, expectedStockRevision: _stock, ...row }) => row) });
    }
    if (Date.now() > deadline) throw new CommandError(409, "Expiry preparation exceeded its read budget; narrow the window");
    return { locationId: scope.locationId, asOf: asOf.toISOString(), cutoff: cutoff.toISOString(), days, documents, review,
      note: "Includes expired and near-expiry physical stock. Source allowances are a snapshot; original invoices are reviewed again before any return. Local preparation does not reserve or move goods, post supplier credit or record a refund." };
  }, { readConcern: { level: "snapshot" } });
}
