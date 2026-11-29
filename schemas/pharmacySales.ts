import { object, identifier, whole, text } from "./pharmacyPurchases.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { pharmacyCollectionInput } from "./pharmacyCollections.ts";
import { externalPrescriptionReference } from "./pharmacyExternalPrescriptions.ts";
function parseScheduleXControl(raw: unknown) {
  if (raw === undefined) return undefined;
  const sx = object(raw, ["vaultCustodyVerified", "prescriptionCopyRef", "prescriberName", "prescriberRegNo"]);
  return {
    vaultCustodyVerified: sx.vaultCustodyVerified === true,
    ...(typeof sx.prescriptionCopyRef === "string" && sx.prescriptionCopyRef.trim()
      ? { prescriptionCopyRef: text(sx.prescriptionCopyRef, "duplicate prescription copy reference", 2, 120) }
      : {}),
    ...(typeof sx.prescriberName === "string" && sx.prescriberName.trim()
      ? { prescriberName: text(sx.prescriberName, "prescriber name", 2, 120) }
      : {}),
    ...(typeof sx.prescriberRegNo === "string" && sx.prescriberRegNo.trim()
      ? { prescriberRegNo: text(sx.prescriberRegNo, "prescriber registration number", 2, 100) }
      : {}),
  };
}
export function pharmacySaleInput(raw: unknown) {
  const body = object(raw, ["locationId", "expectedInventoryMode", "pickup", "externalPrescription", "confirmationMode", "includeDocument", "expectedProfileRevision", "expectedTotalPaise", "expectedQuoteHash", "customerId", "expectedCustomerRevision", "invoiceDiscountPaise", "roundOffPaise", "lines", "payment", "creditOverrideReference", "scheduleXControl", "organizationId", "organization_id"]);
  if (body.expectedInventoryMode !== undefined && !["tracked", "billing_only"].includes(String(body.expectedInventoryMode))) throw new CommandError(400, "Invalid inventory mode");
  const pickup = body.pickup === undefined ? undefined : externalPrescriptionReference(body.pickup);
  if (pickup && (body.payment !== undefined || body.customerId !== undefined || body.externalPrescription !== undefined)) throw new CommandError(400, "Prepare a pickup bill without payment or another prescription/customer source; collect payment at handover");
  const currentTotal = body.confirmationMode === "current_total";
  if (body.confirmationMode !== undefined && !currentTotal || body.includeDocument !== undefined && body.includeDocument !== true || currentTotal && (body.expectedProfileRevision !== undefined || body.expectedQuoteHash !== undefined)) throw new CommandError(400, "Invalid counter confirmation mode");
  if (!Array.isArray(body.lines) || !body.lines.length || body.lines.length > 100) throw new CommandError(400, "A counter invoice requires 1 to 100 product lines");
  const ids = new Set<string>(), products = new Set<string>();
  const lines = body.lines.map((rawLine: unknown) => {
    const line = object(rawLine, ["lineId", "medicineId", "quantity", "expectedUnitVersion", "expectedStockRevision", "expectedLineTotalPaise", "discountPaise"]), lineId = text(line.lineId, "sale line", 8, 100), medicineId = identifier(line.medicineId);
    const quantity = whole(line.quantity, "base quantity", Number.MAX_SAFE_INTEGER);
    if (!quantity || !/^[a-zA-Z0-9_-]+$/.test(lineId) || ids.has(lineId) || products.has(medicineId)) throw new CommandError(400, "Sale lines need distinct references/products and positive whole base quantities");
    ids.add(lineId); products.add(medicineId);
    if (currentTotal ? line.expectedStockRevision !== undefined : line.expectedLineTotalPaise !== undefined) throw new CommandError(400, "Invalid counter line confirmation");
    return { lineId, medicineId, quantity, expectedUnitVersion: whole(line.expectedUnitVersion, "unit version", Number.MAX_SAFE_INTEGER),
      expectedLineTotalPaise: currentTotal ? whole(line.expectedLineTotalPaise, "confirmed line amount") : undefined,
      expectedStockRevision: currentTotal ? undefined : whole(line.expectedStockRevision, "stock revision", Number.MAX_SAFE_INTEGER - 1), discountPaise: line.discountPaise === undefined ? 0 : whole(line.discountPaise, "line discount") };
  });
  const roundOffPaise = body.roundOffPaise === undefined ? 0 : body.roundOffPaise;
  if (!Number.isSafeInteger(roundOffPaise) || Math.abs(roundOffPaise) > 99 || body.customerId === undefined && body.expectedCustomerRevision !== undefined) throw new CommandError(400, "Invalid round-off or customer revision");
  if (body.expectedQuoteHash !== undefined && (typeof body.expectedQuoteHash !== "string" || !/^[a-f0-9]{64}$/.test(body.expectedQuoteHash))) throw new CommandError(400, "Invalid quote reference");
  if (body.creditOverrideReference !== undefined && !body.customerId) throw new CommandError(400, "Credit overrides require a recorded customer");
  const creditOverrideReference = body.creditOverrideReference === undefined ? undefined : text(body.creditOverrideReference, "owner credit override reference", 3, 200);
  const payment = body.payment === undefined ? undefined : pharmacyCollectionInput(body.payment);
  const collected = payment?.entries.reduce((sum, entry) => sum + entry.amountPaise, 0);
  if (payment && (payment.locationId !== body.locationId || payment.expectedPaymentRevision !== 0 || payment.expectedBalancePaise !== body.expectedTotalPaise ||
      !Number.isSafeInteger(collected) || collected! > body.expectedTotalPaise || !body.customerId && collected !== body.expectedTotalPaise)) throw new CommandError(400, "Counter payment must settle this new bill's confirmed total; only a recorded customer may retain a balance");
  const scheduleXControl = parseScheduleXControl(body.scheduleXControl);
  return { locationId: identifier(body.locationId), ...(pickup ? { pickup } : {}), confirmationMode: currentTotal ? "current_total" as const : undefined, expectedProfileRevision: currentTotal ? undefined : whole(body.expectedProfileRevision, "issuer profile revision", Number.MAX_SAFE_INTEGER), expectedTotalPaise: whole(body.expectedTotalPaise, "confirmed total"),
    ...(body.includeDocument === true ? { includeDocument: true as const } : {}),
    ...(body.expectedInventoryMode !== undefined ? { expectedInventoryMode: body.expectedInventoryMode as "tracked" | "billing_only" } : {}),
    ...(body.externalPrescription !== undefined ? { externalPrescription: externalPrescriptionReference(body.externalPrescription) } : {}),
    ...(body.expectedQuoteHash !== undefined ? { expectedQuoteHash: body.expectedQuoteHash as string } : {}),
    ...(body.customerId !== undefined ? { customerId: identifier(body.customerId), expectedCustomerRevision: whole(body.expectedCustomerRevision, "customer revision", Number.MAX_SAFE_INTEGER - 1) } : {}),
    ...(creditOverrideReference ? { creditOverrideReference } : {}),
    ...(scheduleXControl ? { scheduleXControl } : {}),
    invoiceDiscountPaise: body.invoiceDiscountPaise === undefined ? 0 : whole(body.invoiceDiscountPaise, "invoice discount"), roundOffPaise: roundOffPaise as number, lines, ...(payment ? { payment } : {}) };
}

/** A quote accepts intent only; all prices, units and revisions come from current records. */
export function pharmacyQuoteInput(raw: unknown) {
  const body = object(raw, ["locationId", "expectedInventoryMode", "pickup", "externalPrescription", "customerId", "invoiceDiscountPaise", "roundOffPaise", "lines", "scheduleXControl", "organizationId", "organization_id"]);
  if (!Array.isArray(body.lines)) throw new CommandError(400, "Select product lines before requesting a quote");
  const normalized = pharmacySaleInput({ ...body, expectedProfileRevision: 0, expectedTotalPaise: 0,
    ...(body.customerId !== undefined ? { expectedCustomerRevision: 0 } : {}),
    lines: body.lines.map((rawLine: unknown) => {
      const line = object(rawLine, ["lineId", "medicineId", "quantity", "expectedUnitVersion", "discountPaise"]);
      return { ...line, expectedUnitVersion: whole(line.expectedUnitVersion, "displayed unit version", Number.MAX_SAFE_INTEGER), expectedStockRevision: 0 };
    }) });
  return normalized;
}
