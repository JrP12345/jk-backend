import type { FastifyRequest } from "fastify";
import { Organization } from "../models/Organization.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { pharmacyReportInput, pharmacyReportKinds, summaryReportKinds, type PharmacyReportKind } from "../schemas/pharmacyReports.ts";
import { getEffectivePermissions } from "../utilities/permissions.ts";
import { pharmacyAllows, type PharmacyAction } from "../utilities/pharmacyPermissions.ts";
import { withTransaction, createWithSession } from "../utilities/transaction.ts";
import { getLocationTimezone, locationDateKey, locationDayRange } from "../utilities/locationTime.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { CommandError, commandHash } from "./CommandReceiptService.ts";
import { stockReport } from "./PharmacyStockReportService.ts";
import { financeReport } from "./PharmacyFinanceReportService.ts";
import { profitabilityReport } from "./PharmacyProfitabilityReportService.ts";
import { exportPeriodGstr1Json, wholesaleOrGstReport } from "./PharmacyWholesaleReportService.ts";
import { reportNumber, type ReportRow, type ReportColumn, type ReportResult } from "./PharmacyReportTypes.ts";
import { Invoice } from "../models/Invoice.ts";
import { PharmacyDeliveryChallan } from "../models/PharmacyDeliveryChallan.ts";
import { InvoiceCreditNote } from "../models/InvoiceCreditNote.ts";
import type { ReportContext } from "./PharmacyReportTypes.ts";
import { escapeCsv } from "./ReportExportService.ts";
import { pharmacyInventoryMode, requireTrackedInventory } from "../utilities/pharmacyInventoryMode.ts";

const currentStockKinds = new Set<string>(["stock", "low_stock", "expiry", "valuation", "dead_stock", "stock_velocity", "expiry_value"]);
const wholesaleGstKinds = new Set<string>(["gstr1_b2b", "gstr1_cdn", "gstr1_hsn", "tax_rate_summary", "wholesale_customers", "wholesale_products", "wholesale_batches"]);

const grants: Record<PharmacyReportKind, PharmacyAction[]> = {
  gross_margin: ["viewSales", "viewReturns", "viewCost"],
  stock_losses: ["readMovements", "viewCost"],
  expiry_value: ["viewStock", "viewCost"],
  stock: ["viewStock"],
  low_stock: ["viewStock"],
  expiry: ["viewStock"],
  dead_stock: ["viewStock"],
  stock_velocity: ["viewStock", "readMovements"],
  valuation: ["viewStock", "viewCost"],
  movements: ["readMovements"],
  purchases: ["viewPurchases"],
  purchase_returns: ["viewPurchases"],
  supplier_dues: ["viewPurchases"],
  sales: ["viewSales"],
  collections: ["viewSales"],
  tax: ["viewSales"],
  sales_returns: ["viewReturns"],
  customer_dues: ["viewReturns"],
  receivables_ageing: ["viewReturns"],
  cash_events: ["viewSettlements"],
  gstr1_b2b: ["viewSales"],
  gstr1_cdn: ["viewReturns"],
  gstr1_hsn: ["viewSales", "viewReturns"],
  tax_rate_summary: ["viewSales", "viewReturns"],
  cmp08_summary: ["viewSales"],
  delivery_challans: ["viewSales"],
  wholesale_customers: ["viewSales"],
  wholesale_products: ["viewSales"],
  wholesale_batches: ["viewSales"],
};

export const pharmacyReportLabels: Record<PharmacyReportKind, string> = {
  stock: "Stock and eligible units",
  low_stock: "Low saleable stock",
  expiry: "Expiry and expired stock",
  valuation: "Captured stock cost",
  dead_stock: "Stock without recent supply",
  stock_velocity: "Stock movement and slow-moving analysis",
  movements: "Stock movements",
  purchases: "Posted supplier bills",
  sales: "Original pharmacy supplies",
  collections: "Actual pharmacy collections",
  sales_returns: "Customer return credits",
  purchase_returns: "Supplier goods returns",
  supplier_dues: "Supplier dues and credits pending",
  customer_dues: "Customer dues and refunds payable",
  receivables_ageing: "Customer receivables ageing and advances",
  tax: "Captured supply tax",
  cash_events: "Cash movements and supplier documents",
  gross_margin: "Sales margin after return credits",
  stock_losses: "Damaged and expired stock write-offs",
  expiry_value: "Acquisition cost at risk of expiry",
  gstr1_b2b: "GSTR-1 B2B supplies (Table 4)",
  gstr1_cdn: "GSTR-1 Credit notes & commercial CN (Table 9B)",
  gstr1_hsn: "GSTR-1 HSN summary B2B / B2C (Table 12)",
  tax_rate_summary: "GST tax-rate-wise summary",
  cmp08_summary: "Composition CMP-08 turnover & 1% tax summary",
  delivery_challans: "Rule 55 delivery challans",
  wholesale_customers: "Wholesale customer-wise sales",
  wholesale_products: "Wholesale product-wise sales",
  wholesale_batches: "Wholesale batch-wise sales",
};

async function reportAuthority(req: FastifyRequest) {
  if (!req.user || ["patient", "family_member", "guest"].includes(req.user.role)) throw new CommandError(403, "Pharmacy reports require authorized staff");
  const permissions = await getEffectivePermissions(req.user.role, req.user.organization_id, req.user.authVersion, true);
  return (action: PharmacyAction) => pharmacyAllows(permissions, action, req.user!.role === "root");
}

export async function reportCatalogue(req: FastifyRequest, locationId: unknown) {
  const scope = await purchaseScope(req, locationId), allows = await reportAuthority(req);
  if (!allows("viewReports")) throw new CommandError(403, "Pharmacy report permission is required");
  const { mode } = await pharmacyInventoryMode(scope.locationId);
  const taxProfile = await PharmacyTaxProfile.findOne({ organizationId: scope.organizationId, locationId: scope.locationId })
    .select("registration")
    .lean();
  const nonGstr1Seller = Boolean(taxProfile && taxProfile.registration !== "regular");
  const isCompositionSeller = taxProfile?.registration === "composition";
  const gstr1Kinds = new Set<string>(["gstr1_b2b", "gstr1_cdn", "gstr1_hsn"]);
  return {
    locationId: scope.locationId,
    items: pharmacyReportKinds
      .filter(
        kind =>
          grants[kind].every(allows) &&
          (mode === "tracked" || !currentStockKinds.has(kind)) &&
          (!nonGstr1Seller || !gstr1Kinds.has(kind)) &&
          (kind !== "cmp08_summary" || isCompositionSeller),
      )
      .map(kind => ({ kind, label: pharmacyReportLabels[kind] })),
  };
}

async function cmp08Report(context: { scope: { organizationId: string; locationId: string }; session: any; start: Date; end: Date }): Promise<ReportResult> {
  const rows = await Invoice.find({
    organizationId: context.scope.organizationId,
    locationId: context.scope.locationId,
    kind: "pharmacy",
    deletedAt: null,
    status: { $ne: "cancelled" },
    "taxDocument.issuer.registration": "composition",
    issuedAt: { $gte: context.start, $lte: context.end },
  })
    .select("calculation.totals.payablePaise totalAmount")
    .limit(25001)
    .session(context.session)
    .lean();

  if (rows.length > 25000) throw new CommandError(409, "Composition turnover exceeds its read budget; narrow the period");
  const credits = await InvoiceCreditNote.find({ organizationId: context.scope.organizationId, locationId: context.scope.locationId, invoiceId: { $in: rows.map(row => row._id) }, issuedAt: { $lte: context.end } }).select("payablePaise").limit(25001).session(context.session).lean();
  if (credits.length > 25000) throw new CommandError(409, "Composition credit history exceeds its read budget");
  let turnover = 0n;
  for (const inv of rows as any[]) {
    const p = Number.isSafeInteger(inv.calculation?.totals?.payablePaise)
      ? inv.calculation.totals.payablePaise
      : Math.round(Number(inv.totalAmount || 0) * 100);
    if (!Number.isSafeInteger(p) || p < 0) throw new CommandError(409, "Composition turnover needs financial review");
    turnover += BigInt(p);
  }
  turnover -= credits.reduce((sum, row) => sum + BigInt(row.payablePaise), 0n);
  if (turnover < 0n) throw new CommandError(409, "Composition turnover credits exceed supplies; review the period");
  const turnoverPaise = reportNumber(turnover);
  const cgstHalfPctPaise = reportNumber((turnover * 50n + 5000n) / 10000n);
  const sgstHalfPctPaise = cgstHalfPctPaise;
  const totalLiabilityPaise = cgstHalfPctPaise + sgstHalfPctPaise;
  return {
    basis: "issued_invoice_total",
    columns: [
      { key: "label", label: "CMP-08 Section", format: "text" },
      { key: "invoiceCount", label: "Bills", format: "integer" },
      { key: "turnoverPaise", label: "Outward Turnover", format: "paise" },
      { key: "cgstPaise", label: "CGST (0.5%)", format: "paise" },
      { key: "sgstPaise", label: "SGST (0.5%)", format: "paise" },
      { key: "totalTaxPaise", label: "Total 1% Tax", format: "paise" },
    ],
    rows: [
      {
        id: "cmp08-outward",
        label: "Table 3(1) Outward Supplies (Composition Trader 1%)",
        invoiceCount: rows.length,
        turnoverPaise,
        cgstPaise: cgstHalfPctPaise,
        sgstPaise: sgstHalfPctPaise,
        totalTaxPaise: totalLiabilityPaise,
      },
    ],
    scanned: rows.length,
    nextCursor: null,
  };
}

async function deliveryChallanReport({ scope, input, session, start, end }: ReportContext): Promise<ReportResult> {
  const sources = await PharmacyDeliveryChallan.find({ organizationId: scope.organizationId, locationId: scope.locationId, issuedAt: { $gte: start, $lte: end }, ...(input.cursor ? { _id: { $gt: input.cursor } } : {}) }).sort({ _id: 1 }).limit(input.limit + 1).session(session).lean();
  const page = sources.slice(0, input.limit);
  return { rows: page.map(row => ({ id: String(row._id), number: row.challanNumber, issuedAt: row.issuedAt.toISOString(), customer: row.buyerSnapshot?.name || "Internal branch", gstin: row.buyerSnapshot?.gstin || "", placeOfSupply: row.placeOfSupply, reason: row.movementReason, status: row.status, payablePaise: row.totals?.payablePaise ?? null })), columns: [
    { key: "number", label: "Challan", format: "text" }, { key: "issuedAt", label: "Issued", format: "date" }, { key: "customer", label: "Recipient", format: "text" }, { key: "gstin", label: "GSTIN", format: "text" }, { key: "placeOfSupply", label: "Place of supply", format: "text" }, { key: "reason", label: "Movement", format: "text" }, { key: "status", label: "Status", format: "text" }, { key: "payablePaise", label: "Provisional value (INR)", format: "paise" },
  ], nextCursor: sources.length > input.limit ? String(page.at(-1)!._id) : null, scanned: page.length, basis: "Rule 55 movement documents; provisional values do not establish sales or tax liability." };
}
function buildReportRunner(kind: PharmacyReportKind, summaryBudget: number) {
  if (kind === "delivery_challans") return deliveryChallanReport;
  if (kind === "cmp08_summary") return cmp08Report;
  if (["gross_margin", "stock_losses", "expiry_value"].includes(kind)) return profitabilityReport;
  if (currentStockKinds.has(kind)) return stockReport;
  if (wholesaleGstKinds.has(kind)) return (context: Parameters<typeof wholesaleOrGstReport>[0]) => wholesaleOrGstReport(context, summaryBudget);
  return financeReport;
}

function computeReportProjection(params: {
  input: ReturnType<typeof pharmacyReportInput>;
  scope: { organizationId: string; locationId: string };
  startDate: string;
  endDate: string;
  complete: boolean;
  result: ReportResult;
}) {
  const { input, scope, startDate, endDate, complete, result } = params;
  const totals: Record<string, number | null> = {};
  for (const column of result.columns.filter(column => column.format === "paise" && !(input.kind === "cash_events" && column.key === "amountPaise"))) {
    const values = result.rows.map(row => row[column.key]);
    if (values.some(value => value === null)) totals[column.key] = null;
    else if (values.some(value => typeof value !== "number" || !Number.isSafeInteger(value))) throw new CommandError(409, "Report financial source requires review");
    else totals[column.key] = reportNumber(values.reduce<bigint>((sum, value) => sum + BigInt(value as number), 0n));
  }
  const digest = commandHash({
    kind: input.kind,
    locationId: scope.locationId,
    startDate,
    endDate,
    days: input.days,
    limit: input.limit,
    cursor: input.cursor || null,
    ...(input.channel ? { channel: input.channel } : {}),
    ...(input.customerId ? { customerId: input.customerId } : {}),
    ...(input.gstRateBps !== undefined ? { gstRateBps: input.gstRateBps } : {}),
    totalScope: complete ? "complete" : "page",
    ...result,
    totals,
  });
  return { totals, digest };
}

export async function readPharmacyReport(req: FastifyRequest, rawKind: unknown, exporting = false, basicAlert = false, complete = false, background = false, snapshotAt?: Date) {
  const input = pharmacyReportInput(req.query, rawKind), scope = await purchaseScope(req, input.locationId), allows = await reportAuthority(req);
  if (basicAlert && !["low_stock", "expiry"].includes(input.kind) || !basicAlert && !allows("viewReports") || !grants[input.kind].every(allows)) throw new CommandError(403, "The report requires current stock, cost or financial-source permission");
  if (exporting && (basicAlert || !input.expectedDigest)) throw new CommandError(428, "Review the report page before requesting its export");
  if (!exporting && input.expectedDigest) throw new CommandError(400, "Review digests apply only to exports");
  if (complete && (basicAlert || input.cursor)) throw new CommandError(400, "Complete reports start at the first source row");
  const current = ["stock", "low_stock", "expiry", "valuation", "dead_stock", "stock_velocity", "expiry_value", "supplier_dues", "customer_dues", "receivables_ageing"].includes(input.kind);
  if (current && input.startDate) throw new CommandError(400, "Current stock and dues do not reconstruct historical balances; use the explicit expiry or inactivity window");

  const timezone = await getLocationTimezone(scope.locationId), asOf = snapshotAt ? new Date(snapshotAt) : new Date(), today = locationDateKey(asOf, timezone), defaultStart = new Date(`${today}T12:00:00Z`); defaultStart.setUTCDate(defaultStart.getUTCDate() - 29);
  const startDate = input.startDate || (current ? today : defaultStart.toISOString().slice(0, 10)), endDate = input.endDate || today;
  if (endDate > today) throw new CommandError(400, "Report period cannot end in the future");
  const start = locationDayRange(startDate, timezone).start, end = new Date(Math.min(locationDayRange(endDate, timezone).end.getTime(), asOf.getTime()));

  return withTransaction(async session => {
    if (!session) throw new CommandError(503, "Consistent pharmacy reports require a transaction-capable database");
    if (currentStockKinds.has(input.kind)) await requireTrackedInventory(scope.locationId, session);
    const org = await Organization.findById(scope.organizationId).select("currency countryCode").session(session).lean();
    if (org?.currency !== "INR" || org.countryCode !== "IN") throw new CommandError(409, "Pharmacy reports require the configured India/INR source currency");
    const cashKinds = ["cash_in", "cash_out", ...(allows("viewPurchases") ? ["supplier_credit", "supplier_payment", "supplier_refund"] : []), ...(allows("viewReturns") ? ["customer_refund", "customer_receipt", "customer_advance", "customer_advance_adjustment", "customer_credit_allocation", "customer_pdc", "customer_cheque_bounce"] : [])];
    const canViewCost = allows("viewCost");
    const context = { input: complete ? { ...input, limit: 25 } : input, scope, session, asOf, start, end, cashKinds, canViewCost };
    const budget = background && complete ? { sources: 25000, rows: 50000, pages: 1000, milliseconds: 40000 } : { sources: 2000, rows: 2000, pages: 80, milliseconds: 8000 };
    const build = buildReportRunner(input.kind, budget.sources);
    const deadline = Date.now() + budget.milliseconds;
    let result: ReportResult = await build(context);
    if (complete && !summaryReportKinds.has(input.kind)) {
      const seen = new Set<string>();
      let pages = 1;
      while (result.nextCursor) {
        if (pages >= budget.pages || result.scanned >= budget.sources || result.rows.length >= budget.rows || Date.now() > deadline || seen.has(result.nextCursor)) throw new CommandError(409, "Complete report exceeds its safe read budget; narrow the period or use reviewed page exports");
        seen.add(result.nextCursor);
        const next = await build({ ...context, input: { ...context.input, cursor: result.nextCursor } });
        if (commandHash(next.columns) !== commandHash(result.columns) || next.basis !== result.basis) throw new CommandError(409, "Report source projection changed; review the report again");
        result = { ...result, rows: [...result.rows, ...next.rows], scanned: result.scanned + next.scanned, nextCursor: next.nextCursor };
        pages++;
      }
      if (Date.now() > deadline || result.rows.length > budget.rows || result.scanned > budget.sources || new Set(result.rows.map(row => row.id)).size !== result.rows.length) throw new CommandError(409, "Complete report exceeds its safe source budget or repeats source rows");
    }
    const { totals, digest } = computeReportProjection({ input, scope, startDate, endDate, complete, result });
    if (result.rows.length > (complete ? budget.rows : 500) || result.rows.some(row => Object.values(row).some(value => value !== null && (typeof value !== "string" && typeof value !== "number" || typeof value === "number" && !Number.isSafeInteger(value))))) throw new CommandError(409, "Report source is incomplete or exceeds its row budget");
    if (exporting && input.expectedDigest !== digest) throw new CommandError(409, "Report changed; reload and review this page before exporting");
    if (exporting) await createWithSession(AuditLog, { organizationId: scope.organizationId, userId: scope.actorId, action: "PHARMACY_REPORT_EXPORTED", category: "ADMIN", targetModel: "Location", targetId: scope.locationId, details: { kind: input.kind, digest, startDate, endDate, timezone, totalScope: complete ? "complete" : "page", rowCount: result.rows.length, scanned: result.scanned, cursor: input.cursor || null } }, session);
    return { kind: input.kind, label: pharmacyReportLabels[input.kind], locationId: scope.locationId, currency: "INR", timezone, asOf: asOf.toISOString(), startDate, endDate, days: input.days, limit: input.limit, cursor: input.cursor || null, digest, totalScope: complete ? "complete" as const : "page" as const, totals, ...result };
  }, exporting ? { writeConcern: { w: "majority" } } : { readConcern: { level: "snapshot" } });
}

export async function exportPharmacyGstr1JsonReport(req: FastifyRequest, rawKind: unknown) {
  const input = pharmacyReportInput(req.query, rawKind);
  if (!["gstr1_b2b", "gstr1_cdn", "gstr1_hsn", "tax_rate_summary", "tax"].includes(input.kind)) {
    throw new CommandError(400, "GSTR-1 JSON export must reference a complete tax or GSTR-1 reviewed report");
  }
  if (!input.expectedDigest) throw new CommandError(428, "Review the complete report before requesting GSTR-1 JSON export");
  if (input.cursor) throw new CommandError(400, "Complete GSTR-1 exports start at the first source row");
  if (input.customerId) {
    throw new CommandError(400, "Clear customer filters and review the complete branch period before exporting GSTR-1 JSON");
  }

  const scope = await purchaseScope(req, input.locationId), allows = await reportAuthority(req);
  if (!allows("viewReports") || !allows("viewSales") || !allows("viewReturns")) {
    throw new CommandError(403, "Report, sales and return permissions are required for GSTR-1 statutory JSON export");
  }

  const timezone = await getLocationTimezone(scope.locationId), asOf = new Date(), today = locationDateKey(asOf, timezone), defaultStart = new Date(`${today}T12:00:00Z`); defaultStart.setUTCDate(defaultStart.getUTCDate() - 29);
  const startDate = input.startDate || defaultStart.toISOString().slice(0, 10), endDate = input.endDate || today;
  if (endDate > today) throw new CommandError(400, "Report period cannot end in the future");
  const start = locationDayRange(startDate, timezone).start, end = new Date(Math.min(locationDayRange(endDate, timezone).end.getTime(), asOf.getTime()));

  return withTransaction(async session => {
    if (!session) throw new CommandError(503, "GSTR-1 export requires a transaction-capable database");
    const org = await Organization.findById(scope.organizationId).select("currency countryCode").session(session).lean();
    if (org?.currency !== "INR" || org.countryCode !== "IN") throw new CommandError(409, "GSTR-1 export requires the configured India/INR source currency");

    const cashKinds: string[] = [];
    const context = { input: { ...input, limit: 25 }, scope, session, asOf, start, end, cashKinds, canViewCost: false };
    const build = buildReportRunner(input.kind, 2000);
    let result: ReportResult = await build(context);
    if (!summaryReportKinds.has(input.kind)) {
      const seen = new Set<string>();
      let pages = 1;
      while (result.nextCursor) {
        if (pages >= 80 || result.scanned >= 2000 || result.rows.length >= 2000 || seen.has(result.nextCursor)) throw new CommandError(409, "Complete GSTR-1 review exceeds its safe read budget");
        seen.add(result.nextCursor);
        const next = await build({ ...context, input: { ...context.input, cursor: result.nextCursor } });
        result = { ...result, rows: [...result.rows, ...next.rows], scanned: result.scanned + next.scanned, nextCursor: next.nextCursor };
        pages++;
      }
    }
    const { digest } = computeReportProjection({ input, scope, startDate, endDate, complete: true, result });
    if (input.expectedDigest !== digest) {
      throw new CommandError(409, "Report changed; reload and review the complete report before exporting GSTR-1 JSON");
    }

    const { payload, reconciliation } = await exportPeriodGstr1Json({
      organizationId: scope.organizationId,
      locationId: scope.locationId,
      startDate,
      endDate,
      start,
      end,
      session,
      customerId: input.customerId,
    });

    await createWithSession(AuditLog, {
      organizationId: scope.organizationId,
      userId: scope.actorId,
      action: "PHARMACY_GSTR1_EXPORTED",
      category: "ADMIN",
      targetModel: "Location",
      targetId: scope.locationId,
      details: {
        kind: input.kind,
        digest,
        gstin: payload.gstin,
        fp: payload.fp,
        startDate,
        endDate,
        reconciliation,
      },
    }, session);

    return { payload, reconciliation, digest, locationId: scope.locationId, endDate };
  }, { writeConcern: { w: "majority" } });
}

export type PharmacyReportPage = Awaited<ReturnType<typeof readPharmacyReport>>;
function csvValue(value: ReportRow[string], format: ReportColumn["format"]) {
  if (typeof value !== "number") return escapeCsv(value);
  if (format !== "paise") return String(value);
  const amount = BigInt(value), abs = amount < 0n ? -amount : amount;
  return `${amount < 0n ? "-" : ""}${abs / 100n}.${String(abs % 100n).padStart(2, "0")}`;
}
export function pharmacyReportCsv(page: PharmacyReportPage) {
  const metadata = [page.kind, page.locationId, page.currency, page.timezone, page.asOf, page.startDate, page.endDate, page.basis, page.totalScope, page.digest];
  const header = ["report_kind", "location_id", "currency", "timezone", "read_at", "start_date", "end_date", "basis", "result_scope", "review_digest", "source_id", ...page.columns.map(column => column.label)];
  const lines = page.rows.map(row => [...metadata.map(escapeCsv), escapeCsv(row.id), ...page.columns.map(column => csvValue(row[column.key] ?? null, column.format))].join(","));
  return "\uFEFF" + [header.map(escapeCsv).join(","), ...lines].join("\r\n") + "\r\n";
}
