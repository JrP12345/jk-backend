import type { FastifyRequest } from "fastify";
import { Invoice } from "../models/Invoice.ts";
import { Organization } from "../models/Organization.ts";
import { PharmacyOfflineAuthority } from "../models/PharmacyOfflineAuthority.ts";
import { PharmacyPaymentIntent } from "../models/PharmacyPaymentIntent.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { calendarDate, object } from "../schemas/pharmacyPurchases.ts";
import type { PharmacyReportKind } from "../schemas/pharmacyReports.ts";
import { withTransaction } from "../utilities/transaction.ts";
import { getLocationTimezone, locationDateKey, locationDayRange } from "../utilities/locationTime.ts";
import { pharmacyInventoryMode } from "../utilities/pharmacyInventoryMode.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { readPharmacyReport, reportCatalogue, type PharmacyReportPage } from "./PharmacyReportService.ts";
import { reportNumber, requireReportBound } from "./PharmacyReportTypes.ts";
import { invoiceBalancePaise } from "./InvoicePaymentService.ts";

export type DailySectionState = "ready" | "restricted" | "unavailable" | "not_tracked";
export interface DailySection {
  state: DailySectionState; values: Record<string, number | null> | null; note: string;
  items: Array<{ id: string; label: string; units: number; unit: string }>;
}
const empty = (state: Exclude<DailySectionState, "ready">, note: string): DailySection => ({ state, values: null, note, items: [] });
const ready = (values: Record<string, number | null>, note: string, items: DailySection["items"] = []): DailySection => ({ state: "ready", values, note, items });
const whole = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
function sum(values: unknown[]): number {
  if (values.some(value => !whole(value))) throw new CommandError(409, "Daily financial source needs review");
  return reportNumber(values.reduce<bigint>((total, value) => total + BigInt(value as number), 0n));
}
function withQuery(req: FastifyRequest, query: object): FastifyRequest {
  return Object.create(req, { query: { value: query, enumerable: true } }) as FastifyRequest;
}

/** Read-only composition over existing source reports in ONE inherited snapshot.
 * Unknown, denied and oversized sections have no numeric zero substitute.
 */
export async function pharmacyDailyOverview(req: FastifyRequest) {
  const query = object(req.query, ["locationId", "date", "organizationId", "organization_id"]), scope = await purchaseScope(req, query.locationId);
  return withTransaction(async session => {
    if (!session?.inTransaction()) throw new CommandError(503, "Daily overview requires a transaction-capable database");
    const organization = await Organization.findById(scope.organizationId).select("countryCode currency").session(session).lean();
    if (organization?.countryCode !== "IN" || organization.currency !== "INR") throw new CommandError(409, "Daily overview requires the configured India/INR source currency");
    const catalogue = await reportCatalogue(req, scope.locationId), allowed = new Set(catalogue.items.map(item => item.kind));
    const timezone = await getLocationTimezone(scope.locationId), asOf = new Date(), today = locationDateKey(asOf, timezone), date = query.date === undefined ? today : calendarDate(query.date);
    if (date > today) throw new CommandError(400, "Choose today or an earlier business day");
    const range = locationDayRange(date, timezone), start = range.start, end = new Date(Math.min(range.end.getTime(), asOf.getTime()));
    const owner = { organizationId: scope.organizationId, locationId: scope.locationId }, deadline = Date.now() + 15_000;
    let scanned = 0;
    const available = () => Date.now() <= deadline && scanned < 8000;
    const sections: Record<string, DailySection> = {};
    const reports = new Map<PharmacyReportKind, PharmacyReportPage>();
    const load = async (key: string, kind: PharmacyReportKind, current: boolean, derive: (page: PharmacyReportPage) => DailySection, required: PharmacyReportKind[] = []) => {
      if (![kind, ...required].every(kind => allowed.has(kind))) { sections[key] = empty("restricted", "Source permission required"); return; }
      if (!available()) { sections[key] = empty("unavailable", "Overview read limit reached. Use Reports & exports to review the source."); return; }
      try {
        const page = await readPharmacyReport(withQuery(req, { locationId: scope.locationId, ...(current ? {} : { startDate: date, endDate: date }) }), kind, false, false, true, false, asOf);
        scanned += page.scanned;
        if (!available()) throw new CommandError(409, "Overview read limit reached. Use Reports & exports to review the source.");
        reports.set(kind, page); sections[key] = derive(page);
      } catch (error) {
        if (!(error instanceof CommandError) || error.statusCode !== 409) throw error;
        sections[key] = empty("unavailable", error.message);
      }
    };
    await load("sales", "sales", false, page => ready({ bills: page.rows.length, grossSalesPaise: page.totals.totalPaise, currentDuePaise: page.totals.duePaise }, "Original bills issued on this business day. Collections and return credits are separate; due is the current balance of these bills."));
    await load("collections", "collections", false, page => ready({ totalPaise: sum(page.rows.map(row => row.receivedPaise)), cashPaise: sum(page.rows.filter(row => row.method === "cash").map(row => row.receivedPaise)), upiPaise: sum(page.rows.filter(row => row.method === "upi").map(row => row.receivedPaise)), cardPaise: sum(page.rows.filter(row => row.method === "card").map(row => row.receivedPaise)), receipts: new Set(page.rows.map(row => row.receiptId)).size }, "Confirmed receipts collected on this day, including older dues. Cash is net of change. Manual digital confirmations and verified gateway captures are not bank-deposit evidence."));
    await load("returns", "sales_returns", false, page => ready({ creditsPaise: sum(page.rows.map(row => row.creditPaise)), credits: page.rows.length }, "Commercial return credits issued on this day, including returns of older bills. Credits are not cash refunds."));
    await load("margin", "gross_margin", false, page => ready({ contributionPaise: page.totals.marginPaise, costPaise: page.totals.costPaise, netRevenuePaise: page.totals.netRevenuePaise, unknownBills: page.rows.filter(row => row.marginPaise === null).length }, page.basis));
    await load("customerDues", "customer_dues", true, page => ready({ duePaise: page.totals.duePaise, refundPayablePaise: page.totals.refundPayablePaise, documents: page.rows.length }, "Current customer dues and refunds payable across all issue dates, including opening debt. This does not reconstruct a past closing balance."));
    await load("supplierDues", "supplier_dues", true, page => ready({ duePaise: page.totals.duePaise, pendingCreditPaise: page.totals.pendingCreditPaise, refundReceivablePaise: page.totals.receivablePaise }, "Current supplier obligations, including opening dues. Expected return claims do not reduce dues until supplier credit is confirmed."));
    await load("cashMovements", "cash_events", false, page => ready({ cashInPaise: sum(page.rows.filter(row => row.method === "cash").map(row => row.inPaise)), cashOutPaise: sum(page.rows.filter(row => row.method === "cash").map(row => row.outPaise)), refundsPaise: sum(page.rows.filter(row => row.kind === "customer_refund").map(row => row.outPaise)), supplierPaymentsPaise: sum(page.rows.filter(row => row.kind === "supplier_payment").map(row => row.outPaise)) }, "Recorded pharmacy money movements on this day. Incoming customer collections are separate. Cash out includes cash refunds and supplier payments; opening floats and counted drawer cash are separate."), ["supplier_dues", "customer_dues"]);

    sections.newCredit = empty("restricted", "Sales and customer finance permissions required");
    if (allowed.has("sales") && allowed.has("customer_dues")) {
      sections.newCredit = empty("unavailable", "Review complete sales sources before calculating credit created at issue.");
      if (reports.has("sales") && available()) {
        try {
          const invoices = await Invoice.find({ ...owner, _id: { $in: reports.get("sales")!.rows.map(row => row.id) }, "customerSnapshot.anonymous": false }).limit(2001).maxTimeMS(5000).session(session).lean(); requireReportBound(invoices); scanned += invoices.length;
          const credits = invoices.map(invoice => {
            const balance = invoiceBalancePaise(invoice, true);
            if (!invoice.customerSnapshot?.partyId || invoice.currency !== "INR") throw new CommandError(409, "Original named-customer issue evidence needs review");
            if (invoice.creditAtIssuePaise == null) return null;
            if (!whole(invoice.creditAtIssuePaise) || invoice.creditAtIssuePaise > balance.totalPaise) throw new CommandError(409, "Original issue credit needs review");
            return invoice.creditAtIssuePaise;
          });
          if (!available()) throw new CommandError(409, "Overview read limit reached. Review credit in Reports & exports.");
          const unknownBills = credits.filter(value => value === null).length;
          sections.newCredit = ready({ amountPaise: unknownBills ? null : sum(credits), bills: unknownBills ? null : credits.filter(value => value !== null && value > 0).length, unknownBills }, "Uncollected amount captured on named-customer bills when issued, after payment in the issue transaction. Later collections/credits do not rewrite it. Missing original capture stays unknown.");
        } catch (error) {
          if (!(error instanceof CommandError) || error.statusCode !== 409) throw error;
          sections.newCredit = empty("unavailable", error.message);
        }
      }
    }

    sections.stock = empty("restricted", "Stock permission required");
    if (allowed.has("stock")) {
      if (!available()) sections.stock = empty("unavailable", "Overview read limit reached. Review stock alerts separately.");
      else {
        const lowQuery = { locationId: scope.locationId, deletedAt: null, $expr: { $lte: ["$stockQuantity", { $ifNull: ["$reorderLevel", 20] }] } };
        const low = await Medicine.countDocuments(lowQuery).session(session).maxTimeMS(5000);
        const products = await Medicine.find(lowQuery).select("name stockQuantity unitDefinition").sort({ name: 1, _id: 1 }).limit(5).session(session).maxTimeMS(5000).lean();
        const expired = await MedicineBatch.countDocuments({ ...owner, quantity: { $gt: 0 }, expiryDate: { $lte: asOf } }).session(session).maxTimeMS(5000);
        const expiring = await MedicineBatch.countDocuments({ ...owner, quantity: { $gt: 0 }, expiryDate: { $gt: asOf, $lte: new Date(asOf.getTime() + 60 * 86400000) } }).session(session).maxTimeMS(5000);
        if (products.some(row => !whole(row.stockQuantity))) sections.stock = empty("unavailable", "Stock quantity needs review");
        else sections.stock = ready({ lowPhysicalProducts: low, expiredLots: expired, expiringLots: expiring, days: 60 }, "Current physical stock at/below reorder, not guaranteed saleable stock. Expired, quarantined or held stock can reduce availability further; review Stock & expiry alerts. The shortlist is the first five matching products.", products.map(row => ({ id: String(row._id), label: row.name, units: row.stockQuantity, unit: row.unitDefinition?.baseUnit || "unconfigured units" })));
      }
    } else if ((await pharmacyInventoryMode(scope.locationId, session)).mode === "billing_only") sections.stock = empty("not_tracked", "This branch uses billing-only mode; inventory is not tracked.");
    const offline = await PharmacyOfflineAuthority.findOne({ ...owner, state: "held" }).select("checkoutActivatedAt validUntil").session(session).maxTimeMS(5000).lean();
    const paymentReview = allowed.has("sales") ? await PharmacyPaymentIntent.countDocuments({ ...owner, state: { $in: ["unknown", "captured", "review"] } }).session(session).maxTimeMS(5000) : null;
    return { locationId: scope.locationId, currency: "INR" as const, timezone, date, asOf: asOf.toISOString(), period: { start: start.toISOString(), end: end.toISOString() }, coverage: { source: "cloud" as const, offlineSession: !offline ? "none" as const : !offline.checkoutActivatedAt ? "preparing" as const : offline.validUntil <= asOf ? "expired" as const : "active" as const }, paymentReview, sections };
  }, { readConcern: { level: "snapshot" } });
}
