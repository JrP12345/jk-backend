import { object, identifier, whole, text } from "./pharmacyPurchases.ts";
import { CommandError } from "../services/CommandReceiptService.ts";

export const CIRCULAR_72_MODES = [
  "standard_return",
  "circular_72_option_a_tax_invoice",
  "circular_72_option_b_challan",
] as const;
export type Circular72Mode = (typeof CIRCULAR_72_MODES)[number];

export function purchaseReturnInput(raw: unknown, commit = false) {
  const body = object(raw, [
    "locationId",
    "lines",
    "reason",
    "reviewReference",
    "circularMode",
    "circularDocumentNumber",
    "recallId",
    ...(commit ? ["expectedPurchaseRevision", "expectedSettlementRevision", "expectedCreditPaise"] : []),
    "organizationId",
    "organization_id",
  ]);
  const circularMode = (body.circularMode === undefined ? "standard_return" : String(body.circularMode)) as Circular72Mode;
  if (!(CIRCULAR_72_MODES as readonly string[]).includes(circularMode)) {
    throw new CommandError(400, "Circular 72 return mode must be standard_return, circular_72_option_a_tax_invoice, or circular_72_option_b_challan");
  }
  const circularDocumentNumber =
    typeof body.circularDocumentNumber === "string" && body.circularDocumentNumber.trim()
      ? text(body.circularDocumentNumber, "Circular 72 return document reference", 2, 60)
      : undefined;
  const recallId = body.recallId !== undefined ? identifier(body.recallId) : undefined;
  if (!Array.isArray(body.lines) || !body.lines.length || body.lines.length > 100) throw new CommandError(400, "Select 1 to 100 actual received source lots");
  const ids = new Set<string>(), lines = body.lines.map((rawLine: unknown) => {
    const line = object(rawLine, ["receiptId", "receiptLineId", "quantity", ...(commit ? ["expectedStockRevision"] : [])]);
    const receiptId = identifier(line.receiptId), receiptLineId = text(line.receiptLineId, "received source line", 8, 100), quantity = whole(line.quantity, "returned base units", Number.MAX_SAFE_INTEGER);
    if (!quantity || !/^[a-zA-Z0-9_-]+$/.test(receiptLineId) || ids.has(`${receiptId}:${receiptLineId}`)) throw new CommandError(400, "Return distinct received source lots with positive whole quantities"); ids.add(`${receiptId}:${receiptLineId}`);
    return { receiptId, receiptLineId, quantity, ...(commit ? { expectedStockRevision: whole(line.expectedStockRevision, "stock revision", Number.MAX_SAFE_INTEGER - 1) } : {}) };
  });
  return { locationId: identifier(body.locationId), circularMode, ...(circularDocumentNumber ? { circularDocumentNumber } : {}), ...(recallId ? { recallId } : {}), reason: text(body.reason, "supplier return reason", 3, 500), reviewReference: text(body.reviewReference, "supplier return source/approval", 3, 200), lines,
    ...(commit ? { expectedPurchaseRevision: whole(body.expectedPurchaseRevision, "purchase revision", Number.MAX_SAFE_INTEGER - 1), expectedSettlementRevision: whole(body.expectedSettlementRevision, "settlement revision", Number.MAX_SAFE_INTEGER - 1), expectedCreditPaise: whole(body.expectedCreditPaise, "confirmed expected credit") } : {}) };
}

export function unlinkedSupplierReturnInput(raw: unknown) {
  const body = object(raw, [
    "locationId",
    "supplierId",
    "lots",
    "expectedCreditPaise",
    "circularMode",
    "circularDocumentNumber",
    "reason",
    "reviewReference",
    "recallId",
    "organizationId",
    "organization_id",
  ]);
  const circularMode = (body.circularMode === undefined ? "circular_72_option_b_challan" : String(body.circularMode)) as Circular72Mode;
  if (!(CIRCULAR_72_MODES as readonly string[]).includes(circularMode)) {
    throw new CommandError(400, "Invalid Circular 72 return mode");
  }
  const circularDocumentNumber =
    typeof body.circularDocumentNumber === "string" && body.circularDocumentNumber.trim()
      ? text(body.circularDocumentNumber, "Circular 72 document reference", 2, 60)
      : undefined;
  if (!Array.isArray(body.lots) || !body.lots.length || body.lots.length > 50) {
    throw new CommandError(400, "Select 1 to 50 unlinked inventory lots to return to supplier");
  }
  const seen = new Set<string>();
  const lots = body.lots.map((rawLot: unknown) => {
    const row = object(rawLot, ["batchId", "quantity", "expectedStockRevision", "expectedCreditPaise"]);
    const batchId = identifier(row.batchId);
    const quantity = whole(row.quantity, "returned base units", Number.MAX_SAFE_INTEGER);
    if (!quantity || seen.has(batchId)) throw new CommandError(400, "Select distinct lots with positive returned base units");
    seen.add(batchId);
    return {
      batchId,
      quantity,
      expectedStockRevision: whole(row.expectedStockRevision, "stock revision", Number.MAX_SAFE_INTEGER - 1),
      expectedCreditPaise: row.expectedCreditPaise === undefined ? 0 : whole(row.expectedCreditPaise, "expected lot recovery credit"),
    };
  });
  const totalExpected = body.expectedCreditPaise === undefined ? lots.reduce((s, l) => s + l.expectedCreditPaise, 0) : whole(body.expectedCreditPaise, "total expected recovery credit");
  const recallId = body.recallId !== undefined ? identifier(body.recallId) : undefined;
  return {
    locationId: identifier(body.locationId),
    supplierId: identifier(body.supplierId),
    circularMode,
    ...(circularDocumentNumber ? { circularDocumentNumber } : {}),
    ...(recallId ? { recallId } : {}),
    reason: text(body.reason, "supplier expiry return reason", 3, 500),
    reviewReference: text(body.reviewReference, "supplier return approval reference", 3, 200),
    lots,
    expectedCreditPaise: totalExpected,
  };
}
