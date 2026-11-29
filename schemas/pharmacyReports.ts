import { calendarDate, identifier, object } from "./pharmacyPurchases.ts";
import { CommandError } from "../services/CommandReceiptService.ts";

export const pharmacyReportKinds = [
  "stock",
  "low_stock",
  "expiry",
  "valuation",
  "dead_stock",
  "stock_velocity",
  "movements",
  "purchases",
  "sales",
  "collections",
  "sales_returns",
  "purchase_returns",
  "supplier_dues",
  "customer_dues",
  "receivables_ageing",
  "tax",
  "cash_events",
  "gross_margin",
  "stock_losses",
  "expiry_value",
  "gstr1_b2b",
  "gstr1_cdn",
  "gstr1_hsn",
  "tax_rate_summary",
  "cmp08_summary",
  "delivery_challans",
  "wholesale_customers",
  "wholesale_products",
  "wholesale_batches",
] as const;
export type PharmacyReportKind = typeof pharmacyReportKinds[number];

export const pharmacyReportChannels = ["all", "wholesale", "retail"] as const;
export type PharmacyReportChannel = typeof pharmacyReportChannels[number];

export const summaryReportKinds = new Set<PharmacyReportKind>([
  "gstr1_hsn",
  "tax_rate_summary",
  "cmp08_summary",
  "wholesale_customers",
  "wholesale_products",
  "wholesale_batches",
]);

export const channelFilterReportKinds = new Set<PharmacyReportKind>([
  "sales",
  "tax",
  "collections",
  "sales_returns",
  "customer_dues",
  "receivables_ageing",
  "cash_events",
  "gross_margin",
  "gstr1_hsn",
  "tax_rate_summary",
]);

export function pharmacyReportInput(raw: unknown, rawKind: unknown) {
  const query = object(raw, [
    "locationId",
    "startDate",
    "endDate",
    "cursor",
    "limit",
    "days",
    "channel",
    "customerId",
    "gstRate",
    "expectedDigest",
    "organizationId",
    "organization_id",
  ]);
  if (!pharmacyReportKinds.includes(rawKind as PharmacyReportKind)) throw new CommandError(400, "Unsupported pharmacy report");
  const limit = query.limit === undefined ? 25 : Number(query.limit), days = query.days === undefined ? 90 : Number(query.days);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 25 || !Number.isSafeInteger(days) || days < 1 || days > 365 || query.limit !== undefined && !/^\d+$/.test(String(query.limit)) || query.days !== undefined && !/^\d+$/.test(String(query.days))) throw new CommandError(400, "Report page size must be 1 to 25 and lookback/expiry days 1 to 365");
  const kind = rawKind as PharmacyReportKind;
  let cursor: string | undefined;
  if (query.cursor !== undefined) {
    if (typeof query.cursor !== "string") throw new CommandError(400, "Invalid report cursor");
    if (kind === "supplier_dues") {
      if (!/^(p:[a-f\d]{24}|o:(start|[a-f\d]{24}))$/i.test(query.cursor)) throw new CommandError(400, "Invalid supplier report cursor"); cursor = query.cursor.toLowerCase();
    } else cursor = identifier(query.cursor);
  }
  if ((query.startDate === undefined) !== (query.endDate === undefined)) throw new CommandError(400, "Choose both report dates");
  const startDate = query.startDate === undefined ? undefined : calendarDate(query.startDate), endDate = query.endDate === undefined ? undefined : calendarDate(query.endDate);
  if (startDate && endDate && (startDate > endDate || (Date.parse(endDate) - Date.parse(startDate)) / 86400000 > 92)) throw new CommandError(400, "Report dates must be ordered within 93 calendar days");
  if (query.expectedDigest !== undefined && (typeof query.expectedDigest !== "string" || !/^[a-f\d]{64}$/.test(query.expectedDigest))) throw new CommandError(400, "Invalid report review digest");

  let channel: PharmacyReportChannel | undefined;
  if (query.channel !== undefined) {
    if (!pharmacyReportChannels.includes(query.channel as PharmacyReportChannel)) throw new CommandError(400, "Invalid sales channel filter");
    if (query.channel !== "all") {
      if (!channelFilterReportKinds.has(kind)) throw new CommandError(400, "Channel filter applies only to sales, tax, collections, returns, receivables, and margin reports");
      channel = query.channel as PharmacyReportChannel;
    }
  }

  let customerId: string | undefined;
  if (query.customerId !== undefined && String(query.customerId).trim() !== "") {
    customerId = identifier(query.customerId);
  }

  let gstRateBps: number | undefined;
  if (query.gstRate !== undefined && String(query.gstRate).trim() !== "") {
    const parsedRate = Number(query.gstRate);
    if (!Number.isFinite(parsedRate) || parsedRate < 0 || parsedRate > 100 || Math.abs(Math.round(parsedRate * 100) - parsedRate * 100) > 0.000001) {
      throw new CommandError(400, "Invalid GST rate filter");
    }
    gstRateBps = Math.round(parsedRate * 100);
  }

  return {
    kind,
    locationId: identifier(query.locationId),
    limit,
    days,
    cursor,
    startDate,
    endDate,
    ...(channel ? { channel } : {}),
    ...(customerId ? { customerId } : {}),
    ...(gstRateBps !== undefined ? { gstRateBps } : {}),
    expectedDigest: query.expectedDigest as string | undefined,
  };
}
export type PharmacyReportInput = ReturnType<typeof pharmacyReportInput>;
