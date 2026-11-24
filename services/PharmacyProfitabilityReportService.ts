import { Invoice } from "../models/Invoice.ts";
import { InvoiceCreditNote } from "../models/InvoiceCreditNote.ts";
import { PharmacyDispense } from "../models/PharmacyDispense.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { Medicine } from "../models/Medicine.ts";
import { StockMovement } from "../models/StockMovement.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { validateCapturedLot } from "../utilities/pharmacyLot.ts";
import { invoiceBalancePaise } from "./InvoicePaymentService.ts";
import { reportColumns, reportDate, reportNumber, requireReportBound, sourcePage, type ReportContext, type ReportResult, type ReportRow } from "./PharmacyReportTypes.ts";

/** Combine captured fractions before rounding; never round a per-tablet price. */
export function capturedAcquisitionCost(parts: Array<{ quantity: number; totalPaise: number; receivedBaseUnits: number }>) {
  let numerator = 0n, denominator = 1n;
  const gcd = (a: bigint, b: bigint): bigint => { while (b) { const remainder = a % b; a = b; b = remainder; } return a; };
  for (const part of parts) {
    if (![part.quantity, part.totalPaise, part.receivedBaseUnits].every(Number.isSafeInteger) || part.quantity < 0 || part.totalPaise < 0 || part.receivedBaseUnits <= 0) throw new CommandError(409, "Captured acquisition cost requires review");
    const next = BigInt(part.receivedBaseUnits), divisor = gcd(denominator, next);
    numerator = numerator * (next / divisor) + BigInt(part.quantity) * BigInt(part.totalPaise) * (denominator / divisor);
    denominator *= next / divisor;
    const reduce = gcd(numerator, denominator); numerator /= reduce; denominator /= reduce;
  }
  return reportNumber((numerator * 2n + denominator) / (denominator * 2n));
}

export async function profitabilityReport(ctx: ReportContext): Promise<ReportResult> {
  const { input, scope, session, asOf, start, end } = ctx;
  const owner = { organizationId: scope.organizationId, locationId: scope.locationId }, after = input.cursor ? { _id: { $gt: input.cursor } } : {};
  if (input.kind === "expiry_value") {
    const sources = await MedicineBatch.find({ ...owner, quantity: { $gt: 0 }, expiryDate: { $lte: new Date(asOf.getTime() + input.days * 86400000) }, ...after }).sort({ _id: 1 }).limit(input.limit + 1).maxTimeMS(5000).session(session).lean();
    const { page, nextCursor } = sourcePage(sources, input);
    const medicines = await Medicine.find({ _id: { $in: page.map(lot => lot.medicineId) }, locationId: scope.locationId }).select("name").limit(26).maxTimeMS(5000).session(session).lean();
    const rows: ReportRow[] = page.map(lot => {
      let cost: number | null = null;
      try { validateCapturedLot(lot, undefined, scope.organizationId); if (lot.lotVersion !== 1) throw Error(); cost = capturedAcquisitionCost([{ quantity: lot.quantity, ...lot.costBasis! }]); } catch { /* Missing evidence stays unknown. */ }
      const isExpired = lot.expiryDate <= asOf;
      return { id: String(lot._id), product: medicines.find(row => String(row._id) === String(lot.medicineId))?.name || "Unavailable product", batch: lot.batchNumber, units: lot.quantity, unit: lot.unitSnapshot?.baseUnit || "Unknown", expiry: lot.expirySnapshot?.value || "Unknown", status: lot.status,
        expiredCostPaise: isExpired ? cost : 0, approachingCostPaise: isExpired ? 0 : cost, review: cost === null ? "Captured acquisition cost needs review" : "" };
    });
    return { rows, nextCursor, scanned: page.length, columns: reportColumns([["product", "Product"], ["batch", "Batch"], ["units", "Units", "integer"], ["unit", "Base unit"], ["expiry", "Printed expiry"], ["status", "Disposition"], ["expiredCostPaise", "Expired on-hand cost (INR)", "paise"], ["approachingCostPaise", "Approaching-expiry cost (INR)", "paise"], ["review", "Review"]]), basis: `Current on-hand captured acquisition cost, including quarantine, expiring within ${input.days} elapsed days. Half-up rounding once per lot. Exposure is not a recorded write-off, lost revenue or net profit.` };
  }
  if (input.kind === "stock_losses") {
    const sources = await StockMovement.find({ ...owner, disposition: "write_off", reason: { $in: ["damaged", "expired"] }, createdAt: { $gte: start, $lte: end }, ...after }).sort({ _id: 1 }).limit(input.limit + 1).maxTimeMS(5000).session(session).lean();
    const { page, nextCursor } = sourcePage(sources, input);
    requireReportBound(page.flatMap(row => row.allocations));
    const lots = await MedicineBatch.find({ ...owner, _id: { $in: page.flatMap(row => row.allocations.map(lot => lot.batchId)) } }).limit(2001).maxTimeMS(5000).session(session).lean(); requireReportBound(lots);
    const medicines = await Medicine.find({ _id: { $in: page.map(row => row.medicineId) }, locationId: scope.locationId }).select("name").limit(26).maxTimeMS(5000).session(session).lean();
    const rows: ReportRow[] = page.map(movement => {
      let cost: number | null = null;
      try {
        if (!movement.allocations.length || movement.allocations.reduce((sum, row) => sum + row.quantityDelta, 0) !== movement.quantityDelta || movement.quantityDelta >= 0) throw Error();
        cost = capturedAcquisitionCost(movement.allocations.map(allocation => {
          const lot = lots.find(row => String(row._id) === String(allocation.batchId));
          if (!lot || String(lot.medicineId) !== String(movement.medicineId) || allocation.quantityDelta >= 0 || lot.lotVersion !== 1) throw Error();
          validateCapturedLot(lot, undefined, scope.organizationId);
          return { quantity: -allocation.quantityDelta, ...lot.costBasis! };
        }));
      } catch { /* A missing lot never becomes a zero-cost write-off. */ }
      return { id: String(movement._id), product: medicines.find(row => String(row._id) === String(movement.medicineId))?.name || "Unavailable product", reason: movement.reason, units: -movement.quantityDelta, recordedAt: reportDate(movement.createdAt), costPaise: cost, reference: movement.clientRequestId || "", review: cost === null ? "Captured write-off cost needs review" : "" };
    });
    return { rows, nextCursor, scanned: page.length, columns: reportColumns([["product", "Product"], ["reason", "Reason"], ["units", "Disposed units", "integer"], ["recordedAt", "Recorded", "date"], ["costPaise", "Written-off acquisition cost (INR)", "paise"], ["reference", "Source reference"], ["review", "Review"]]), basis: "Recorded damaged/expired physical disposals by recording date. Captured acquisition fractions are combined and rounded half up once per movement. Supplier returns, count corrections and stock merely approaching expiry are excluded. Costs may include tax according to the original receiving policy." };
  }
  const sources = await Invoice.find({ ...owner, kind: "pharmacy", deletedAt: null, documentVersion: { $in: [1, 2] }, issuedAt: { $gte: start, $lte: end }, ...after }).sort({ _id: 1 }).limit(input.limit + 1).maxTimeMS(5000).session(session).lean();
  const { page, nextCursor } = sourcePage(sources, input), invoiceIds = page.map(invoice => invoice._id);
  const supplies = await PharmacyDispense.find({ ...owner, kind: "pharmacy", invoiceId: { $in: invoiceIds } }).limit(26).maxTimeMS(5000).session(session).lean(); requireReportBound(supplies.flatMap(row => row.lines));
  const credits = await InvoiceCreditNote.find({ ...owner, invoiceId: { $in: invoiceIds }, issuedAt: { $lte: asOf } }).select("invoiceId baseAmountPaise payablePaise").limit(2001).maxTimeMS(5000).session(session).lean(); requireReportBound(credits);
  const batches = supplies.flatMap(supply => supply.lines.flatMap(line => line.batches)); requireReportBound(batches);
  const lots = await MedicineBatch.find({ ...owner, _id: { $in: batches.map(lot => lot.batchId) } }).limit(2001).maxTimeMS(5000).session(session).lean(); requireReportBound(lots);
  const rows: ReportRow[] = page.map(invoice => {
    const balance = invoiceBalancePaise(invoice, true), sourceCredits = credits.filter(credit => String(credit.invoiceId) === String(invoice._id));
    if (sourceCredits.reduce((sum, credit) => sum + BigInt(credit.payablePaise), 0n) !== BigInt(balance.creditedPaise)) throw new CommandError(409, "Return credits do not reconcile with the source invoice");
    const revenue = invoice.calculation?.totals.baseAmountPaise ?? null, credit = reportNumber(sourceCredits.reduce((sum, row) => sum + BigInt(row.baseAmountPaise), 0n));
    if (revenue !== null && (!Number.isSafeInteger(revenue) || revenue < credit)) throw new CommandError(409, "Captured revenue requires review");
    let cost: number | null = null;
    try {
      const supply = supplies.filter(row => String(row.invoiceId) === String(invoice._id));
      if (supply.length !== 1 || supply[0].inventoryMode !== "tracked" || !supply[0].lines.length) throw Error();
      cost = capturedAcquisitionCost(supply[0].lines.flatMap(line => {
        if (!line.batches.length || line.batches.reduce((sum, batch) => sum + batch.quantity, 0) !== line.quantity) throw Error();
        return line.batches.map(batch => {
          const lot = lots.find(row => String(row._id) === String(batch.batchId));
          if (!lot || String(lot.medicineId) !== String(line.medicineId) || lot.lotVersion !== 1) throw Error();
          validateCapturedLot(lot, undefined, scope.organizationId);
          return { quantity: batch.quantity, ...lot.costBasis! };
        });
      }));
    } catch { /* Billing-only and incomplete costs are explicitly unknown. */ }
    const net = revenue === null ? null : revenue - credit;
    return { id: String(invoice._id), number: invoice.invoiceNumber, issuedAt: reportDate(invoice.issuedAt), revenuePaise: revenue, returnBasePaise: credit, netRevenuePaise: net, costPaise: cost, marginPaise: net === null || cost === null ? null : reportNumber(BigInt(net) - BigInt(cost)), review: cost === null || net === null ? "Captured supply/cost evidence needs review" : "" };
  });
  return { rows, nextCursor, scanned: page.length, columns: reportColumns([["number", "Invoice"], ["issuedAt", "Issued", "date"], ["revenuePaise", "Original sales excluding GST (INR)", "paise"], ["returnBasePaise", "Return credits excluding GST (INR)", "paise"], ["netRevenuePaise", "Sales after credits (INR)", "paise"], ["costPaise", "Original acquisition cost (INR)", "paise"], ["marginPaise", "Contribution after credits (INR)", "paise"], ["review", "Review"]]), basis: "Invoices issued in the selected period with all their return credits through this read. Original acquisition cost is retained while returned goods remain quarantined; it is not reversed as saleable inventory. Costs use the original receiving tax policy and are rounded half up once per invoice. Excludes expenses and separate stock write-offs; this is not net profit or a period accounting P&L. Unknown costs remain unknown." };
}
