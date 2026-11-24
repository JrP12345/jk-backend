import { requireStockTransaction } from "../utilities/pharmacyInventory.ts";
import type { FastifyRequest, FastifyReply } from "fastify";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { StockMovement } from "../models/StockMovement.ts";
import { OperationReceipt } from "../models/OperationReceipt.ts";
import { purchaseScope } from "../services/PharmacyPurchaseDraftService.ts";
import { pharmacyRequestAllows } from "../services/PharmacyCapabilityService.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { withTransaction } from "../utilities/transaction.ts";
import { validateCapturedLot } from "../utilities/pharmacyLot.ts";
import { saleBlocked } from "../utilities/pharmacySaleControl.ts";
import { object, identifier } from "../schemas/pharmacyPurchases.ts";
import { successResponse, errorResponse } from "../utilities/helpers.ts";

export async function readProductStock(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const query = object(req.query, ["locationId", "cursor"]), scope = await purchaseScope(req, query.locationId), id = identifier((req.params as { id: string }).id);
    const cursor = query.cursor ? identifier(query.cursor) : null, costs = await pharmacyRequestAllows(req, "viewCost");
    const state = await withTransaction(async session => {
      requireStockTransaction(session);
      const medicine = await Medicine.findOne({ _id: id, locationId: scope.locationId, deletedAt: null }).session(session).lean();
      if (!medicine) throw new CommandError(404, "Product not found at this branch");
      const lots = await MedicineBatch.find({ medicineId: id }).sort({ _id: 1 }).limit(5001).maxTimeMS(3000).session(session).lean();
      if (lots.length > 5000) throw new CommandError(409, "Batch history exceeds the review limit; use the stock reports");
      const totals = { saleable: 0, quarantined: 0, expired: 0, held: 0 }, now = new Date(); let review = "";
      try {
        if (!medicine.unitDefinition || !Number.isSafeInteger(medicine.stockQuantity) || medicine.stockQuantity < 0 || !Number.isSafeInteger(medicine.stockRevision) || lots.reduce((sum, lot) => sum + lot.quantity, 0) !== medicine.stockQuantity) throw Error();
        for (const lot of lots) {
          if (String(lot.locationId) !== scope.locationId || String(lot.organizationId) !== scope.organizationId || lot.lotVersion !== 1) throw Error();
          // Cost fields remain private even though the internal integrity check needs them.
          validateCapturedLot(lot, medicine.unitDefinition, scope.organizationId);
          if (!Number.isSafeInteger(lot.quantity) || lot.quantity < 0 || lot.status === "depleted" && lot.quantity !== 0) throw Error();
          if (lot.status === "quarantined") totals.quarantined += lot.quantity;
          else if (lot.expiryDate <= now || lot.status === "expired") totals.expired += lot.quantity;
          else if (saleBlocked(lot) || saleBlocked(medicine)) totals.held += lot.quantity;
          else if (lot.status === "active") totals.saleable += lot.quantity;
        }
      } catch { review = "Product units or batch balances need review. Quantities below are physical counts, not permission to sell."; }
      const visible = lots.filter(lot => String(lot.locationId) === scope.locationId && (!lot.organizationId || String(lot.organizationId) === scope.organizationId) && (!cursor || String(lot._id) > cursor));
      return { medicineId: id, locationId: scope.locationId, name: medicine.name, stockQuantity: medicine.stockQuantity, stockRevision: medicine.stockRevision,
        unitDefinition: medicine.unitDefinition || null, totals: review ? null : totals, review, batches: visible.slice(0, 25).map(lot => ({ id: String(lot._id), batchNumber: lot.batchNumber, quantity: lot.quantity,
          status: lot.status, expiryDate: lot.expiryDate, printedExpiry: lot.expirySnapshot?.value, sellingPrice: lot.sellingPrice, mrp: lot.mrp, saleBlocked: saleBlocked(lot),
          ...(costs ? { purchaseCost: lot.purchaseCost } : {}) })), nextCursor: visible.length > 25 ? String(visible[24]._id) : null };
    }, { readConcern: { level: "snapshot" } });
    return reply.send(successResponse(state));
  } catch (error) { return reply.code(error instanceof CommandError ? error.statusCode : 503).send(errorResponse(error instanceof CommandError ? error.message : "Stock details are unavailable; retry the read")); }
}

export async function recoverProductStockAdjustment(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const scope = await purchaseScope(req, (req.query as { locationId?: string }).locationId), id = identifier((req.params as { id: string }).id), key = (req.params as { key: string }).key;
    if (!/^[a-zA-Z0-9_-]{8,100}$/.test(key)) throw new CommandError(400, "Invalid stock adjustment reference");
    const receipt = await OperationReceipt.findOne({ scope: `pharmacy-stock-adjustment:${scope.organizationId}:${scope.locationId}:${id}`, key }).select("resultId").lean();
    const movement = receipt?.resultId ? await StockMovement.findOne({ _id: receipt.resultId, medicineId: id, organizationId: scope.organizationId, locationId: scope.locationId, actorId: scope.actorId, kind: "adjustment" }).lean() : null;
    if (!movement) throw new CommandError(404, "No committed stock adjustment is visible. Keep the original reference and check again.");
    return reply.send(successResponse({ movement, replayed: true }));
  } catch (error) { return reply.code(error instanceof CommandError ? error.statusCode : 503).send(errorResponse(error instanceof CommandError ? error.message : "Adjustment recovery is unavailable; keep the original reference")); }
}
