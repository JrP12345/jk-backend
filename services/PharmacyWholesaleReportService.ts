import { Invoice } from "../models/Invoice.ts";
import { InvoiceCreditNote } from "../models/InvoiceCreditNote.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { PharmacyCreditNoteCompliance } from "../models/PharmacyCreditNoteCompliance.ts";
import { PharmacyDispense } from "../models/PharmacyDispense.ts";
import { PharmacyFinancialNote } from "../models/PharmacyFinancialNote.ts";
import { PharmacyFinancialNoteCompliance } from "../models/PharmacyFinancialNoteCompliance.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyPurchaseReturn } from "../models/PharmacyPurchaseReturn.ts";
import { PharmacyPurchaseReturnCompliance } from "../models/PharmacyPurchaseReturnCompliance.ts";
import { PharmacyReturn } from "../models/PharmacyReturn.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { PharmacyDeliveryChallan } from "../models/PharmacyDeliveryChallan.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { invoiceBalancePaise } from "./InvoicePaymentService.ts";
import { capturedAcquisitionCost } from "./PharmacyProfitabilityReportService.ts";
import { validateCapturedLot } from "../utilities/pharmacyLot.ts";
import { getLocationTimezone } from "../utilities/locationTime.ts";
import {
  buildGstr1Payload,
  normalizeGstr1Uqc,
  pharmaHsnDescription,
  type Gstr1SourceCreditNote,
  type Gstr1SourceInvoice,
  type Gstr1SourceLine,
} from "../utilities/pharmacyGstr1.ts";
import {
  reportColumns,
  reportDate,
  reportNumber,
  requireReportBound,
  sourcePage,
  type ReportContext,
  type ReportResult,
  type ReportRow,
} from "./PharmacyReportTypes.ts";

const GSTIN_PATTERN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

/** Distributes totalPaise proportionally across weights while preserving the exact integer sum. */
function distributePaise(totalPaise: number, weights: bigint[]): number[] {
  if (!weights.length) return [];
  const totalWeight = weights.reduce((s, w) => s + w, 0n);
  if (totalWeight === 0n) {
    return weights.map((_, i) => (i === 0 ? totalPaise : 0));
  }
  const total = BigInt(totalPaise);
  const sign = total < 0n ? -1n : 1n;
  const absTotal = total < 0n ? -total : total;
  const floors = weights.map(w => (absTotal * w) / totalWeight);
  const rems = weights.map((w, idx) => ({ idx, rem: (absTotal * w) % totalWeight }));
  let left = absTotal - floors.reduce((s, v) => s + v, 0n);
  rems.sort((a, b) => (b.rem > a.rem ? 1 : b.rem < a.rem ? -1 : a.idx - b.idx));
  for (let i = 0; left > 0n && i < rems.length; i++, left--) {
    floors[rems[i].idx] += 1n;
  }
  return floors.map(v => reportNumber(sign * v));
}

function invoiceLinesForGstr1(invoice: any): Gstr1SourceLine[] {
  const items = Array.isArray(invoice.items) ? invoice.items : [];
  const calcLines = invoice.calculation?.lines || [];
  return items.map((item: any, idx: number) => {
    const calcLine = calcLines.find((c: any) => c.lineId === item.calculationLineId) || calcLines[idx];
    const rateBps = calcLine?.gstRateBps ?? Math.round((item.gstRate ?? 0) * 100);
    return {
      hsnCode: String(item.hsnSacCode || ""),
      description: String(item.description || ""),
      unitCode: String(item.unitCode || "OTH"),
      quantity: Number(item.quantity || 0),
      gstRateBps: rateBps,
      taxTreatment: item.taxTreatment || (rateBps > 0 ? "taxable" : "nil_rated"),
      baseAmountPaise: calcLine?.baseAmountPaise ?? item.baseAmountPaise ?? 0,
      cgstPaise: calcLine?.cgstPaise ?? item.cgstPaise ?? 0,
      sgstPaise: calcLine?.sgstPaise ?? item.sgstPaise ?? 0,
      utgstPaise: calcLine?.utgstPaise ?? item.utgstPaise ?? 0,
      igstPaise: calcLine?.igstPaise ?? item.igstPaise ?? 0,
    };
  });
}

function resolveSupplyType(invoice: any): "Intra-State" | "Intra-UT" | "Inter-State" {
  const mode = invoice.calculation?.taxMode;
  if (mode === "igst" || invoice.isInterstate) return "Inter-State";
  if (mode === "utgst" || invoice.taxDocument?.supplyType === "intra_ut") return "Intra-UT";
  return "Intra-State";
}

function filterChannelDocVersions(channel?: string) {
  if (channel === "wholesale") return 4;
  if (channel === "retail") return { $in: [1, 2] };
  return { $in: [1, 2, 4] };
}

async function loadReconciledCreditNotes(params: {
  owner: { organizationId: string; locationId: string };
  dates: { $gte: Date; $lte: Date };
  session: any;
  channel?: string;
  customerId?: string;
  limit: number;
  strictGstr1?: boolean;
}) {
  const rawNotes = await InvoiceCreditNote.find({
    ...params.owner,
    issuedAt: params.dates,
  })
    .select(
      "invoiceId returnId creditNoteNumber noteKind sourceInvoiceNumber sourceIssuedAt issuedAt currency baseAmountPaise cgstPaise sgstPaise utgstPaise igstPaise grossAmountPaise roundOffPaise payablePaise taxAdjustment",
    )
    .sort({ _id: 1 })
    .limit(params.limit + 1)
    .maxTimeMS(5000)
    .session(params.session)
    .lean();
  requireReportBound(rawNotes, params.limit);

  if (!rawNotes.length) return [] as Array<Gstr1SourceCreditNote & { customerName: string; disposition: string; taxAdjustment: string; sourceInvoice: any; returnDoc: any }>;

  const invoiceIds = Array.from(new Set(rawNotes.map(n => n.invoiceId)));
  const returnIds = Array.from(new Set(rawNotes.map(n => n.returnId)));
  const noteIds = rawNotes.map(n => n._id);
  const invoices = await Invoice.find({ ...params.owner, _id: { $in: invoiceIds }, kind: "pharmacy", deletedAt: null })
    .select("documentVersion invoiceType customerSnapshot customerGstin placeOfSupply isInterstate totalAmount calculation.totals taxDocument.recipient taxDocument.issuer items")
    .limit(params.limit + 1)
    .maxTimeMS(5000)
    .session(params.session)
    .lean();
  const returns = await PharmacyReturn.find({ ...params.owner, _id: { $in: returnIds } })
    .select("invoiceId disposition lines")
    .limit(params.limit + 1)
    .maxTimeMS(5000)
    .session(params.session)
    .lean();
  const compRows = await PharmacyCreditNoteCompliance.find({ ...params.owner, creditNoteId: { $in: noteIds } })
    .select("creditNoteId status")
    .limit(params.limit + 1)
    .maxTimeMS(5000)
    .session(params.session)
    .lean();

  const invMap = new Map(invoices.map(inv => [String(inv._id), inv]));
  const retMap = new Map(returns.map(ret => [String(ret._id), ret]));
  const compMap = new Map(compRows.map(c => [String(c.creditNoteId), c]));
  const out: Array<Gstr1SourceCreditNote & { customerName: string; disposition: string; taxAdjustment: string; sourceInvoice: any; returnDoc: any }> = [];

  for (const cn of rawNotes as any[]) {
    const eInvoiceStatus = compMap.get(String(cn._id))?.status;
    if (!params.strictGstr1 && eInvoiceStatus === "cancelled") continue;
    if (cn.currency !== "INR") throw new CommandError(409, "Credit note report currency requires review");
    const srcInv: any = invMap.get(String(cn.invoiceId));
    const retDoc: any = retMap.get(String(cn.returnId));
    if (!srcInv) {
      if (params.strictGstr1) throw new CommandError(409, `Source invoice missing for credit note ${cn.creditNoteNumber}`);
      continue;
    }
    if (params.channel === "wholesale" && srcInv.documentVersion !== 4) continue;
    if (params.channel === "retail" && ![1, 2].includes(srcInv.documentVersion)) continue;
    if (params.customerId && String(srcInv.customerSnapshot?.partyId || "") !== params.customerId) continue;

    const srcItems: any[] = srcInv.items || [];
    const lines: Gstr1SourceLine[] = [];
    for (const rl of retDoc?.lines || []) {
      const matchedItem =
        srcItems.find(it => String(it.pharmacyDispenseLineId || "") === String(rl.sourceLineId)) ||
        srcItems.find(it => String(it.description || "") === String(rl.description || ""));
      if (!matchedItem && params.strictGstr1) {
        throw new CommandError(409, `Return line item missing on source invoice for credit note ${cn.creditNoteNumber}`);
      }
      const gstRate = matchedItem?.gstRate ?? 0;
      lines.push({
        hsnCode: String(matchedItem?.hsnSacCode || "3004"),
        description: String(rl.description || matchedItem?.description || ""),
        unitCode: String(matchedItem?.unitCode || "OTH"),
        quantity: Number(rl.quantity || 0),
        gstRateBps: Math.round(gstRate * 100),
        baseAmountPaise: rl.baseAmountPaise ?? 0,
        cgstPaise: rl.cgstPaise ?? 0,
        sgstPaise: rl.sgstPaise ?? 0,
        utgstPaise: rl.utgstPaise ?? 0,
        igstPaise: rl.igstPaise ?? 0,
      });
    }

    const buyerGstin = String(srcInv.customerGstin || srcInv.taxDocument?.recipient?.gstin || "").trim().toUpperCase();
    const pos = String(srcInv.placeOfSupply || srcInv.taxDocument?.placeOfSupply || srcInv.taxDocument?.issuer?.stateCode || "").trim();
    const customerName = String(srcInv.taxDocument?.recipient?.name || srcInv.customerSnapshot?.name || "Walk-in customer");
    out.push({
      id: String(cn._id),
      creditNoteNumber: cn.creditNoteNumber,
      noteKind: cn.noteKind === "commercial_credit_note" ? "commercial_credit_note" : "gst_credit_note",
      ...(eInvoiceStatus ? { eInvoiceStatus } : {}),
      issuedAt: cn.issuedAt,
      sourceInvoiceId: String(cn.invoiceId),
      sourceInvoiceNumber: cn.sourceInvoiceNumber,
      sourceIssuedAt: cn.sourceIssuedAt,
      sourceInvoiceType: srcInv.invoiceType,
      sourceDocumentVersion: srcInv.documentVersion,
      sourcePayablePaise: srcInv.calculation?.totals?.payablePaise ?? Math.round((srcInv.totalAmount ?? 0) * 100),
      customerGstin: buyerGstin || undefined,
      placeOfSupply: pos,
      isInterstate: Boolean(srcInv.isInterstate),
      payablePaise: cn.payablePaise,
      baseAmountPaise: cn.baseAmountPaise,
      cgstPaise: cn.cgstPaise,
      sgstPaise: cn.sgstPaise,
      utgstPaise: cn.utgstPaise ?? 0,
      igstPaise: cn.igstPaise ?? 0,
      roundOffPaise: cn.roundOffPaise,
      lines,
      customerName,
      disposition: String(retDoc?.disposition || "quarantined"),
      taxAdjustment: String(cn.taxAdjustment || "professional_review_required"),
      sourceInvoice: srcInv,
      returnDoc: retDoc,
    });
  }
  return out;
}

async function loadOptionAPurchaseReturnOutwardSupplies(params: {
  owner: { organizationId: string; locationId: string };
  dates: { $gte: Date; $lte: Date };
  session: any;
  sellerStateCode: string;
  limit: number;
}): Promise<Gstr1SourceInvoice[]> {
  const returns = await PharmacyPurchaseReturn.find({
    ...params.owner,
    circularMode: "circular_72_option_a_tax_invoice",
    createdAt: params.dates,
  })
    .select("supplierId circularDocumentNumber createdAt lines expectedCreditPaise")
    .sort({ _id: 1 })
    .limit(params.limit + 1)
    .maxTimeMS(5000)
    .session(params.session)
    .lean();
  requireReportBound(returns, params.limit);
  if (!returns.length) return [];

  const returnIds = returns.map((r: any) => r._id);
  const supplierIds = Array.from(new Set(returns.map((r: any) => r.supplierId)));
  const medicineIds = Array.from(
    new Set((returns as any[]).flatMap(r => (r.lines || []).map((l: any) => l.medicineId)).filter(Boolean)),
  );
  const compRows = await PharmacyPurchaseReturnCompliance.find({
    ...params.owner,
    purchaseReturnId: { $in: returnIds },
    circularMode: "circular_72_option_a_tax_invoice",
  })
    .select("purchaseReturnId documentNumber taxablePaise cgstPaise sgstPaise utgstPaise igstPaise gstRate supplyType dispatch")
    .limit(params.limit + 1)
    .maxTimeMS(5000)
    .session(params.session)
    .lean();
  const parties = await PharmacyParty.find({ organizationId: params.owner.organizationId, _id: { $in: supplierIds } })
    .select("name gstin stateCode licence.stateCode")
    .limit(params.limit + 1)
    .maxTimeMS(5000)
    .session(params.session)
    .lean();
  const medicines = medicineIds.length
    ? await Medicine.find({ _id: { $in: medicineIds }, locationId: params.owner.locationId })
        .select("name hsnSacCode gstRate unitDefinition.baseUnitCode")
        .limit(params.limit + 1)
        .maxTimeMS(5000)
        .session(params.session)
        .lean()
    : [];
  const compMap = new Map((compRows as any[]).map(c => [String(c.purchaseReturnId), c]));
  const partyMap = new Map((parties as any[]).map(p => [String(p._id), p]));
  const medMap = new Map((medicines as any[]).map(m => [String(m._id), m]));

  const out: Gstr1SourceInvoice[] = [];
  for (const pr of returns as any[]) {
    const comp = compMap.get(String(pr._id));
    if (!comp || !Number.isSafeInteger(comp.taxablePaise) || comp.taxablePaise <= 0) continue;
    const party = partyMap.get(String(pr.supplierId));
    const prLines = Array.isArray(pr.lines) && pr.lines.length ? pr.lines : [{ quantity: 0, expectedCreditPaise: pr.expectedCreditPaise || 1 }];
    const weights = prLines.map((l: any) => BigInt(Math.max(1, l.expectedCreditPaise || l.quantity || 1)));
    const bases = distributePaise(comp.taxablePaise, weights);
    const cgsts = distributePaise(comp.cgstPaise ?? 0, weights);
    const sgsts = distributePaise(comp.sgstPaise ?? 0, weights);
    const utgsts = distributePaise(comp.utgstPaise ?? 0, weights);
    const igsts = distributePaise(comp.igstPaise ?? 0, weights);
    const cgstPaise = comp.cgstPaise ?? 0;
    const sgstPaise = comp.sgstPaise ?? 0;
    const utgstPaise = comp.utgstPaise ?? 0;
    const igstPaise = comp.igstPaise ?? 0;
    const pos = String(comp.dispatch?.shippingStateCode || party?.stateCode || party?.licence?.stateCode || params.sellerStateCode || "").trim();
    const isInterstate = comp.supplyType ? comp.supplyType === "inter_state" || comp.supplyType === "interstate" : Boolean(params.sellerStateCode && pos && params.sellerStateCode !== pos);
    const defaultRate = typeof comp.gstRate === "number" ? comp.gstRate : 0;
    out.push({
      id: String(pr._id),
      invoiceNumber: comp.documentNumber || pr.circularDocumentNumber || `PR-${String(pr._id).slice(-8).toUpperCase()}`,
      invoiceSeries: "PR-TAX",
      issuedAt: pr.createdAt,
      documentVersion: 4,
      invoiceType: "B2B",
      status: "completed",
      placeOfSupply: pos,
      isInterstate,
      customerName: party?.name || "Supplier",
      customerGstin: party?.gstin ? String(party.gstin).trim().toUpperCase() : undefined,
      reverseCharge: false,
      payablePaise: comp.taxablePaise + cgstPaise + sgstPaise + utgstPaise + igstPaise,
      baseAmountPaise: comp.taxablePaise,
      cgstPaise,
      sgstPaise,
      utgstPaise,
      igstPaise,
      roundOffPaise: 0,
      lines: prLines.map((l: any, idx: number) => {
        const med = l.medicineId ? medMap.get(String(l.medicineId)) : undefined;
        const ratePct = typeof comp.gstRate === "number" ? comp.gstRate : typeof med?.gstRate === "number" ? med.gstRate : defaultRate;
        return {
          hsnCode: String(med?.hsnSacCode || "3004"),
          description: String(med?.name || "Circular 72(A) Return Supply"),
          unitCode: String(med?.unitDefinition?.baseUnitCode || "OTH"),
          quantity: Number(l.quantity || 0),
          gstRateBps: Math.round(ratePct * 100),
          taxTreatment: ratePct > 0 ? "taxable" : "nil_rated",
          baseAmountPaise: bases[idx],
          cgstPaise: cgsts[idx],
          sgstPaise: sgsts[idx],
          utgstPaise: utgsts[idx],
          igstPaise: igsts[idx],
        };
      }),
    });
  }
  return out;
}

export async function loadPeriodGstSources(params: {
  organizationId: string;
  locationId: string;
  start: Date;
  end: Date;
  session: any;
  customerId?: string;
  requireTaxProfile?: boolean;
}) {
  const owner = { organizationId: params.organizationId, locationId: params.locationId };
  const dates = { $gte: params.start, $lte: params.end };
  const timezone = await getLocationTimezone(params.locationId);
  const profile = await PharmacyTaxProfile.findOne(owner).session(params.session).lean();
  if (params.requireTaxProfile && !profile) {
    throw new CommandError(409, "Configure and review the branch tax profile before GST return export");
  }

  const invoices = await Invoice.find({
    ...owner,
    kind: "pharmacy",
    deletedAt: null,
    documentVersion: { $in: [1, 2, 4] },
    issuedAt: dates,
    ...(params.customerId ? { "customerSnapshot.partyId": params.customerId } : {}),
  })
    .select(
      "invoiceNumber invoiceSeries issuedAt currency status eInvoice.status eInvoice.irn eInvoiceIrn documentVersion invoiceType customerSnapshot customerGstin placeOfSupply isInterstate calculation taxDocument items totalAmount amountPaid balanceDue",
    )
    .sort({ _id: 1 })
    .limit(25001)
    .maxTimeMS(10000)
    .session(params.session)
    .lean();
  const creditNotes = await loadReconciledCreditNotes({
    owner,
    dates,
    session: params.session,
    customerId: params.customerId,
    limit: 25000,
    strictGstr1: true,
  });
  const financialNotes = await loadFinancialNotesForGstr1({
    owner,
    dates,
    session: params.session,
    customerId: params.customerId,
    limit: 25000,
  });
  const optionAReturnInvoices = params.customerId
    ? []
    : await loadOptionAPurchaseReturnOutwardSupplies({
        owner,
        dates,
        session: params.session,
        sellerStateCode: String(profile?.stateCode || ""),
        limit: 25000,
      });
  const challans = await PharmacyDeliveryChallan.find({
    ...owner,
    issuedAt: dates,
  })
    .select("challanNumber series status challanType")
    .sort({ _id: 1 })
    .limit(25001)
    .maxTimeMS(10000)
    .session(params.session)
    .lean();
  requireReportBound(invoices, 25000);
  requireReportBound(challans, 25000);

  const gstr1InvoiceDocs: Gstr1SourceInvoice[] = (invoices as any[]).map(inv => {
    if (inv.currency !== "INR") throw new CommandError(409, `Invoice ${inv.invoiceNumber} currency requires review for GST export`);
    const totals = inv.calculation?.totals;
    if (!totals || !Number.isSafeInteger(totals.baseAmountPaise) || !Number.isSafeInteger(totals.payablePaise)) {
      throw new CommandError(409, `Invoice ${inv.invoiceNumber} is missing captured tax totals`);
    }
    return {
      id: String(inv._id),
      invoiceNumber: inv.invoiceNumber,
      invoiceSeries: inv.invoiceSeries,
      issuedAt: inv.issuedAt,
      documentVersion: inv.documentVersion,
      invoiceType: inv.invoiceType,
      status: inv.status,
      eInvoiceStatus: inv.eInvoice?.status,
      placeOfSupply: String(inv.placeOfSupply || inv.taxDocument?.placeOfSupply || profile?.stateCode || ""),
      isInterstate: Boolean(inv.isInterstate),
      customerName: inv.taxDocument?.recipient?.name || inv.customerSnapshot?.name,
      customerGstin: inv.customerGstin || inv.taxDocument?.recipient?.gstin,
      reverseCharge: Boolean(inv.taxDocument?.reverseCharge),
      payablePaise: totals.payablePaise,
      baseAmountPaise: totals.baseAmountPaise,
      cgstPaise: totals.cgstPaise ?? 0,
      sgstPaise: totals.sgstPaise ?? 0,
      utgstPaise: totals.utgstPaise ?? 0,
      igstPaise: totals.igstPaise ?? 0,
      roundOffPaise: totals.roundOffPaise ?? 0,
      lines: invoiceLinesForGstr1(inv),
    };
  });

  const gstr1Invoices: Gstr1SourceInvoice[] = [...gstr1InvoiceDocs, ...optionAReturnInvoices];
  const allNotesForGstr1: Array<Gstr1SourceCreditNote & { customerName?: string }> = [...creditNotes, ...financialNotes];

  return {
    timezone,
    profile,
    rawInvoices: invoices as any[],
    creditNotes,
    financialNotes,
    optionAReturnInvoices,
    challans: challans as any[],
    gstr1Invoices,
    allNotesForGstr1,
  };
}

async function loadFinancialNotesForGstr1(params: {
  owner: { organizationId: string; locationId: string };
  dates: { $gte: Date; $lte: Date };
  session: any;
  customerId?: string;
  limit: number;
}): Promise<Array<Gstr1SourceCreditNote & { customerName?: string }>> {
  const notes = await PharmacyFinancialNote.find({
    ...params.owner,
    partyRole: "customer",
    issuedAt: params.dates,
    ...(params.customerId ? { partyId: params.customerId } : {}),
  })
    .select(
      "noteKind taxTreatment noteNumber issuedAt sourceInvoiceId sourceInvoiceNumber taxMode gstRate baseAmountPaise cgstPaise sgstPaise utgstPaise igstPaise totalPaise partySnapshot",
    )
    .sort({ _id: 1 })
    .limit(params.limit + 1)
    .maxTimeMS(5000)
    .session(params.session)
    .lean();
  requireReportBound(notes, params.limit);
  if (!notes.length) return [];

  const srcIds = Array.from(new Set(notes.map((n: any) => n.sourceInvoiceId).filter(Boolean)));
  const fnoteIds = notes.map((n: any) => n._id);
  const srcInvoices = srcIds.length
    ? await Invoice.find({ ...params.owner, _id: { $in: srcIds }, kind: "pharmacy", deletedAt: null })
        .select("issuedAt invoiceNumber documentVersion invoiceType customerGstin placeOfSupply isInterstate totalAmount calculation.totals taxDocument.recipient taxDocument.issuer items")
        .limit(params.limit + 1)
        .maxTimeMS(5000)
        .session(params.session)
        .lean()
    : [];
  const fnCompRows = await PharmacyFinancialNoteCompliance.find({ ...params.owner, financialNoteId: { $in: fnoteIds } })
    .select("financialNoteId status")
    .limit(params.limit + 1)
    .maxTimeMS(5000)
    .session(params.session)
    .lean();
  const srcMap = new Map((srcInvoices as any[]).map((inv: any) => [String(inv._id), inv]));
  const fnCompMap = new Map((fnCompRows as any[]).map((c: any) => [String(c.financialNoteId), c]));

  const out: Array<Gstr1SourceCreditNote & { customerName?: string }> = [];
  for (const n of notes as any[]) {
    const eInvoiceStatus = fnCompMap.get(String(n._id))?.status;
    if (n.taxTreatment === "commercial_no_gst") {
      const srcInv = n.sourceInvoiceId ? srcMap.get(String(n.sourceInvoiceId)) : undefined;
      out.push({
        id: String(n._id),
        creditNoteNumber: n.noteNumber,
        noteKind: n.noteKind === "debit_note" ? "commercial_debit_note" : "commercial_credit_note",
        ...(eInvoiceStatus ? { eInvoiceStatus } : {}),
        issuedAt: n.issuedAt,
        sourceInvoiceId: n.sourceInvoiceId ? String(n.sourceInvoiceId) : String(n._id),
        sourceInvoiceNumber: n.sourceInvoiceNumber || n.noteNumber,
        sourceIssuedAt: srcInv?.issuedAt || n.issuedAt,
        sourceInvoiceType: srcInv?.invoiceType,
        sourceDocumentVersion: srcInv?.documentVersion,
        sourcePayablePaise: srcInv?.calculation?.totals?.payablePaise ?? Math.round((srcInv?.totalAmount ?? 0) * 100),
        customerName: srcInv?.taxDocument?.recipient?.name || srcInv?.customerSnapshot?.name || n.partySnapshot?.name,
        customerGstin: String(srcInv?.customerGstin || srcInv?.taxDocument?.recipient?.gstin || n.partySnapshot?.gstin || "").trim().toUpperCase() || undefined,
        placeOfSupply: String(srcInv?.placeOfSupply || n.partySnapshot?.stateCode || ""),
        isInterstate: n.taxMode === "igst",
        payablePaise: n.totalPaise,
        baseAmountPaise: n.baseAmountPaise,
        cgstPaise: 0,
        sgstPaise: 0,
        utgstPaise: 0,
        igstPaise: 0,
        roundOffPaise: 0,
        lines: [],
      });
      continue;
    }
    const srcInv = n.sourceInvoiceId ? srcMap.get(String(n.sourceInvoiceId)) : undefined;
    if (!srcInv) {
      throw new CommandError(409, `GST financial note ${n.noteNumber} is missing linked source invoice evidence for GSTR-1 export`);
    }
    const firstItem = Array.isArray(srcInv.items) ? srcInv.items[0] : undefined;
    const hsnCode = String(firstItem?.hsnSacCode || "3004");
    const unitCode = String(firstItem?.unitCode || "OTH");
    const buyerGstin = String(srcInv.customerGstin || srcInv.taxDocument?.recipient?.gstin || n.partySnapshot?.gstin || "").trim().toUpperCase();
    const pos = String(srcInv.placeOfSupply || n.partySnapshot?.stateCode || srcInv.taxDocument?.issuer?.stateCode || "").trim();
    out.push({
      id: String(n._id),
      creditNoteNumber: n.noteNumber,
      noteKind: n.noteKind === "debit_note" ? "gst_debit_note" : "gst_credit_note",
      ...(eInvoiceStatus ? { eInvoiceStatus } : {}),
      issuedAt: n.issuedAt,
      sourceInvoiceId: String(srcInv._id),
      sourceInvoiceNumber: srcInv.invoiceNumber,
      sourceIssuedAt: srcInv.issuedAt,
      sourceInvoiceType: srcInv.invoiceType,
      sourceDocumentVersion: srcInv.documentVersion,
      sourcePayablePaise: srcInv.calculation?.totals?.payablePaise ?? Math.round((srcInv.totalAmount ?? 0) * 100),
      customerName: srcInv.taxDocument?.recipient?.name || srcInv.customerSnapshot?.name || n.partySnapshot?.name,
      customerGstin: buyerGstin || undefined,
      placeOfSupply: pos,
      isInterstate: n.taxMode === "igst",
      payablePaise: n.totalPaise,
      baseAmountPaise: n.baseAmountPaise,
      cgstPaise: n.cgstPaise ?? 0,
      sgstPaise: n.sgstPaise ?? 0,
      utgstPaise: n.utgstPaise ?? 0,
      igstPaise: n.igstPaise ?? 0,
      roundOffPaise: 0,
      lines: [
        {
          hsnCode,
          description: firstItem?.description || `${n.noteKind === "debit_note" ? "Debit" : "Credit"} note adjustment`,
          unitCode,
          quantity: 0,
          gstRateBps: Math.round((n.gstRate || 0) * 100),
          taxTreatment: "taxable",
          baseAmountPaise: n.baseAmountPaise,
          cgstPaise: n.cgstPaise ?? 0,
          sgstPaise: n.sgstPaise ?? 0,
          utgstPaise: n.utgstPaise ?? 0,
          igstPaise: n.igstPaise ?? 0,
        },
      ],
    });
  }
  return out;
}

export async function wholesaleOrGstReport(ctx: ReportContext, summaryBudget = 2000): Promise<ReportResult> {
  const { input, scope, session, start, end } = ctx;
  const owner = { organizationId: scope.organizationId, locationId: scope.locationId };
  const dates = { $gte: start, $lte: end };
  const after = input.cursor ? { _id: { $gt: input.cursor } } : {};

  if (input.kind === "gstr1_b2b") {
    const sources = await Invoice.find({
      ...owner,
      kind: "pharmacy",
      deletedAt: null,
      status: { $ne: "cancelled" },
      "eInvoice.status": { $ne: "cancelled" },
      documentVersion: 4,
      issuedAt: dates,
      ...(input.customerId ? { "customerSnapshot.partyId": input.customerId } : {}),
      ...after,
    })
      .select(
        "kind invoiceNumber issuedAt currency status documentVersion invoiceType customerSnapshot customerGstin placeOfSupply isInterstate calculation taxDocument.recipient taxDocument.supplyType taxDocument.supplyBasis taxDocument.reverseCharge taxDocument.ewayBillAdvisory eInvoiceIrn eInvoice.irn eInvoice.status items.hsnSacCode items.gstRate items.quantity items.billedQuantity items.freeQuantity items.baseAmountPaise items.cgstPaise items.sgstPaise items.utgstPaise items.igstPaise items.calculationLineId totalAmount amountPaid balanceDue creditedPaise creditAdjustedInPaise creditAdjustedOutPaise refundedPaise payments.amount payments.operationKey",
      )
      .sort({ _id: 1 })
      .limit(input.limit + 1)
      .maxTimeMS(5000)
      .session(session)
      .lean();
    const { page, nextCursor } = sourcePage(sources, input);
    requireReportBound(page.flatMap((row: any) => row.payments || []));

    const rows: ReportRow[] = page.map((inv: any) => {
      if (inv.currency !== "INR") throw new CommandError(409, "GSTR-1 B2B invoice currency requires review");
      const bal = invoiceBalancePaise(inv, true);
      const totals = inv.calculation?.totals;
      const validTotals =
        totals &&
        inv.calculation?.policy &&
        ["baseAmountPaise", "cgstPaise", "sgstPaise", "utgstPaise", "igstPaise", "unallocatedTaxPaise", "payablePaise", "roundOffPaise"].every(k => Number.isSafeInteger(totals[k])) &&
        totals.payablePaise === bal.totalPaise;
      const buyerGstin = String(inv.customerGstin || inv.taxDocument?.recipient?.gstin || "").trim().toUpperCase();
      const hasRegisteredGstin = GSTIN_PATTERN.test(buyerGstin);
      const pos = String(inv.placeOfSupply || "");
      const rates = Array.from(new Set((inv.items || []).map((it: any) => `${it.gstRate ?? 0}%`))).join(", ");
      const freeUnits = (inv.items || []).reduce((s: number, it: any) => s + (it.freeQuantity ?? 0), 0);
      return {
        id: String(inv._id),
        number: inv.invoiceNumber,
        issuedAt: reportDate(inv.issuedAt),
        channel: "B2B",
        customer: inv.taxDocument?.recipient?.name || inv.customerSnapshot?.name || "Business buyer",
        gstin: buyerGstin || "Unregistered",
        buyerType: inv.taxDocument?.recipient?.customerType || "distributor",
        placeOfSupply: pos,
        supplyType: resolveSupplyType(inv),
        invTyp: inv.invoiceType === "SEZ" ? ((totals?.cgstPaise || 0) + (totals?.igstPaise || 0) > 0 ? "SEWP" : "SEWOP") : hasRegisteredGstin ? "R" : "B2CS/L",
        reverseCharge: inv.taxDocument?.reverseCharge ? "Y" : "N",
        gstRates: rates || "0%",
        freeUnits,
        baseAmountPaise: validTotals ? totals.baseAmountPaise : null,
        cgstPaise: validTotals ? totals.cgstPaise : null,
        sgstPaise: validTotals ? totals.sgstPaise : null,
        utgstPaise: validTotals ? totals.utgstPaise : null,
        igstPaise: validTotals ? totals.igstPaise : null,
        unallocatedTaxPaise: validTotals ? totals.unallocatedTaxPaise : null,
        roundOffPaise: validTotals ? totals.roundOffPaise : null,
        payablePaise: validTotals ? totals.payablePaise : null,
        ewayIrn: (inv.eInvoice?.irn || inv.eInvoiceIrn) ? `IRN ${inv.eInvoice?.irn || inv.eInvoiceIrn}` : inv.taxDocument?.ewayBillAdvisory ? "E-Way >₹50k check" : "",
        review: !validTotals ? "Captured tax evidence needs review" : !hasRegisteredGstin ? "Unregistered B2B buyer — reported in B2CS/L (not Table 4 B2B)" : "",
      };
    });

    const optionARows: ReportRow[] =
      !nextCursor && !input.customerId && input.channel !== "retail"
        ? (
            await loadOptionAPurchaseReturnOutwardSupplies({
              owner,
              dates,
              session,
              sellerStateCode: "",
              limit: summaryBudget,
            })
          ).map(op => {
            const buyerGstin = String(op.customerGstin || "").trim().toUpperCase();
            const hasRegisteredGstin = GSTIN_PATTERN.test(buyerGstin);
            return {
              id: op.id,
              number: op.invoiceNumber,
              issuedAt: reportDate(op.issuedAt),
              channel: "B2B (PR-72A)",
              customer: op.customerName || "Supplier",
              gstin: buyerGstin || "Unregistered",
              buyerType: "supplier_return_option_a",
              placeOfSupply: op.placeOfSupply || "",
              supplyType: op.isInterstate ? "Inter-State" : "Intra-State",
              invTyp: hasRegisteredGstin ? "R" : "B2CS/L",
              reverseCharge: "N",
              gstRates: Array.from(new Set(op.lines.map(l => `${Number((l.gstRateBps / 100).toFixed(2))}%`))).join(", ") || "0%",
              freeUnits: 0,
              baseAmountPaise: op.baseAmountPaise,
              cgstPaise: op.cgstPaise,
              sgstPaise: op.sgstPaise,
              utgstPaise: op.utgstPaise,
              igstPaise: op.igstPaise,
              unallocatedTaxPaise: 0,
              roundOffPaise: 0,
              payablePaise: op.payablePaise,
              ewayIrn: "",
              review: !hasRegisteredGstin ? "Unregistered supplier — reported in B2CS/L (not Table 4 B2B)" : "",
            };
          })
        : [];
    const mergedB2bRows = optionARows.length ? [...rows, ...optionARows] : rows;

    return {
      rows: mergedB2bRows,
      nextCursor,
      scanned: page.length + optionARows.length,
      columns: reportColumns([
        ["number", "B2B invoice"],
        ["issuedAt", "Invoice date", "date"],
        ["gstin", "Receiver GSTIN"],
        ["customer", "Receiver name"],
        ["buyerType", "Buyer type"],
        ["placeOfSupply", "POS"],
        ["supplyType", "Supply type"],
        ["invTyp", "GSTR-1 type"],
        ["reverseCharge", "RCM"],
        ["gstRates", "GST %"],
        ["freeUnits", "Free qty", "integer"],
        ["baseAmountPaise", "Taxable value (INR)", "paise"],
        ["cgstPaise", "CGST (INR)", "paise"],
        ["sgstPaise", "SGST (INR)", "paise"],
        ["utgstPaise", "UTGST (INR)", "paise"],
        ["igstPaise", "IGST (INR)", "paise"],
        ["roundOffPaise", "Round-off (INR)", "paise"],
        ["payablePaise", "Invoice value (INR)", "paise"],
        ["ewayIrn", "E-Way / IRN"],
        ["review", "Review"],
      ]),
      basis: "Completed wholesale B2B invoices by issue date for GSTR-1 Table 4 review. Registered buyers export under JSON 'b2b'; unregistered institutional buyers automatically classify under B2CL/B2CS.",
    };
  }

  if (input.kind === "gstr1_cdn") {
    const rawNotes = await InvoiceCreditNote.find({
      ...owner,
      issuedAt: dates,
      ...after,
    })
      .select("invoiceId returnId creditNoteNumber noteKind sourceInvoiceNumber sourceIssuedAt issuedAt currency baseAmountPaise cgstPaise sgstPaise utgstPaise igstPaise roundOffPaise payablePaise taxAdjustment")
      .sort({ _id: 1 })
      .limit(input.limit + 1)
      .maxTimeMS(5000)
      .session(session)
      .lean();
    const { page, nextCursor } = sourcePage(rawNotes, input);
    const invIds = Array.from(new Set(page.map((n: any) => n.invoiceId)));
    const retIds = Array.from(new Set(page.map((n: any) => n.returnId)));
    const invs = page.length
      ? await Invoice.find({ ...owner, _id: { $in: invIds }, kind: "pharmacy", deletedAt: null })
          .select("documentVersion invoiceType customerSnapshot customerGstin placeOfSupply isInterstate totalAmount calculation.totals taxDocument.recipient")
          .limit(input.limit + 1)
          .maxTimeMS(5000)
          .session(session)
          .lean()
      : [];
    const rets = page.length
      ? await PharmacyReturn.find({ ...owner, _id: { $in: retIds } })
          .select("disposition")
          .limit(input.limit + 1)
          .maxTimeMS(5000)
          .session(session)
          .lean()
      : [];
    const invMap = new Map(invs.map(i => [String(i._id), i]));
    const retMap = new Map(rets.map(r => [String(r._id), r]));

    const rows: ReportRow[] = [];
    for (const cn of page as any[]) {
      if (cn.currency !== "INR") throw new CommandError(409, "Credit note report currency requires review");
      const srcInv: any = invMap.get(String(cn.invoiceId));
      const retDoc: any = retMap.get(String(cn.returnId));
      if (input.channel === "wholesale" && srcInv?.documentVersion !== 4) continue;
      if (input.channel === "retail" && ![1, 2].includes(srcInv?.documentVersion)) continue;
      if (input.customerId && String(srcInv?.customerSnapshot?.partyId || "") !== input.customerId) continue;

      const buyerGstin = String(srcInv?.customerGstin || srcInv?.taxDocument?.recipient?.gstin || "").trim().toUpperCase();
      const noteKind = cn.noteKind === "commercial_credit_note" ? "commercial_credit_note" : "gst_credit_note";
      const isRegB2b = srcInv?.documentVersion === 4 && GSTIN_PATTERN.test(buyerGstin);
      const srcPayable = srcInv?.calculation?.totals?.payablePaise ?? Math.round((srcInv?.totalAmount ?? 0) * 100);
      const gstr1Table =
        noteKind === "commercial_credit_note"
          ? "Excluded (Commercial CN)"
          : isRegB2b
            ? "9B CDNR"
            : srcInv?.isInterstate && srcPayable > 10_000_000
              ? "9B CDNUR (B2CL)"
              : "7 B2CS Net";
      rows.push({
        id: String(cn._id),
        number: cn.creditNoteNumber,
        noteType: "Credit Note",
        noteKind,
        gstr1Table,
        channel: srcInv?.documentVersion === 4 ? "B2B" : "B2C",
        recordedAt: reportDate(cn.issuedAt),
        invoice: cn.sourceInvoiceNumber,
        sourceIssuedAt: reportDate(cn.sourceIssuedAt),
        customer: srcInv?.taxDocument?.recipient?.name || srcInv?.customerSnapshot?.name || "Customer",
        gstin: buyerGstin || "Unregistered",
        placeOfSupply: String(srcInv?.placeOfSupply || ""),
        disposition: String(retDoc?.disposition || "quarantined"),
        basePaise: cn.baseAmountPaise,
        cgstPaise: cn.cgstPaise,
        sgstPaise: cn.sgstPaise,
        utgstPaise: cn.utgstPaise ?? 0,
        igstPaise: cn.igstPaise ?? 0,
        roundOffPaise: cn.roundOffPaise,
        creditPaise: cn.payablePaise,
        taxAdjustment: cn.taxAdjustment,
      });
    }

    const financialCdnRows: ReportRow[] = !nextCursor
      ? (
          await loadFinancialNotesForGstr1({
            owner,
            dates,
            session,
            customerId: input.customerId,
            limit: summaryBudget,
          })
        )
          .filter(fn => {
            if (input.channel === "wholesale" && fn.sourceDocumentVersion !== 4) return false;
            if (input.channel === "retail" && ![1, 2].includes(fn.sourceDocumentVersion || 0)) return false;
            return true;
          })
          .map(fn => {
            const buyerGstin = String(fn.customerGstin || "").trim().toUpperCase();
            const isRegB2b = fn.sourceDocumentVersion === 4 && GSTIN_PATTERN.test(buyerGstin);
            const isCommercial = fn.noteKind === "commercial_credit_note" || fn.noteKind === "commercial_debit_note";
            const gstr1Table = isCommercial
              ? `Excluded (${fn.noteKind === "commercial_debit_note" ? "Commercial DN" : "Commercial CN"})`
              : isRegB2b
                ? "9B CDNR"
                : fn.isInterstate && (fn.sourcePayablePaise ?? 0) > 10_000_000
                  ? "9B CDNUR (B2CL)"
                  : "7 B2CS Net";
            return {
              id: fn.id,
              number: fn.creditNoteNumber,
              noteType: fn.noteKind === "gst_debit_note" || fn.noteKind === "commercial_debit_note" ? "Debit Note" : "Credit Note",
              noteKind: fn.noteKind,
              gstr1Table,
              channel: fn.sourceDocumentVersion === 4 ? "B2B" : "B2C",
              recordedAt: reportDate(fn.issuedAt),
              invoice: fn.sourceInvoiceNumber,
              sourceIssuedAt: reportDate(fn.sourceIssuedAt),
              customer: fn.customerName || "Customer",
              gstin: buyerGstin || "Unregistered",
              placeOfSupply: fn.placeOfSupply,
              disposition: "financial_only",
              basePaise: fn.baseAmountPaise,
              cgstPaise: fn.cgstPaise,
              sgstPaise: fn.sgstPaise,
              utgstPaise: fn.utgstPaise,
              igstPaise: fn.igstPaise,
              roundOffPaise: fn.roundOffPaise,
              creditPaise: fn.payablePaise,
              taxAdjustment: isCommercial ? "Commercial (No GST)" : "GST Sec 34",
            };
          })
      : [];

    return {
      rows: financialCdnRows.length ? [...rows, ...financialCdnRows] : rows,
      nextCursor,
      scanned: page.length + financialCdnRows.length,
      columns: reportColumns([
        ["number", "Note number"],
        ["noteType", "Type"],
        ["gstr1Table", "GSTR-1 table"],
        ["channel", "Channel"],
        ["recordedAt", "Note date", "date"],
        ["invoice", "Original invoice"],
        ["sourceIssuedAt", "Original date", "date"],
        ["gstin", "Receiver GSTIN"],
        ["customer", "Receiver name"],
        ["placeOfSupply", "POS"],
        ["disposition", "Stock disposition"],
        ["basePaise", "Taxable value (INR)", "paise"],
        ["cgstPaise", "CGST (INR)", "paise"],
        ["sgstPaise", "SGST (INR)", "paise"],
        ["utgstPaise", "UTGST (INR)", "paise"],
        ["igstPaise", "IGST (INR)", "paise"],
        ["roundOffPaise", "Round-off (INR)", "paise"],
        ["creditPaise", "Note value (INR)", "paise"],
        ["taxAdjustment", "GST treatment"],
      ]),
      basis: "Credit notes issued in the selected period with statutory GSTR-1 Table 9B eligibility. GST Section 34 credit notes for registered buyers map to CDNR; commercial credit notes remain financial-only with zero GST adjustment.",
    };
  }

  // Remaining 5 reports are full-period bounded summaries over period invoices/dispenses/credit notes.
  const invoiceDocs = await Invoice.find({
    ...owner,
    kind: "pharmacy",
    deletedAt: null,
    status: { $ne: "cancelled" },
    "eInvoice.status": { $ne: "cancelled" },
    documentVersion: input.kind.startsWith("wholesale_") ? 4 : filterChannelDocVersions(input.channel),
    issuedAt: dates,
    ...(input.customerId ? { "customerSnapshot.partyId": input.customerId } : {}),
  })
    .select(
      "kind invoiceNumber issuedAt currency status documentVersion invoiceType customerSnapshot customerGstin placeOfSupply isInterstate calculation taxDocument items totalAmount amountPaid balanceDue creditedPaise creditAdjustedInPaise creditAdjustedOutPaise refundedPaise",
    )
    .sort({ _id: 1 })
    .limit(summaryBudget + 1)
    .maxTimeMS(5000)
    .session(session)
    .lean();
  requireReportBound(invoiceDocs, summaryBudget);

  if (input.kind === "gstr1_hsn") {
    const creditNotes = await loadReconciledCreditNotes({
      owner,
      dates,
      session,
      channel: input.channel,
      customerId: input.customerId,
      limit: summaryBudget,
    });
    const financialNotes = await loadFinancialNotesForGstr1({
      owner,
      dates,
      session,
      customerId: input.customerId,
      limit: summaryBudget,
    });
    const optionAReturns =
      !input.customerId && input.channel !== "retail"
        ? await loadOptionAPurchaseReturnOutwardSupplies({
            owner,
            dates,
            session,
            sellerStateCode: "",
            limit: summaryBudget,
          })
        : [];
    const filteredFnHsn = financialNotes.filter(fn => {
      if (input.channel === "wholesale") return fn.sourceDocumentVersion === 4;
      if (input.channel === "retail") return [1, 2].includes(fn.sourceDocumentVersion || 0);
      return true;
    });
    const combinedHsnNotes = [...creditNotes, ...filteredFnHsn];
    const buckets = new Map<
      string,
      {
        segment: "B2B" | "B2C";
        hsnCode: string;
        uqc: string;
        desc: string;
        gstRateBps: number;
        billedQty: number;
        freeQty: number;
        totalQty: number;
        returnedQty: number;
        taxablePaise: bigint;
        cgstPaise: bigint;
        sgstPaise: bigint;
        utgstPaise: bigint;
        igstPaise: bigint;
      }
    >();

    for (const inv of invoiceDocs as any[]) {
      if (inv.currency !== "INR") throw new CommandError(409, "HSN report currency requires review");
      const buyerGstin = String(inv.customerGstin || inv.taxDocument?.recipient?.gstin || "").trim().toUpperCase();
      const segment: "B2B" | "B2C" = inv.documentVersion === 4 && GSTIN_PATTERN.test(buyerGstin) ? "B2B" : "B2C";
      const gLines = invoiceLinesForGstr1(inv);
      const rawItems = inv.items || [];
      for (let i = 0; i < gLines.length; i++) {
        const line = gLines[i];
        if (input.gstRateBps !== undefined && line.gstRateBps !== input.gstRateBps) continue;
        const uqc = normalizeGstr1Uqc(line.unitCode);
        const hsn = String(line.hsnCode || "").trim();
        const key = `${segment}:${hsn}:${uqc}:${line.gstRateBps}`;
        const bucket = buckets.get(key) || {
          segment,
          hsnCode: hsn,
          uqc,
          desc: pharmaHsnDescription(hsn, line.description),
          gstRateBps: line.gstRateBps,
          billedQty: 0,
          freeQty: 0,
          totalQty: 0,
          returnedQty: 0,
          taxablePaise: 0n,
          cgstPaise: 0n,
          sgstPaise: 0n,
          utgstPaise: 0n,
          igstPaise: 0n,
        };
        const raw = rawItems[i];
        const billed = raw?.billedQuantity ?? line.quantity;
        const free = raw?.freeQuantity ?? 0;
        bucket.billedQty += billed;
        bucket.freeQty += free;
        bucket.totalQty += line.quantity;
        bucket.taxablePaise += BigInt(line.baseAmountPaise);
        bucket.cgstPaise += BigInt(line.cgstPaise);
        bucket.sgstPaise += BigInt(line.sgstPaise);
        bucket.utgstPaise += BigInt(line.utgstPaise);
        bucket.igstPaise += BigInt(line.igstPaise);
        buckets.set(key, bucket);
      }
    }

    for (const op of optionAReturns) {
      const buyerGstin = String(op.customerGstin || "").trim().toUpperCase();
      const segment: "B2B" | "B2C" = GSTIN_PATTERN.test(buyerGstin) ? "B2B" : "B2C";
      for (const line of op.lines) {
        if (input.gstRateBps !== undefined && line.gstRateBps !== input.gstRateBps) continue;
        const uqc = normalizeGstr1Uqc(line.unitCode);
        const hsn = String(line.hsnCode || "").trim();
        const key = `${segment}:${hsn}:${uqc}:${line.gstRateBps}`;
        const bucket = buckets.get(key) || {
          segment,
          hsnCode: hsn,
          uqc,
          desc: pharmaHsnDescription(hsn, line.description),
          gstRateBps: line.gstRateBps,
          billedQty: 0,
          freeQty: 0,
          totalQty: 0,
          returnedQty: 0,
          taxablePaise: 0n,
          cgstPaise: 0n,
          sgstPaise: 0n,
          utgstPaise: 0n,
          igstPaise: 0n,
        };
        bucket.billedQty += line.quantity;
        bucket.totalQty += line.quantity;
        bucket.taxablePaise += BigInt(line.baseAmountPaise);
        bucket.cgstPaise += BigInt(line.cgstPaise);
        bucket.sgstPaise += BigInt(line.sgstPaise);
        bucket.utgstPaise += BigInt(line.utgstPaise);
        bucket.igstPaise += BigInt(line.igstPaise);
        buckets.set(key, bucket);
      }
    }

    for (const cn of combinedHsnNotes) {
      if (cn.noteKind === "commercial_credit_note" || cn.noteKind === "commercial_debit_note") continue;
      const sign: 1 | -1 = cn.noteKind === "gst_debit_note" ? 1 : -1;
      const buyerGstin = String(cn.customerGstin || "").trim().toUpperCase();
      const segment: "B2B" | "B2C" = cn.sourceDocumentVersion === 4 && GSTIN_PATTERN.test(buyerGstin) ? "B2B" : "B2C";
      for (const line of cn.lines) {
        if (input.gstRateBps !== undefined && line.gstRateBps !== input.gstRateBps) continue;
        const uqc = normalizeGstr1Uqc(line.unitCode);
        const hsn = String(line.hsnCode || "").trim();
        const key = `${segment}:${hsn}:${uqc}:${line.gstRateBps}`;
        const bucket = buckets.get(key) || {
          segment,
          hsnCode: hsn,
          uqc,
          desc: pharmaHsnDescription(hsn, line.description),
          gstRateBps: line.gstRateBps,
          billedQty: 0,
          freeQty: 0,
          totalQty: 0,
          returnedQty: 0,
          taxablePaise: 0n,
          cgstPaise: 0n,
          sgstPaise: 0n,
          utgstPaise: 0n,
          igstPaise: 0n,
        };
        if (sign > 0) {
          bucket.billedQty += line.quantity;
          bucket.totalQty += line.quantity;
        } else {
          bucket.returnedQty += line.quantity;
        }
        bucket.taxablePaise += BigInt(sign * line.baseAmountPaise);
        bucket.cgstPaise += BigInt(sign * line.cgstPaise);
        bucket.sgstPaise += BigInt(sign * line.sgstPaise);
        bucket.utgstPaise += BigInt(sign * line.utgstPaise);
        bucket.igstPaise += BigInt(sign * line.igstPaise);
        buckets.set(key, bucket);
      }
    }

    const rows: ReportRow[] = Array.from(buckets.values())
      .sort((a, b) => a.segment.localeCompare(b.segment) || a.hsnCode.localeCompare(b.hsnCode) || a.uqc.localeCompare(b.uqc) || a.gstRateBps - b.gstRateBps)
      .map(row => {
        const netQty = row.totalQty - row.returnedQty;
        const totalValue = row.taxablePaise + row.cgstPaise + row.sgstPaise + row.utgstPaise + row.igstPaise;
        return {
          id: `${row.segment}:${row.hsnCode}:${row.uqc}:${row.gstRateBps}`,
          segment: row.segment,
          hsnCode: row.hsnCode,
          uqc: row.uqc,
          description: row.desc,
          gstRate: `${Number((row.gstRateBps / 100).toFixed(2))}%`,
          billedQty: row.billedQty,
          freeQty: row.freeQty,
          totalQty: row.totalQty,
          returnedQty: row.returnedQty,
          netQty,
          taxablePaise: reportNumber(row.taxablePaise),
          cgstPaise: reportNumber(row.cgstPaise),
          sgstPaise: reportNumber(row.sgstPaise),
          utgstPaise: reportNumber(row.utgstPaise),
          igstPaise: reportNumber(row.igstPaise),
          totalValuePaise: reportNumber(totalValue),
          review: netQty < 0 || row.taxablePaise < 0n ? "Prior-period return exceeds period outward supply" : "",
        };
      });

    return {
      rows,
      nextCursor: null,
      scanned: invoiceDocs.length + combinedHsnNotes.length + optionAReturns.length,
      columns: reportColumns([
        ["segment", "Table 12"],
        ["hsnCode", "HSN / SAC"],
        ["uqc", "UQC"],
        ["description", "HSN description"],
        ["gstRate", "GST %"],
        ["billedQty", "Billed qty", "integer"],
        ["freeQty", "Free qty", "integer"],
        ["totalQty", "Supplied qty", "integer"],
        ["returnedQty", "GST return qty", "integer"],
        ["netQty", "Net qty", "integer"],
        ["taxablePaise", "Taxable value (INR)", "paise"],
        ["cgstPaise", "CGST (INR)", "paise"],
        ["sgstPaise", "SGST (INR)", "paise"],
        ["utgstPaise", "UTGST (INR)", "paise"],
        ["igstPaise", "IGST (INR)", "paise"],
        ["totalValuePaise", "Total value (INR)", "paise"],
        ["review", "Review"],
      ]),
      basis: "GSTR-1 Table 12 HSN-wise summary with mandatory B2B/B2C separation (Phase 3), net of GST Section 34 credit notes. Physical free scheme units are included in supplied UQC quantity while taxable value reflects invoiced consideration.",
    };
  }

  if (input.kind === "tax_rate_summary") {
    const creditNotes = await loadReconciledCreditNotes({
      owner,
      dates,
      session,
      channel: input.channel,
      customerId: input.customerId,
      limit: summaryBudget,
    });
    const financialNotes = await loadFinancialNotesForGstr1({
      owner,
      dates,
      session,
      customerId: input.customerId,
      limit: summaryBudget,
    });
    const optionAReturns =
      !input.customerId && input.channel !== "retail"
        ? await loadOptionAPurchaseReturnOutwardSupplies({
            owner,
            dates,
            session,
            sellerStateCode: "",
            limit: summaryBudget,
          })
        : [];
    const filteredFnTax = financialNotes.filter(fn => {
      if (input.channel === "wholesale") return fn.sourceDocumentVersion === 4;
      if (input.channel === "retail") return [1, 2].includes(fn.sourceDocumentVersion || 0);
      return true;
    });
    const combinedTaxNotes = [...creditNotes, ...filteredFnTax];
    const buckets = new Map<
      string,
      {
        channel: "B2B" | "B2C";
        supplyType: string;
        gstRateBps: number;
        invoiceIds: Set<string>;
        taxablePaise: bigint;
        cgstPaise: bigint;
        sgstPaise: bigint;
        utgstPaise: bigint;
        igstPaise: bigint;
        creditTaxablePaise: bigint;
        creditTaxPaise: bigint;
      }
    >();

    for (const inv of invoiceDocs as any[]) {
      if (inv.currency !== "INR") throw new CommandError(409, "Tax rate summary currency requires review");
      const ch: "B2B" | "B2C" = inv.documentVersion === 4 ? "B2B" : "B2C";
      const supplyType = resolveSupplyType(inv);
      for (const line of invoiceLinesForGstr1(inv)) {
        if (input.gstRateBps !== undefined && line.gstRateBps !== input.gstRateBps) continue;
        const key = `${ch}:${supplyType}:${line.gstRateBps}`;
        const bucket = buckets.get(key) || {
          channel: ch,
          supplyType,
          gstRateBps: line.gstRateBps,
          invoiceIds: new Set<string>(),
          taxablePaise: 0n,
          cgstPaise: 0n,
          sgstPaise: 0n,
          utgstPaise: 0n,
          igstPaise: 0n,
          creditTaxablePaise: 0n,
          creditTaxPaise: 0n,
        };
        bucket.invoiceIds.add(String(inv._id));
        bucket.taxablePaise += BigInt(line.baseAmountPaise);
        bucket.cgstPaise += BigInt(line.cgstPaise);
        bucket.sgstPaise += BigInt(line.sgstPaise);
        bucket.utgstPaise += BigInt(line.utgstPaise);
        bucket.igstPaise += BigInt(line.igstPaise);
        buckets.set(key, bucket);
      }
    }

    for (const op of optionAReturns) {
      const supplyType = op.isInterstate ? "Inter-State" : "Intra-State";
      for (const line of op.lines) {
        if (input.gstRateBps !== undefined && line.gstRateBps !== input.gstRateBps) continue;
        const key = `B2B:${supplyType}:${line.gstRateBps}`;
        const bucket = buckets.get(key) || {
          channel: "B2B" as const,
          supplyType,
          gstRateBps: line.gstRateBps,
          invoiceIds: new Set<string>(),
          taxablePaise: 0n,
          cgstPaise: 0n,
          sgstPaise: 0n,
          utgstPaise: 0n,
          igstPaise: 0n,
          creditTaxablePaise: 0n,
          creditTaxPaise: 0n,
        };
        bucket.invoiceIds.add(op.id);
        bucket.taxablePaise += BigInt(line.baseAmountPaise);
        bucket.cgstPaise += BigInt(line.cgstPaise);
        bucket.sgstPaise += BigInt(line.sgstPaise);
        bucket.utgstPaise += BigInt(line.utgstPaise);
        bucket.igstPaise += BigInt(line.igstPaise);
        buckets.set(key, bucket);
      }
    }

    for (const cn of combinedTaxNotes) {
      if (cn.noteKind === "commercial_credit_note" || cn.noteKind === "commercial_debit_note") continue;
      const ch: "B2B" | "B2C" = cn.sourceDocumentVersion === 4 ? "B2B" : "B2C";
      const supplyType = "sourceInvoice" in cn && cn.sourceInvoice ? resolveSupplyType(cn.sourceInvoice) : cn.isInterstate ? "Inter-State" : "Intra-State";
      for (const line of cn.lines) {
        if (input.gstRateBps !== undefined && line.gstRateBps !== input.gstRateBps) continue;
        const key = `${ch}:${supplyType}:${line.gstRateBps}`;
        const bucket = buckets.get(key) || {
          channel: ch,
          supplyType,
          gstRateBps: line.gstRateBps,
          invoiceIds: new Set<string>(),
          taxablePaise: 0n,
          cgstPaise: 0n,
          sgstPaise: 0n,
          utgstPaise: 0n,
          igstPaise: 0n,
          creditTaxablePaise: 0n,
          creditTaxPaise: 0n,
        };
        if (cn.noteKind === "gst_debit_note") {
          bucket.taxablePaise += BigInt(line.baseAmountPaise);
          bucket.cgstPaise += BigInt(line.cgstPaise);
          bucket.sgstPaise += BigInt(line.sgstPaise);
          bucket.utgstPaise += BigInt(line.utgstPaise);
          bucket.igstPaise += BigInt(line.igstPaise);
        } else {
          bucket.creditTaxablePaise += BigInt(line.baseAmountPaise);
          bucket.creditTaxPaise += BigInt(line.cgstPaise + line.sgstPaise + line.utgstPaise + line.igstPaise);
        }
        buckets.set(key, bucket);
      }
    }

    const rows: ReportRow[] = Array.from(buckets.values())
      .sort((a, b) => a.channel.localeCompare(b.channel) || a.supplyType.localeCompare(b.supplyType) || a.gstRateBps - b.gstRateBps)
      .map(b => {
        const totalTax = b.cgstPaise + b.sgstPaise + b.utgstPaise + b.igstPaise;
        return {
          id: `${b.channel}:${b.supplyType}:${b.gstRateBps}`,
          channel: b.channel,
          supplyType: b.supplyType,
          gstRate: `${Number((b.gstRateBps / 100).toFixed(2))}%`,
          invoiceCount: b.invoiceIds.size,
          taxablePaise: reportNumber(b.taxablePaise),
          cgstPaise: reportNumber(b.cgstPaise),
          sgstPaise: reportNumber(b.sgstPaise),
          utgstPaise: reportNumber(b.utgstPaise),
          igstPaise: reportNumber(b.igstPaise),
          grossPaise: reportNumber(b.taxablePaise + totalTax),
          creditTaxablePaise: reportNumber(b.creditTaxablePaise),
          creditTaxPaise: reportNumber(b.creditTaxPaise),
          netTaxablePaise: reportNumber(b.taxablePaise - b.creditTaxablePaise),
          netTaxPaise: reportNumber(totalTax - b.creditTaxPaise),
        };
      });

    return {
      rows,
      nextCursor: null,
      scanned: invoiceDocs.length + combinedTaxNotes.length + optionAReturns.length,
      columns: reportColumns([
        ["channel", "Channel"],
        ["supplyType", "Supply type"],
        ["gstRate", "GST %"],
        ["invoiceCount", "Invoices", "integer"],
        ["taxablePaise", "Gross taxable (INR)", "paise"],
        ["cgstPaise", "CGST (INR)", "paise"],
        ["sgstPaise", "SGST (INR)", "paise"],
        ["utgstPaise", "UTGST (INR)", "paise"],
        ["igstPaise", "IGST (INR)", "paise"],
        ["grossPaise", "Gross incl. GST (INR)", "paise"],
        ["creditTaxablePaise", "GST CN taxable (INR)", "paise"],
        ["creditTaxPaise", "GST CN tax (INR)", "paise"],
        ["netTaxablePaise", "Net taxable (INR)", "paise"],
        ["netTaxPaise", "Net GST liability (INR)", "paise"],
      ]),
      basis: "GST rate-wise summary across completed invoices and GST Section 34 credit notes (before invoice round-off). Commercial credit notes do not alter GST output tax.",
    };
  }

  if (input.kind === "wholesale_customers") {
    const creditNotes = await loadReconciledCreditNotes({
      owner,
      dates,
      session,
      channel: "wholesale",
      customerId: input.customerId,
      limit: summaryBudget,
    });
    const byCust = new Map<
      string,
      {
        customer: string;
        customerType: string;
        gstin: string;
        stateCode: string;
        invoiceCount: number;
        billedUnits: number;
        freeUnits: number;
        discountPaise: bigint;
        taxablePaise: bigint;
        taxPaise: bigint;
        payablePaise: bigint;
        paidPaise: bigint;
        duePaise: bigint;
        creditNotePaise: bigint;
      }
    >();

    for (const inv of invoiceDocs as any[]) {
      if (inv.currency !== "INR") throw new CommandError(409, "Wholesale customer report currency requires review");
      const bal = invoiceBalancePaise(inv, false);
      const totals = inv.calculation?.totals;
      const partyId = String(inv.customerSnapshot?.partyId || inv._id);
      const entry = byCust.get(partyId) || {
        customer: String(inv.taxDocument?.recipient?.name || inv.customerSnapshot?.name || "Business buyer"),
        customerType: String(inv.taxDocument?.recipient?.customerType || "distributor"),
        gstin: String(inv.customerGstin || inv.taxDocument?.recipient?.gstin || "Unregistered"),
        stateCode: String(inv.placeOfSupply || inv.taxDocument?.recipient?.stateCode || ""),
        invoiceCount: 0,
        billedUnits: 0,
        freeUnits: 0,
        discountPaise: 0n,
        taxablePaise: 0n,
        taxPaise: 0n,
        payablePaise: 0n,
        paidPaise: 0n,
        duePaise: 0n,
        creditNotePaise: 0n,
      };
      entry.invoiceCount++;
      for (const item of inv.items || []) {
        entry.billedUnits += item.billedQuantity ?? item.quantity ?? 0;
        entry.freeUnits += item.freeQuantity ?? 0;
      }
      entry.discountPaise += BigInt((totals?.lineDiscountPaise ?? 0) + (totals?.invoiceDiscountPaise ?? 0));
      entry.taxablePaise += BigInt(totals?.baseAmountPaise ?? Math.round((inv.subtotal ?? 0) * 100));
      entry.taxPaise += BigInt((totals?.cgstPaise ?? 0) + (totals?.sgstPaise ?? 0) + (totals?.utgstPaise ?? 0) + (totals?.igstPaise ?? 0));
      entry.payablePaise += BigInt(bal.totalPaise);
      entry.paidPaise += BigInt(bal.paidPaise);
      entry.duePaise += BigInt(bal.balancePaise);
      byCust.set(partyId, entry);
    }

    for (const cn of creditNotes) {
      const partyId = String(cn.sourceInvoice?.customerSnapshot?.partyId || "");
      if (!partyId) continue;
      const entry = byCust.get(partyId);
      if (entry) entry.creditNotePaise += BigInt(cn.payablePaise);
    }

    const rows: ReportRow[] = Array.from(byCust.entries())
      .sort(([, a], [, b]) => (b.payablePaise > a.payablePaise ? 1 : b.payablePaise < a.payablePaise ? -1 : a.customer.localeCompare(b.customer)))
      .map(([partyId, row]) => ({
        id: partyId,
        customer: row.customer,
        customerType: row.customerType,
        gstin: row.gstin,
        stateCode: row.stateCode,
        invoiceCount: row.invoiceCount,
        billedUnits: row.billedUnits,
        freeUnits: row.freeUnits,
        discountPaise: reportNumber(row.discountPaise),
        taxablePaise: reportNumber(row.taxablePaise),
        taxPaise: reportNumber(row.taxPaise),
        payablePaise: reportNumber(row.payablePaise),
        paidPaise: reportNumber(row.paidPaise),
        duePaise: reportNumber(row.duePaise),
        creditNotePaise: reportNumber(row.creditNotePaise),
      }));

    return {
      rows,
      nextCursor: null,
      scanned: invoiceDocs.length,
      columns: reportColumns([
        ["customer", "Business customer"],
        ["customerType", "Buyer type"],
        ["gstin", "GSTIN"],
        ["stateCode", "POS"],
        ["invoiceCount", "Invoices", "integer"],
        ["billedUnits", "Billed qty", "integer"],
        ["freeUnits", "Free qty", "integer"],
        ["discountPaise", "Trade discount (INR)", "paise"],
        ["taxablePaise", "Taxable sales (INR)", "paise"],
        ["taxPaise", "Total GST (INR)", "paise"],
        ["payablePaise", "Billed total (INR)", "paise"],
        ["paidPaise", "Paid to date (INR)", "paise"],
        ["duePaise", "Current due (INR)", "paise"],
        ["creditNotePaise", "Period credit notes (INR)", "paise"],
      ]),
      basis: "Customer-wise completed B2B wholesale sales issued in the selected period. Paid and due balances reflect current lifetime status of those period invoices.",
    };
  }

  // wholesale_products or wholesale_batches
  const invoiceIds = invoiceDocs.map(i => i._id);
  const dispenses = invoiceIds.length
    ? await PharmacyDispense.find({ ...owner, kind: "pharmacy", invoiceId: { $in: invoiceIds } })
        .select("invoiceId inventoryMode lines")
        .limit(summaryBudget + 1)
        .maxTimeMS(5000)
        .session(session)
        .lean()
    : [];
  const periodReturns = invoiceIds.length
    ? await PharmacyReturn.find({ ...owner, invoiceId: { $in: invoiceIds }, createdAt: dates })
        .select("invoiceId lines")
        .limit(summaryBudget + 1)
        .maxTimeMS(5000)
        .session(session)
        .lean()
    : [];
  requireReportBound(dispenses, summaryBudget);
  requireReportBound(periodReturns, summaryBudget);

  const batchIds = ctx.canViewCost
    ? Array.from(new Set(dispenses.flatMap((d: any) => d.lines.flatMap((l: any) => l.batches.map((b: any) => String(b.batchId))))))
    : [];
  const lots = batchIds.length
    ? await MedicineBatch.find({ ...owner, _id: { $in: batchIds } }).limit(5001).maxTimeMS(5000).session(session).lean()
    : [];
  requireReportBound(lots, 5000);
  const lotMap = new Map(lots.map(l => [String(l._id), l]));

  if (input.kind === "wholesale_products") {
    const byProd = new Map<
      string,
      {
        product: string;
        manufacturer: string;
        hsnCode: string;
        gstRateBps: number;
        unit: string;
        invoiceIds: Set<string>;
        billedQty: number;
        freeQty: number;
        totalQty: number;
        discountPaise: bigint;
        taxablePaise: bigint;
        taxPaise: bigint;
        grossPaise: bigint;
        returnBasePaise: bigint;
        costParts: Array<{ quantity: number; totalPaise: number; receivedBaseUnits: number }>;
        freeCostParts: Array<{ quantity: number; totalPaise: number; receivedBaseUnits: number }>;
        restockCostParts: Array<{ quantity: number; totalPaise: number; receivedBaseUnits: number }>;
        costComplete: boolean;
      }
    >();

    const invMap = new Map(invoiceDocs.map((i: any) => [String(i._id), i]));
    for (const disp of dispenses as any[]) {
      const inv = invMap.get(String(disp.invoiceId));
      if (!inv) continue;
      for (const line of disp.lines || []) {
        const calcLine = inv.calculation?.lines?.find((c: any) => c.lineId === line.calculationLineId);
        const gstRateBps = calcLine?.gstRateBps ?? Math.round((line.gstRate ?? 0) * 100);
        if (input.gstRateBps !== undefined && gstRateBps !== input.gstRateBps) continue;
        const prodId = String(line.medicineId);
        const entry = byProd.get(prodId) ?? {
          product: String(line.description || "Product"),
          manufacturer: String(line.manufacturer || ""),
          hsnCode: String(line.hsnSacCode || ""),
          gstRateBps,
          unit: String(line.unitSnapshot?.baseUnit || line.unitCode || "unit"),
          invoiceIds: new Set<string>(),
          billedQty: 0,
          freeQty: 0,
          totalQty: 0,
          discountPaise: 0n,
          taxablePaise: 0n,
          taxPaise: 0n,
          grossPaise: 0n,
          returnBasePaise: 0n,
          costParts: [] as Array<{ quantity: number; totalPaise: number; receivedBaseUnits: number }>,
          freeCostParts: [] as Array<{ quantity: number; totalPaise: number; receivedBaseUnits: number }>,
          restockCostParts: [] as Array<{ quantity: number; totalPaise: number; receivedBaseUnits: number }>,
          costComplete: disp.inventoryMode === "tracked",
        };
        entry.invoiceIds.add(String(inv._id));
        entry.billedQty += line.billedQuantity ?? line.quantity;
        entry.freeQty += line.freeQuantity ?? 0;
        entry.totalQty += line.quantity;
        entry.discountPaise += BigInt((calcLine?.lineDiscountPaise ?? 0) + (calcLine?.invoiceDiscountPaise ?? 0));
        entry.taxablePaise += BigInt(line.baseAmountPaise ?? 0);
        entry.taxPaise += BigInt((line.cgstPaise ?? 0) + (line.sgstPaise ?? 0) + (line.utgstPaise ?? 0) + (line.igstPaise ?? 0));
        entry.grossPaise += BigInt(line.grossAmountPaise ?? 0);

        if (ctx.canViewCost && entry.costComplete) {
          try {
            const allocs = line.pricingAllocations || [];
            if (allocs.length) {
              for (const alloc of allocs) {
                const lot = alloc.batchId ? lotMap.get(String(alloc.batchId)) : null;
                if (!lot || lot.lotVersion !== 1) throw Error();
                validateCapturedLot(lot, undefined, scope.organizationId);
                entry.costParts.push({ quantity: alloc.quantity, ...lot.costBasis! });
                if ((alloc.freeQuantity ?? 0) > 0) {
                  entry.freeCostParts.push({ quantity: alloc.freeQuantity, ...lot.costBasis! });
                }
              }
            } else {
              for (const b of line.batches || []) {
                const lot = lotMap.get(String(b.batchId));
                if (!lot || lot.lotVersion !== 1) throw Error();
                validateCapturedLot(lot, undefined, scope.organizationId);
                entry.costParts.push({ quantity: b.quantity, ...lot.costBasis! });
              }
            }
          } catch {
            entry.costComplete = false;
          }
        }
        byProd.set(prodId, entry);
      }
    }

    for (const ret of periodReturns as any[]) {
      for (const rl of ret.lines || []) {
        const entry = byProd.get(String(rl.medicineId));
        if (!entry) continue;
        entry.returnBasePaise += BigInt(rl.baseAmountPaise ?? 0);
        if (ctx.canViewCost && rl.disposition === "restock" && entry.costComplete) {
          try {
            const lot = lotMap.get(String(rl.sourceBatchId));
            if (!lot || lot.lotVersion !== 1) throw Error();
            validateCapturedLot(lot, undefined, scope.organizationId);
            entry.restockCostParts.push({ quantity: rl.quantity, ...lot.costBasis! });
          } catch {
            entry.costComplete = false;
          }
        }
      }
    }

    const rows: ReportRow[] = Array.from(byProd.entries())
      .sort(([, a], [, b]) => (b.taxablePaise > a.taxablePaise ? 1 : b.taxablePaise < a.taxablePaise ? -1 : a.product.localeCompare(b.product)))
      .map(([prodId, row]) => {
        const costPaise = ctx.canViewCost && row.costComplete ? capturedAcquisitionCost(row.costParts) : null;
        const freeSchemeCostPaise = ctx.canViewCost && row.costComplete ? capturedAcquisitionCost(row.freeCostParts) : null;
        const restockedCostPaise = ctx.canViewCost && row.costComplete ? capturedAcquisitionCost(row.restockCostParts) : null;
        const netCostPaise = costPaise !== null && restockedCostPaise !== null ? costPaise - restockedCostPaise : null;
        const netSales = reportNumber(row.taxablePaise - row.returnBasePaise);
        const marginPaise = netCostPaise !== null ? reportNumber(BigInt(netSales) - BigInt(netCostPaise)) : null;
        return {
          id: prodId,
          product: row.product,
          manufacturer: row.manufacturer,
          hsnCode: row.hsnCode,
          gstRate: `${Number((row.gstRateBps / 100).toFixed(2))}%`,
          unit: row.unit,
          invoiceCount: row.invoiceIds.size,
          billedQty: row.billedQty,
          freeQty: row.freeQty,
          totalQty: row.totalQty,
          discountPaise: reportNumber(row.discountPaise),
          taxablePaise: reportNumber(row.taxablePaise),
          taxPaise: reportNumber(row.taxPaise),
          grossPaise: reportNumber(row.grossPaise),
          returnBasePaise: reportNumber(row.returnBasePaise),
          ...(ctx.canViewCost
            ? {
                costPaise,
                freeSchemeCostPaise,
                restockedCostPaise,
                marginPaise,
              }
            : {}),
        };
      });

    const cols: Array<[string, string, "text" | "integer" | "paise" | "date"]> = [
      ["product", "Product", "text"],
      ["manufacturer", "Manufacturer", "text"],
      ["hsnCode", "HSN", "text"],
      ["gstRate", "GST %", "text"],
      ["unit", "Base unit", "text"],
      ["invoiceCount", "Invoices", "integer"],
      ["billedQty", "Billed qty", "integer"],
      ["freeQty", "Free scheme qty", "integer"],
      ["totalQty", "Supplied qty", "integer"],
      ["discountPaise", "Discount (INR)", "paise"],
      ["taxablePaise", "Taxable sales (INR)", "paise"],
      ["taxPaise", "GST (INR)", "paise"],
      ["grossPaise", "Gross total (INR)", "paise"],
      ["returnBasePaise", "Return base (INR)", "paise"],
      ...(ctx.canViewCost
        ? ([
            ["costPaise", "Supplied COGS (INR)", "paise"],
            ["freeSchemeCostPaise", "Free scheme COGS (INR)", "paise"],
            ["restockedCostPaise", "Restocked COGS recovered (INR)", "paise"],
            ["marginPaise", "Gross profit (INR)", "paise"],
          ] as Array<[string, string, "paise"]>)
        : []),
    ];

    return {
      rows,
      nextCursor: null,
      scanned: invoiceDocs.length,
      columns: reportColumns(cols),
      basis: ctx.canViewCost
        ? "Product-wise B2B wholesale sales including billed and free scheme units, captured acquisition costs (with scheme and restocked return breakdown) and net gross profit."
        : "Product-wise B2B wholesale sales quantities, discounts, taxable values and GST totals. Acquisition cost and profit require cost permission.",
    };
  }

  // wholesale_batches
  const byBatch = new Map<
    string,
    {
      product: string;
      batchNumber: string;
      expiry: string;
      unit: string;
      invoiceIds: Set<string>;
      billedQty: number;
      freeQty: number;
      totalQty: number;
      taxableSharePaise: bigint;
      taxSharePaise: bigint;
      costParts: Array<{ quantity: number; totalPaise: number; receivedBaseUnits: number }>;
      freeCostParts: Array<{ quantity: number; totalPaise: number; receivedBaseUnits: number }>;
      costComplete: boolean;
    }
  >();

  for (const disp of dispenses as any[]) {
    for (const line of disp.lines || []) {
      const allocs = line.pricingAllocations?.length ? line.pricingAllocations : (line.batches || []).map((b: any) => ({ ...b, unitRatePaise: 0, billedQuantity: b.quantity, freeQuantity: 0 }));
      if (!allocs.length) continue;
      const weights = allocs.map((a: any) => {
        const bQty = a.billedQuantity ?? a.quantity;
        const rate = a.unitRatePaise || Math.round((a.unitPrice || 0) * 100) || 1;
        return BigInt(bQty) * BigInt(rate);
      });
      const baseShares = distributePaise(line.baseAmountPaise ?? 0, weights);
      const lineTax = (line.cgstPaise ?? 0) + (line.sgstPaise ?? 0) + (line.utgstPaise ?? 0) + (line.igstPa ?? 0);
      const taxShares = distributePaise(lineTax, weights);

      for (let idx = 0; idx < allocs.length; idx++) {
        const alloc = allocs[idx];
        const batchKey = `${String(line.medicineId)}:${String(alloc.batchNumber || "lot")}:${String(alloc.batchId || idx)}`;
        const entry = byBatch.get(batchKey) || {
          product: String(line.description || "Product"),
          batchNumber: String(alloc.batchNumber || "Unknown"),
          expiry: String(alloc.expiryValue || ""),
          unit: String(line.unitSnapshot?.baseUnit || line.unitCode || "unit"),
          invoiceIds: new Set<string>(),
          billedQty: 0,
          freeQty: 0,
          totalQty: 0,
          taxableSharePaise: 0n,
          taxSharePaise: 0n,
          costParts: [],
          freeCostParts: [],
          costComplete: disp.inventoryMode === "tracked",
        };
        entry.invoiceIds.add(String(disp.invoiceId));
        const bQty = alloc.billedQuantity ?? alloc.quantity;
        const fQty = alloc.freeQuantity ?? 0;
        entry.billedQty += bQty;
        entry.freeQty += fQty;
        entry.totalQty += alloc.quantity;
        entry.taxableSharePaise += BigInt(baseShares[idx] || 0);
        entry.taxSharePaise += BigInt(taxShares[idx] || 0);

        if (ctx.canViewCost && entry.costComplete) {
          try {
            const lot = alloc.batchId ? lotMap.get(String(alloc.batchId)) : null;
            if (!lot || lot.lotVersion !== 1) throw Error();
            validateCapturedLot(lot, undefined, scope.organizationId);
            entry.costParts.push({ quantity: alloc.quantity, ...lot.costBasis! });
            if (fQty > 0) entry.freeCostParts.push({ quantity: fQty, ...lot.costBasis! });
          } catch {
            entry.costComplete = false;
          }
        }
        byBatch.set(batchKey, entry);
      }
    }
  }

  const batchRows: ReportRow[] = Array.from(byBatch.entries())
    .sort(([, a], [, b]) => a.product.localeCompare(b.product) || a.batchNumber.localeCompare(b.batchNumber))
    .map(([id, row]) => {
      const costPaise = ctx.canViewCost && row.costComplete ? capturedAcquisitionCost(row.costParts) : null;
      const freeSchemeCostPaise = ctx.canViewCost && row.costComplete ? capturedAcquisitionCost(row.freeCostParts) : null;
      const taxable = reportNumber(row.taxableSharePaise);
      const marginPaise = costPaise !== null ? reportNumber(BigInt(taxable) - BigInt(costPaise)) : null;
      return {
        id,
        product: row.product,
        batchNumber: row.batchNumber,
        expiry: row.expiry,
        unit: row.unit,
        invoiceCount: row.invoiceIds.size,
        billedQty: row.billedQty,
        freeQty: row.freeQty,
        totalQty: row.totalQty,
        taxablePaise: taxable,
        taxPaise: reportNumber(row.taxSharePaise),
        ...(ctx.canViewCost ? { costPaise, freeSchemeCostPaise, marginPaise } : {}),
      };
    });

  const batchCols: Array<[string, string, "text" | "integer" | "paise"]> = [
    ["product", "Product", "text"],
    ["batchNumber", "Batch", "text"],
    ["expiry", "Expiry", "text"],
    ["unit", "Base unit", "text"],
    ["invoiceCount", "Invoices", "integer"],
    ["billedQty", "Billed qty", "integer"],
    ["freeQty", "Free qty", "integer"],
    ["totalQty", "Supplied qty", "integer"],
    ["taxablePaise", "Taxable share (INR)", "paise"],
    ["taxPaise", "GST share (INR)", "paise"],
    ...(ctx.canViewCost
      ? ([
          ["costPaise", "Lot COGS (INR)", "paise"],
          ["freeSchemeCostPaise", "Free scheme COGS (INR)", "paise"],
          ["marginPaise", "Lot margin (INR)", "paise"],
        ] as Array<[string, string, "paise"]>)
      : []),
  ];

  return {
    rows: batchRows,
    nextCursor: null,
    scanned: invoiceDocs.length,
    columns: reportColumns(batchCols),
    basis: ctx.canViewCost
      ? "Batch-wise B2B wholesale sales allocated from captured dispensing lots. Taxable revenue is distributed across multi-batch lines proportionally in exact paise; lot COGS includes free scheme units."
      : "Batch-wise B2B wholesale sales quantities and taxable value shares. Acquisition cost and margin require cost permission.",
  };
}

export async function exportPeriodGstr1Json(params: {
  organizationId: string;
  locationId: string;
  startDate: string;
  endDate: string;
  start: Date;
  end: Date;
  session: any;
  customerId?: string;
}) {
  const sources = await loadPeriodGstSources({
    organizationId: params.organizationId,
    locationId: params.locationId,
    start: params.start,
    end: params.end,
    session: params.session,
    customerId: params.customerId,
    requireTaxProfile: true,
  });

  return buildGstr1Payload({
    sellerGstin: sources.profile!.gstin,
    sellerStateCode: sources.profile!.stateCode,
    sellerRegistration: sources.profile!.registration,
    timezone: sources.timezone,
    startDate: params.startDate,
    endDate: params.endDate,
    invoices: sources.gstr1Invoices,
    creditNotes: sources.allNotesForGstr1,
    challans: sources.challans.map(c => ({ challanNumber: c.challanNumber, series: c.series, status: c.status })),
  });
}
