import crypto from "node:crypto";
import type { PharmacyReportPage } from "../services/PharmacyReportService.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { locationDateKey } from "./locationTime.ts";
export const pharmacyLedgerKeys = ["receivable", "sales", "cgst", "sgst", "utgst", "igst", "rounding"] as const;
export type PharmacyLedgerMapping = Record<typeof pharmacyLedgerKeys[number], string>;
export function accountingLedgers(value: unknown): PharmacyLedgerMapping {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== pharmacyLedgerKeys.length) throw new CommandError(400, "Map every accounting ledger");
  const entries = pharmacyLedgerKeys.map(key => {
    const name = (value as Record<string, unknown>)[key];
    if (typeof name !== "string" || !name.trim() || name.trim().length > 100 || /[\p{Cc}\p{Cf}]/u.test(name)) throw new CommandError(400, "Ledger names must contain 1 to 100 printable characters");
    return [key, name.trim()] as const;
  });
  if (new Set(entries.map(([, name]) => name.toLowerCase())).size !== entries.length) throw new CommandError(400, "Use a separate ledger for each accounting purpose");
  return Object.fromEntries(entries) as PharmacyLedgerMapping;
}
const xml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
const money = (paise: number) => { const value = BigInt(paise), absolute = value < 0n ? -value : value; return `${value < 0n ? "-" : ""}${absolute / 100n}.${String(absolute % 100n).padStart(2, "0")}`; };
/** Accounting-view vouchers; does not fabricate inventory or statutory GST returns. */
export function pharmacyTallyXml(page: PharmacyReportPage, ledgers: PharmacyLedgerMapping) {
  if (page.totalScope !== "complete" || page.nextCursor || !["tax", "sales_returns"].includes(page.kind)) throw new CommandError(400, "Load a complete tax or customer return-credit report before accounting export");
  const vouchers = page.rows.map(row => {
    const credit = page.kind === "sales_returns", number = String(row.number || ""), issued = row[credit ? "recordedAt" : "issuedAt"];
    if (!number || typeof issued !== "string" || !Number.isFinite(Date.parse(issued)) || /[\p{Cc}\p{Cf}]/u.test(number)) throw new CommandError(409, "Accounting source identity requires review");
    const amount = (key: string, signed = false) => { const value = row[key]; if (typeof value !== "number" || !Number.isSafeInteger(value) || !signed && value < 0) throw new CommandError(409, "Accounting amounts are incomplete; review the source"); return value; };
    const base = amount(credit ? "basePaise" : "baseAmountPaise"), cgst = amount(credit ? "cgstPaise" : "cgstPaise"), sgst = amount("sgstPaise");
    const utgst = credit ? 0 : amount("utgstPaise"), igst = credit ? 0 : amount("igstPaise"), rounding = amount("roundOffPaise", true), payable = amount(credit ? "creditPaise" : "payablePaise");
    if (!credit && amount("unallocatedTaxPaise") !== 0 || BigInt(base) + BigInt(cgst) + BigInt(sgst) + BigInt(utgst) + BigInt(igst) + BigInt(rounding) !== BigInt(payable)) throw new CommandError(409, "Accounting source does not balance or has unallocated tax");
    if (payable === 0) return ""; // Zero-value sources have no accounting ledger movement.
    const direction = credit ? -1 : 1;
    const entries: Array<[string, number]> = [[ledgers.receivable, -direction * payable], [ledgers.sales, direction * base], [ledgers.cgst, direction * cgst], [ledgers.sgst, direction * sgst], [ledgers.utgst, direction * utgst], [ledgers.igst, direction * igst], [ledgers.rounding, direction * rounding]];
    if (entries.reduce((sum, [, value]) => sum + BigInt(value), 0n) !== 0n) throw new CommandError(409, "Accounting voucher does not balance");
    const identity = crypto.createHash("sha256").update(`ekavyu:${page.locationId}:${page.kind}:${row.id}`).digest("hex"), date = locationDateKey(new Date(issued), page.timezone).replace(/-/g, ""), type = credit ? "Credit Note" : "Sales";
    return `<TALLYMESSAGE xmlns:UDF="TallyUDF"><VOUCHER REMOTEID="${identity}" VCHTYPE="${type}" ACTION="Create" OBJVIEW="Accounting Voucher View"><DATE>${date}</DATE><GUID>${identity}</GUID><VOUCHERTYPENAME>${type}</VOUCHERTYPENAME><VOUCHERNUMBER>${xml(number)}</VOUCHERNUMBER><PERSISTEDVIEW>Accounting Voucher View</PERSISTEDVIEW><ISINVOICE>No</ISINVOICE><NARRATION>${xml(`Ekavyu ${number}; source ${row.id}; report ${page.digest}. Accounting review required.`)}</NARRATION>${entries.filter(([, value]) => value !== 0).map(([name, value]) => `<ALLLEDGERENTRIES.LIST><LEDGERNAME>${xml(name)}</LEDGERNAME><ISDEEMEDPOSITIVE>${value < 0 ? "Yes" : "No"}</ISDEEMEDPOSITIVE><AMOUNT>${money(value)}</AMOUNT></ALLLEDGERENTRIES.LIST>`).join("")}</VOUCHER></TALLYMESSAGE>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?><ENVELOPE><HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER><BODY><IMPORTDATA><REQUESTDESC><REPORTNAME>Vouchers</REPORTNAME></REQUESTDESC><REQUESTDATA>${vouchers.join("")}</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`;
}
