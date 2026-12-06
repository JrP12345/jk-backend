import { object, identifier, whole, text } from "./pharmacyPurchases.ts";
import { CommandError } from "../services/CommandReceiptService.ts";

export function pharmacyReturnInput(raw: unknown, commit = false) {
  const body = object(raw, [
    "locationId",
    "lines",
    "reason",
    "reviewReference",
    "confirmedQuarantine",
    "confirmedInspection",
    "noteKind",
    "returnEwbNo",
    "returnEwbMode",
    ...(commit ? ["expectedReturnRevision", "expectedPaymentRevision", "expectedCreditPaise"] : []),
    "organizationId",
    "organization_id",
  ]);
  const returnEwbNo = typeof body.returnEwbNo === "string" && body.returnEwbNo.trim() ? body.returnEwbNo.trim() : undefined;
  if (returnEwbNo && !/^[0-9]{12}$/.test(returnEwbNo)) {
    throw new CommandError(400, "Return E-Way Bill number must be a valid 12-digit NIC EWB number");
  }
  const returnEwbMode = body.returnEwbMode === undefined ? undefined : String(body.returnEwbMode);
  if (returnEwbMode !== undefined && !["none", "buyer_ewb", "seller_ewb", "manual_portal"].includes(returnEwbMode)) {
    throw new CommandError(400, "Return E-Way Bill responsibility mode is invalid");
  }
  if (!Array.isArray(body.lines) || !body.lines.length || body.lines.length > 100) {
    throw new CommandError(400, "Select 1 to 100 returned source lots");
  }
  const noteKind = body.noteKind === undefined ? undefined : String(body.noteKind);
  if (noteKind !== undefined && !["gst_credit_note", "commercial_credit_note"].includes(noteKind)) {
    throw new CommandError(400, "Credit note kind must be gst_credit_note or commercial_credit_note");
  }
  const seen = new Set<string>();
  const lines = body.lines.map((rawLine: unknown) => {
    const line = object(rawLine, ["sourceLineId", "sourceBatchId", "quantity", "billedQuantity", "freeQuantity", "condition", "disposition"]);
    const sourceLineId = identifier(line.sourceLineId), sourceBatchId = identifier(line.sourceBatchId), quantity = whole(line.quantity, "returned base quantity", Number.MAX_SAFE_INTEGER);
    const hasSplit = line.billedQuantity !== undefined || line.freeQuantity !== undefined;
    const billedQuantity = line.billedQuantity === undefined ? undefined : whole(line.billedQuantity, "returned billed quantity", Number.MAX_SAFE_INTEGER);
    const freeQuantity = line.freeQuantity === undefined ? undefined : whole(line.freeQuantity, "returned free quantity", Number.MAX_SAFE_INTEGER);
    const disposition = line.disposition === undefined ? undefined : String(line.disposition);
    if (disposition !== undefined && !["quarantined", "restock"].includes(disposition)) {
      throw new CommandError(400, "Line disposition must be quarantined or restock");
    }
    if (!quantity || seen.has(`${sourceLineId}:${sourceBatchId}`) || !["unopened", "opened", "damaged", "expired", "unknown"].includes(line.condition)) {
      throw new CommandError(400, "Return distinct source lots with positive whole quantities and actual condition");
    }
    if (disposition === "restock" && line.condition !== "unopened") {
      throw new CommandError(400, "Only unopened goods can be marked for restocking; damaged, opened, unknown or expired items must be quarantined");
    }
    if (hasSplit && (billedQuantity === undefined || freeQuantity === undefined || billedQuantity + freeQuantity !== quantity)) {
      throw new CommandError(400, "Billed and free return quantities must both be specified and sum to the returned total quantity");
    }
    seen.add(`${sourceLineId}:${sourceBatchId}`);
    return {
      sourceLineId,
      sourceBatchId,
      quantity,
      condition: line.condition as string,
      ...(disposition ? { disposition: disposition as "quarantined" | "restock" } : {}),
      ...(hasSplit ? { billedQuantity: billedQuantity!, freeQuantity: freeQuantity! } : {}),
    };
  });

  const anyQuarantined = lines.some(line => (line.disposition ?? "quarantined") === "quarantined");
  const anyRestock = lines.some(line => line.disposition === "restock");
  if (anyQuarantined && body.confirmedQuarantine !== true) {
    throw new CommandError(400, "Confirm physical quarantine and select 1 to 100 returned source lots");
  }
  if (anyRestock && body.confirmedInspection !== true) {
    throw new CommandError(400, "Confirm physical quality inspection before restocking returned goods");
  }

  return {
    locationId: identifier(body.locationId),
    reason: text(body.reason, "return reason", 3, 500),
    reviewReference: text(body.reviewReference, "return approval reference", 3, 200),
    ...(body.confirmedQuarantine === true ? { confirmedQuarantine: true as const } : {}),
    ...(body.confirmedInspection === true ? { confirmedInspection: true as const } : {}),
    ...(noteKind ? { noteKind: noteKind as "gst_credit_note" | "commercial_credit_note" } : {}),
    ...(returnEwbNo ? { returnEwbNo } : {}),
    ...(returnEwbMode ? { returnEwbMode: returnEwbMode as "none" | "buyer_ewb" | "seller_ewb" | "manual_portal" } : {}),
    lines,
    ...(commit ? { expectedReturnRevision: whole(body.expectedReturnRevision, "return revision", Number.MAX_SAFE_INTEGER - 1), expectedPaymentRevision: whole(body.expectedPaymentRevision, "payment revision", Number.MAX_SAFE_INTEGER - 1), expectedCreditPaise: whole(body.expectedCreditPaise, "confirmed credit") } : {}),
  };
}

export function unlinkedExpiryReturnInput(raw: unknown) {
  const body = object(raw, [
    "locationId",
    "customerId",
    "customerName",
    "referenceInvoiceNumbers",
    "lines",
    "reason",
    "reviewReference",
    "confirmedQuarantine",
    "organizationId",
    "organization_id",
  ]);
  if (body.confirmedQuarantine !== true) {
    throw new CommandError(400, "Confirm physical quarantine for returned expired medicines");
  }
  if (!Array.isArray(body.lines) || !body.lines.length || body.lines.length > 50) {
    throw new CommandError(400, "Select 1 to 50 expired return lines");
  }
  const customerId = body.customerId ? identifier(body.customerId) : undefined;
  const customerName =
    typeof body.customerName === "string" && body.customerName.trim()
      ? text(body.customerName, "customer name", 2, 120)
      : undefined;
  let referenceInvoiceNumbers: string[] | undefined;
  if (body.referenceInvoiceNumbers !== undefined) {
    if (!Array.isArray(body.referenceInvoiceNumbers) || body.referenceInvoiceNumbers.length > 20) {
      throw new CommandError(400, "Provide up to 20 reference bill numbers");
    }
    referenceInvoiceNumbers = body.referenceInvoiceNumbers
      .map((val: unknown) => text(val, "reference bill number", 2, 50))
      .filter(Boolean);
  }
  const seen = new Set<string>();
  const lines = body.lines.map((rawLine: unknown) => {
    const row = object(rawLine, ["medicineId", "batchNumber", "expiry", "quantity", "creditPaise", "expectedStockRevision"]);
    const medicineId = identifier(row.medicineId);
    const batchNumber = text(row.batchNumber, "batch number", 1, 80);
    const key = `${medicineId}:${batchNumber.toUpperCase()}`;
    if (seen.has(key)) throw new CommandError(400, "Combine duplicate medicine/batch rows into one return line");
    seen.add(key);
    if (!row.expiry || typeof row.expiry !== "object" || Array.isArray(row.expiry)) {
      throw new CommandError(400, "Provide printed expiry date on returned medicine");
    }
    const exp = object(row.expiry, ["precision", "value"]);
    if (!["day", "month"].includes(String(exp.precision))) {
      throw new CommandError(400, "Expiry precision must be day or month");
    }
    const quantity = whole(row.quantity, "returned quantity", 1_000_000);
    if (!quantity) throw new CommandError(400, "Returned quantity must be positive");
    const creditPaise = row.creditPaise === undefined ? 0 : whole(row.creditPaise, "commercial credit (paise)", Number.MAX_SAFE_INTEGER);
    return {
      medicineId,
      batchNumber,
      expiry: { precision: String(exp.precision) as "day" | "month", value: text(exp.value, "expiry value", 7, 10) },
      quantity,
      creditPaise,
      expectedStockRevision: whole(row.expectedStockRevision, "stock revision", Number.MAX_SAFE_INTEGER - 1),
    };
  });
  return {
    locationId: identifier(body.locationId),
    ...(customerId ? { customerId } : {}),
    ...(customerName ? { customerName } : {}),
    ...(referenceInvoiceNumbers?.length ? { referenceInvoiceNumbers } : {}),
    reason: text(body.reason, "expiry return reason", 3, 500),
    reviewReference: text(body.reviewReference, "expiry return approval reference", 3, 200),
    confirmedQuarantine: true as const,
    lines,
  };
}
