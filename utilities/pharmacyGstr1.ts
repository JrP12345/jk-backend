import { CommandError } from "../services/CommandReceiptService.ts";
import { locationDateKey } from "./locationTime.ts";

/** Notification No. 12/2024–Central Tax revised the inter-state B2CL threshold from Rs 2.5L to Rs 1,00,000. */
export const GSTR1_B2CL_THRESHOLD_PAISE = 10_000_000;

const GSTIN_PATTERN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const STATE_CODE_PATTERN = /^(0[1-9]|[12][0-9]|3[0-8]|97)$/;

export const GST_STATE_NAMES: Record<string, string> = {
  "01": "Jammu and Kashmir",
  "02": "Himachal Pradesh",
  "03": "Punjab",
  "04": "Chandigarh",
  "05": "Uttarakhand",
  "06": "Haryana",
  "07": "Delhi",
  "08": "Rajasthan",
  "09": "Uttar Pradesh",
  "10": "Bihar",
  "11": "Sikkim",
  "12": "Arunachal Pradesh",
  "13": "Nagaland",
  "14": "Manipur",
  "15": "Mizoram",
  "16": "Tripura",
  "17": "Meghalaya",
  "18": "Assam",
  "19": "West Bengal",
  "20": "Jharkhand",
  "21": "Odisha",
  "22": "Chhattisgarh",
  "23": "Madhya Pradesh",
  "24": "Gujarat",
  "25": "Daman and Diu",
  "26": "Dadra and Nagar Haveli and Daman and Diu",
  "27": "Maharashtra",
  "29": "Karnataka",
  "30": "Goa",
  "31": "Lakshadweep",
  "32": "Kerala",
  "33": "Tamil Nadu",
  "34": "Puducherry",
  "35": "Andaman and Nicobar Islands",
  "36": "Telangana",
  "37": "Andhra Pradesh",
  "38": "Ladakh",
  "97": "Other Territory",
};

const UQC_MAP: Record<string, string> = {
  TAB: "TBS",
  TBS: "TBS",
  STR: "PAC",
  PAC: "PAC",
  PKT: "PAC",
  BOX: "BOX",
  BOT: "BTL",
  BTL: "BTL",
  NOS: "NOS",
  PCS: "PCS",
  UNT: "UNT",
  KGS: "KGS",
  GMS: "GMS",
  MLT: "MLT",
  LTR: "LTR",
  BAG: "BAG",
  BGS: "BAG",
  TUB: "TUB",
  AMP: "OTH",
  VIA: "OTH",
  SYR: "OTH",
  OTH: "OTH",
};

const PHARMA_HSN_MASTER_DESC: Record<string, string> = {
  "3002": "Human or animal blood, antisera, vaccines, toxins",
  "3003": "Medicaments not in measured doses or retail packings",
  "3004": "Medicaments in measured doses or retail packings",
  "3005": "Wadding, gauze, bandages and pharmaceutical dressings",
  "3006": "Pharmaceutical goods specified in Note 4 to Chapter 30",
  "2106": "Food preparations not elsewhere specified (nutraceuticals)",
  "3304": "Beauty, make-up and skin care preparations",
  "3401": "Medicated soaps and organic surface-active washes",
  "3808": "Disinfectants and antiseptics",
  "4015": "Surgical and medical gloves of vulcanised rubber",
  "9018": "Medical, surgical or veterinary instruments and appliances",
  "9021": "Orthopaedic appliances, splints and prosthetics",
};

export function normalizeGstr1Uqc(unitCode?: string | null): string {
  const code = String(unitCode || "").trim().toUpperCase();
  if (!code) return "OTH";
  return UQC_MAP[code] || "OTH";
}

export function pharmaHsnDescription(hsnCode: string, fallbackName?: string): string {
  const clean = String(hsnCode || "").trim();
  const chapter4 = clean.slice(0, 4);
  if (PHARMA_HSN_MASTER_DESC[chapter4]) return PHARMA_HSN_MASTER_DESC[chapter4];
  const rawFallback = String(fallbackName || "Pharmaceutical supply").replace(/[\r\n\t]+/g, " ").trim();
  return (rawFallback || "Pharmaceutical supply").slice(0, 50);
}

export function formatGstr1Date(date: Date | string, timezone: string): string {
  const dt = date instanceof Date ? date : new Date(date);
  if (!Number.isFinite(dt.getTime())) throw new CommandError(409, "GSTR-1 export requires valid document issue dates");
  const key = locationDateKey(dt, timezone); // YYYY-MM-DD
  return `${key.slice(8, 10)}-${key.slice(5, 7)}-${key.slice(0, 4)}`;
}

export function formatGstr1Period(endDateKey: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(endDateKey)) throw new CommandError(400, "Invalid GST filing period end date");
  return `${endDateKey.slice(5, 7)}${endDateKey.slice(0, 4)}`;
}

export function paiseToGstRupees(paise: number | bigint): number {
  const value = typeof paise === "bigint" ? paise : BigInt(paise);
  const abs = value < 0n ? -value : value;
  const str = `${value < 0n ? "-" : ""}${abs / 100n}.${String(abs % 100n).padStart(2, "0")}`;
  return Number(str);
}

export interface Gstr1ItemDetail {
  rt: number;
  txval: number;
  iamt: number;
  camt: number;
  samt: number;
  csamt: number;
}

export interface Gstr1InvoiceEntry {
  inum: string;
  idt: string;
  val: number;
  pos: string;
  rchrg: "N" | "Y";
  inv_typ: "R" | "SEWP" | "SEWOP" | "DE";
  itms: Array<{ num: number; itm_det: Gstr1ItemDetail }>;
}

export interface Gstr1B2bGroup {
  ctin: string;
  inv: Gstr1InvoiceEntry[];
}

export interface Gstr1B2clGroup {
  pos: string;
  inv: Array<{
    inum: string;
    idt: string;
    val: number;
    itms: Array<{ num: number; itm_det: Pick<Gstr1ItemDetail, "rt" | "txval" | "iamt" | "csamt"> }>;
  }>;
}

export interface Gstr1B2csEntry {
  sply_ty: "INTRA" | "INTER";
  pos: string;
  typ: "OE";
  rt: number;
  txval: number;
  iamt: number;
  camt: number;
  samt: number;
  csamt: number;
}

export interface Gstr1CdnrGroup {
  ctin: string;
  nt: Array<{
    ntty: "C" | "D";
    nt_num: string;
    nt_dt: string;
    p_gst: "N" | "Y";
    inum: string;
    idt: string;
    val: number;
    pos: string;
    rchrg: "N" | "Y";
    inv_typ: "R" | "SEWP" | "SEWOP" | "DE";
    itms: Array<{ num: number; itm_det: Gstr1ItemDetail }>;
  }>;
}

export interface Gstr1CdnurEntry {
  typ: "B2CL" | "EXPWP" | "EXPWOP";
  ntty: "C" | "D";
  nt_num: string;
  nt_dt: string;
  p_gst: "N" | "Y";
  inum: string;
  idt: string;
  val: number;
  pos: string;
  itms: Array<{ num: number; itm_det: Pick<Gstr1ItemDetail, "rt" | "txval" | "iamt" | "csamt"> }>;
}

export interface Gstr1HsnEntry {
  num: number;
  hsn_sc: string;
  desc: string;
  uqc: string;
  qty: number;
  val: number;
  txval: number;
  iamt: number;
  camt: number;
  samt: number;
  csamt: number;
  rt: number;
}

export interface Gstr1DocIssueBlock {
  doc_num: number;
  docs: Array<{
    num: number;
    from: string;
    to: string;
    totnum: number;
    cancel: number;
    net_issue: number;
  }>;
}

export interface Gstr1NilEntry {
  sply_ty: "INTRB2B" | "INTRAB2B" | "INTRB2C" | "INTRAB2C";
  expt_amt: number;
  nil_amt: number;
  ngsup_amt: number;
}

/** GSTN GSTR-1 JSON schema v3.2.4 (May 2025+ Phase 3 Table 8 Nil/Exempt/Non-GST + Table 12 B2B/B2C split + Table 13). */
export interface Gstr1JsonPayload {
  gstin: string;
  fp: string;
  gt: number;
  cur_gt: number;
  b2b?: Gstr1B2bGroup[];
  b2cl?: Gstr1B2clGroup[];
  b2cs?: Gstr1B2csEntry[];
  cdnr?: Gstr1CdnrGroup[];
  cdnur?: Gstr1CdnurEntry[];
  nil?: {
    inv: Gstr1NilEntry[];
  };
  hsn: {
    hsn_b2b?: Gstr1HsnEntry[];
    hsn_b2c?: Gstr1HsnEntry[];
  };
  doc_issue?: {
    doc_det: Gstr1DocIssueBlock[];
  };
}

export interface Gstr1SourceLine {
  hsnCode: string;
  description: string;
  unitCode: string;
  quantity: number;
  gstRateBps: number;
  taxTreatment?: string;
  baseAmountPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  utgstPaise: number;
  igstPaise: number;
}

export interface Gstr1SourceInvoice {
  id: string;
  invoiceNumber: string;
  invoiceSeries?: string;
  issuedAt: Date;
  documentVersion: number;
  invoiceType?: string;
  status?: string;
  eInvoiceStatus?: string;
  placeOfSupply?: string;
  isInterstate?: boolean;
  customerName?: string;
  customerGstin?: string;
  reverseCharge?: boolean;
  payablePaise: number;
  baseAmountPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  utgstPaise: number;
  igstPaise: number;
  roundOffPaise: number;
  lines: Gstr1SourceLine[];
}

export interface Gstr1SourceCreditNote {
  id: string;
  creditNoteNumber: string;
  noteKind: "gst_credit_note" | "commercial_credit_note" | "gst_debit_note" | "commercial_debit_note";
  eInvoiceStatus?: string;
  issuedAt: Date;
  sourceInvoiceId: string;
  sourceInvoiceNumber: string;
  sourceIssuedAt: Date;
  sourceInvoiceType?: string;
  sourceDocumentVersion?: number;
  sourcePayablePaise?: number;
  customerGstin?: string;
  placeOfSupply: string;
  isInterstate: boolean;
  payablePaise: number;
  baseAmountPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  utgstPaise: number;
  igstPaise: number;
  roundOffPaise: number;
  lines: Gstr1SourceLine[];
}

export interface Gstr1ReconciliationSummary {
  gstin: string;
  fp: string;
  b2bInvoiceCount: number;
  b2bTaxablePaise: number;
  b2bTaxPaise: number;
  b2bTotalPaise: number;
  b2cInvoiceCount: number;
  b2cTaxablePaise: number;
  b2cTaxPaise: number;
  cdnrCount: number;
  cdnrTaxablePaise: number;
  cdnrTaxPaise: number;
  cdnrDebitCount: number;
  cdnrDebitTaxablePaise: number;
  cdnrDebitTaxPaise: number;
  nilExemptPaise: number;
  commercialExcludedCount: number;
  commercialExcludedPaise: number;
  deliveryChallanCount: number;
  hsnB2bTaxablePaise: number;
  hsnB2bTaxPaise: number;
  hsnB2cTaxablePaise: number;
  hsnB2cTaxPaise: number;
  crossTableBalanced: boolean;
  notes: string[];
}

type RateBucket = {
  rtBps: number;
  txval: bigint;
  iamt: bigint;
  camt: bigint;
  samt: bigint;
};

function groupLinesByRate(lines: Gstr1SourceLine[]): RateBucket[] {
  const byRate = new Map<number, RateBucket>();
  for (const line of lines) {
    const bucket = byRate.get(line.gstRateBps) || {
      rtBps: line.gstRateBps,
      txval: 0n,
      iamt: 0n,
      camt: 0n,
      samt: 0n,
    };
    bucket.txval += BigInt(line.baseAmountPaise);
    bucket.iamt += BigInt(line.igstPaise);
    bucket.camt += BigInt(line.cgstPaise);
    bucket.samt += BigInt(line.sgstPaise + line.utgstPaise);
    byRate.set(line.gstRateBps, bucket);
  }
  return Array.from(byRate.values()).sort((a, b) => a.rtBps - b.rtBps);
}

type HsnBucket = {
  hsn: string;
  uqc: string;
  rtBps: number;
  desc: string;
  qty: number;
  val: bigint;
  txval: bigint;
  iamt: bigint;
  camt: bigint;
  samt: bigint;
};

function addHsnBuckets(
  map: Map<string, HsnBucket>,
  lines: Gstr1SourceLine[],
  sign: 1n | -1n,
) {
  for (const line of lines) {
    const hsn = String(line.hsnCode || "").trim();
    const uqc = normalizeGstr1Uqc(line.unitCode);
    const key = `${hsn}:${uqc}:${line.gstRateBps}`;
    const entry = map.get(key) || {
      hsn,
      uqc,
      rtBps: line.gstRateBps,
      desc: pharmaHsnDescription(hsn, line.description),
      qty: 0,
      val: 0n,
      txval: 0n,
      iamt: 0n,
      camt: 0n,
      samt: 0n,
    };
    const st = BigInt(line.sgstPaise + line.utgstPaise);
    const cg = BigInt(line.cgstPaise);
    const ig = BigInt(line.igstPaise);
    const bx = BigInt(line.baseAmountPaise);
    entry.qty += Number(sign) * line.quantity;
    entry.txval += sign * bx;
    entry.camt += sign * cg;
    entry.samt += sign * st;
    entry.iamt += sign * ig;
    entry.val += sign * (bx + cg + st + ig);
    map.set(key, entry);
  }
}

function finalizeHsnArray(map: Map<string, HsnBucket>, notes: string[], segmentLabel: string): Gstr1HsnEntry[] {
  const rows = Array.from(map.values()).sort((a, b) =>
    a.hsn.localeCompare(b.hsn) || a.uqc.localeCompare(b.uqc) || a.rtBps - b.rtBps,
  );
  const out: Gstr1HsnEntry[] = [];
  for (const row of rows) {
    if (row.qty === 0 && row.txval === 0n && row.iamt === 0n && row.camt === 0n && row.samt === 0n) continue;
    if (row.qty < 0 || row.txval < 0n || row.iamt < 0n || row.camt < 0n || row.samt < 0n) {
      notes.push(`${segmentLabel} HSN ${row.hsn} (${row.rtBps / 100}%) has net negative return balance from an earlier tax period; review manually before GST portal upload.`);
    }
    out.push({
      num: out.length + 1,
      hsn_sc: row.hsn,
      desc: row.desc,
      uqc: row.uqc,
      qty: Math.max(0, row.qty),
      val: paiseToGstRupees(row.val < 0n ? 0n : row.val),
      txval: paiseToGstRupees(row.txval < 0n ? 0n : row.txval),
      iamt: paiseToGstRupees(row.iamt < 0n ? 0n : row.iamt),
      camt: paiseToGstRupees(row.camt < 0n ? 0n : row.camt),
      samt: paiseToGstRupees(row.samt < 0n ? 0n : row.samt),
      csamt: 0,
      rt: Number((row.rtBps / 100).toFixed(2)),
    });
  }
  return out;
}

function seriesPrefix(number: string, explicitSeries?: string): string {
  if (explicitSeries) return explicitSeries;
  const slash = number.lastIndexOf("/");
  if (slash > 0) return number.slice(0, slash + 1);
  return number.replace(/\d+$/, "");
}

function buildDocIssueBlock(
  docNum: number,
  records: Array<{ number: string; series?: string; cancelled?: boolean }>,
): Gstr1DocIssueBlock | null {
  if (!records.length) return null;
  const bySeries = new Map<string, Array<{ number: string; cancelled: boolean }>>();
  for (const rec of records) {
    const prefix = seriesPrefix(rec.number, rec.series);
    const list = bySeries.get(prefix) || [];
    list.push({ number: rec.number, cancelled: Boolean(rec.cancelled) });
    bySeries.set(prefix, list);
  }
  const docs = Array.from(bySeries.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, list], index) => {
      const sorted = [...list].sort((a, b) => a.number.localeCompare(b.number, undefined, { numeric: true }));
      const cancel = sorted.filter(item => item.cancelled).length;
      const totnum = sorted.length;
      return {
        num: index + 1,
        from: sorted[0].number,
        to: sorted[sorted.length - 1].number,
        totnum,
        cancel,
        net_issue: totnum - cancel,
      };
    });
  return { doc_num: docNum, docs };
}

export function buildGstr1Payload(params: {
  sellerGstin?: string | null;
  sellerStateCode?: string | null;
  sellerRegistration?: string | null;
  timezone: string;
  startDate: string;
  endDate: string;
  invoices: Gstr1SourceInvoice[];
  creditNotes: Gstr1SourceCreditNote[];
  challans?: Array<{ challanNumber: string; series?: string; status?: string }>;
}): { payload: Gstr1JsonPayload; reconciliation: Gstr1ReconciliationSummary } {
  const gstin = String(params.sellerGstin || "").trim().toUpperCase();
  if (params.sellerRegistration !== "regular" || !GSTIN_PATTERN.test(gstin)) {
    throw new CommandError(409, "A verified Regular GSTIN branch tax profile is required for GSTR-1 JSON export");
  }
  const sellerState = String(params.sellerStateCode || gstin.slice(0, 2)).trim();
  if (!STATE_CODE_PATTERN.test(sellerState)) {
    throw new CommandError(409, "Valid 2-digit seller state code is required for GSTR-1 export");
  }
  const fp = formatGstr1Period(params.endDate);
  const notes: string[] = [];
  if (params.startDate.slice(0, 7) !== params.endDate.slice(0, 7)) {
    notes.push(`Export period spans ${params.startDate} to ${params.endDate}; filing period 'fp' is set to ${fp}. Select one calendar month for GST portal upload.`);
  }

  const b2bByGstin = new Map<string, Gstr1InvoiceEntry[]>();
  const b2clByPos = new Map<string, Gstr1B2clGroup["inv"]>();
  const b2csMap = new Map<string, { sply_ty: "INTRA" | "INTER"; pos: string; rtBps: number; txval: bigint; iamt: bigint; camt: bigint; samt: bigint }>();
  const nilMap = new Map<Gstr1NilEntry["sply_ty"], { expt: bigint; nil: bigint; ngsup: bigint }>();
  const hsnB2bMap = new Map<string, HsnBucket>();
  const hsnB2cMap = new Map<string, HsnBucket>();

  let b2bInvoiceCount = 0;
  let b2bTaxablePaise = 0n;
  let b2bTaxPaise = 0n;
  let b2bTotalPaise = 0n;
  let b2cInvoiceCount = 0;
  let b2cTaxablePaise = 0n;
  let b2cTaxPaise = 0n;
  let nilB2bPaise = 0n;
  let nilB2cPaise = 0n;

  const isTable8NilLine = (line: Gstr1SourceLine) =>
    line.taxTreatment === "exempt" ||
    line.taxTreatment === "nil_rated" ||
    line.taxTreatment === "non_gst";

  for (const inv of params.invoices) {
    if (inv.status === "cancelled" || inv.eInvoiceStatus === "cancelled") {
      if (inv.eInvoiceStatus === "cancelled" && inv.status !== "cancelled") {
        notes.push(`Invoice ${inv.invoiceNumber} has a cancelled IRN and is excluded from GSTR-1 outward supply tables (counted under Table 13 cancelled).`);
      }
      continue;
    }
    const pos = String(inv.placeOfSupply || sellerState).trim();
    if (!STATE_CODE_PATTERN.test(pos)) {
      throw new CommandError(409, `Invoice ${inv.invoiceNumber} has an invalid place of supply state code`);
    }
    if (!inv.lines.length) {
      throw new CommandError(409, `Invoice ${inv.invoiceNumber} is missing tax line evidence`);
    }
    const allLineRates = groupLinesByRate(inv.lines);
    const invTaxSum = BigInt(inv.cgstPaise + inv.sgstPaise + inv.utgstPaise + inv.igstPaise);
    const lineBaseSum = allLineRates.reduce((s, r) => s + r.txval, 0n);
    const lineTaxSum = allLineRates.reduce((s, r) => s + r.iamt + r.camt + r.samt, 0n);
    if (lineBaseSum !== BigInt(inv.baseAmountPaise) || lineTaxSum !== invTaxSum) {
      throw new CommandError(409, `Invoice ${inv.invoiceNumber} line tax breakdown does not reconcile with invoice totals`);
    }

    const buyerGstin = String(inv.customerGstin || "").trim().toUpperCase();
    const isRegisteredB2b = inv.documentVersion === 4 && GSTIN_PATTERN.test(buyerGstin);
    const isInter: boolean = pos !== sellerState || Boolean(inv.isInterstate);

    const nilLines = inv.lines.filter(isTable8NilLine);
    const taxableOrZeroLines = inv.lines.filter(l => !isTable8NilLine(l));

    if (nilLines.length > 0) {
      const sply_ty: Gstr1NilEntry["sply_ty"] = isRegisteredB2b
        ? (isInter ? "INTRB2B" : "INTRAB2B")
        : (isInter ? "INTRB2C" : "INTRAB2C");
      const nilAgg = nilMap.get(sply_ty) || { expt: 0n, nil: 0n, ngsup: 0n };
      for (const nl of nilLines) {
        const amt = BigInt(nl.baseAmountPaise);
        if (nl.taxTreatment === "exempt") nilAgg.expt += amt;
        else if (nl.taxTreatment === "non_gst") nilAgg.ngsup += amt;
        else nilAgg.nil += amt;
        if (isRegisteredB2b) nilB2bPaise += amt;
        else nilB2cPaise += amt;
      }
      nilMap.set(sply_ty, nilAgg);
    }

    const taxableLineRates = groupLinesByRate(taxableOrZeroLines);
    const taxableLinesBasePaise = taxableLineRates.reduce((s, r) => s + r.txval, 0n);
    const taxableLinesTaxPaise = taxableLineRates.reduce((s, r) => s + r.iamt + r.camt + r.samt, 0n);

    if (isRegisteredB2b) {
      if (taxableOrZeroLines.length > 0) {
        const b2bValPaise = nilLines.length === 0 ? inv.payablePaise : Number(taxableLinesBasePaise + taxableLinesTaxPaise);
        b2bInvoiceCount++;
        b2bTaxablePaise += taxableLinesBasePaise;
        b2bTaxPaise += taxableLinesTaxPaise;
        b2bTotalPaise += BigInt(b2bValPaise);

        const list = b2bByGstin.get(buyerGstin) || [];
        list.push({
          inum: inv.invoiceNumber,
          idt: formatGstr1Date(inv.issuedAt, params.timezone),
          val: paiseToGstRupees(b2bValPaise),
          pos,
          rchrg: inv.reverseCharge ? "Y" : "N",
          inv_typ: inv.invoiceType === "SEZ" ? (taxableLinesTaxPaise > 0n ? "SEWP" : "SEWOP") : inv.invoiceType === "DE" ? "DE" : "R",
          itms: taxableLineRates.map((bucket, idx) => ({
            num: idx + 1,
            itm_det: {
              rt: Number((bucket.rtBps / 100).toFixed(2)),
              txval: paiseToGstRupees(bucket.txval),
              iamt: paiseToGstRupees(bucket.iamt),
              camt: paiseToGstRupees(bucket.camt),
              samt: paiseToGstRupees(bucket.samt),
              csamt: 0,
            },
          })),
        });
        b2bByGstin.set(buyerGstin, list);
      }
      addHsnBuckets(hsnB2bMap, inv.lines, 1n);
    } else {
      if (taxableOrZeroLines.length > 0) {
        b2cInvoiceCount++;
        b2cTaxablePaise += taxableLinesBasePaise;
        b2cTaxPaise += taxableLinesTaxPaise;

        const sply_ty: "INTRA" | "INTER" = isInter ? "INTER" : "INTRA";
        const taxableValPaise = nilLines.length === 0 ? inv.payablePaise : Number(taxableLinesBasePaise + taxableLinesTaxPaise);
        if (sply_ty === "INTER" && taxableValPaise > GSTR1_B2CL_THRESHOLD_PAISE) {
          const list = b2clByPos.get(pos) || [];
          list.push({
            inum: inv.invoiceNumber,
            idt: formatGstr1Date(inv.issuedAt, params.timezone),
            val: paiseToGstRupees(taxableValPaise),
            itms: taxableLineRates.map((bucket, idx) => ({
              num: idx + 1,
              itm_det: {
                rt: Number((bucket.rtBps / 100).toFixed(2)),
                txval: paiseToGstRupees(bucket.txval),
                iamt: paiseToGstRupees(bucket.iamt),
                csamt: 0,
              },
            })),
          });
          b2clByPos.set(pos, list);
        } else {
          for (const bucket of taxableLineRates) {
            const key = `${sply_ty}:${pos}:${bucket.rtBps}`;
            const agg = b2csMap.get(key) || {
              sply_ty,
              pos,
              rtBps: bucket.rtBps,
              txval: 0n,
              iamt: 0n,
              camt: 0n,
              samt: 0n,
            };
            agg.txval += bucket.txval;
            agg.iamt += bucket.iamt;
            agg.camt += bucket.camt;
            agg.samt += bucket.samt;
            b2csMap.set(key, agg);
          }
        }
      }
      addHsnBuckets(hsnB2cMap, inv.lines, 1n);
    }
  }

  const cdnrByGstin = new Map<string, Gstr1CdnrGroup["nt"]>();
  const cdnurList: Gstr1CdnurEntry[] = [];
  let cdnrCount = 0;
  let cdnrTaxablePaise = 0n;
  let cdnrTaxPaise = 0n;
  let cdnrDebitCount = 0;
  let cdnrDebitTaxablePaise = 0n;
  let cdnrDebitTaxPaise = 0n;
  let commercialExcludedCount = 0;
  let commercialExcludedPaise = 0n;
  let b2cCreditTaxablePaise = 0n;
  let b2cCreditTaxPaise = 0n;
  let b2cDebitTaxablePaise = 0n;
  let b2cDebitTaxPaise = 0n;

  for (const cn of params.creditNotes) {
    if (cn.eInvoiceStatus === "cancelled") {
      continue;
    }
    if (cn.noteKind === "commercial_credit_note" || cn.noteKind === "commercial_debit_note") {
      commercialExcludedCount++;
      commercialExcludedPaise += BigInt(cn.payablePaise);
      continue;
    }
    const isDebit = cn.noteKind === "gst_debit_note";
    const ntty: "C" | "D" = isDebit ? "D" : "C";
    const sign: 1n | -1n = isDebit ? 1n : -1n;
    const lineRates = groupLinesByRate(cn.lines);
    const cnTaxSum = BigInt(cn.cgstPaise + cn.sgstPaise + cn.utgstPaise + cn.igstPaise);
    const lineBaseSum = lineRates.reduce((s, r) => s + r.txval, 0n);
    const lineTaxSum = lineRates.reduce((s, r) => s + r.iamt + r.camt + r.samt, 0n);
    if (lineBaseSum !== BigInt(cn.baseAmountPaise) || lineTaxSum !== cnTaxSum) {
      throw new CommandError(409, `${isDebit ? "Debit" : "Credit"} note ${cn.creditNoteNumber} lines do not reconcile with GST note totals`);
    }

    const buyerGstin = String(cn.customerGstin || "").trim().toUpperCase();
    const pos = String(cn.placeOfSupply || sellerState).trim();
    const isRegisteredB2b = cn.sourceDocumentVersion === 4 && GSTIN_PATTERN.test(buyerGstin);

    if (isRegisteredB2b) {
      if (isDebit) {
        cdnrDebitCount++;
        cdnrDebitTaxablePaise += BigInt(cn.baseAmountPaise);
        cdnrDebitTaxPaise += cnTaxSum;
      } else {
        cdnrCount++;
        cdnrTaxablePaise += BigInt(cn.baseAmountPaise);
        cdnrTaxPaise += cnTaxSum;
      }

      const list = cdnrByGstin.get(buyerGstin) || [];
      list.push({
        ntty,
        nt_num: cn.creditNoteNumber,
        nt_dt: formatGstr1Date(cn.issuedAt, params.timezone),
        p_gst: "N",
        inum: cn.sourceInvoiceNumber,
        idt: formatGstr1Date(cn.sourceIssuedAt, params.timezone),
        val: paiseToGstRupees(cn.payablePaise),
        pos,
        rchrg: "N",
        inv_typ: cn.sourceInvoiceType === "SEZ" ? (cnTaxSum > 0n ? "SEWP" : "SEWOP") : "R",
        itms: lineRates.map((bucket, idx) => ({
          num: idx + 1,
          itm_det: {
            rt: Number((bucket.rtBps / 100).toFixed(2)),
            txval: paiseToGstRupees(bucket.txval),
            iamt: paiseToGstRupees(bucket.iamt),
            camt: paiseToGstRupees(bucket.camt),
            samt: paiseToGstRupees(bucket.samt),
            csamt: 0,
          },
        })),
      });
      cdnrByGstin.set(buyerGstin, list);
      addHsnBuckets(hsnB2bMap, cn.lines, sign);
    } else {
      if (isDebit) {
        b2cDebitTaxablePaise += BigInt(cn.baseAmountPaise);
        b2cDebitTaxPaise += cnTaxSum;
      } else {
        b2cCreditTaxablePaise += BigInt(cn.baseAmountPaise);
        b2cCreditTaxPaise += cnTaxSum;
      }
      const sply_ty: "INTRA" | "INTER" = pos !== sellerState || cn.isInterstate ? "INTER" : "INTRA";
      if (sply_ty === "INTER" && (cn.sourcePayablePaise ?? 0) > GSTR1_B2CL_THRESHOLD_PAISE) {
        cdnurList.push({
          typ: "B2CL",
          ntty,
          nt_num: cn.creditNoteNumber,
          nt_dt: formatGstr1Date(cn.issuedAt, params.timezone),
          p_gst: "N",
          inum: cn.sourceInvoiceNumber,
          idt: formatGstr1Date(cn.sourceIssuedAt, params.timezone),
          val: paiseToGstRupees(cn.payablePaise),
          pos,
          itms: lineRates.map((bucket, idx) => ({
            num: idx + 1,
            itm_det: {
              rt: Number((bucket.rtBps / 100).toFixed(2)),
              txval: paiseToGstRupees(bucket.txval),
              iamt: paiseToGstRupees(bucket.iamt),
              csamt: 0,
            },
          })),
        });
      } else {
        for (const bucket of lineRates) {
          const key = `${sply_ty}:${pos}:${bucket.rtBps}`;
          const agg = b2csMap.get(key) || {
            sply_ty,
            pos,
            rtBps: bucket.rtBps,
            txval: 0n,
            iamt: 0n,
            camt: 0n,
            samt: 0n,
          };
          agg.txval += sign * bucket.txval;
          agg.iamt += sign * bucket.iamt;
          agg.camt += sign * bucket.camt;
          agg.samt += sign * bucket.samt;
          b2csMap.set(key, agg);
        }
      }
      addHsnBuckets(hsnB2cMap, cn.lines, sign);
    }
  }

  const b2b: Gstr1B2bGroup[] = Array.from(b2bByGstin.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([ctin, inv]) => ({
      ctin,
      inv: [...inv].sort((a, b) => a.inum.localeCompare(b.inum)),
    }));

  const b2cl: Gstr1B2clGroup[] = Array.from(b2clByPos.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([pos, inv]) => ({
      pos,
      inv: [...inv].sort((a, b) => a.inum.localeCompare(b.inum)),
    }));

  const b2cs: Gstr1B2csEntry[] = Array.from(b2csMap.values())
    .filter(row => row.txval !== 0n || row.iamt !== 0n || row.camt !== 0n || row.samt !== 0n)
    .sort((a, b) => a.pos.localeCompare(b.pos) || a.sply_ty.localeCompare(b.sply_ty) || a.rtBps - b.rtBps)
    .map(row => ({
      sply_ty: row.sply_ty,
      pos: row.pos,
      typ: "OE" as const,
      rt: Number((row.rtBps / 100).toFixed(2)),
      txval: paiseToGstRupees(row.txval),
      iamt: paiseToGstRupees(row.iamt),
      camt: paiseToGstRupees(row.camt),
      samt: paiseToGstRupees(row.samt),
      csamt: 0,
    }));

  const cdnr: Gstr1CdnrGroup[] = Array.from(cdnrByGstin.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([ctin, nt]) => ({
      ctin,
      nt: [...nt].sort((a, b) => a.nt_num.localeCompare(b.nt_num)),
    }));

  const hsnB2b = finalizeHsnArray(hsnB2bMap, notes, "B2B");
  const hsnB2c = finalizeHsnArray(hsnB2cMap, notes, "B2C");

  const docDet: Gstr1DocIssueBlock[] = [];
  const invDoc = buildDocIssueBlock(
    1,
    params.invoices.map(i => ({
      number: i.invoiceNumber,
      series: i.invoiceSeries,
      cancelled: i.status === "cancelled" || i.eInvoiceStatus === "cancelled",
    })),
  );
  if (invDoc) docDet.push(invDoc);
  const dnDoc = buildDocIssueBlock(
    4,
    params.creditNotes
      .filter(cn => cn.noteKind === "gst_debit_note")
      .map(cn => ({ number: cn.creditNoteNumber, cancelled: cn.eInvoiceStatus === "cancelled" })),
  );
  if (dnDoc) docDet.push(dnDoc);
  const cnDoc = buildDocIssueBlock(
    5,
    params.creditNotes
      .filter(cn => cn.noteKind === "gst_credit_note")
      .map(cn => ({ number: cn.creditNoteNumber, cancelled: cn.eInvoiceStatus === "cancelled" })),
  );
  if (cnDoc) docDet.push(cnDoc);
  const deliveryChallanList = params.challans || [];
  if (deliveryChallanList.length) {
    const dcDoc = buildDocIssueBlock(
      10,
      deliveryChallanList.map(ch => ({
        number: ch.challanNumber,
        series: ch.series,
        cancelled: ch.status === "returned",
      })),
    );
    if (dcDoc) docDet.push(dcDoc);
  }

  const nilInv: Gstr1NilEntry[] = (["INTRB2B", "INTRAB2B", "INTRB2C", "INTRAB2C"] as const)
    .filter(sply_ty => {
      const row = nilMap.get(sply_ty);
      return Boolean(row && (row.expt > 0n || row.nil > 0n || row.ngsup > 0n));
    })
    .map(sply_ty => {
      const row = nilMap.get(sply_ty)!;
      return {
        sply_ty,
        expt_amt: paiseToGstRupees(row.expt),
        nil_amt: paiseToGstRupees(row.nil),
        ngsup_amt: paiseToGstRupees(row.ngsup),
      };
    });

  const curGt = paiseToGstRupees(b2bTaxablePaise + b2cTaxablePaise + nilB2bPaise + nilB2cPaise);
  const payload: Gstr1JsonPayload = {
    gstin,
    fp,
    gt: curGt,
    cur_gt: curGt,
    ...(b2b.length ? { b2b } : {}),
    ...(b2cl.length ? { b2cl } : {}),
    ...(b2cs.length ? { b2cs } : {}),
    ...(cdnr.length ? { cdnr } : {}),
    ...(cdnurList.length ? { cdnur: cdnurList } : {}),
    ...(nilInv.length ? { nil: { inv: nilInv } } : {}),
    hsn: {
      ...(hsnB2b.length ? { hsn_b2b: hsnB2b } : {}),
      ...(hsnB2c.length ? { hsn_b2c: hsnB2c } : {}),
    },
    ...(docDet.length ? { doc_issue: { doc_det: docDet } } : {}),
  };

  const sumHsnMap = (map: Map<string, HsnBucket>) => {
    let tx = 0n;
    let tax = 0n;
    for (const v of map.values()) {
      tx += v.txval;
      tax += v.iamt + v.camt + v.samt;
    }
    return { tx, tax };
  };
  const hsnB2bSum = sumHsnMap(hsnB2bMap);
  const hsnB2cSum = sumHsnMap(hsnB2cMap);
  const crossTableBalanced =
    hsnB2bSum.tx === b2bTaxablePaise + nilB2bPaise - cdnrTaxablePaise + cdnrDebitTaxablePaise &&
    hsnB2bSum.tax === b2bTaxPaise - cdnrTaxPaise + cdnrDebitTaxPaise &&
    hsnB2cSum.tx === b2cTaxablePaise + nilB2cPaise - b2cCreditTaxablePaise + b2cDebitTaxablePaise &&
    hsnB2cSum.tax === b2cTaxPaise - b2cCreditTaxPaise + b2cDebitTaxPaise;

  if (!crossTableBalanced) {
    throw new CommandError(409, "GSTR-1 Table 12 HSN totals do not reconcile with B2B/B2C/Debit/Credit Note totals");
  }

  return {
    payload,
    reconciliation: {
      gstin,
      fp,
      b2bInvoiceCount,
      b2bTaxablePaise: Number(b2bTaxablePaise),
      b2bTaxPaise: Number(b2bTaxPaise),
      b2bTotalPaise: Number(b2bTotalPaise),
      b2cInvoiceCount,
      b2cTaxablePaise: Number(b2cTaxablePaise),
      b2cTaxPaise: Number(b2cTaxPaise),
      cdnrCount,
      cdnrTaxablePaise: Number(cdnrTaxablePaise),
      cdnrTaxPaise: Number(cdnrTaxPaise),
      cdnrDebitCount,
      cdnrDebitTaxablePaise: Number(cdnrDebitTaxablePaise),
      cdnrDebitTaxPaise: Number(cdnrDebitTaxPaise),
      nilExemptPaise: Number(nilB2bPaise + nilB2cPaise),
      commercialExcludedCount,
      commercialExcludedPaise: Number(commercialExcludedPaise),
      deliveryChallanCount: deliveryChallanList.length,
      hsnB2bTaxablePaise: Number(hsnB2bSum.tx),
      hsnB2bTaxPaise: Number(hsnB2bSum.tax),
      hsnB2cTaxablePaise: Number(hsnB2cSum.tx),
      hsnB2cTaxPaise: Number(hsnB2cSum.tax),
      crossTableBalanced,
      notes,
    },
  };
}
