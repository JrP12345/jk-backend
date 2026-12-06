import crypto from "node:crypto";
import type { PharmacyReportPage } from "../services/PharmacyReportService.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { locationDateKey } from "./locationTime.ts";
import { GST_STATE_NAMES } from "./pharmacyGstr1.ts";

const GSTIN_PATTERN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

export const pharmacyLedgerKeys = ["receivable", "sales", "cgst", "sgst", "utgst", "igst", "rounding"] as const;
export type PharmacyLedgerMapping = Record<typeof pharmacyLedgerKeys[number], string>;

export const pharmacyReceiptLedgerKeys = ["cash", "bank", "neft_rtgs", "cheque", "upi", "card", "salesReturn", "salesExempt", "customerAdvance"] as const;
export type PharmacyReceiptLedgerMapping = Partial<Record<typeof pharmacyReceiptLedgerKeys[number], string>>;

export const pharmacyPurchaseLedgerKeys = [
  "purchase",
  "purchaseReturn",
  "inputCgst",
  "inputSgst",
  "inputUtgst",
  "inputIgst",
  "supplierPayable",
] as const;
export type PharmacyPurchaseLedgerMapping = Partial<Record<typeof pharmacyPurchaseLedgerKeys[number], string>>;

export interface PharmacyAccountingOptions {
  partyByName?: boolean;
  companyName?: string;
  receiptLedgers?: PharmacyReceiptLedgerMapping;
  purchaseLedgers?: PharmacyPurchaseLedgerMapping;
}

function cleanLedgerName(raw: unknown, errorMessage = "Ledger names must contain 1 to 100 printable characters") {
  if (typeof raw !== "string" || !raw.trim() || raw.trim().length > 100 || /[\p{Cc}\p{Cf}]/u.test(raw)) {
    throw new CommandError(400, errorMessage);
  }
  return raw.trim();
}

export function accountingLedgers(value: unknown): PharmacyLedgerMapping {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== pharmacyLedgerKeys.length) {
    throw new CommandError(400, "Map every accounting ledger");
  }
  const entries = pharmacyLedgerKeys.map(key => [key, cleanLedgerName((value as Record<string, unknown>)[key])] as const);
  if (new Set(entries.map(([, name]) => name.toLowerCase())).size !== entries.length) {
    throw new CommandError(400, "Use a separate ledger for each accounting purpose");
  }
  return Object.fromEntries(entries) as PharmacyLedgerMapping;
}

export function accountingExportOptions(raw: unknown, baseLedgers: PharmacyLedgerMapping): PharmacyAccountingOptions {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new CommandError(400, "Invalid accounting export options");
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!["partyByName", "companyName", "receiptLedgers", "purchaseLedgers"].includes(key)) {
      throw new CommandError(400, "Unsupported accounting export option");
    }
  }
  const partyByName = Boolean(obj.partyByName);
  const companyName = obj.companyName !== undefined && String(obj.companyName).trim()
    ? cleanLedgerName(obj.companyName, "Tally company name must contain 1 to 100 printable characters")
    : undefined;
  let receiptLedgers: PharmacyReceiptLedgerMapping | undefined;
  if (obj.receiptLedgers !== undefined && obj.receiptLedgers !== null) {
    if (typeof obj.receiptLedgers !== "object" || Array.isArray(obj.receiptLedgers)) {
      throw new CommandError(400, "Invalid receipt ledger mappings");
    }
    const rawMap = obj.receiptLedgers as Record<string, unknown>;
    const mapped: PharmacyReceiptLedgerMapping = {};
    const moneyKeys = new Set(["cash", "bank", "neft_rtgs", "cheque", "upi", "card"]);
    for (const [key, val] of Object.entries(rawMap)) {
      if (!(pharmacyReceiptLedgerKeys as readonly string[]).includes(key)) {
        throw new CommandError(400, `Unsupported accounting ledger key ${key}`);
      }
      if (val !== undefined && val !== null && String(val).trim() !== "") {
        const cleaned = cleanLedgerName(val);
        if (moneyKeys.has(key) && cleaned.toLowerCase() === baseLedgers.receivable.toLowerCase()) {
          throw new CommandError(400, `Receipt ${key} ledger must be separate from the receivable ledger`);
        }
        mapped[key as typeof pharmacyReceiptLedgerKeys[number]] = cleaned;
      }
    }
    receiptLedgers = mapped;
  }
  return { partyByName, ...(companyName ? { companyName } : {}), ...(receiptLedgers ? { receiptLedgers } : {}) };
}

const xml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
const money = (paise: number) => {
  const value = BigInt(paise), absolute = value < 0n ? -value : value;
  return `${value < 0n ? "-" : ""}${absolute / 100n}.${String(absolute % 100n).padStart(2, "0")}`;
};

function amountField(row: Record<string, unknown>, key: string, signed = false) {
  const value = row[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || (!signed && value < 0)) {
    throw new CommandError(409, "Accounting amounts are incomplete; review the source");
  }
  return value;
}

function defaultReceiptLedger(method: string, options?: PharmacyAccountingOptions): string {
  const custom = options?.receiptLedgers?.[method as keyof PharmacyReceiptLedgerMapping];
  if (custom) return custom;
  switch (method) {
    case "cash": return "Cash";
    case "upi": return "UPI Clearing Bank";
    case "card": return "Card Terminal Settlement";
    case "neft_rtgs": return "Bank NEFT/RTGS Account";
    case "cheque": return "Bank Cheque Clearing";
    default: return "Bank Account";
  }
}

function partyStateTag(placeOfSupply: string): string {
  const clean = placeOfSupply.trim();
  const stateName = GST_STATE_NAMES[clean];
  return stateName
    ? `<PLACEOFSUPPLY>${xml(stateName)}</PLACEOFSUPPLY><STATENAME>${xml(stateName)}</STATENAME>`
    : "";
}

function parseAllocations(raw: unknown): Array<{ number: string; amountPaise: number }> {
  if (typeof raw !== "string" || !raw.trim()) return [];
  return raw.split(";").map(part => {
    const idx = part.lastIndexOf(":");
    if (idx <= 0) return null;
    const number = part.slice(0, idx).trim();
    const amountPaise = Number(part.slice(idx + 1));
    if (!number || !Number.isSafeInteger(amountPaise) || amountPaise <= 0) return null;
    return { number, amountPaise };
  }).filter((row): row is { number: string; amountPaise: number } => Boolean(row));
}

function renderLedgerLine(params: {
  name: string;
  amountPaise: number;
  isParty?: boolean;
  billAllocations?: Array<{ name: string; billType: "New Ref" | "Against Ref" | "Advance"; amountPaise: number }>;
}) {
  const positive = params.amountPaise < 0 ? "Yes" : "No";
  const billsXml = (params.billAllocations || [])
    .filter(b => b.amountPaise !== 0)
    .map(b => `<BILLALLOCATIONS.LIST><NAME>${xml(b.name)}</NAME><BILLTYPE>${b.billType}</BILLTYPE><AMOUNT>${money(b.amountPaise)}</AMOUNT></BILLALLOCATIONS.LIST>`)
    .join("");
  return `<ALLLEDGERENTRIES.LIST><LEDGERNAME>${xml(params.name)}</LEDGERNAME><ISDEEMEDPOSITIVE>${positive}</ISDEEMEDPOSITIVE><ISPARTYLEDGER>${params.isParty ? "Yes" : "No"}</ISPARTYLEDGER><AMOUNT>${money(params.amountPaise)}</AMOUNT>${billsXml}</ALLLEDGERENTRIES.LIST>`;
}

/** Accounting-view Tally Prime vouchers across sales, B2B GST invoices, credit notes, collections and receipts.
 * Canonical GUIDs/REMOTEIDs keep re-imports and overlapping reports (tax vs gstr1_b2b) strictly idempotent. */
export function pharmacyTallyXml(page: PharmacyReportPage, ledgers: PharmacyLedgerMapping, options: PharmacyAccountingOptions = {}) {
  const supported = ["tax", "gstr1_b2b", "sales_returns", "gstr1_cdn", "collections", "cash_events", "purchases", "purchase_returns", "delivery_challans"];
  if (page.totalScope !== "complete" || page.nextCursor || !supported.includes(page.kind)) {
    throw new CommandError(400, "Load a complete tax, GSTR-1 B2B, credit note, collection, purchase or cash-event report before accounting export");
  }
  if (page.kind === "delivery_challans") return buildDeliveryChallanTallyXml({ locationId: page.locationId, timezone: page.timezone, companyName: options.companyName,
    challans: page.rows.filter(row => row.status !== "cancelled").map(row => ({ id: row.id, challanNumber: String(row.number), issuedAt: String(row.issuedAt), buyerName: String(row.customer), buyerGstin: String(row.gstin || ""), placeOfSupply: String(row.placeOfSupply), movementReason: String(row.reason), status: String(row.status), payablePaise: amountField(row, "payablePaise") })) });

  const emittedGuids = new Set<string>();
  const voucherMessages: string[] = [];

  const wrapVoucher = (params: {
    guidSeed: string;
    vchType: "Sales" | "Credit Note" | "Receipt" | "Purchase" | "Delivery Note" | "Payment" | "Debit Note";
    date: string;
    number: string;
    narration: string;
    partyLedger?: string;
    partyName?: string;
    partyGstin?: string;
    placeOfSupply?: string;
    entriesXml: string;
  }) => {
    const identity = crypto.createHash("sha256").update(params.guidSeed).digest("hex");
    if (emittedGuids.has(identity)) return ""; // Prevent duplicate accounting entries within one export.
    emittedGuids.add(identity);
    const normalizedGstin = params.partyGstin ? params.partyGstin.trim().toUpperCase() : "";
    const validGstin = GSTIN_PATTERN.test(normalizedGstin) ? normalizedGstin : "";
    const gstRegTag = validGstin
      ? `<PARTYGSTIN>${xml(validGstin)}</PARTYGSTIN><GSTREGISTRATIONTYPE>Regular</GSTREGISTRATIONTYPE>`
      : params.partyGstin || params.partyName
        ? "<GSTREGISTRATIONTYPE>Unregistered/Consumer</GSTREGISTRATIONTYPE>"
        : "";
    const partyTags = [
      params.partyLedger ? `<PARTYLEDGERNAME>${xml(params.partyLedger)}</PARTYLEDGERNAME>` : "",
      params.partyName ? `<PARTYNAME>${xml(params.partyName)}</PARTYNAME>` : "",
      gstRegTag,
      params.placeOfSupply ? partyStateTag(params.placeOfSupply) : "",
    ].join("");
    return `<TALLYMESSAGE xmlns:UDF="TallyUDF"><VOUCHER REMOTEID="${identity}" VCHTYPE="${params.vchType}" ACTION="Create" OBJVIEW="Accounting Voucher View"><DATE>${params.date}</DATE><GUID>${identity}</GUID><VOUCHERTYPENAME>${params.vchType}</VOUCHERTYPENAME><VOUCHERNUMBER>${xml(params.number)}</VOUCHERNUMBER>${partyTags}<PERSISTEDVIEW>Accounting Voucher View</PERSISTEDVIEW><ISINVOICE>No</ISINVOICE><NARRATION>${xml(params.narration)}</NARRATION>${params.entriesXml}</VOUCHER></TALLYMESSAGE>`;
  };

  if (page.kind === "collections") {
    const byReceipt = new Map<string, Array<(typeof page.rows)[number]>>();
    for (const row of page.rows) {
      const receiptId = String(row.receiptId || "");
      if (!receiptId) throw new CommandError(409, "Collection receipt source identity requires review");
      const list = byReceipt.get(receiptId) || [];
      list.push(row);
      byReceipt.set(receiptId, list);
    }

    for (const [receiptId, components] of byReceipt.entries()) {
      const first = components[0];
      const number = String(first.number || "");
      const collected = first.collectedAt;
      if (!number || typeof collected !== "string" || !Number.isFinite(Date.parse(collected)) || /[\p{Cc}\p{Cf}]/u.test(number)) {
        throw new CommandError(409, "Collection receipt identity requires review");
      }
      const customerName = typeof first.customer === "string" && first.customer && first.customer !== "Walk-in customer" ? first.customer : "";
      const customerGstin = typeof first.gstin === "string" ? first.gstin : "";
      const isB2b = first.channel === "B2B";
      const isGenericWalkIn = !customerName || /^walk[- ]?in/i.test(customerName) || customerName.toLowerCase() === "customer";
      const partyLedger = options.partyByName && !isGenericWalkIn ? customerName : ledgers.receivable;

      let totalPaise = 0;
      const assetEntries: Array<{ ledger: string; amount: number }> = [];
      const refs: string[] = [];
      for (const comp of components) {
        const amt = amountField(comp, "receivedPaise");
        if (amt === 0) continue;
        totalPaise += amt;
        const ledgerName = defaultReceiptLedger(String(comp.method || "bank"), options);
        assetEntries.push({ ledger: ledgerName, amount: -amt });
        if (comp.reference) refs.push(`${String(comp.method).toUpperCase()} ${comp.reference}`);
      }
      if (totalPaise === 0) continue;

      const balanceCheck = assetEntries.reduce((s, e) => s + BigInt(e.amount), 0n) + BigInt(totalPaise);
      if (balanceCheck !== 0n) throw new CommandError(409, "Collection receipt accounting voucher does not balance");

      const date = locationDateKey(new Date(collected), page.timezone).replace(/-/g, "");
      const entriesXml = [
        renderLedgerLine({
          name: partyLedger,
          amountPaise: totalPaise,
          isParty: true,
          ...(isB2b || (options.partyByName && !isGenericWalkIn)
            ? { billAllocations: [{ name: number, billType: "Against Ref", amountPaise: totalPaise }] }
            : {}),
        }),
        ...assetEntries.map(e => renderLedgerLine({ name: e.ledger, amountPaise: e.amount })),
      ].join("");

      voucherMessages.push(wrapVoucher({
        guidSeed: `ekavyu:${page.locationId}:collection_receipt:${receiptId}`,
        vchType: "Receipt",
        date,
        number,
        partyLedger,
        partyName: customerName || undefined,
        partyGstin: customerGstin || undefined,
        narration: `Ekavyu receipt ${receiptId} against ${number}${refs.length ? ` (${refs.join(", ")})` : ""}; report ${page.digest}.`,
        entriesXml,
      }));
    }
  } else if (page.kind === "cash_events") {
    for (const row of page.rows) {
      const kind = String(row.kind || "");
      const supportedKinds = ["customer_receipt", "customer_advance", "customer_refund", "supplier_payment", "supplier_refund"];
      if (!supportedKinds.includes(kind)) continue;
      const recorded = row.recordedAt;
      const number = String(row.reference || row.id);
      if (typeof recorded !== "string" || !Number.isFinite(Date.parse(recorded)) || /[\p{Cc}\p{Cf}]/u.test(number)) {
        throw new CommandError(409, "Cash event date or reference requires review");
      }
      const isOutflow = kind === "customer_refund" || kind === "supplier_payment";
      const flowKey = isOutflow ? "outPaise" : "inPaise";
      const amt = row[flowKey] !== undefined ? amountField(row, flowKey) : amountField(row, "amountPaise");
      if (amt === 0) continue;
      const customerName = typeof row.customer === "string" && row.customer ? row.customer : "";
      const customerGstin = typeof row.gstin === "string" ? row.gstin : "";
      const isSupplierEv = kind === "supplier_payment" || kind === "supplier_refund";
      const defaultPartyLedger = isSupplierEv ? options.purchaseLedgers?.supplierPayable || ledgers.receivable : ledgers.receivable;
      const partyLedger = options.partyByName && customerName ? customerName : defaultPartyLedger;
      const assetLedger = defaultReceiptLedger(String(row.method || "bank"), options);
      const parsedAllocs = parseAllocations(row.billAllocations);
      const allocSum = parsedAllocs.reduce((s, a) => s + a.amountPaise, 0);
      const signParty = isOutflow ? -1 : 1;
      const billAllocs: Array<{ name: string; billType: "Against Ref" | "Advance"; amountPaise: number }> = parsedAllocs.map(a => ({
        name: a.number,
        billType: "Against Ref" as const,
        amountPaise: signParty * a.amountPaise,
      }));
      const unalloc = amt - allocSum;
      if (unalloc > 0 && (!isSupplierEv || allocSum > 0)) {
        billAllocs.push({
          name: number,
          billType: kind === "customer_advance" || allocSum > 0 ? "Advance" : "Against Ref",
          amountPaise: signParty * unalloc,
        });
      }

      const date = locationDateKey(new Date(recorded), page.timezone).replace(/-/g, "");
      const entriesXml = [
        renderLedgerLine({
          name: partyLedger,
          amountPaise: signParty * amt,
          isParty: true,
          ...(billAllocs.length ? { billAllocations: billAllocs } : {}),
        }),
        renderLedgerLine({ name: assetLedger, amountPaise: -signParty * amt }),
      ].join("");

      voucherMessages.push(wrapVoucher({
        guidSeed: `ekavyu:${page.locationId}:cash_event:${row.id}`,
        vchType: isOutflow ? "Payment" : "Receipt",
        date,
        number,
        partyLedger,
        partyName: customerName || undefined,
        partyGstin: customerGstin || undefined,
        narration: `Ekavyu ${kind} ${number} (${String(row.method || "").toUpperCase()}); source ${row.id}; report ${page.digest}.`,
        entriesXml,
      }));
    }
  } else if (page.kind === "purchases") {
    for (const row of page.rows) {
      const number = String(row.number || "");
      const dateRaw = String(row.invoiceDate || row.postedAt || "");
      if (!number || !/^\d{4}-\d{2}-\d{2}$/.test(dateRaw) || !Number.isFinite(Date.parse(dateRaw))) throw new CommandError(409, "Purchase accounting source identity requires review");
      const payable = amountField(row, "payablePaise");
      if (payable === 0) continue;
      const base = amountField(row, "baseAmountPaise"), cgst = amountField(row, "cgstPaise"), sgst = amountField(row, "sgstPaise"), utgst = amountField(row, "utgstPaise"), igst = amountField(row, "igstPaise");
      const rounding = amountField(row, "roundOffPaise", true);
      if (BigInt(base) + BigInt(cgst) + BigInt(sgst) + BigInt(utgst) + BigInt(igst) + BigInt(rounding) !== BigInt(payable)) throw new CommandError(409, "Purchase tax and payable do not reconcile");
      const supplierName = typeof row.supplier === "string" && row.supplier ? row.supplier : "Supplier Payable";
      const supplierGstin = typeof row.gstin === "string" ? row.gstin : "";
      const partyLedger = options.partyByName ? supplierName : options.purchaseLedgers?.supplierPayable || ledgers.receivable;
      const lineEntries: Array<[string, number]> = [
        [options.purchaseLedgers?.purchase || ledgers.sales, -base],
        [options.purchaseLedgers?.inputCgst || ledgers.cgst, -cgst],
        [options.purchaseLedgers?.inputSgst || ledgers.sgst, -sgst],
        [options.purchaseLedgers?.inputUtgst || ledgers.utgst, -utgst],
        [options.purchaseLedgers?.inputIgst || ledgers.igst, -igst],
        [ledgers.rounding, -rounding],
      ];
      const entriesXml = [
        renderLedgerLine({
          name: partyLedger,
          amountPaise: payable,
          isParty: true,
          billAllocations: [{ name: number, billType: "New Ref", amountPaise: payable }],
        }),
        ...lineEntries.filter(([, value]) => value !== 0).map(([name, value]) => renderLedgerLine({ name, amountPaise: value })),
      ].join("");
      const dateStr = /^\d{4}-\d{2}-\d{2}$/.test(dateRaw)
        ? dateRaw.replace(/-/g, "")
        : locationDateKey(new Date(dateRaw), page.timezone).replace(/-/g, "");
      voucherMessages.push(wrapVoucher({
        guidSeed: `ekavyu:${page.locationId}:purchases:${row.id}`,
        vchType: "Purchase",
        date: dateStr,
        number,
        partyLedger,
        partyName: supplierName,
        partyGstin: supplierGstin || undefined,
        narration: `Ekavyu Purchase ${number}; source ${row.id}; report ${page.digest}.`,
        entriesXml,
      }));
    }
  } else if (page.kind === "purchase_returns") {
    for (const row of page.rows) {
      const number = String(row.documentNumber || row.number || "");
      const recorded = String(row.recordedAt || "");
      if (!number || !Number.isFinite(Date.parse(recorded))) {
        throw new CommandError(409, "Purchase return accounting source identity requires review");
      }
      const totalCredit = amountField(row, "expectedCreditPaise");
      if (totalCredit === 0) continue;
      const cgst = amountField(row, "cgstPaise"), sgst = amountField(row, "sgstPaise"), utgst = amountField(row, "utgstPaise"), igst = amountField(row, "igstPaise");
      const taxSum = cgst + sgst + utgst + igst;
      const base = amountField(row, "taxablePaise") || totalCredit - taxSum;
      const rounding = totalCredit - (base + taxSum);
      const supplierName = typeof row.supplier === "string" && row.supplier ? row.supplier : "Supplier Payable";
      const supplierGstin = typeof row.gstin === "string" ? row.gstin : "";
      const partyLedger = options.partyByName ? supplierName : options.purchaseLedgers?.supplierPayable || ledgers.receivable;
      const lineEntries: Array<[string, number]> = [
        [options.purchaseLedgers?.purchaseReturn || options.purchaseLedgers?.purchase || ledgers.sales, base],
        [options.purchaseLedgers?.inputCgst || ledgers.cgst, cgst],
        [options.purchaseLedgers?.inputSgst || ledgers.sgst, sgst],
        [options.purchaseLedgers?.inputUtgst || ledgers.utgst, utgst],
        [options.purchaseLedgers?.inputIgst || ledgers.igst, igst],
        [ledgers.rounding, rounding],
      ];
      const entriesXml = [
        renderLedgerLine({
          name: partyLedger,
          amountPaise: -totalCredit,
          isParty: true,
          billAllocations: [{ name: String(row.number || number), billType: row.number && row.number !== "Unlinked" ? "Against Ref" : "New Ref", amountPaise: -totalCredit }],
        }),
        ...lineEntries.filter(([, v]) => v !== 0).map(([name, value]) => renderLedgerLine({ name, amountPaise: value })),
      ].join("");
      const dateStr = locationDateKey(new Date(recorded), page.timezone).replace(/-/g, "");
      voucherMessages.push(wrapVoucher({
        guidSeed: `ekavyu:${page.locationId}:purchase_returns:${row.id}`,
        vchType: "Debit Note",
        date: dateStr,
        number,
        partyLedger,
        partyName: supplierName,
        partyGstin: supplierGstin || undefined,
        narration: `Ekavyu Purchase Return ${number} (${row.circularMode || "standard_return"}); report ${page.digest}`,
        entriesXml,
      }));
    }
  } else {
    const isCredit = page.kind === "sales_returns" || page.kind === "gstr1_cdn";
    const canonicalKind = isCredit ? "sales_returns" : "tax";
    for (const row of page.rows) {
      if (isCredit && row.noteType === "Debit Note") continue;
      const number = String(row.number || "");
      const issued = row[isCredit ? "recordedAt" : "issuedAt"];
      if (!number || typeof issued !== "string" || !Number.isFinite(Date.parse(issued)) || /[\p{Cc}\p{Cf}]/u.test(number)) {
        throw new CommandError(409, "Accounting source identity requires review");
      }
      const base = amountField(row, isCredit ? "basePaise" : "baseAmountPaise");
      const cgst = amountField(row, "cgstPaise");
      const sgst = amountField(row, "sgstPaise");
      const utgst = amountField(row, "utgstPaise");
      const igst = amountField(row, "igstPaise");
      const rounding = amountField(row, "roundOffPaise", true);
      const payable = amountField(row, isCredit ? "creditPaise" : "payablePaise");
      if (!isCredit && amountField(row, "unallocatedTaxPaise") !== 0) {
        throw new CommandError(409, "Accounting source does not balance or has unallocated tax");
      }
      if (BigInt(base) + BigInt(cgst) + BigInt(sgst) + BigInt(utgst) + BigInt(igst) + BigInt(rounding) !== BigInt(payable)) {
        throw new CommandError(409, "Accounting source does not balance or has unallocated tax");
      }
      if (payable === 0) continue;

      const customerName = typeof row.customer === "string" && row.customer && row.customer !== "Walk-in customer" ? row.customer : "";
      const customerGstin = typeof row.gstin === "string" ? row.gstin : "";
      const hasValidGstin = GSTIN_PATTERN.test(customerGstin.trim().toUpperCase());
      const placeOfSupply = typeof row.placeOfSupply === "string" ? row.placeOfSupply : "";
      const isB2b = row.channel === "B2B" || String(row.channel || "").startsWith("B2B") || page.kind === "gstr1_b2b" || hasValidGstin;
      const isGenericWalkIn = !customerName || /^walk[- ]?in/i.test(customerName) || customerName.toLowerCase() === "customer";
      const partyLedger = options.partyByName && !isGenericWalkIn ? customerName : ledgers.receivable;
      const salesLedger = isCredit
        ? (options.receiptLedgers?.salesReturn || ledgers.sales)
        : (cgst + sgst + utgst + igst === 0 && options.receiptLedgers?.salesExempt ? options.receiptLedgers.salesExempt : ledgers.sales);

      const direction = isCredit ? -1 : 1;
      const partyAmount = -direction * payable;
      const lineEntries: Array<[string, number]> = [
        [salesLedger, direction * base],
        [ledgers.cgst, direction * cgst],
        [ledgers.sgst, direction * sgst],
        [ledgers.utgst, direction * utgst],
        [ledgers.igst, direction * igst],
        [ledgers.rounding, direction * rounding],
      ];
      if (BigInt(partyAmount) + lineEntries.reduce((s, [, v]) => s + BigInt(v), 0n) !== 0n) {
        throw new CommandError(409, "Accounting voucher does not balance");
      }

      const refBillNumber = isCredit ? String(row.invoice || number) : number;
      const entriesXml = [
        renderLedgerLine({
          name: partyLedger,
          amountPaise: partyAmount,
          isParty: true,
          ...(isB2b || isCredit ? { billAllocations: [{ name: refBillNumber, billType: isCredit ? "Against Ref" : "New Ref", amountPaise: partyAmount }] } : {}),
        }),
        ...lineEntries.filter(([, value]) => value !== 0).map(([name, value]) => renderLedgerLine({ name, amountPaise: value })),
      ].join("");

      const date = locationDateKey(new Date(issued), page.timezone).replace(/-/g, "");
      const commercialNoteSuffix = isCredit && row.noteKind === "commercial_credit_note" ? " [Commercial CN — no GST adjustment]" : "";
      voucherMessages.push(wrapVoucher({
        guidSeed: `ekavyu:${page.locationId}:${canonicalKind}:${row.id}`,
        vchType: isCredit ? "Credit Note" : "Sales",
        date,
        number,
        partyLedger,
        partyName: customerName || undefined,
        partyGstin: customerGstin || undefined,
        placeOfSupply: placeOfSupply || undefined,
        narration: `Ekavyu ${number}${commercialNoteSuffix}; source ${row.id}; report ${page.digest}. Accounting review required.`,
        entriesXml,
      }));
    }
  }

  const companyVar = options.companyName
    ? `<STATICVARIABLES><SVCURRENTCOMPANY>${xml(options.companyName)}</SVCURRENTCOMPANY></STATICVARIABLES>`
    : "";
  return `<?xml version="1.0" encoding="UTF-8"?><ENVELOPE><HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER><BODY><IMPORTDATA><REQUESTDESC><REPORTNAME>Vouchers</REPORTNAME>${companyVar}</REQUESTDESC><REQUESTDATA>${voucherMessages.join("")}</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`;
}

export function buildGstr3bJournalTallyXml(params: {
  locationId: string;
  periodKey: string;
  endDate: string;
  companyName?: string;
  ledgers: {
    outputIgst: string;
    outputCgst: string;
    outputSgst: string;
    inputIgst: string;
    inputCgst: string;
    inputSgst: string;
    gstCashPayable: string;
  };
  setOff: {
    forwardLiability: { igstPaise: number; cgstPaise: number; sgstPaise: number; utgstPaise: number };
    rcmCashLiability: { igstPaise: number; cgstPaise: number; sgstPaise: number; utgstPaise: number };
    itcUtilized: {
      igstPaidByIgst: number;
      igstPaidByCgst: number;
      igstPaidBySgstUtgst: number;
      cgstPaidByIgst: number;
      cgstPaidByCgst: number;
      sgstUtgstPaidByIgst: number;
      sgstUtgstPaidBySgstUtgst: number;
    };
    cashPayableForward: { igstPaise: number; cgstPaise: number; sgstPaise: number; utgstPaise: number };
  };
}) {
  const identity = xml(`ekavyu:${params.locationId}:gstr3b_offset:${params.periodKey}`);
  const dateStr = params.endDate.replace(/-/g, "");
  const outIgst = params.setOff.forwardLiability.igstPaise;
  const outCgst = params.setOff.forwardLiability.cgstPaise;
  const outSgst = params.setOff.forwardLiability.sgstPaise + params.setOff.forwardLiability.utgstPaise;
  const usedIgstItc = params.setOff.itcUtilized.igstPaidByIgst + params.setOff.itcUtilized.cgstPaidByIgst + params.setOff.itcUtilized.sgstUtgstPaidByIgst;
  const usedCgstItc = params.setOff.itcUtilized.cgstPaidByCgst + params.setOff.itcUtilized.igstPaidByCgst;
  const usedSgstItc = params.setOff.itcUtilized.sgstUtgstPaidBySgstUtgst + params.setOff.itcUtilized.igstPaidBySgstUtgst;
  const cashForward =
    params.setOff.cashPayableForward.igstPaise +
    params.setOff.cashPayableForward.cgstPaise +
    params.setOff.cashPayableForward.sgstPaise +
    params.setOff.cashPayableForward.utgstPaise;
  const rcmTotal =
    params.setOff.rcmCashLiability.igstPaise +
    params.setOff.rcmCashLiability.cgstPaise +
    params.setOff.rcmCashLiability.sgstPaise +
    params.setOff.rcmCashLiability.utgstPaise;

  const lines: Array<[string, number]> = [
    [params.ledgers.outputIgst, -outIgst],
    [params.ledgers.outputCgst, -outCgst],
    [params.ledgers.outputSgst, -outSgst],
    [params.ledgers.inputIgst, usedIgstItc],
    [params.ledgers.inputCgst, usedCgstItc],
    [params.ledgers.inputSgst, usedSgstItc],
    [params.ledgers.gstCashPayable, cashForward],
  ];
  const entriesXml = lines
    .filter(([, v]) => v !== 0)
    .map(([name, amountPaise]) => renderLedgerLine({ name, amountPaise }))
    .join("");

  const companyVar = params.companyName
    ? `<STATICVARIABLES><SVCURRENTCOMPANY>${xml(params.companyName)}</SVCURRENTCOMPANY></STATICVARIABLES>`
    : "";
  const voucher = `<TALLYMESSAGE xmlns:UDF="TallyUDF"><VOUCHER REMOTEID="${identity}" VCHTYPE="Journal" ACTION="Create" OBJVIEW="Accounting Voucher View"><DATE>${dateStr}</DATE><GUID>${identity}</GUID><VOUCHERTYPENAME>Journal</VOUCHERTYPENAME><VOUCHERNUMBER>GSTR3B-${xml(params.periodKey)}</VOUCHERNUMBER><PERSISTEDVIEW>Accounting Voucher View</PERSISTEDVIEW><ISINVOICE>No</ISINVOICE><NARRATION>Ekavyu GSTR-3B Sec 49/Rule 88A GST Set-off Journal for ${xml(params.periodKey)} (RCM cash payable ${money(rcmTotal)})</NARRATION>${entriesXml}</VOUCHER></TALLYMESSAGE>`;
  return `<?xml version="1.0" encoding="UTF-8"?><ENVELOPE><HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER><BODY><IMPORTDATA><REQUESTDESC><REPORTNAME>Vouchers</REPORTNAME>${companyVar}</REQUESTDESC><REQUESTDATA>${voucher}</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`;
}

export function buildDeliveryChallanTallyXml(params: {
  locationId: string;
  timezone: string;
  companyName?: string;
  challans: Array<{
    id: string;
    challanNumber: string;
    issuedAt: Date | string;
    movementReason: string;
    buyerName: string;
    buyerGstin?: string;
    placeOfSupply?: string;
    payablePaise: number;
    status: string;
  }>;
}) {
  const msgs = params.challans.map(ch => {
    const identity = crypto.createHash("sha256").update(`ekavyu:${params.locationId}:challan:${ch.id}`).digest("hex");
    const dateStr = locationDateKey(new Date(ch.issuedAt), params.timezone).replace(/-/g, "");
    const gstin = ch.buyerGstin && GSTIN_PATTERN.test(ch.buyerGstin.trim().toUpperCase()) ? ch.buyerGstin.trim().toUpperCase() : "";
    const gstTag = gstin ? `<PARTYGSTIN>${xml(gstin)}</PARTYGSTIN><GSTREGISTRATIONTYPE>Regular</GSTREGISTRATIONTYPE>` : "<GSTREGISTRATIONTYPE>Unregistered/Consumer</GSTREGISTRATIONTYPE>";
    return `<TALLYMESSAGE xmlns:UDF="TallyUDF"><VOUCHER REMOTEID="${identity}" VCHTYPE="Delivery Note" ACTION="Create" OBJVIEW="Accounting Voucher View"><DATE>${dateStr}</DATE><GUID>${identity}</GUID><VOUCHERTYPENAME>Delivery Note</VOUCHERTYPENAME><VOUCHERNUMBER>${xml(ch.challanNumber)}</VOUCHERNUMBER><PARTYLEDGERNAME>${xml(ch.buyerName)}</PARTYLEDGERNAME><PARTYNAME>${xml(ch.buyerName)}</PARTYNAME>${gstTag}${ch.placeOfSupply ? partyStateTag(ch.placeOfSupply) : ""}<PERSISTEDVIEW>Accounting Voucher View</PERSISTEDVIEW><ISINVOICE>No</ISINVOICE><NARRATION>${xml(`CGST Rule 55 Delivery Challan ${ch.challanNumber} (${ch.movementReason}, ${ch.status}) — Provisional Value Rs ${(ch.payablePaise / 100).toFixed(2)}`)}</NARRATION></VOUCHER></TALLYMESSAGE>`;
  });
  const companyVar = params.companyName ? `<STATICVARIABLES><SVCURRENTCOMPANY>${xml(params.companyName)}</SVCURRENTCOMPANY></STATICVARIABLES>` : "";
  return `<?xml version="1.0" encoding="UTF-8"?><ENVELOPE><HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER><BODY><IMPORTDATA><REQUESTDESC><REPORTNAME>Vouchers</REPORTNAME>${companyVar}</REQUESTDESC><REQUESTDATA>${msgs.join("")}</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`;
}
