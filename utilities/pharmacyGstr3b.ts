import { CommandError } from "../services/CommandReceiptService.ts";
import { GST_STATE_NAMES, formatGstr1Period, paiseToGstRupees, type Gstr1SourceCreditNote, type Gstr1SourceInvoice } from "./pharmacyGstr1.ts";

export interface Gstr3bTaxBucketsPaise {
  taxablePaise: number;
  igstPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  utgstPaise: number;
  cessPaise: number;
}

export interface TaxHeadsPaise {
  igstPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  utgstPaise: number;
  cessPaise: number;
}

export interface Gstr3bItcSourceItem {
  id: string;
  entryKind: string;
  direction: "credit" | "reversal";
  taxablePaise: number;
  igstPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  utgstPaise: number;
  totalTaxPaise: number;
  reverseCharge?: boolean;
  gstr2bStatus?: string;
  sectionRef?: string;
}

export interface Gstr3bInwardPurchaseSource {
  id: string;
  supplierGstin?: string;
  supplierStateCode?: string;
  recipientStateCode?: string;
  supplierRegistration?: string;
  reverseCharge?: boolean;
  taxablePaise: number;
  igstPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  utgstPaise: number;
  exemptNilNonGstPaise: number;
}

export interface Rule88aSetOffResult {
  forwardLiability: TaxHeadsPaise;
  rcmCashLiability: TaxHeadsPaise;
  openingCreditLedger: TaxHeadsPaise;
  periodNetItc: TaxHeadsPaise;
  availableCreditPool: TaxHeadsPaise;
  itcUtilized: {
    igstPaidByIgst: number;
    igstPaidByCgst: number;
    igstPaidBySgstUtgst: number;
    cgstPaidByIgst: number;
    cgstPaidByCgst: number;
    sgstUtgstPaidByIgst: number;
    sgstUtgstPaidBySgstUtgst: number;
    cessPaidByCess: number;
    totalItcUtilizedPaise: number;
  };
  cashPayableForward: TaxHeadsPaise;
  cashPayableTotal: TaxHeadsPaise;
  closingCreditLedger: TaxHeadsPaise;
  setOffPolicyNote: string;
}

const emptyHeads = (): TaxHeadsPaise => ({
  igstPaise: 0,
  cgstPaise: 0,
  sgstPaise: 0,
  utgstPaise: 0,
  cessPaise: 0,
});

const emptyBucket = (): Gstr3bTaxBucketsPaise => ({
  taxablePaise: 0,
  igstPaise: 0,
  cgstPaise: 0,
  sgstPaise: 0,
  utgstPaise: 0,
  cessPaise: 0,
});

function safe(v: bigint): number {
  if (v < BigInt(-Number.MAX_SAFE_INTEGER) || v > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new CommandError(409, "GSTR-3B numeric totals exceed safe integer bounds");
  }
  return Number(v);
}

/**
 * Exact statutory Electronic Credit Ledger offset (CGST Act Sec 49(5) + CGST Rule 88A):
 * 1) IGST ITC MUST be exhausted completely before using CGST or SGST/UTGST ITC:
 *    IGST ITC -> IGST liability first, then CGST liability, then SGST/UTGST liability.
 * 2) CGST ITC -> CGST liability, then remaining IGST liability (cannot set off SGST/UTGST).
 * 3) SGST/UTGST ITC -> SGST/UTGST liability, then remaining IGST liability (cannot set off CGST).
 * 4) Reverse Charge (Sec 9(3)/9(4)) liability MUST be paid in cash only (Sec 49(4)).
 */
export function computeSec49Rule88aOffset(params: {
  forwardLiability: Partial<TaxHeadsPaise>;
  rcmCashLiability?: Partial<TaxHeadsPaise>;
  openingCreditLedger?: Partial<TaxHeadsPaise>;
  periodNetItc: Partial<TaxHeadsPaise>;
}): Rule88aSetOffResult {
  const fwd: TaxHeadsPaise = { ...emptyHeads(), ...params.forwardLiability };
  const rcm: TaxHeadsPaise = { ...emptyHeads(), ...params.rcmCashLiability };
  const open: TaxHeadsPaise = { ...emptyHeads(), ...params.openingCreditLedger };
  const net: TaxHeadsPaise = { ...emptyHeads(), ...params.periodNetItc };

  // Clamping negative period net liability / ITC to zero at Electronic Credit/Cash payment tier
  const availIgst = Math.max(0, open.igstPaise + net.igstPaise);
  const availCgst = Math.max(0, open.cgstPaise + net.cgstPaise);
  const availState = Math.max(0, open.sgstPaise + open.utgstPaise + net.sgstPaise + net.utgstPaise);
  const availCess = Math.max(0, open.cessPaise + net.cessPaise);

  let remLiabIgst = Math.max(0, fwd.igstPaise);
  let remLiabCgst = Math.max(0, fwd.cgstPaise);
  let remLiabState = Math.max(0, fwd.sgstPaise + fwd.utgstPaise);
  const remLiabCess = Math.max(0, fwd.cessPaise);

  // Step 1: Exhaust IGST credit first: IGST liability first, then Circular 98/2019-GST optimal split across CGST & SGST/UTGST
  let remIgstItc = availIgst;
  const igstPaidByIgst = Math.min(remIgstItc, remLiabIgst);
  remIgstItc -= igstPaidByIgst;
  remLiabIgst -= igstPaidByIgst;

  let cgstPaidByIgst = 0;
  let sgstUtgstPaidByIgst = 0;
  if (remIgstItc > 0 && (remLiabCgst > 0 || remLiabState > 0)) {
    const cgstShortfall = Math.max(0, remLiabCgst - availCgst);
    const stateShortfall = Math.max(0, remLiabState - availState);
    const totalShortfall = cgstShortfall + stateShortfall;
    if (totalShortfall > 0) {
      if (remIgstItc >= totalShortfall) {
        cgstPaidByIgst += cgstShortfall;
        sgstUtgstPaidByIgst += stateShortfall;
        remIgstItc -= totalShortfall;
      } else {
        const toCgst = Math.min(cgstShortfall, Math.round((remIgstItc * cgstShortfall) / totalShortfall));
        const toState = Math.min(stateShortfall, remIgstItc - toCgst);
        const remFill = remIgstItc - toCgst - toState;
        const extraCgst = Math.min(cgstShortfall - toCgst, remFill);
        const extraState = Math.min(stateShortfall - toState, remFill - extraCgst);
        cgstPaidByIgst += toCgst + extraCgst;
        sgstUtgstPaidByIgst += toState + extraState;
        remIgstItc -= toCgst + extraCgst + toState + extraState;
      }
    }
    if (remIgstItc > 0) {
      const remCgstAfter = remLiabCgst - cgstPaidByIgst;
      const remStateAfter = remLiabState - sgstUtgstPaidByIgst;
      const half = Math.floor(remIgstItc / 2);
      const addCgst = Math.min(remCgstAfter, half + (remIgstItc % 2));
      const addState = Math.min(remStateAfter, remIgstItc - addCgst);
      const spillCgst = Math.min(remCgstAfter - addCgst, remIgstItc - addCgst - addState);
      cgstPaidByIgst += addCgst + spillCgst;
      sgstUtgstPaidByIgst += addState;
      remIgstItc -= addCgst + spillCgst + addState;
    }
    remLiabCgst -= cgstPaidByIgst;
    remLiabState -= sgstUtgstPaidByIgst;
  }

  // Step 2: CGST credit only usable once IGST credit is fully exhausted
  let remCgstItc = availCgst;
  let cgstPaidByCgst = 0;
  let igstPaidByCgst = 0;
  if (remIgstItc === 0) {
    cgstPaidByCgst = Math.min(remCgstItc, remLiabCgst);
    remCgstItc -= cgstPaidByCgst;
    remLiabCgst -= cgstPaidByCgst;

    igstPaidByCgst = Math.min(remCgstItc, remLiabIgst);
    remCgstItc -= igstPaidByCgst;
    remLiabIgst -= igstPaidByCgst;
  }

  // Step 3: SGST/UTGST credit only usable once IGST credit is fully exhausted
  let remStateItc = availState;
  let sgstUtgstPaidBySgstUtgst = 0;
  let igstPaidBySgstUtgst = 0;
  if (remIgstItc === 0) {
    sgstUtgstPaidBySgstUtgst = Math.min(remStateItc, remLiabState);
    remStateItc -= sgstUtgstPaidBySgstUtgst;
    remLiabState -= sgstUtgstPaidBySgstUtgst;

    igstPaidBySgstUtgst = Math.min(remStateItc, remLiabIgst);
    remStateItc -= igstPaidBySgstUtgst;
    remLiabIgst -= igstPaidBySgstUtgst;
  }

  const cessPaidByCess = Math.min(availCess, remLiabCess);
  const remCessItc = availCess - cessPaidByCess;
  const remLiabCessCash = remLiabCess - cessPaidByCess;

  const useUt = fwd.utgstPaise > 0 || net.utgstPaise > 0 || open.utgstPaise > 0;
  const cashPayableForward: TaxHeadsPaise = {
    igstPaise: remLiabIgst,
    cgstPaise: remLiabCgst,
    sgstPaise: useUt ? 0 : remLiabState,
    utgstPaise: useUt ? remLiabState : 0,
    cessPaise: remLiabCessCash,
  };

  const cashPayableTotal: TaxHeadsPaise = {
    igstPaise: cashPayableForward.igstPaise + Math.max(0, rcm.igstPaise),
    cgstPaise: cashPayableForward.cgstPaise + Math.max(0, rcm.cgstPaise),
    sgstPaise: cashPayableForward.sgstPaise + Math.max(0, rcm.sgstPaise),
    utgstPaise: cashPayableForward.utgstPaise + Math.max(0, rcm.utgstPaise),
    cessPaise: cashPayableForward.cessPaise + Math.max(0, rcm.cessPaise),
  };

  const closingCreditLedger: TaxHeadsPaise = {
    igstPaise: remIgstItc,
    cgstPaise: remCgstItc,
    sgstPaise: useUt ? 0 : remStateItc,
    utgstPaise: useUt ? remStateItc : 0,
    cessPaise: remCessItc,
  };

  return {
    forwardLiability: fwd,
    rcmCashLiability: rcm,
    openingCreditLedger: open,
    periodNetItc: net,
    availableCreditPool: {
      igstPaise: availIgst,
      cgstPaise: availCgst,
      sgstPaise: useUt ? 0 : availState,
      utgstPaise: useUt ? availState : 0,
      cessPaise: availCess,
    },
    itcUtilized: {
      igstPaidByIgst,
      igstPaidByCgst,
      igstPaidBySgstUtgst,
      cgstPaidByIgst,
      cgstPaidByCgst,
      sgstUtgstPaidByIgst,
      sgstUtgstPaidBySgstUtgst,
      cessPaidByCess,
      totalItcUtilizedPaise:
        igstPaidByIgst +
        igstPaidByCgst +
        igstPaidBySgstUtgst +
        cgstPaidByIgst +
        cgstPaidByCgst +
        sgstUtgstPaidByIgst +
        sgstUtgstPaidBySgstUtgst +
        cessPaidByCess,
    },
    cashPayableForward,
    cashPayableTotal,
    closingCreditLedger,
    setOffPolicyNote:
      "CGST Sec 49(5) & Rule 88A applied: IGST ITC exhausted first (IGST -> CGST -> SGST/UTGST), then CGST ITC (CGST -> IGST) and SGST/UTGST ITC (SGST/UTGST -> IGST). Reverse charge tax payable strictly in cash.",
  };
}

export function buildGstr3bPreparationPayload(params: {
  gstin: string;
  sellerStateCode: string;
  sellerRegistration: string;
  startDate: string;
  endDate: string;
  outwardInvoices: Gstr1SourceInvoice[];
  outwardCreditDebitNotes: Gstr1SourceCreditNote[];
  itcEntries: Gstr3bItcSourceItem[];
  purchases: Gstr3bInwardPurchaseSource[];
  openingCreditLedger?: Partial<TaxHeadsPaise>;
}) {
  if (params.sellerRegistration !== "regular") {
    throw new CommandError(409, "GSTR-3B preparation applies only to Regular GST registered branches");
  }
  const fp = formatGstr1Period(params.endDate);
  const sellerState = String(params.sellerStateCode || "").trim();

  const aOutwardTaxable = emptyBucket();
  const bOutwardZeroRated = emptyBucket();
  const cOutwardNilExempt = emptyBucket();
  const dInwardRcm = emptyBucket();
  const eNonGstOutward = emptyBucket();

  const table3_2Map = new Map<
    string,
    {
      placeOfSupplyCode: string;
      placeOfSupplyName: string;
      unregisteredInterstate: { taxablePaise: bigint; igstPaise: bigint };
      compositionTaxable: { taxablePaise: bigint; igstPaise: bigint };
      uinTaxable: { taxablePaise: bigint; igstPaise: bigint };
    }
  >();

  const addBucket = (target: Gstr3bTaxBucketsPaise, sign: 1 | -1, line: { taxablePaise: number; igstPaise: number; cgstPaise: number; sgstPaise: number; utgstPaise: number }) => {
    target.taxablePaise += sign * line.taxablePaise;
    target.igstPaise += sign * line.igstPaise;
    target.cgstPaise += sign * line.cgstPaise;
    target.sgstPaise += sign * line.sgstPaise;
    target.utgstPaise += sign * line.utgstPaise;
  };

  const track32 = (pos: string, isComposition: boolean, sign: 1 | -1, taxable: number, igst: number) => {
    if (!pos || pos === sellerState) return;
    const entry = table3_2Map.get(pos) || {
      placeOfSupplyCode: pos,
      placeOfSupplyName: GST_STATE_NAMES[pos] || `State ${pos}`,
      unregisteredInterstate: { taxablePaise: 0n, igstPaise: 0n },
      compositionTaxable: { taxablePaise: 0n, igstPaise: 0n },
      uinTaxable: { taxablePaise: 0n, igstPaise: 0n },
    };
    const slot = isComposition ? entry.compositionTaxable : entry.unregisteredInterstate;
    slot.taxablePaise += BigInt(sign * taxable);
    slot.igstPaise += BigInt(sign * igst);
    table3_2Map.set(pos, entry);
  };

  for (const inv of params.outwardInvoices) {
    if (inv.status === "cancelled" || inv.eInvoiceStatus === "cancelled") continue;
    const pos = String(inv.placeOfSupply || sellerState).trim();
    const isInter = pos !== sellerState || Boolean(inv.isInterstate);
    const hasGstin = Boolean(inv.customerGstin && inv.customerGstin.trim().length === 15);
    const isZeroRated = inv.invoiceType === "SEZ" || inv.invoiceType === "EXPORT";

    for (const line of inv.lines) {
      const treat = line.taxTreatment || (line.gstRateBps > 0 ? "taxable" : "nil_rated");
      const vals = {
        taxablePaise: line.baseAmountPaise,
        igstPaise: line.igstPaise,
        cgstPaise: line.cgstPaise,
        sgstPaise: line.sgstPaise,
        utgstPaise: line.utgstPaise,
      };
      if (treat === "non_gst") {
        addBucket(eNonGstOutward, 1, vals);
      } else if (treat === "exempt" || treat === "nil_rated") {
        addBucket(cOutwardNilExempt, 1, vals);
      } else if (isZeroRated) {
        addBucket(bOutwardZeroRated, 1, vals);
      } else {
        addBucket(aOutwardTaxable, 1, vals);
        if (isInter && !hasGstin) {
          track32(pos, false, 1, vals.taxablePaise, vals.igstPaise);
        }
      }
    }
  }

  for (const note of params.outwardCreditDebitNotes) {
    if (note.eInvoiceStatus === "cancelled") continue;
    if (note.noteKind === "commercial_credit_note" || note.noteKind === "commercial_debit_note") continue;
    const sign: 1 | -1 = note.noteKind === "gst_debit_note" ? 1 : -1;
    const pos = String(note.placeOfSupply || sellerState).trim();
    const isInter = pos !== sellerState || Boolean(note.isInterstate);
    const hasGstin = Boolean(note.customerGstin && note.customerGstin.trim().length === 15);
    const isZeroRated = note.sourceInvoiceType === "SEZ" || note.sourceInvoiceType === "EXPORT";
    for (const line of note.lines) {
      const treat = line.taxTreatment || (line.gstRateBps > 0 ? "taxable" : "nil_rated");
      const vals = {
        taxablePaise: line.baseAmountPaise,
        igstPaise: line.igstPaise,
        cgstPaise: line.cgstPaise,
        sgstPaise: line.sgstPaise,
        utgstPaise: line.utgstPaise,
      };
      if (treat === "non_gst") {
        addBucket(eNonGstOutward, sign, vals);
      } else if (treat === "exempt" || treat === "nil_rated") {
        addBucket(cOutwardNilExempt, sign, vals);
      } else if (isZeroRated) {
        addBucket(bOutwardZeroRated, sign, vals);
      } else {
        addBucket(aOutwardTaxable, sign, vals);
        if (isInter && !hasGstin) {
          track32(pos, false, sign, vals.taxablePaise, vals.igstPaise);
        }
      }
    }
  }

  // Table 3.1(d) Inward supplies liable to Reverse Charge + Table 5 Exempt/Nil/Non-GST Inward
  let table5InterPaise = 0n;
  let table5IntraPaise = 0n;
  let table5NonGstPaise = 0n;
  for (const p of params.purchases) {
    if (p.reverseCharge) {
      addBucket(dInwardRcm, 1, {
        taxablePaise: p.taxablePaise,
        igstPaise: p.igstPaise,
        cgstPaise: p.cgstPaise,
        sgstPaise: p.sgstPaise,
        utgstPaise: p.utgstPaise,
      });
    }
    if (p.exemptNilNonGstPaise > 0) {
      const isInter = Boolean(p.supplierStateCode && p.recipientStateCode && p.supplierStateCode !== p.recipientStateCode);
      if (isInter) table5InterPaise += BigInt(p.exemptNilNonGstPaise);
      else table5IntraPaise += BigInt(p.exemptNilNonGstPaise);
    }
  }

  // Table 4 ITC Structure (Circular 170/02/2022-GST)
  const a1ImportGoods = emptyHeads();
  const a2ImportServices = emptyHeads();
  const a3InwardRcm = emptyHeads();
  const a4Isd = emptyHeads();
  const a5AllOtherItc = emptyHeads();
  const b1PermanentReversal = emptyHeads();
  const b2TemporaryReversal = emptyHeads();
  const d1ReclaimedRule37 = emptyHeads();
  const d2IneligibleSec16_4 = emptyHeads();

  let matched2bTaxPaise = 0n;
  let mismatched2bTaxPaise = 0n;
  let pending2bTaxPaise = 0n;

  const addHeads = (t: TaxHeadsPaise, src: Gstr3bItcSourceItem) => {
    t.igstPaise += src.igstPaise;
    t.cgstPaise += src.cgstPaise;
    t.sgstPaise += src.sgstPaise;
    t.utgstPaise += src.utgstPaise;
  };

  for (const item of params.itcEntries) {
    if (item.entryKind === "rule37_reclaim") {
      addHeads(d1ReclaimedRule37, item);
      addHeads(a5AllOtherItc, item);
    } else if (item.direction === "credit") {
      if (item.reverseCharge) {
        addHeads(a3InwardRcm, item);
      } else {
        addHeads(a5AllOtherItc, item);
      }
      if (item.gstr2bStatus === "matched") matched2bTaxPaise += BigInt(item.totalTaxPaise);
      else if (item.gstr2bStatus === "mismatch") mismatched2bTaxPaise += BigInt(item.totalTaxPaise);
      else if (item.gstr2bStatus === "pending") pending2bTaxPaise += BigInt(item.totalTaxPaise);
    } else {
      // Reversal classification per Circular 170
      if (item.entryKind === "rule37_reversal") {
        addHeads(b2TemporaryReversal, item);
      } else {
        addHeads(b1PermanentReversal, item);
      }
    }
  }

  const aTotal: TaxHeadsPaise = {
    igstPaise: a1ImportGoods.igstPaise + a2ImportServices.igstPaise + a3InwardRcm.igstPaise + a4Isd.igstPaise + a5AllOtherItc.igstPaise,
    cgstPaise: a1ImportGoods.cgstPaise + a2ImportServices.cgstPaise + a3InwardRcm.cgstPaise + a4Isd.cgstPaise + a5AllOtherItc.cgstPaise,
    sgstPaise: a1ImportGoods.sgstPaise + a2ImportServices.sgstPaise + a3InwardRcm.sgstPaise + a4Isd.sgstPaise + a5AllOtherItc.sgstPaise,
    utgstPaise: a1ImportGoods.utgstPaise + a2ImportServices.utgstPaise + a3InwardRcm.utgstPaise + a4Isd.utgstPaise + a5AllOtherItc.utgstPaise,
    cessPaise: 0,
  };
  const bTotal: TaxHeadsPaise = {
    igstPaise: b1PermanentReversal.igstPaise + b2TemporaryReversal.igstPaise,
    cgstPaise: b1PermanentReversal.cgstPaise + b2TemporaryReversal.cgstPaise,
    sgstPaise: b1PermanentReversal.sgstPaise + b2TemporaryReversal.sgstPaise,
    utgstPaise: b1PermanentReversal.utgstPaise + b2TemporaryReversal.utgstPaise,
    cessPaise: 0,
  };
  const cNetItc: TaxHeadsPaise = {
    igstPaise: aTotal.igstPaise - bTotal.igstPaise,
    cgstPaise: aTotal.cgstPaise - bTotal.cgstPaise,
    sgstPaise: aTotal.sgstPaise - bTotal.sgstPaise,
    utgstPaise: aTotal.utgstPaise - bTotal.utgstPaise,
    cessPaise: 0,
  };

  const forwardLiability: TaxHeadsPaise = {
    igstPaise: aOutwardTaxable.igstPaise + bOutwardZeroRated.igstPaise,
    cgstPaise: aOutwardTaxable.cgstPaise + bOutwardZeroRated.cgstPaise,
    sgstPaise: aOutwardTaxable.sgstPaise + bOutwardZeroRated.sgstPaise,
    utgstPaise: aOutwardTaxable.utgstPaise + bOutwardZeroRated.utgstPaise,
    cessPaise: aOutwardTaxable.cessPaise + bOutwardZeroRated.cessPaise,
  };
  const rcmCashLiability: TaxHeadsPaise = {
    igstPaise: dInwardRcm.igstPaise,
    cgstPaise: dInwardRcm.cgstPaise,
    sgstPaise: dInwardRcm.sgstPaise,
    utgstPaise: dInwardRcm.utgstPaise,
    cessPaise: dInwardRcm.cessPaise,
  };

  const table6_1 = computeSec49Rule88aOffset({
    forwardLiability,
    rcmCashLiability,
    openingCreditLedger: params.openingCreditLedger,
    periodNetItc: cNetItc,
  });

  const table3_2 = Array.from(table3_2Map.values())
    .sort((a, b) => a.placeOfSupplyCode.localeCompare(b.placeOfSupplyCode))
    .map(row => ({
      placeOfSupplyCode: row.placeOfSupplyCode,
      placeOfSupplyName: row.placeOfSupplyName,
      unregisteredInterstateTaxablePaise: safe(row.unregisteredInterstate.taxablePaise),
      unregisteredInterstateIgstPaise: safe(row.unregisteredInterstate.igstPaise),
      compositionTaxablePaise: safe(row.compositionTaxable.taxablePaise),
      compositionIgstPaise: safe(row.compositionTaxable.igstPaise),
      uinTaxablePaise: safe(row.uinTaxable.taxablePaise),
      uinIgstPaise: safe(row.uinTaxable.igstPaise),
    }));

  const bucketToRupees = (b: Gstr3bTaxBucketsPaise) => ({
    txval: paiseToGstRupees(b.taxablePaise),
    iamt: paiseToGstRupees(b.igstPaise),
    camt: paiseToGstRupees(b.cgstPaise),
    samt: paiseToGstRupees(b.sgstPaise + b.utgstPaise),
    csamt: paiseToGstRupees(b.cessPaise),
  });
  const headsToRupees = (h: TaxHeadsPaise) => ({
    iamt: paiseToGstRupees(h.igstPaise),
    camt: paiseToGstRupees(h.cgstPaise),
    samt: paiseToGstRupees(h.sgstPaise + h.utgstPaise),
    csamt: paiseToGstRupees(h.cessPaise),
  });

  const warnings: string[] = [];
  if (params.startDate.slice(0, 7) !== params.endDate.slice(0, 7)) {
    warnings.push(`Worksheet covers multi-month range ${params.startDate} to ${params.endDate}; monthly filing uses one calendar month.`);
  }
  if (pending2bTaxPaise > 0n) {
    warnings.push(`Rs ${paiseToGstRupees(pending2bTaxPaise).toFixed(2)} of ITC entries have not yet been matched against GSTR-2B / IMS.`);
  }
  if (mismatched2bTaxPaise > 0n) {
    warnings.push(`Rs ${paiseToGstRupees(mismatched2bTaxPaise).toFixed(2)} of ITC entries show GSTR-2B tax variances requiring supplier follow-up.`);
  }
  if (cNetItc.igstPaise < 0 || cNetItc.cgstPaise < 0 || cNetItc.sgstPaise + cNetItc.utgstPaise < 0) {
    warnings.push("Net ITC is negative because reversals exceed current-period ITC; excess reversals become cash/credit addition on GSTN.");
  }

  return {
    statutoryStatus: "preparation_worksheet_not_filed" as const,
    disclaimer:
      "Operational GSTR-3B preparation summary based on Ekavyu source documents and ITC register. Verify GSTR-1/1A and GSTR-2B/IMS on gst.gov.in before filing.",
    gstin: params.gstin,
    fp,
    startDate: params.startDate,
    endDate: params.endDate,
    table3_1: {
      a_outwardTaxable: aOutwardTaxable,
      b_outwardZeroRated: bOutwardZeroRated,
      c_outwardNilExempt: cOutwardNilExempt,
      d_inwardRcm: dInwardRcm,
      e_nonGstOutward: eNonGstOutward,
    },
    table3_2,
    table4: {
      a_itcAvailable: {
        a1_importGoods: a1ImportGoods,
        a2_importServices: a2ImportServices,
        a3_inwardRcm: a3InwardRcm,
        a4_isd: a4Isd,
        a5_allOtherItc: a5AllOtherItc,
        total: aTotal,
      },
      b_itcReversed: {
        b1_permanentSec17_5_Rule42_43: b1PermanentReversal,
        b2_temporaryRule37_Mismatch: b2TemporaryReversal,
        total: bTotal,
      },
      c_netItcAvailable: cNetItc,
      d_otherDetails: {
        d1_reclaimedRule37: d1ReclaimedRule37,
        d2_ineligibleSec16_4_Pos: d2IneligibleSec16_4,
      },
      gstr2bCoverage: {
        matched2bTaxPaise: safe(matched2bTaxPaise),
        mismatched2bTaxPaise: safe(mismatched2bTaxPaise),
        pending2bTaxPaise: safe(pending2bTaxPaise),
      },
    },
    table5: {
      interstateExemptNilPaise: safe(table5InterPaise),
      intrastateExemptNilPaise: safe(table5IntraPaise),
      nonGstPaise: safe(table5NonGstPaise),
    },
    table6_1,
    warnings,
    officialWorksheetJson: {
      status: "PREPARATION_WORKSHEET_NOT_FILED",
      gstin: params.gstin,
      ret_period: fp,
      sup_details: {
        osup_det: bucketToRupees(aOutwardTaxable),
        osup_zero: bucketToRupees(bOutwardZeroRated),
        osup_nil_exmp: bucketToRupees(cOutwardNilExempt),
        isup_rev: bucketToRupees(dInwardRcm),
        osup_nongst: bucketToRupees(eNonGstOutward),
      },
      inter_sup: {
        unreg_details: table3_2.map(r => ({
          pos: r.placeOfSupplyCode,
          txval: paiseToGstRupees(r.unregisteredInterstateTaxablePaise),
          iamt: paiseToGstRupees(r.unregisteredInterstateIgstPaise),
        })),
      },
      itc_elg: {
        itc_avl: [
          { ty: "IMPG", ...headsToRupees(a1ImportGoods) },
          { ty: "IMPS", ...headsToRupees(a2ImportServices) },
          { ty: "ISRC", ...headsToRupees(a3InwardRcm) },
          { ty: "ISD", ...headsToRupees(a4Isd) },
          { ty: "OTH", ...headsToRupees(a5AllOtherItc) },
        ],
        itc_rev: [
          { ty: "RUL", ...headsToRupees(b1PermanentReversal) },
          { ty: "OTH", ...headsToRupees(b2TemporaryReversal) },
        ],
        itc_net: headsToRupees(cNetItc),
        itc_inelg: [
          { ty: "RUL", ...headsToRupees(d1ReclaimedRule37) },
          { ty: "OTH", ...headsToRupees(d2IneligibleSec16_4) },
        ],
      },
      inward_sup: {
        isup_details: [
          {
            ty: "GST",
            inter: paiseToGstRupees(table5InterPaise),
            intra: paiseToGstRupees(table5IntraPaise),
          },
          {
            ty: "NONGST",
            inter: 0,
            intra: paiseToGstRupees(table5NonGstPaise),
          },
        ],
      },
      tx_pmt: {
        tx_py: [
          { trans_typ: 30002, tax_head: "IGST", ...{ cash: paiseToGstRupees(table6_1.cashPayableForward.igstPaise), itc_igst: paiseToGstRupees(table6_1.itcUtilized.igstPaidByIgst), itc_cgst: paiseToGstRupees(table6_1.itcUtilized.igstPaidByCgst), itc_sgst: paiseToGstRupees(table6_1.itcUtilized.igstPaidBySgstUtgst) } },
          { trans_typ: 30002, tax_head: "CGST", ...{ cash: paiseToGstRupees(table6_1.cashPayableForward.cgstPaise), itc_igst: paiseToGstRupees(table6_1.itcUtilized.cgstPaidByIgst), itc_cgst: paiseToGstRupees(table6_1.itcUtilized.cgstPaidByCgst) } },
          { trans_typ: 30002, tax_head: "SGST_UTGST", ...{ cash: paiseToGstRupees(table6_1.cashPayableForward.sgstPaise + table6_1.cashPayableForward.utgstPaise), itc_igst: paiseToGstRupees(table6_1.itcUtilized.sgstUtgstPaidByIgst), itc_sgst: paiseToGstRupees(table6_1.itcUtilized.sgstUtgstPaidBySgstUtgst) } },
          { trans_typ: 30003, tax_head: "RCM_CASH_ONLY", ...headsToRupees(table6_1.rcmCashLiability) },
        ],
      },
    },
  };
}
