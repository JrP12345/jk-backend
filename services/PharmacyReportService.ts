import type { FastifyRequest } from "fastify";
import { Organization } from "../models/Organization.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { pharmacyReportInput, pharmacyReportKinds, type PharmacyReportKind } from "../schemas/pharmacyReports.ts";
import { getEffectivePermissions } from "../utilities/permissions.ts";
import { pharmacyAllows, type PharmacyAction } from "../utilities/pharmacyPermissions.ts";
import { withTransaction, createWithSession } from "../utilities/transaction.ts";
import { getLocationTimezone, locationDateKey, locationDayRange } from "../utilities/locationTime.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { CommandError, commandHash } from "./CommandReceiptService.ts";
import { stockReport } from "./PharmacyStockReportService.ts";
import { financeReport } from "./PharmacyFinanceReportService.ts";
import { profitabilityReport } from "./PharmacyProfitabilityReportService.ts";
import { reportNumber, type ReportRow, type ReportColumn, type ReportResult } from "./PharmacyReportTypes.ts";
import { escapeCsv } from "./ReportExportService.ts";
import { pharmacyInventoryMode, requireTrackedInventory } from "../utilities/pharmacyInventoryMode.ts";
const currentStockKinds = new Set<string>(["stock", "low_stock", "expiry", "valuation", "dead_stock", "stock_velocity", "expiry_value"]);
const grants: Record<PharmacyReportKind, PharmacyAction[]> = {
  gross_margin: ["viewSales", "viewReturns", "viewCost"], stock_losses: ["readMovements", "viewCost"], expiry_value: ["viewStock", "viewCost"],
  stock: ["viewStock"], low_stock: ["viewStock"], expiry: ["viewStock"], dead_stock: ["viewStock"], stock_velocity: ["viewStock", "readMovements"], valuation: ["viewStock", "viewCost"], movements: ["readMovements"],
  purchases: ["viewPurchases"], purchase_returns: ["viewPurchases"], supplier_dues: ["viewPurchases"], sales: ["viewSales"], collections: ["viewSales"], tax: ["viewSales"], sales_returns: ["viewReturns"], customer_dues: ["viewReturns"], cash_events: ["viewSettlements"],
};
export const pharmacyReportLabels: Record<PharmacyReportKind, string> = { stock: "Stock and eligible units", low_stock: "Low saleable stock", expiry: "Expiry and expired stock", valuation: "Captured stock cost", dead_stock: "Stock without recent supply", stock_velocity: "Stock movement and slow-moving analysis", movements: "Stock movements", purchases: "Posted supplier bills", sales: "Original pharmacy supplies", collections: "Actual pharmacy collections", sales_returns: "Customer return credits", purchase_returns: "Supplier goods returns", supplier_dues: "Supplier dues and credits pending", customer_dues: "Customer dues and refunds payable", tax: "Captured supply tax", cash_events: "Cash movements and supplier documents", gross_margin: "Sales margin after return credits", stock_losses: "Damaged and expired stock write-offs", expiry_value: "Acquisition cost at risk of expiry" };
async function reportAuthority(req: FastifyRequest) {
  if (!req.user || ["patient", "family_member", "guest"].includes(req.user.role)) throw new CommandError(403, "Pharmacy reports require authorized staff");
  const permissions = await getEffectivePermissions(req.user.role, req.user.organization_id, req.user.authVersion, true);
  return (action: PharmacyAction) => pharmacyAllows(permissions, action, req.user!.role === "root");
}
export async function reportCatalogue(req: FastifyRequest, locationId: unknown) {
  const scope = await purchaseScope(req, locationId), allows = await reportAuthority(req);
  if (!allows("viewReports")) throw new CommandError(403, "Pharmacy report permission is required");
  const { mode } = await pharmacyInventoryMode(scope.locationId);
  return { locationId: scope.locationId, items: pharmacyReportKinds.filter(kind => grants[kind].every(allows) && (mode === "tracked" || !currentStockKinds.has(kind))).map(kind => ({ kind, label: pharmacyReportLabels[kind] })) };
}
export async function readPharmacyReport(req: FastifyRequest, rawKind: unknown, exporting = false, basicAlert = false, complete = false, background = false, snapshotAt?: Date) {
  const input = pharmacyReportInput(req.query, rawKind), scope = await purchaseScope(req, input.locationId), allows = await reportAuthority(req);
  if (basicAlert && !["low_stock", "expiry"].includes(input.kind) || !basicAlert && !allows("viewReports") || !grants[input.kind].every(allows)) throw new CommandError(403, "The report requires current stock, cost or financial-source permission");
  if (exporting && (basicAlert || !input.expectedDigest)) throw new CommandError(428, "Review the report page before requesting its export");
  if (!exporting && input.expectedDigest) throw new CommandError(400, "Review digests apply only to exports");
  if (complete && (basicAlert || input.cursor)) throw new CommandError(400, "Complete reports start at the first source row");
  const current = ["stock", "low_stock", "expiry", "valuation", "dead_stock", "stock_velocity", "expiry_value", "supplier_dues", "customer_dues"].includes(input.kind);
  if (current && input.startDate) throw new CommandError(400, "Current stock and dues do not reconstruct historical balances; use the explicit expiry or inactivity window");
  // A composite internal read can pin one clock and inherited database snapshot.
  // This is never populated from a public query/header.
  const timezone = await getLocationTimezone(scope.locationId), asOf = snapshotAt ? new Date(snapshotAt) : new Date(), today = locationDateKey(asOf, timezone), defaultStart = new Date(`${today}T12:00:00Z`); defaultStart.setUTCDate(defaultStart.getUTCDate() - 29);
  const startDate = input.startDate || (current ? today : defaultStart.toISOString().slice(0, 10)), endDate = input.endDate || today;
  if (endDate > today) throw new CommandError(400, "Report period cannot end in the future");
  const start = locationDayRange(startDate, timezone).start, end = new Date(Math.min(locationDayRange(endDate, timezone).end.getTime(), asOf.getTime()));
  return withTransaction(async session => {
    if (!session) throw new CommandError(503, "Consistent pharmacy reports require a transaction-capable database");
    if (currentStockKinds.has(input.kind)) await requireTrackedInventory(scope.locationId, session);
    const org = await Organization.findById(scope.organizationId).select("currency countryCode").session(session).lean();
    if (org?.currency !== "INR" || org.countryCode !== "IN") throw new CommandError(409, "Pharmacy reports require the configured India/INR source currency");
    const cashKinds = ["cash_in", "cash_out", ...(allows("viewPurchases") ? ["supplier_credit", "supplier_payment", "supplier_refund"] : []), ...(allows("viewReturns") ? ["customer_refund"] : [])];
    const context = { input: complete ? { ...input, limit: 25 } : input, scope, session, asOf, start, end, cashKinds };
    const build = ["gross_margin", "stock_losses", "expiry_value"].includes(input.kind) ? profitabilityReport : currentStockKinds.has(input.kind) ? stockReport : financeReport;
    const budget = background && complete ? { sources: 25000, rows: 50000, pages: 1000, milliseconds: 40000 } : { sources: 2000, rows: 2000, pages: 80, milliseconds: 8000 };
    const deadline = Date.now() + budget.milliseconds;
    let result: ReportResult = await build(context);
    if (complete) {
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
    const totals: Record<string, number | null> = {};
    for (const column of result.columns.filter(column => column.format === "paise" && !(input.kind === "cash_events" && column.key === "amountPaise"))) {
      const values = result.rows.map(row => row[column.key]);
      if (values.some(value => value === null)) totals[column.key] = null;
      else if (values.some(value => typeof value !== "number" || !Number.isSafeInteger(value))) throw new CommandError(409, "Report financial source requires review");
      else totals[column.key] = reportNumber(values.reduce<bigint>((sum, value) => sum + BigInt(value as number), 0n));
    }
    if (result.rows.length > (complete ? budget.rows : 500) || result.rows.some(row => Object.values(row).some(value => value !== null && (typeof value !== "string" && typeof value !== "number" || typeof value === "number" && !Number.isSafeInteger(value))))) throw new CommandError(409, "Report source is incomplete or exceeds its row budget");
    // Bind export to exactly the reviewed projection, including cursors and source scan scope.
    const digest = commandHash({ kind: input.kind, locationId: scope.locationId, startDate, endDate, days: input.days, limit: input.limit, cursor: input.cursor || null, totalScope: complete ? "complete" : "page", ...result, totals });
    if (exporting && input.expectedDigest !== digest) throw new CommandError(409, "Report changed; reload and review this page before exporting");
    if (exporting) await createWithSession(AuditLog, { organizationId: scope.organizationId, userId: scope.actorId, action: "PHARMACY_REPORT_EXPORTED", category: "ADMIN", targetModel: "Location", targetId: scope.locationId, details: { kind: input.kind, digest, startDate, endDate, timezone, totalScope: complete ? "complete" : "page", rowCount: result.rows.length, scanned: result.scanned, cursor: input.cursor || null } }, session);
    return { kind: input.kind, label: pharmacyReportLabels[input.kind], locationId: scope.locationId, currency: "INR", timezone, asOf: asOf.toISOString(), startDate, endDate, days: input.days, limit: input.limit, cursor: input.cursor || null, digest, totalScope: complete ? "complete" as const : "page" as const, totals, ...result };
  }, exporting ? { writeConcern: { w: "majority" } } : { readConcern: { level: "snapshot" } });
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
