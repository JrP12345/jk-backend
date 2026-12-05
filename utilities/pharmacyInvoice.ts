import { CommandError } from "../services/CommandReceiptService.ts";
import { toPaise } from "./pharmacyTax.ts";
import { validPharmacyInvoiceNumber } from "./pharmacyInvoiceNumberFormat.ts";

export function validateWholesaleInvoice(invoice: any) {
  const fail = (): never => { throw new CommandError(409, "Wholesale B2B invoice does not reconcile with its captured sources and tax calculation"); };
  const calc = invoice.calculation, doc = invoice.taxDocument, customer = invoice.customerSnapshot;
  if (invoice.openingBalanceId || invoice.openingBalanceSnapshot) fail();
  if (invoice.kind !== "pharmacy" || invoice.documentVersion !== 4 || !invoice.createdBy || !invoice.organizationId ||
      !customer || customer.anonymous !== false || !customer.partyId || !customer.name || !Number.isSafeInteger(customer.revision) ||
      invoice.patientId || invoice.doctorId || invoice.encounterId || invoice.appointmentId || invoice.supplementForInvoiceId ||
      !calc || calc.policy !== "pharmacy-paise-v2" || calc.currency !== "INR" || calc.priceMode !== "exclusive" || !["sgst", "utgst", "igst", "none"].includes(calc.taxMode) ||
      !doc || doc.version !== 4 || doc.pricingPolicy !== calc.policy || !["tax_invoice", "bill_of_supply", "invoice_cum_bill_of_supply", "ordinary_bill"].includes(doc.kind) ||
      !["regular", "composition", "unregistered"].includes(doc.issuer?.registration) || !doc.issuer?.legalName || !doc.issuer.address ||
      (doc.issuer.registration !== "unregistered" && !doc.issuer.gstin) || !doc.issuer.authorisedSignatory ||
      !doc.issuer.wholesaleDrugLicenceNumbers?.length || !doc.recipient?.name || !doc.recipient?.stateCode || !doc.placeOfSupply ||
      String(doc.issuedBy) !== String(invoice.createdBy) || doc.signatureMode !== "manual_on_print" || doc.supplyMode !== "wholesale_b2b" ||
      !invoice.issuedAt || doc.issuedAt?.getTime() !== invoice.issuedAt.getTime() || invoice.currency !== "INR" || !validPharmacyInvoiceNumber(invoice) || !invoice.financialYear ||
      !invoice.items.length || calc.lines.length !== invoice.items.length || !calc.totals || invoice.invoiceType !== "B2B" ||
      invoice.isInterstate !== (calc.taxMode === "igst") ||
      (doc.issuer.registration === "unregistered" && doc.kind !== "ordinary_bill") ||
      (doc.issuer.registration === "composition" && doc.kind !== "bill_of_supply") ||
      ((doc.issuer.registration !== "regular" || !["tax_invoice", "invoice_cum_bill_of_supply"].includes(doc.kind)) && invoice.tax !== 0)) fail();
  const totals = calc.totals;
  const fields = ["amountBeforeDiscountPaise", "lineDiscountPaise", "invoiceDiscountPaise", "baseAmountPaise", "cgstPaise", "sgstPaise", "utgstPaise", "igstPaise", "grossAmountPaise"];
  const paid = toPaise(invoice.amountPaid ?? 0), credited = invoice.creditedPaise ?? 0, adjustedIn = invoice.creditAdjustedInPaise ?? 0, adjustedOut = invoice.creditAdjustedOutPaise ?? 0, refunded = invoice.refundedPaise ?? 0;
  const settledByCredit = credited + adjustedIn;
  const grossRefundable = Math.max(0, paid - Math.max(0, totals.payablePaise - settledByCredit));
  if (paid > totals.payablePaise || !Number.isSafeInteger(credited) || credited < 0 || credited > totals.payablePaise ||
      !Number.isSafeInteger(adjustedIn) || adjustedIn < 0 || adjustedIn > totals.payablePaise ||
      !Number.isSafeInteger(adjustedOut) || adjustedOut < 0 || adjustedOut > credited ||
      !Number.isSafeInteger(refunded) || refunded < 0 || refunded + adjustedOut > grossRefundable ||
      !Number.isSafeInteger(invoice.returnRevision ?? 0) || (invoice.returnRevision ?? 0) < 0 ||
      invoice.balanceDue !== undefined && toPaise(invoice.balanceDue) !== Math.max(0, totals.payablePaise - paid - settledByCredit)) fail();
  const safe = (value: number) => Number.isSafeInteger(value) && value >= 0;
  const ids = new Set<string>();
  for (const item of invoice.items) {
    const line = calc.lines.find((row: any) => row.lineId === item.calculationLineId);
    if (!line || ids.has(line.lineId) || !item.pharmacyDispenseId || !item.pharmacyDispenseLineId || line.quantity !== item.quantity || !Number.isSafeInteger(item.quantity) || item.quantity <= 0 ||
        !/^\d{4}(\d{2})?(\d{2})?$/.test(item.hsnSacCode) || !/^[A-Z]{3}$/.test(item.unitCode || "") || fields.some(field => !safe(line[field])) ||
        item.baseAmountPaise !== line.baseAmountPaise || item.cgstPaise !== line.cgstPaise || item.sgstPaise !== line.sgstPaise ||
        (item.utgstPaise ?? 0) !== line.utgstPaise || (item.igstPaise ?? 0) !== line.igstPaise || item.grossAmountPaise !== line.grossAmountPaise ||
        line.baseAmountPaise !== line.amountBeforeDiscountPaise - line.lineDiscountPaise - line.invoiceDiscountPaise ||
        line.baseAmountPaise + line.cgstPaise + line.sgstPaise + line.utgstPaise + line.igstPaise !== line.grossAmountPaise ||
        line.unallocatedTaxPaise !== 0 || line.gstRateBps !== Math.round(item.gstRate * 100) ||
        ((item.billedQuantity !== undefined || item.freeQuantity !== undefined) && (!safe(item.billedQuantity) || item.billedQuantity < 1 || !safe(item.freeQuantity) || item.billedQuantity + item.freeQuantity !== item.quantity)) ||
        Math.abs(item.amount * item.quantity - item.baseAmountPaise / 100) > 0.000001 || item.totalItemAmount !== item.grossAmountPaise / 100) fail();
    ids.add(line.lineId);
  }
  const totalTaxPaise = totals.cgstPaise + totals.sgstPaise + totals.utgstPaise + totals.igstPaise;
  if (fields.some(field => !safe(totals[field]) || BigInt(totals[field]) !== calc.lines.reduce((sum: bigint, line: any) => sum + BigInt(line[field]), 0n)) ||
      !Number.isSafeInteger(totals.roundOffPaise) || Math.abs(totals.roundOffPaise) > 99 || !safe(totals.payablePaise) ||
      totals.unallocatedTaxPaise !== 0 || totals.payablePaise !== totals.grossAmountPaise + totals.roundOffPaise ||
      invoice.subtotal !== totals.baseAmountPaise / 100 || invoice.tax !== totalTaxPaise / 100 ||
      invoice.cgstTotal !== totals.cgstPaise / 100 || invoice.sgstTotal !== totals.sgstPaise / 100 ||
      (invoice.utgstTotal ?? 0) !== totals.utgstPaise / 100 || (invoice.igstTotal ?? 0) !== totals.igstPaise / 100 ||
      invoice.totalAmount !== totals.payablePaise / 100 || invoice.discount !== (totals.lineDiscountPaise + totals.invoiceDiscountPaise) / 100) fail();
}

/** Validates the committed retail/wholesale contract without requiring any clinical entity. */
export function validateRetailInvoice(invoice: any) {
  const fail = (): never => { throw new CommandError(409, "Retail invoice does not reconcile with its captured sources and calculation"); };
  if (invoice.kind !== "pharmacy") { if ([2, 3, 4].includes(invoice.documentVersion)) fail(); return; }
  if (invoice.documentVersion === 4) { validateWholesaleInvoice(invoice); return; }
  const calc = invoice.calculation, doc = invoice.taxDocument, customer = invoice.customerSnapshot;
  if (invoice.documentVersion === 3) {
    const amount = toPaise(invoice.totalAmount), paid = toPaise(invoice.amountPaid ?? 0), adjustedIn = invoice.creditAdjustedInPaise ?? 0, adjustedOut = invoice.creditAdjustedOutPaise ?? 0, opening = invoice.openingBalanceSnapshot;
    if (!amount || opening?.amountPaise !== amount || !invoice.openingBalanceId || !opening?.sourceDate || !opening.sourceReference || !opening.reviewReference || !opening.issuer?.legalName || !opening.issuer.address ||
        !invoice.organizationId || !invoice.createdBy || !invoice.issuedAt || !/^O[0-9A-Z]{4}[0-9]{4}\/[0-9]{6}$/.test(invoice.invoiceNumber) ||
        invoice.numberingVersion !== 1 || !invoice.financialYear || invoice.invoiceSeries !== invoice.invoiceNumber.slice(1, 5) || invoice.currency !== "INR" ||
        !customer || customer.anonymous !== false || !customer.partyId || !customer.name || !Number.isSafeInteger(customer.revision) ||
        invoice.patientId || invoice.doctorId || invoice.encounterId || invoice.appointmentId || invoice.items.length || calc || doc || invoice.subtotal !== invoice.totalAmount ||
        invoice.tax !== 0 || invoice.taxableAmount !== 0 || invoice.discount !== 0 || invoice.cgstTotal !== 0 || invoice.sgstTotal !== 0 || invoice.igstTotal !== 0 ||
        (invoice.creditedPaise ?? 0) !== 0 || adjustedOut !== 0 || !Number.isSafeInteger(adjustedIn) || adjustedIn < 0 || adjustedIn > amount ||
        (invoice.refundedPaise ?? 0) !== 0 || (invoice.returnRevision ?? 0) !== 0 || paid > amount ||
        toPaise(invoice.balanceDue) !== Math.max(0, amount - paid - adjustedIn)) fail();
    return;
  }
  if (invoice.documentVersion === 5) {
    const amount = toPaise(invoice.totalAmount), paid = toPaise(invoice.amountPaid ?? 0), adjustedIn = invoice.creditAdjustedInPaise ?? 0, adjustedOut = invoice.creditAdjustedOutPaise ?? 0;
    const base = toPaise(invoice.subtotal), tax = toPaise(invoice.tax ?? 0);
    if (!amount || base === null || tax === null || base + tax !== amount || !invoice.financialNoteId ||
        !invoice.organizationId || !invoice.createdBy || !invoice.issuedAt || !/^FD[0-9A-Z]{4}[0-9]{4}\/[0-9]{5}$/.test(invoice.invoiceNumber) ||
        invoice.numberingVersion !== 1 || !invoice.financialYear || invoice.invoiceSeries !== invoice.invoiceNumber.slice(2, 6) || invoice.currency !== "INR" ||
        !customer || customer.anonymous !== false || !customer.partyId || !customer.name || !Number.isSafeInteger(customer.revision) ||
        invoice.patientId || invoice.doctorId || invoice.encounterId || invoice.appointmentId || invoice.items.length || calc || doc ||
        invoice.discount !== 0 || (invoice.creditedPaise ?? 0) !== 0 || adjustedOut !== 0 ||
        !Number.isSafeInteger(adjustedIn) || adjustedIn < 0 || adjustedIn > amount ||
        (invoice.refundedPaise ?? 0) !== 0 || (invoice.returnRevision ?? 0) !== 0 || paid > amount ||
        toPaise(invoice.balanceDue) !== Math.max(0, amount - paid - adjustedIn)) fail();
    return;
  }
  if (invoice.documentVersion === 6) {
    const snap = invoice.internationalTaxSnapshot;
    if (
      !snap ||
      !snap.countryCode ||
      snap.countryCode === "IN" ||
      !snap.currency ||
      snap.currency === "INR" ||
      invoice.currency !== snap.currency ||
      !Number.isSafeInteger(snap.netMinorUnits) ||
      snap.netMinorUnits < 0 ||
      !Number.isSafeInteger(snap.taxMinorUnits) ||
      snap.taxMinorUnits < 0 ||
      !Number.isSafeInteger(snap.grossMinorUnits) ||
      snap.grossMinorUnits < 0 ||
      !Array.isArray(invoice.items) ||
      invoice.items.length === 0 ||
      !invoice.organizationId ||
      !invoice.createdBy
    ) fail();
    return;
  }
  if (invoice.openingBalanceId || invoice.openingBalanceSnapshot || invoice.financialNoteId) fail();
  if (invoice.documentVersion !== 2 || !invoice.createdBy || !invoice.organizationId || !customer || typeof customer.anonymous !== "boolean" ||
      !customer.anonymous && (!customer.partyId || !customer.name || !Number.isSafeInteger(customer.revision)) || customer.anonymous && customer.partyId ||
      invoice.patientId || invoice.doctorId || invoice.encounterId || invoice.appointmentId || invoice.supplementForInvoiceId ||
      !calc || calc.policy !== "pharmacy-paise-v2" || calc.currency !== "INR" || calc.priceMode !== "inclusive" || !["sgst", "utgst", "igst", "none"].includes(calc.taxMode) ||
      !doc || doc.version !== 2 || doc.pricingPolicy !== calc.policy || !["tax_invoice", "bill_of_supply", "invoice_cum_bill_of_supply", "ordinary_bill"].includes(doc.kind) ||
      !doc.issuer?.legalName || !doc.issuer.address || !doc.issuer.authorisedSignatory || !doc.issuer.drugLicenceNumbers?.length || !doc.recipient?.name ||
      String(doc.issuedBy) !== String(invoice.createdBy) || doc.signatureMode !== "manual_on_print" || doc.supplyMode !== "counter_pickup" ||
      !invoice.issuedAt || doc.issuedAt?.getTime() !== invoice.issuedAt.getTime() || invoice.currency !== "INR" || !validPharmacyInvoiceNumber(invoice) || !invoice.financialYear ||
      !invoice.items.length || calc.lines.length !== invoice.items.length || !calc.totals || invoice.isInterstate !== (calc.taxMode === "igst") || invoice.invoiceType !== "B2C") fail();
  const totals = calc.totals, fields = ["amountBeforeDiscountPaise", "lineDiscountPaise", "invoiceDiscountPaise", "baseAmountPaise", "cgstPaise", "sgstPaise", "utgstPaise", "igstPaise", "grossAmountPaise"];
  const paid = toPaise(invoice.amountPaid ?? 0), credited = invoice.creditedPaise ?? 0, adjustedIn = invoice.creditAdjustedInPaise ?? 0, adjustedOut = invoice.creditAdjustedOutPaise ?? 0;
  const refunded = invoice.refundedPaise ?? 0;
  const settledByCredit = credited + adjustedIn;
  const grossRefundable = Math.max(0, paid - Math.max(0, totals.payablePaise - settledByCredit));
  if (paid > totals.payablePaise || !Number.isSafeInteger(credited) || credited < 0 || credited > totals.payablePaise ||
      !Number.isSafeInteger(adjustedIn) || adjustedIn < 0 || adjustedIn > totals.payablePaise ||
      !Number.isSafeInteger(adjustedOut) || adjustedOut < 0 || adjustedOut > credited ||
      !Number.isSafeInteger(refunded) || refunded < 0 || refunded + adjustedOut > grossRefundable ||
      !Number.isSafeInteger(invoice.returnRevision ?? 0) || (invoice.returnRevision ?? 0) < 0 ||
      invoice.balanceDue !== undefined && toPaise(invoice.balanceDue) !== Math.max(0, totals.payablePaise - paid - settledByCredit)) fail();
  const safe = (value: number) => Number.isSafeInteger(value) && value >= 0;
  const ids = new Set<string>();
  for (const item of invoice.items) {
    const line = calc.lines.find((row: any) => row.lineId === item.calculationLineId);
    if (!line || ids.has(line.lineId) || !item.pharmacyDispenseId || !item.pharmacyDispenseLineId || line.quantity !== item.quantity || !Number.isSafeInteger(item.quantity) || item.quantity <= 0 ||
        !/^\d{4}(\d{2})?(\d{2})?$/.test(item.hsnSacCode) || !/^[A-Z]{3}$/.test(item.unitCode || "") || fields.some(field => !safe(line[field])) ||
        item.baseAmountPaise !== line.baseAmountPaise || item.cgstPaise !== line.cgstPaise || item.sgstPaise !== line.sgstPaise ||
        (item.utgstPaise ?? 0) !== line.utgstPaise || (item.igstPaise ?? 0) !== line.igstPaise || item.grossAmountPaise !== line.grossAmountPaise ||
        line.baseAmountPaise + line.cgstPaise + line.sgstPaise + line.utgstPaise + line.igstPaise !== line.grossAmountPaise ||
        line.grossAmountPaise !== line.amountBeforeDiscountPaise - line.lineDiscountPaise - line.invoiceDiscountPaise ||
        line.unallocatedTaxPaise !== 0 || line.gstRateBps !== Math.round(item.gstRate * 100) ||
        Math.abs(item.amount * item.quantity - item.baseAmountPaise / 100) > 0.000001 || item.totalItemAmount !== item.grossAmountPaise / 100) fail();
    ids.add(line.lineId);
  }
  const totalTaxPaise = totals.cgstPaise + totals.sgstPaise + totals.utgstPaise + totals.igstPaise;
  if (fields.some(field => !safe(totals[field]) || BigInt(totals[field]) !== calc.lines.reduce((sum: bigint, line: any) => sum + BigInt(line[field]), 0n)) ||
      !Number.isSafeInteger(totals.roundOffPaise) || Math.abs(totals.roundOffPaise) > 99 || !safe(totals.payablePaise) ||
      totals.unallocatedTaxPaise !== 0 || totals.payablePaise !== totals.grossAmountPaise + totals.roundOffPaise ||
      (calc.taxMode === "utgst" && totals.sgstPaise !== 0) || (calc.taxMode === "sgst" && totals.utgstPaise !== 0) ||
      invoice.subtotal !== totals.baseAmountPaise / 100 || invoice.tax !== totalTaxPaise / 100 ||
      invoice.cgstTotal !== totals.cgstPaise / 100 || invoice.sgstTotal !== totals.sgstPaise / 100 ||
      (invoice.utgstTotal ?? 0) !== totals.utgstPaise / 100 || (invoice.igstTotal ?? 0) !== totals.igstPaise / 100 ||
      invoice.totalAmount !== totals.payablePaise / 100 || invoice.discount !== (totals.lineDiscountPaise + totals.invoiceDiscountPaise) / 100 ||
      (doc.issuer.registration === "unregistered" && doc.kind !== "ordinary_bill") ||
      (doc.issuer.registration === "composition" && doc.kind !== "bill_of_supply") ||
      (doc.issuer.registration !== "regular" || !["tax_invoice", "invoice_cum_bill_of_supply"].includes(doc.kind)) && invoice.tax !== 0) fail();
}
