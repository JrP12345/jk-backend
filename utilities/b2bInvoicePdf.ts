/** Zero-dependency A4 B2B GST & Drug-Licence Invoice PDF generator built strictly from captured invoice snapshots. */

const PAGE_W = 595;
const PAGE_H = 842;
const MARGIN = 36;
const CONTENT_W = PAGE_W - MARGIN * 2;

const pdfText = (value: unknown): string =>
  String(value ?? "")
    .normalize("NFKD")
    .replace(/[^\x20-\x7E]/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)")
    .replace(/\s+/g, " ")
    .trim();

const formatInr = (paise: number): string => {
  const neg = paise < 0;
  const abs = Math.abs(Math.round(paise));
  const rupees = Math.floor(abs / 100);
  const rem = String(abs % 100).padStart(2, "0");
  return `${neg ? "-" : ""}Rs. ${rupees.toLocaleString("en-IN")}.${rem}`;
};

const wrapLines = (text: string, maxChars: number): string[] => {
  const clean = text.trim();
  if (!clean) return [""];
  const words = clean.split(/\s+/);
  const out: string[] = [];
  let current = "";
  for (const word of words) {
    if (!current) {
      current = word.length > maxChars ? word.slice(0, maxChars) : word;
      continue;
    }
    if (current.length + 1 + word.length <= maxChars) {
      current += ` ${word}`;
    } else {
      out.push(current);
      current = word.length > maxChars ? word.slice(0, maxChars) : word;
    }
  }
  if (current) out.push(current);
  return out;
};

interface DrawContext {
  pages: string[][];
  y: number;
}

function addPage(ctx: DrawContext) {
  ctx.pages.push([]);
  ctx.y = PAGE_H - MARGIN;
}

function ensureSpace(ctx: DrawContext, needed: number) {
  if (ctx.y - needed < MARGIN + 24) {
    addPage(ctx);
  }
}

function cmdText(ctx: DrawContext, x: number, y: number, text: string, size = 9, bold = false) {
  const font = bold ? "/F2" : "/F1";
  ctx.pages.at(-1)!.push(`BT ${font} ${size} Tf 1 0 0 1 ${x.toFixed(1)} ${y.toFixed(1)} Tm (${pdfText(text)}) Tj ET`);
}

function cmdTextRight(ctx: DrawContext, rightX: number, y: number, text: string, size = 9, bold = false) {
  const safe = pdfText(text);
  const approxWidth = safe.length * size * (bold ? 0.54 : 0.50);
  cmdText(ctx, Math.max(MARGIN, rightX - approxWidth), y, safe, size, bold);
}

function cmdLine(ctx: DrawContext, x1: number, y1: number, x2: number, y2: number, width = 0.6) {
  ctx.pages.at(-1)!.push(`${width} w ${x1.toFixed(1)} ${y1.toFixed(1)} m ${x2.toFixed(1)} ${y2.toFixed(1)} l S`);
}

function cmdRect(ctx: DrawContext, x: number, y: number, w: number, h: number, fillGray?: number) {
  if (fillGray !== undefined) {
    ctx.pages.at(-1)!.push(`q ${fillGray} g ${x.toFixed(1)} ${y.toFixed(1)} ${w.toFixed(1)} ${h.toFixed(1)} re f Q`);
  } else {
    ctx.pages.at(-1)!.push(`0.5 w ${x.toFixed(1)} ${y.toFixed(1)} ${w.toFixed(1)} ${h.toFixed(1)} re S`);
  }
}

export function buildB2bInvoicePdf(invoice: any): Buffer {
  const doc = invoice.taxDocument || {};
  const issuer = doc.issuer || {};
  const recipient = doc.recipient || {};
  const calc = invoice.calculation || {};
  const totals = calc.totals || {};

  const docTitle =
    doc.kind === "bill_of_supply"
      ? "BILL OF SUPPLY (B2B WHOLESALE)"
      : doc.kind === "invoice_cum_bill_of_supply"
        ? "TAX INVOICE-CUM-BILL OF SUPPLY (B2B)"
        : "TAX INVOICE (B2B WHOLESALE)";

  const issuedDate = invoice.issuedAt ? new Date(invoice.issuedAt) : new Date();
  const dateStr = issuedDate.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric" });
  const timeStr = issuedDate.toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" });

  const ctx: DrawContext = { pages: [], y: PAGE_H - MARGIN };
  addPage(ctx);

  // Header Banner
  const headerH = invoice.deliveryChallanNumber ? 56 : 46;
  cmdRect(ctx, MARGIN, ctx.y - headerH, CONTENT_W, headerH, 0.95);
  cmdRect(ctx, MARGIN, ctx.y - headerH, CONTENT_W, headerH);
  cmdText(ctx, MARGIN + 10, ctx.y - 18, docTitle, 12, true);
  cmdText(ctx, MARGIN + 10, ctx.y - 34, `Invoice No: ${invoice.invoiceNumber || "-"}`, 10, true);
  if (invoice.deliveryChallanNumber) {
    cmdText(ctx, MARGIN + 10, ctx.y - 48, `Converted From Delivery Challan: ${invoice.deliveryChallanNumber}`, 8, true);
  }
  cmdTextRight(ctx, PAGE_W - MARGIN - 10, ctx.y - 16, `Date: ${dateStr} ${timeStr} IST`, 8.5, false);
  cmdTextRight(ctx, PAGE_W - MARGIN - 10, ctx.y - 29, `FY: ${invoice.financialYear || "-"} | Status: ${String(invoice.status || "unpaid").toUpperCase()}`, 8.5, true);
  cmdTextRight(ctx, PAGE_W - MARGIN - 10, ctx.y - 41, `Place of Supply: State ${doc.placeOfSupply || invoice.placeOfSupply || "-"}`, 8, false);
  ctx.y -= headerH + 10;

  // Seller & Buyer Boxes
  const halfW = (CONTENT_W - 10) / 2;
  const sellerCityPin = [issuer.city, issuer.pincode ? `PIN ${issuer.pincode}` : ""].filter(Boolean).join(", ");
  const buyerCityPin = [recipient.city, recipient.pincode ? `PIN ${recipient.pincode}` : ""].filter(Boolean).join(", ");
  const shipCityPin = [recipient.shippingCity, recipient.shippingPincode ? `PIN ${recipient.shippingPincode}` : ""].filter(Boolean).join(", ");
  const sellerLines = [
    issuer.legalName || "-",
    ...wrapLines([issuer.address || "", sellerCityPin].filter(Boolean).join(", "), 46),
    `GSTIN: ${issuer.gstin || "-"} | State Code: ${issuer.stateCode || "-"}`,
    `Drug Licences (20B/21B): ${(issuer.wholesaleDrugLicenceNumbers || issuer.drugLicenceNumbers || []).join(", ") || "-"}`,
  ];
  const buyerLines = [
    recipient.name || "-",
    `Type: ${String(recipient.customerType || "B2B").toUpperCase()} | GSTIN: ${recipient.gstin || "Unregistered"}`,
    ...wrapLines(`Bill To: ${[recipient.address || "-", buyerCityPin].filter(Boolean).join(", ")} (State ${recipient.stateCode || "-"})`, 46),
    ...(recipient.deliveryAddress
      ? wrapLines(`Ship To: ${[recipient.deliveryAddress, shipCityPin].filter(Boolean).join(", ")} (State ${recipient.shippingStateCode || recipient.stateCode || "-"})`, 46)
      : []),
    `Drug Licence: ${recipient.licenceNumber || "-"} (${recipient.licenceFormType || "NA"})${recipient.licenceValidUntil ? ` exp ${recipient.licenceValidUntil}` : ""}`,
  ];
  const boxHeight = Math.max(sellerLines.length, buyerLines.length) * 12 + 24;
  cmdRect(ctx, MARGIN, ctx.y - boxHeight, halfW, boxHeight);
  cmdRect(ctx, MARGIN + halfW + 10, ctx.y - boxHeight, halfW, boxHeight);
  cmdText(ctx, MARGIN + 8, ctx.y - 14, "SELLER (SUPPLIER)", 8, true);
  cmdText(ctx, MARGIN + halfW + 18, ctx.y - 14, "BUYER / CONSIGNEE", 8, true);
  sellerLines.forEach((line, i) => cmdText(ctx, MARGIN + 8, ctx.y - 28 - i * 12, line, 8, i === 0));
  buyerLines.forEach((line, i) => cmdText(ctx, MARGIN + halfW + 18, ctx.y - 28 - i * 12, line, 8, i === 0));
  ctx.y -= boxHeight + 10;

  // GST E-Invoice IRN, E-Way Bill & Dispatch Metadata Strip
  const eInv = invoice.eInvoice;
  const ewb = invoice.eWayBill;
  const disp = invoice.dispatch;
  const complianceLines: Array<{ text: string; bold?: boolean }> = [];
  if (eInv?.applicable) {
    if (eInv.status === "irn_generated" && eInv.irn && eInv.verificationStatus === "verified") {
      complianceLines.push({ text: `IRN: ${eInv.irn}`, bold: true });
      const ackDtStr = eInv.ackDt || "";
      const verifyLabel = eInv.verificationMethod === "nic_qr_signature" ? "Signed QR Verified" : "IRP Reconciled";
      complianceLines.push({
        text: `Ack No: ${eInv.ackNo || "-"} | Ack Dt: ${ackDtStr || "-"} | Status: ${verifyLabel}`,
      });
    } else if (eInv.status === "reconciliation_required") {
      complianceLines.push({
        text: "RECONCILIATION REQUIRED: E-INVOICE IRP OUTCOME UNCERTAIN - VERIFY BEFORE DISPATCH OR ITC",
        bold: true,
      });
    } else if (eInv.status === "cancelled") {
      complianceLines.push({ text: `E-INVOICE IRN CANCELLED (Reason ${eInv.cancelReasonCode || "-"})`, bold: true });
    } else {
      complianceLines.push({
        text: "COMPLIANCE PENDING: MANDATORY GST E-INVOICE IRN NOT YET VERIFIED - NOT VALID FOR ITC OR DISPATCH",
        bold: true,
      });
    }
  }
  if (ewb?.applicable || ewb?.ewbNo) {
    if (ewb.ewbNo) {
      const validStr = ewb.validUntil ? String(ewb.validUntil) : "-";
      complianceLines.push({
        text: `E-Way Bill No: ${ewb.ewbNo} | Valid Till: ${validStr}${ewb.status === "part_b_pending" ? " (PART-B VEHICLE UPDATE PENDING)" : ""}`,
        bold: true,
      });
    } else if (ewb.applicable) {
      complianceLines.push({
        text: `E-Way Bill Applicable (${ewb.mandatoryReason || "Above threshold"}): EWB No not yet generated`,
        bold: true,
      });
    }
  }
  if (disp && (disp.mode === "delivery" || disp.vehicleNo || disp.transporterName || disp.consignmentRef || disp.packageCount)) {
    const modeText = disp.mode === "counter_pickup" ? "Counter Pickup" : "Delivery";
    complianceLines.push({
      text: `Dispatch (${modeText} - ${String(disp.status || "not_dispatched").toUpperCase()}): Transporter ${disp.transporterName || "-"}${disp.transporterId ? ` (${disp.transporterId})` : ""} | Vehicle ${disp.vehicleNo || "-"} | LR ${disp.consignmentRef || "-"} | Pkgs ${disp.packageCount ?? "-"}`,
    });
  }
  if (complianceLines.length > 0) {
    const compH = complianceLines.length * 12 + 10;
    cmdRect(ctx, MARGIN, ctx.y - compH, CONTENT_W, compH, 0.97);
    cmdRect(ctx, MARGIN, ctx.y - compH, CONTENT_W, compH);
    complianceLines.forEach((line, i) => {
      cmdText(ctx, MARGIN + 8, ctx.y - 13 - i * 12, line.text, 7.5, Boolean(line.bold));
    });
    ctx.y -= compH + 8;
  }

  if (doc.ewayBillAdvisory && !ewb?.ewbNo) {
    cmdText(ctx, MARGIN, ctx.y - 10, "Statutory Notice: Consignment exceeds Rs. 50,000 - verify GST E-Way Bill compliance prior to dispatch.", 8, true);
    ctx.y -= 16;
  }
  if (invoice.creditDueAt) {
    const dueStr = new Date(invoice.creditDueAt).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric" });
    cmdText(ctx, MARGIN, ctx.y - 10, `Credit Terms Due Date: ${dueStr}`, 8, true);
    ctx.y -= 14;
  }

  // Table header
  const drawTableHeader = () => {
    cmdRect(ctx, MARGIN, ctx.y - 20, CONTENT_W, 20, 0.92);
    cmdRect(ctx, MARGIN, ctx.y - 20, CONTENT_W, 20);
    cmdText(ctx, MARGIN + 4, ctx.y - 13, "#", 7.5, true);
    cmdText(ctx, MARGIN + 20, ctx.y - 13, "Item / Mfr / HSN / Batch & Exp", 7.5, true);
    cmdTextRight(ctx, MARGIN + 245, ctx.y - 13, "Qty", 7.5, true);
    cmdTextRight(ctx, MARGIN + 305, ctx.y - 13, "Rate (Excl)", 7.5, true);
    cmdTextRight(ctx, MARGIN + 352, ctx.y - 13, "Disc", 7.5, true);
    cmdTextRight(ctx, MARGIN + 412, ctx.y - 13, "Taxable", 7.5, true);
    cmdTextRight(ctx, MARGIN + 465, ctx.y - 13, "GST", 7.5, true);
    cmdTextRight(ctx, PAGE_W - MARGIN - 4, ctx.y - 13, "Total", 7.5, true);
    ctx.y -= 20;
  };
  drawTableHeader();

  const items = Array.isArray(invoice.items) ? invoice.items : [];
  items.forEach((item: any, idx: number) => {
    const batches = Array.isArray(item.batches) ? item.batches : [];
    const freeQty = Number(item.freeQuantity ?? 0);
    const billedQty = Number(item.billedQuantity ?? item.quantity ?? 0);
    const totalQty = Number(item.quantity ?? billedQty + freeQty);
    const unitName = item.unitSnapshot?.baseUnit || item.unitCode || "";
    const schemeLabel = item.scheme?.label || (freeQty > 0 ? `+${freeQty} Free` : "");

    const batchLines = batches.map((b: any) => {
      const lotFree = Number(b.freeQuantity ?? 0);
      const lotBilled = Number(b.billedQuantity ?? b.quantity ?? 0);
      const lotQtyText = lotFree > 0 ? `Qty ${b.quantity} (${lotBilled}B+${lotFree}F)` : `Qty ${b.quantity}`;
      return `Batch ${b.batchNumber} | Exp ${b.expiryValue} | ${lotQtyText} | MRP ${formatInr(b.mrpPaise ?? 0)} | Rate ${formatInr(b.sellingPricePaise ?? 0)}`;
    });
    const schemePart = freeQty > 0 ? ` | Scheme: ${schemeLabel} (${billedQty} billed + ${freeQty} free = ${totalQty} ${unitName})` : "";
    const metaLine = `HSN ${item.hsnSacCode || "-"}${item.manufacturer ? ` | Mfr: ${item.manufacturer}` : ""} | Basis: ${String(item.wholesalePriceBasis || item.priceBasis || "rate").toUpperCase()}${schemePart}`;
    const descLines = wrapLines(item.description || "-", 34);
    const metaLines = wrapLines(metaLine, 46);
    const rowH = Math.max(26, (descLines.length + metaLines.length + batchLines.length) * 11 + 8);
    if (ctx.y - rowH < MARGIN + 90) {
      addPage(ctx);
      drawTableHeader();
    }

    const topY = ctx.y;
    cmdText(ctx, MARGIN + 4, topY - 12, String(idx + 1), 8, false);
    descLines.forEach((line, lIdx) => cmdText(ctx, MARGIN + 20, topY - 12 - lIdx * 10, line, 8, lIdx === 0));
    metaLines.forEach((mLine, mIdx) => cmdText(ctx, MARGIN + 20, topY - 12 - (descLines.length + mIdx) * 10, mLine, 7, false));
    batchLines.forEach((bLine: string, bIdx: number) =>
      cmdText(ctx, MARGIN + 24, topY - 12 - (descLines.length + metaLines.length + bIdx) * 10, bLine, 7, false),
    );

    const qtyLabel = freeQty > 0 ? `${billedQty}+${freeQty} (${totalQty} ${unitName})` : `${totalQty} ${unitName}`;
    const billedRatePaise =
      item.billedRateNumeratorPaise !== undefined && item.billedRateDenominatorUnits
        ? Math.round(item.billedRateNumeratorPaise / item.billedRateDenominatorUnits)
        : undefined;
    const ratePaise = billedRatePaise !== undefined
      ? billedRatePaise
      : batches.length === 1
        ? batches[0].sellingPricePaise
        : billedQty > 0
          ? Math.round((item.baseAmountPaise + (item.lineDiscountPaise || 0)) / billedQty)
          : 0;
    const taxPaise = (item.cgstPaise || 0) + (item.sgstPaise || 0) + (item.utgstPaise || 0) + (item.igstPaise || 0);
    const discLabel = item.tradeDiscountBps ? `${(item.tradeDiscountBps / 100).toFixed(2)}%` : item.lineDiscountPaise ? formatInr(item.lineDiscountPaise) : "-";

    cmdTextRight(ctx, MARGIN + 245, topY - 12, qtyLabel, 8, false);
    cmdTextRight(ctx, MARGIN + 305, topY - 12, formatInr(ratePaise || 0), 8, false);
    cmdTextRight(ctx, MARGIN + 352, topY - 12, discLabel, 7.5, false);
    cmdTextRight(ctx, MARGIN + 412, topY - 12, formatInr(item.baseAmountPaise || 0), 8, false);
    cmdTextRight(ctx, MARGIN + 465, topY - 12, `${item.gstRate ?? 0}% (${formatInr(taxPaise)})`, 7.5, false);
    cmdTextRight(ctx, PAGE_W - MARGIN - 4, topY - 12, formatInr(item.grossAmountPaise || 0), 8, true);

    cmdLine(ctx, MARGIN, topY - rowH, PAGE_W - MARGIN, topY - rowH, 0.35);
    ctx.y -= rowH;
  });

  // Summary Totals & Signatory
  ensureSpace(ctx, 130);
  ctx.y -= 10;
  const summaryTop = ctx.y;
  const taxMode = calc.taxMode || (invoice.isInterstate ? "igst" : "sgst");
  const totalLines: Array<[string, string, boolean?]> = [
    ["Taxable Value", formatInr(totals.baseAmountPaise ?? Math.round((invoice.subtotal || 0) * 100))],
    ...(taxMode === "igst"
      ? [["IGST", formatInr(totals.igstPaise ?? Math.round((invoice.igstTotal || 0) * 100))] as [string, string]]
      : [
          ["CGST", formatInr(totals.cgstPaise ?? Math.round((invoice.cgstTotal || 0) * 100))] as [string, string],
          [
            taxMode === "utgst" ? "UTGST" : "SGST",
            formatInr(
              taxMode === "utgst"
                ? totals.utgstPaise ?? Math.round((invoice.utgstTotal || 0) * 100)
                : totals.sgstPaise ?? Math.round((invoice.sgstTotal || 0) * 100),
            ),
          ] as [string, string],
        ]),
    ...(totals.invoiceDiscountPaise ? [["Invoice Discount", `-${formatInr(totals.invoiceDiscountPaise)}`] as [string, string]] : []),
    ["Round-off", formatInr(totals.roundOffPaise || 0)],
    ["Grand Total (INR)", formatInr(totals.payablePaise ?? Math.round((invoice.totalAmount || 0) * 100)), true],
    ["Amount Paid", formatInr(Math.round((invoice.amountPaid || 0) * 100))],
    ["Balance Due (Receivable)", formatInr(Math.round((invoice.balanceDue || 0) * 100)), true],
  ];

  const totBoxW = 240;
  const totBoxH = totalLines.length * 14 + 12;
  cmdRect(ctx, PAGE_W - MARGIN - totBoxW, summaryTop - totBoxH, totBoxW, totBoxH);
  totalLines.forEach(([label, val, bold], idx) => {
    const rowY = summaryTop - 15 - idx * 14;
    cmdText(ctx, PAGE_W - MARGIN - totBoxW + 8, rowY, label, bold ? 8.5 : 8, Boolean(bold));
    cmdTextRight(ctx, PAGE_W - MARGIN - 8, rowY, val, bold ? 8.5 : 8, Boolean(bold));
  });

  cmdText(ctx, MARGIN, summaryTop - 15, `For ${issuer.legalName || "Seller"}`, 8.5, true);
  cmdText(ctx, MARGIN, summaryTop - 52, issuer.authorisedSignatory || "Authorised Signatory", 8.5, true);
  cmdText(ctx, MARGIN, summaryTop - 64, "Authorised Signatory (Sign on Print) | Subject to local jurisdiction.", 7.5, false);
  cmdText(ctx, MARGIN, MARGIN + 6, `Generated from immutable invoice snapshot ${invoice.invoiceNumber || ""}`, 7, false);

  return serializePdf(ctx);
}

function serializePdf(ctx: DrawContext): Buffer {
  // Serialize PDF objects
  const objects: string[] = [];
  const addObj = (body: string): number => {
    objects.push(body);
    return objects.length;
  };

  const f1Id = addObj("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const f2Id = addObj("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>");
  const pagesObjId = addObj(""); // placeholder

  const pageIds: number[] = [];
  for (const pageCmds of ctx.pages) {
    const stream = pageCmds.join("\n");
    const contentId = addObj(`<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`);
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesObjId} 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 ${f1Id} 0 R /F2 ${f2Id} 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    pageIds.push(pageId);
  }
  objects[pagesObjId - 1] = `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;
  const catalogId = addObj(`<< /Type /Catalog /Pages ${pagesObjId} 0 R >>`);

  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n", "latin1")];
  const offsets: number[] = [0];
  let offset = chunks[0].length;

  objects.forEach((body, idx) => {
    offsets.push(offset);
    const entry = Buffer.from(`${idx + 1} 0 obj\n${body}\nendobj\n`, "latin1");
    chunks.push(entry);
    offset += entry.length;
  });

  const xrefOffset = offset;
  const xrefLines = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`];
  for (let i = 1; i <= objects.length; i++) {
    xrefLines.push(`${String(offsets[i]).padStart(10, "0")} 00000 n \n`);
  }
  xrefLines.push(`trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  chunks.push(Buffer.from(xrefLines.join(""), "latin1"));
  return Buffer.concat(chunks);
}

const fmtDateTimeIst = (value: unknown): string => {
  if (!value) return "-";
  const d = new Date(value as string | number | Date);
  if (!Number.isFinite(d.getTime())) return "-";
  return `${d.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric" })} ${d.toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" })} IST`;
};

const fmtDateIst = (value: unknown): string => {
  if (!value) return "-";
  const d = new Date(value as string | number | Date);
  if (!Number.isFinite(d.getTime())) return "-";
  return d.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric" });
};

/** Generate Warehouse Packing Slip or Carrier Dispatch Note from a wholesale B2B invoice snapshot. */
export function buildDispatchPackingPdf(invoice: any, mode: "packing_slip" | "dispatch_note"): Buffer {
  const doc = invoice.taxDocument || {};
  const issuer = doc.issuer || {};
  const recipient = doc.recipient || {};
  const disp = invoice.dispatch || {};
  const eInv = invoice.eInvoice || {};
  const ewb = invoice.eWayBill || {};

  const isPacking = mode === "packing_slip";
  const title = isPacking ? "PACKING SLIP (B2B PHARMACY WAREHOUSE)" : "DISPATCH NOTE / CONSIGNMENT ADVICE";

  const ctx: DrawContext = { pages: [], y: PAGE_H - MARGIN };
  addPage(ctx);

  cmdRect(ctx, MARGIN, ctx.y - 48, CONTENT_W, 48, 0.95);
  cmdRect(ctx, MARGIN, ctx.y - 48, CONTENT_W, 48);
  cmdText(ctx, MARGIN + 10, ctx.y - 18, title, 11.5, true);
  cmdText(ctx, MARGIN + 10, ctx.y - 34, `Invoice Ref: ${invoice.invoiceNumber || "-"}${invoice.deliveryChallanNumber ? ` (From Challan ${invoice.deliveryChallanNumber})` : ""}`, 9, true);
  cmdTextRight(ctx, PAGE_W - MARGIN - 10, ctx.y - 16, `Invoice Date: ${fmtDateIst(invoice.issuedAt)}`, 8.5, false);
  cmdTextRight(ctx, PAGE_W - MARGIN - 10, ctx.y - 29, `Dispatch Status: ${String(disp.status || "not_dispatched").toUpperCase()}`, 8.5, true);
  cmdTextRight(ctx, PAGE_W - MARGIN - 10, ctx.y - 42, `Mode: ${disp.mode === "counter_pickup" ? "COUNTER PICKUP" : "DELIVERY DISPATCH"}`, 8, false);
  ctx.y -= 56;

  const halfW = (CONTENT_W - 10) / 2;
  const sellerLines = [
    issuer.legalName || "-",
    ...wrapLines([issuer.address, issuer.city, issuer.pincode ? `PIN ${issuer.pincode}` : ""].filter(Boolean).join(", "), 46),
    `GSTIN: ${issuer.gstin || "-"} | State: ${issuer.stateCode || "-"}`,
    `Drug Licences: ${(issuer.wholesaleDrugLicenceNumbers || issuer.drugLicenceNumbers || []).join(", ") || "-"}`,
  ];
  const shipAddress = disp.shippingAddress || recipient.deliveryAddress || recipient.address || "-";
  const shipState = disp.shippingStateCode || recipient.shippingStateCode || recipient.stateCode || "-";
  const shipPin = disp.shippingPinCode || recipient.shippingPincode || recipient.pincode || "";
  const buyerLines = [
    recipient.name || "-",
    ...wrapLines(`Ship To: ${shipAddress}${disp.shippingCity ? `, ${disp.shippingCity}` : ""}${shipPin ? `, PIN ${shipPin}` : ""} (State ${shipState})`, 46),
    `GSTIN: ${recipient.gstin || "Unregistered"} | DL: ${recipient.licenceNumber || "-"}`,
  ];
  const boxH = Math.max(sellerLines.length, buyerLines.length) * 12 + 24;
  cmdRect(ctx, MARGIN, ctx.y - boxH, halfW, boxH);
  cmdRect(ctx, MARGIN + halfW + 10, ctx.y - boxH, halfW, boxH);
  cmdText(ctx, MARGIN + 8, ctx.y - 14, "CONSIGNOR (DISPATCHING BRANCH)", 8, true);
  cmdText(ctx, MARGIN + halfW + 18, ctx.y - 14, "CONSIGNEE / DELIVERY DESTINATION", 8, true);
  sellerLines.forEach((l, i) => cmdText(ctx, MARGIN + 8, ctx.y - 28 - i * 12, l, 8, i === 0));
  buyerLines.forEach((l, i) => cmdText(ctx, MARGIN + halfW + 18, ctx.y - 28 - i * 12, l, 8, i === 0));
  ctx.y -= boxH + 8;

  const logisticsLines: string[] = [
    `Packages: ${disp.packageCount ?? "-"} | Gross Weight: ${disp.grossWeightKg ?? "-"} kg | Distance: ${disp.distanceKm ?? "-"} km`,
    ...(disp.packingNotes ? [`Packing Instructions: ${disp.packingNotes}`] : []),
  ];
  if (!isPacking) {
    logisticsLines.push(
      `Transporter: ${disp.transporterName || "-"}${disp.transporterId ? ` (ID/GSTIN: ${disp.transporterId})` : ""} | Mode: ${String(disp.transportMode || "-").toUpperCase()}`,
      `Vehicle No: ${disp.vehicleNo || "-"} | LR / Consignment Ref: ${disp.consignmentRef || "-"}${disp.consignmentDate ? ` (${fmtDateIst(disp.consignmentDate)})` : ""}`,
      `GST Compliance — IRN: ${eInv.irn || (eInv.applicable ? "PENDING" : "N/A")} | E-Way Bill: ${ewb.ewbNo || (ewb.applicable ? "PENDING" : "N/A")}${ewb.validUntil ? ` (Valid ${ewb.validUntil})` : ""}`,
      `Consignment Invoice Total: ${formatInr(invoice.calculation?.totals?.payablePaise ?? Math.round((invoice.totalAmount || 0) * 100))}`,
    );
  }
  const logH = logisticsLines.length * 12 + 12;
  cmdRect(ctx, MARGIN, ctx.y - logH, CONTENT_W, logH, 0.97);
  cmdRect(ctx, MARGIN, ctx.y - logH, CONTENT_W, logH);
  logisticsLines.forEach((line, i) => cmdText(ctx, MARGIN + 8, ctx.y - 14 - i * 12, line, 8, i === 0));
  ctx.y -= logH + 10;

  const drawHdr = () => {
    cmdRect(ctx, MARGIN, ctx.y - 20, CONTENT_W, 20, 0.92);
    cmdRect(ctx, MARGIN, ctx.y - 20, CONTENT_W, 20);
    cmdText(ctx, MARGIN + 4, ctx.y - 13, "#", 7.5, true);
    cmdText(ctx, MARGIN + 22, ctx.y - 13, "Item Description / Mfr / HSN / Batch & Expiry", 7.5, true);
    cmdTextRight(ctx, MARGIN + 350, ctx.y - 13, "Billed", 7.5, true);
    cmdTextRight(ctx, MARGIN + 405, ctx.y - 13, "Free", 7.5, true);
    cmdTextRight(ctx, MARGIN + 470, ctx.y - 13, "Total Qty", 7.5, true);
    cmdTextRight(ctx, PAGE_W - MARGIN - 4, ctx.y - 13, isPacking ? "Picked" : "Value (INR)", 7.5, true);
    ctx.y -= 20;
  };
  drawHdr();

  const items = Array.isArray(invoice.items) ? invoice.items : [];
  items.forEach((item: any, idx: number) => {
    const batches = Array.isArray(item.batches) ? item.batches : [];
    const billedQty = Number(item.billedQuantity ?? item.quantity ?? 0);
    const freeQty = Number(item.freeQuantity ?? 0);
    const totalQty = Number(item.quantity ?? billedQty + freeQty);
    const unitName = item.unitSnapshot?.baseUnit || item.unitCode || "";
    const meta = `HSN ${item.hsnSacCode || "-"}${item.manufacturer ? ` | Mfr: ${item.manufacturer}` : ""}`;
    const bLines = batches.map((b: any) => `Batch ${b.batchNumber} | Exp ${b.expiryValue} | Lot Qty ${b.quantity} (${b.billedQuantity ?? b.quantity}B+${b.freeQuantity ?? 0}F)`);
    const descLines = wrapLines(item.description || "-", 44);
    const rowH = Math.max(24, (descLines.length + 1 + bLines.length) * 11 + 8);
    if (ctx.y - rowH < MARGIN + 80) {
      addPage(ctx);
      drawHdr();
    }
    const topY = ctx.y;
    cmdText(ctx, MARGIN + 4, topY - 12, String(idx + 1), 8, false);
    descLines.forEach((l, li) => cmdText(ctx, MARGIN + 22, topY - 12 - li * 10, l, 8, li === 0));
    cmdText(ctx, MARGIN + 22, topY - 12 - descLines.length * 10, meta, 7, false);
    bLines.forEach((bl: string, bi: number) => cmdText(ctx, MARGIN + 26, topY - 12 - (descLines.length + 1 + bi) * 10, bl, 7, false));

    cmdTextRight(ctx, MARGIN + 350, topY - 12, `${billedQty}`, 8, false);
    cmdTextRight(ctx, MARGIN + 405, topY - 12, `${freeQty}`, 8, false);
    cmdTextRight(ctx, MARGIN + 470, topY - 12, `${totalQty} ${unitName}`, 8, true);
    cmdTextRight(ctx, PAGE_W - MARGIN - 4, topY - 12, isPacking ? "[  ] OK" : formatInr(item.grossAmountPaise || 0), 8, true);
    cmdLine(ctx, MARGIN, topY - rowH, PAGE_W - MARGIN, topY - rowH, 0.35);
    ctx.y -= rowH;
  });

  ensureSpace(ctx, 85);
  ctx.y -= 16;
  cmdText(ctx, MARGIN, ctx.y, isPacking ? "Picked & Verified By:" : "Dispatched By (Store):", 8.5, true);
  cmdText(ctx, MARGIN + 260, ctx.y, isPacking ? "Packed & Sealed By:" : "Receiver / Transporter Signature & Seal:", 8.5, true);
  cmdLine(ctx, MARGIN, ctx.y - 34, MARGIN + 190, ctx.y - 34, 0.5);
  cmdLine(ctx, MARGIN + 260, ctx.y - 34, PAGE_W - MARGIN, ctx.y - 34, 0.5);
  cmdText(ctx, MARGIN, MARGIN + 6, `${title} | Invoice ${invoice.invoiceNumber || "-"} | Packed at: ${fmtDateTimeIst(disp.packedAt)} | Dispatched at: ${fmtDateTimeIst(disp.dispatchedAt)}`, 7, false);

  return serializePdf(ctx);
}

const CHALLAN_REASON_LABELS: Record<string, string> = {
  sale_on_approval: "Supply on Approval (Rule 55(1)(c))",
  quantity_unknown: "Supply Where Quantity Not Known at Removal (Rule 55(1)(c))",
  stock_transfer_same_state: "Intra-State Stock Transfer (Rule 55(1)(c))",
  job_work: "Goods Sent for Job Work (Sec 143 / Rule 55)",
  exhibition_or_testing: "Exhibition / Clinical Sample / Testing Movement",
};

/** Generate CGST Rule 55 Delivery Challan PDF (strictly for permitted non-sale / provisional movement scenarios). */
export function buildDeliveryChallanPdf(challan: any): Buffer {
  const seller = challan.sellerSnapshot || {};
  const buyer = challan.buyerSnapshot || {};
  const calc = challan.calculation || {};
  const totals = challan.totals || calc.totals || {};
  const taxMode = challan.taxMode || calc.taxMode || "sgst";
  const taxableTotalPaise = totals.taxablePaise ?? totals.baseAmountPaise ?? 0;
  const ewb = challan.eWayBill || {};
  const disp = challan.dispatch || {};

  const ctx: DrawContext = { pages: [], y: PAGE_H - MARGIN };
  addPage(ctx);

  cmdRect(ctx, MARGIN, ctx.y - 56, CONTENT_W, 56, 0.95);
  cmdRect(ctx, MARGIN, ctx.y - 56, CONTENT_W, 56);
  cmdText(ctx, MARGIN + 10, ctx.y - 17, "DELIVERY CHALLAN (CGST RULE 55)", 12, true);
  cmdText(ctx, MARGIN + 10, ctx.y - 32, `Challan No: ${challan.challanNumber || "-"}`, 10, true);
  cmdText(ctx, MARGIN + 10, ctx.y - 46, `Reason: ${CHALLAN_REASON_LABELS[challan.movementReason] || challan.movementReason || "-"}`, 8, true);
  cmdTextRight(ctx, PAGE_W - MARGIN - 10, ctx.y - 16, `Date: ${fmtDateTimeIst(challan.issuedAt)}`, 8, false);
  cmdTextRight(ctx, PAGE_W - MARGIN - 10, ctx.y - 29, `FY: ${challan.financialYear || "-"} | Status: ${String(challan.status || "open").toUpperCase()}`, 8.5, true);
  cmdTextRight(ctx, PAGE_W - MARGIN - 10, ctx.y - 42, "Original: Consignee | Duplicate: Transporter | Triplicate: Consignor", 7, false);
  ctx.y -= 64;

  const halfW = (CONTENT_W - 10) / 2;
  const sellerLines = [
    seller.legalName || "-",
    ...wrapLines([seller.address, seller.city, seller.pincode ? `PIN ${seller.pincode}` : ""].filter(Boolean).join(", "), 46),
    `GSTIN: ${seller.gstin || "-"} | State Code: ${seller.stateCode || "-"}`,
    `Drug Licences: ${(seller.wholesaleDrugLicenceNumbers || []).join(", ") || "-"}`,
  ];
  const buyerLines = [
    buyer.name || "-",
    `Type: ${String(buyer.customerType || "B2B").toUpperCase()} | GSTIN: ${buyer.gstin || "Unregistered"}`,
    ...wrapLines(`Bill To: ${[buyer.address, buyer.city, buyer.pincode ? `PIN ${buyer.pincode}` : ""].filter(Boolean).join(", ")} (State ${buyer.stateCode || "-"})`, 46),
    ...(buyer.shippingAddress
      ? wrapLines(`Ship To: ${[buyer.shippingAddress, buyer.shippingCity, (buyer.shippingPincode || buyer.shippingPinCode) ? `PIN ${buyer.shippingPincode || buyer.shippingPinCode}` : ""].filter(Boolean).join(", ")} (State ${buyer.shippingStateCode || buyer.stateCode || "-"})`, 46)
      : []),
    `Drug Licence: ${buyer.licence?.number || buyer.licenceNumber || "-"}`,
  ];
  const boxH = Math.max(sellerLines.length, buyerLines.length) * 12 + 24;
  cmdRect(ctx, MARGIN, ctx.y - boxH, halfW, boxH);
  cmdRect(ctx, MARGIN + halfW + 10, ctx.y - boxH, halfW, boxH);
  cmdText(ctx, MARGIN + 8, ctx.y - 14, "CONSIGNOR (SELLER)", 8, true);
  cmdText(ctx, MARGIN + halfW + 18, ctx.y - 14, "CONSIGNEE (RECIPIENT)", 8, true);
  sellerLines.forEach((l, i) => cmdText(ctx, MARGIN + 8, ctx.y - 28 - i * 12, l, 8, i === 0));
  buyerLines.forEach((l, i) => cmdText(ctx, MARGIN + halfW + 18, ctx.y - 28 - i * 12, l, 8, i === 0));
  ctx.y -= boxH + 8;

  const movementNotes = challan.reasonNotes || challan.reasonDetails;
  const infoLines: string[] = [
    "NOT A GST TAX INVOICE — Issued strictly under Rule 55 of CGST Rules, 2017. Goods transferred retain provisional valuation until Tax Invoice conversion or return.",
    ...(movementNotes ? [`Movement Notes: ${movementNotes}`] : []),
    ...(challan.convertedInvoiceNumber ? [`Converted To B2B Tax Invoice: ${challan.convertedInvoiceNumber} on ${fmtDateIst(challan.convertedAt)}`] : []),
    ...(ewb.applicable || ewb.ewbNo ? [`E-Way Bill: ${ewb.ewbNo || "PENDING"}${ewb.validUntil ? ` (Valid Till: ${ewb.validUntil})` : ""}`] : []),
    ...(disp.vehicleNo || disp.transporterName || disp.consignmentRef
      ? [`Transport: ${disp.transporterName || "-"} | Mode ${String(disp.transportMode || "-").toUpperCase()} | Vehicle ${disp.vehicleNo || "-"} | LR ${disp.consignmentRef || "-"} | Pkgs ${disp.packageCount ?? "-"}`]
      : []),
  ];
  const infoH = infoLines.length * 12 + 10;
  cmdRect(ctx, MARGIN, ctx.y - infoH, CONTENT_W, infoH, 0.97);
  cmdRect(ctx, MARGIN, ctx.y - infoH, CONTENT_W, infoH);
  infoLines.forEach((l, i) => cmdText(ctx, MARGIN + 8, ctx.y - 13 - i * 12, l, 7.5, i === 0));
  ctx.y -= infoH + 10;

  const drawHdr = () => {
    cmdRect(ctx, MARGIN, ctx.y - 20, CONTENT_W, 20, 0.92);
    cmdRect(ctx, MARGIN, ctx.y - 20, CONTENT_W, 20);
    cmdText(ctx, MARGIN + 4, ctx.y - 13, "#", 7.5, true);
    cmdText(ctx, MARGIN + 18, ctx.y - 13, "Item / Mfr / HSN / Batch & Exp", 7.5, true);
    cmdTextRight(ctx, MARGIN + 258, ctx.y - 13, "Qty", 7.5, true);
    cmdTextRight(ctx, MARGIN + 324, ctx.y - 13, "Prov. Rate", 7.5, true);
    cmdTextRight(ctx, MARGIN + 394, ctx.y - 13, "Taxable", 7.5, true);
    cmdTextRight(ctx, MARGIN + 458, ctx.y - 13, "GST", 7.5, true);
    cmdTextRight(ctx, PAGE_W - MARGIN - 4, ctx.y - 13, "Prov. Total", 7.5, true);
    ctx.y -= 20;
  };
  drawHdr();

  const lines = Array.isArray(challan.lines) ? challan.lines : [];
  lines.forEach((line: any, idx: number) => {
    const calcLine = (calc.lines || []).find((c: any) => c.lineId === line.lineId) || {};
    const batches = Array.isArray(line.batches) ? line.batches : [];
    const freeQty = Number(line.freeQuantity ?? 0);
    const billedQty = Number(line.billedQuantity ?? line.quantity ?? 0);
    const totalQty = Number(line.quantity ?? billedQty + freeQty);
    const unitName = line.unitSnapshot?.baseUnit || line.unitCode || "";
    const meta = `HSN ${line.hsnCode || "-"}${line.manufacturer ? ` | Mfr: ${line.manufacturer}` : ""}`;
    const bLines = batches.map((b: any) => `Batch ${b.batchNumber} | Exp ${b.expiryValue} | Qty ${b.quantity} (${b.billedQuantity ?? b.quantity}B+${b.freeQuantity ?? 0}F)`);
    const descLines = wrapLines(line.description || "-", 30);
    const rowH = Math.max(28, (descLines.length + 1 + bLines.length) * 11 + 8);
    if (ctx.y - rowH < MARGIN + 85) {
      addPage(ctx);
      drawHdr();
    }
    const topY = ctx.y;
    cmdText(ctx, MARGIN + 4, topY - 12, String(idx + 1), 8, false);
    descLines.forEach((l, li) => cmdText(ctx, MARGIN + 18, topY - 12 - li * 10, l, 8, li === 0));
    cmdText(ctx, MARGIN + 18, topY - 12 - descLines.length * 10, meta, 7, false);
    bLines.forEach((bl: string, bi: number) => cmdText(ctx, MARGIN + 22, topY - 12 - (descLines.length + 1 + bi) * 10, bl, 7, false));

    const ratePaise =
      line.billedRateNumeratorPaise !== undefined && line.billedRateDenominatorUnits
        ? Math.round(line.billedRateNumeratorPaise / line.billedRateDenominatorUnits)
        : 0;
    const lineTaxablePaise = calcLine.baseAmountPaise ?? line.taxableAmountPaise ?? 0;
    const lineCgstPaise = calcLine.cgstPaise ?? line.cgstPaise ?? 0;
    const lineSgstPaise = calcLine.sgstPaise ?? line.sgstPaise ?? 0;
    const lineUtgstPaise = calcLine.utgstPaise ?? line.utgstPaise ?? 0;
    const lineIgstPaise = calcLine.igstPaise ?? line.igstPaise ?? 0;
    const taxPaise = lineCgstPaise + lineSgstPaise + lineUtgstPaise + lineIgstPaise;
    const lineGrossPaise = calcLine.grossAmountPaise ?? line.totalAmountPaise ?? lineTaxablePaise + taxPaise;
    cmdTextRight(ctx, MARGIN + 258, topY - 12, freeQty > 0 ? `${billedQty}+${freeQty} ${unitName}` : `${totalQty} ${unitName}`, 7.5, false);
    cmdTextRight(ctx, MARGIN + 324, topY - 12, formatInr(ratePaise), 7.5, false);
    cmdTextRight(ctx, MARGIN + 394, topY - 12, formatInr(lineTaxablePaise), 7.5, false);
    cmdTextRight(ctx, MARGIN + 458, topY - 12, `${line.gstRate ?? 0}%`, 7.5, false);
    cmdTextRight(ctx, MARGIN + 458, topY - 22, formatInr(taxPaise), 7, false);
    cmdTextRight(ctx, PAGE_W - MARGIN - 4, topY - 12, formatInr(lineGrossPaise), 8, true);
    cmdLine(ctx, MARGIN, topY - rowH, PAGE_W - MARGIN, topY - rowH, 0.35);
    ctx.y -= rowH;
  });

  ensureSpace(ctx, 115);
  ctx.y -= 12;
  const sumTop = ctx.y;
  const invoiceDiscountPaise = totals.invoiceDiscountPaise || 0;
  const roundOffPaise = totals.roundOffPaise || 0;
  const totLines: Array<[string, string, boolean?]> = [
    ...(invoiceDiscountPaise > 0 ? [["Provisional Invoice Discount", `-${formatInr(invoiceDiscountPaise)}`] as [string, string]] : []),
    ["Provisional Taxable Value", formatInr(taxableTotalPaise)],
    ...(taxMode === "igst"
      ? [["Provisional IGST", formatInr(totals.igstPaise || 0)] as [string, string]]
      : [
          ["Provisional CGST", formatInr(totals.cgstPaise || 0)] as [string, string],
          [taxMode === "utgst" ? "Provisional UTGST" : "Provisional SGST", formatInr(taxMode === "utgst" ? totals.utgstPaise || 0 : totals.sgstPaise || 0)] as [string, string],
        ]),
    ...(roundOffPaise !== 0
      ? [["Round Off", `${roundOffPaise < 0 ? "-" : "+"}${formatInr(Math.abs(roundOffPaise))}`] as [string, string]]
      : []),
    ["Provisional Consignment Value", formatInr(totals.payablePaise || 0), true],
  ];
  const boxW = 240;
  const tBoxH = totLines.length * 14 + 12;
  cmdRect(ctx, PAGE_W - MARGIN - boxW, sumTop - tBoxH, boxW, tBoxH);
  totLines.forEach(([lbl, val, b], idx) => {
    cmdText(ctx, PAGE_W - MARGIN - boxW + 8, sumTop - 15 - idx * 14, lbl, 8, Boolean(b));
    cmdTextRight(ctx, PAGE_W - MARGIN - 8, sumTop - 15 - idx * 14, val, 8, Boolean(b));
  });
  cmdText(ctx, MARGIN, sumTop - 15, `For ${seller.legalName || "Consignor"}`, 8.5, true);
  cmdText(ctx, MARGIN, sumTop - 50, "Authorised Signatory (Sign on Print)", 8, false);
  cmdText(ctx, MARGIN, MARGIN + 6, `CGST Rule 55 Delivery Challan ${challan.challanNumber || ""}`, 7, false);

  return serializePdf(ctx);
}

/** Generate Retail Tax Invoice / Bill of Supply PDF (clean receipt without internal ObjectIds). */
export function buildRetailInvoicePdf(invoice: any): Buffer {
  const doc = invoice.taxDocument || {};
  const issuer = doc.issuer || {};
  const recipient = doc.recipient || {};
  const calc = invoice.calculation || {};
  const totals = calc.totals || {};

  const docTitle =
    doc.kind === "bill_of_supply"
      ? "BILL OF SUPPLY (RETAIL)"
      : doc.kind === "invoice_cum_bill_of_supply"
        ? "TAX INVOICE-CUM-BILL OF SUPPLY (RETAIL)"
        : "TAX INVOICE (RETAIL)";

  const ctx: DrawContext = { pages: [], y: PAGE_H - MARGIN };
  addPage(ctx);

  cmdRect(ctx, MARGIN, ctx.y - 46, CONTENT_W, 46, 0.95);
  cmdRect(ctx, MARGIN, ctx.y - 46, CONTENT_W, 46);
  cmdText(ctx, MARGIN + 10, ctx.y - 18, docTitle, 11.5, true);
  cmdText(ctx, MARGIN + 10, ctx.y - 34, `Bill No: ${invoice.invoiceNumber || "-"}`, 9.5, true);
  cmdTextRight(ctx, PAGE_W - MARGIN - 10, ctx.y - 17, `Date: ${fmtDateTimeIst(invoice.issuedAt)}`, 8.5, false);
  cmdTextRight(ctx, PAGE_W - MARGIN - 10, ctx.y - 31, `Status: ${String(invoice.status || "unpaid").toUpperCase()}`, 8.5, true);
  ctx.y -= 56;

  const halfW = (CONTENT_W - 10) / 2;
  const sellerLines = [
    issuer.legalName || "Pharmacy",
    ...wrapLines(issuer.address || "-", 44),
    ...(issuer.gstin ? [`GSTIN: ${issuer.gstin}`] : []),
    `DL: ${(issuer.drugLicenceNumbers || []).join(", ") || "-"}`,
  ];
  const buyerLines = [
    recipient.name || invoice.customerSnapshot?.name || "Walk-in Customer",
    ...(recipient.phone || invoice.customerSnapshot?.phone ? [`Phone: ${recipient.phone || invoice.customerSnapshot?.phone}`] : []),
    ...(recipient.gstin ? [`GSTIN: ${recipient.gstin}`] : []),
  ];
  const boxH = Math.max(sellerLines.length, buyerLines.length) * 12 + 22;
  cmdRect(ctx, MARGIN, ctx.y - boxH, halfW, boxH);
  cmdRect(ctx, MARGIN + halfW + 10, ctx.y - boxH, halfW, boxH);
  cmdText(ctx, MARGIN + 8, ctx.y - 13, "PHARMACY ISSUER", 8, true);
  cmdText(ctx, MARGIN + halfW + 18, ctx.y - 13, "CUSTOMER", 8, true);
  sellerLines.forEach((l, i) => cmdText(ctx, MARGIN + 8, ctx.y - 27 - i * 12, l, 8, i === 0));
  buyerLines.forEach((l, i) => cmdText(ctx, MARGIN + halfW + 18, ctx.y - 27 - i * 12, l, 8, i === 0));
  ctx.y -= boxH + 10;

  const drawHdr = () => {
    cmdRect(ctx, MARGIN, ctx.y - 20, CONTENT_W, 20, 0.92);
    cmdRect(ctx, MARGIN, ctx.y - 20, CONTENT_W, 20);
    cmdText(ctx, MARGIN + 4, ctx.y - 13, "#", 7.5, true);
    cmdText(ctx, MARGIN + 20, ctx.y - 13, "Medicine / HSN / Batch & Expiry", 7.5, true);
    cmdTextRight(ctx, MARGIN + 280, ctx.y - 13, "Qty", 7.5, true);
    cmdTextRight(ctx, MARGIN + 355, ctx.y - 13, "Rate", 7.5, true);
    cmdTextRight(ctx, MARGIN + 425, ctx.y - 13, "Tax", 7.5, true);
    cmdTextRight(ctx, PAGE_W - MARGIN - 4, ctx.y - 13, "Total (INR)", 7.5, true);
    ctx.y -= 20;
  };
  drawHdr();

  const items = Array.isArray(invoice.items) ? invoice.items : [];
  items.forEach((item: any, idx: number) => {
    const descLines = wrapLines(item.description || "-", 38);
    const meta = `HSN ${item.hsnSacCode || "-"} | GST ${item.gstRate ?? 0}%`;
    const batches = (item.batches || []).map((b: any) => `Batch ${b.batchNumber} (${b.expiryValue || "-"}) x ${b.quantity}`);
    const rowH = Math.max(24, (descLines.length + 1 + batches.length) * 10 + 8);
    if (ctx.y - rowH < MARGIN + 80) {
      addPage(ctx);
      drawHdr();
    }
    const topY = ctx.y;
    cmdText(ctx, MARGIN + 4, topY - 12, String(idx + 1), 8, false);
    descLines.forEach((l, li) => cmdText(ctx, MARGIN + 20, topY - 12 - li * 10, l, 8, li === 0));
    cmdText(ctx, MARGIN + 20, topY - 12 - descLines.length * 10, meta, 7, false);
    batches.forEach((bl: string, bi: number) => cmdText(ctx, MARGIN + 24, topY - 12 - (descLines.length + 1 + bi) * 10, bl, 7, false));
    cmdTextRight(ctx, MARGIN + 280, topY - 12, String(item.quantity ?? 0), 8, false);
    cmdTextRight(ctx, MARGIN + 355, topY - 12, formatInr(Math.round((item.amount || 0) * 100)), 8, false);
    const lineTax = (item.cgstPaise ?? Math.round((item.cgstAmount || 0) * 100)) + (item.sgstPaise ?? Math.round((item.sgstAmount || 0) * 100)) + (item.igstPaise ?? Math.round((item.igstAmount || 0) * 100)) + (item.utgstPaise ?? Math.round((item.utgstAmount || 0) * 100));
    cmdTextRight(ctx, MARGIN + 425, topY - 12, formatInr(lineTax), 8, false);
    const lineGross = item.grossAmountPaise ?? Math.round((item.totalItemAmount || item.amount * item.quantity || 0) * 100);
    cmdTextRight(ctx, PAGE_W - MARGIN - 4, topY - 12, formatInr(lineGross), 8, true);
    cmdLine(ctx, MARGIN, topY - rowH, PAGE_W - MARGIN, topY - rowH, 0.3);
    ctx.y -= rowH;
  });

  ensureSpace(ctx, 85);
  const payable = totals.payablePaise ?? Math.round((invoice.totalAmount || 0) * 100);
  const sumTop = ctx.y - 8;
  const totLines: Array<[string, string, boolean?]> = [
    ["Taxable Value", formatInr(totals.baseAmountPaise ?? Math.round((invoice.subtotal || 0) * 100))],
    ["Total GST", formatInr(totals.taxPaise ?? Math.round((invoice.tax || 0) * 100))],
    ["Grand Total", formatInr(payable), true],
  ];
  const boxW = 220;
  const tBoxH = totLines.length * 14 + 12;
  cmdRect(ctx, PAGE_W - MARGIN - boxW, sumTop - tBoxH, boxW, tBoxH);
  totLines.forEach(([lbl, val, b], idx) => {
    cmdText(ctx, PAGE_W - MARGIN - boxW + 8, sumTop - 15 - idx * 14, lbl, 8.5, Boolean(b));
    cmdTextRight(ctx, PAGE_W - MARGIN - 8, sumTop - 15 - idx * 14, val, 8.5, Boolean(b));
  });
  cmdText(ctx, MARGIN, sumTop - 15, `For ${issuer.legalName || "Pharmacy"}`, 8.5, true);
  cmdText(ctx, MARGIN, MARGIN + 6, `Pharmacy Bill ${invoice.invoiceNumber || ""}`, 7, false);
  return serializePdf(ctx);
}

/** Generate Pharmacy Purchase Order PDF for supplier sharing without internal ObjectIds. */
export function buildPurchaseOrderPdf(order: any): Buffer {
  const buyer = order.buyerSnapshot || {};
  const supplier = order.supplierSnapshot || {};

  const ctx: DrawContext = { pages: [], y: PAGE_H - MARGIN };
  addPage(ctx);

  cmdRect(ctx, MARGIN, ctx.y - 46, CONTENT_W, 46, 0.95);
  cmdRect(ctx, MARGIN, ctx.y - 46, CONTENT_W, 46);
  cmdText(ctx, MARGIN + 10, ctx.y - 18, "PHARMACY PURCHASE ORDER", 12, true);
  cmdText(ctx, MARGIN + 10, ctx.y - 34, `Order Ref: ${order.reference || "-"}`, 9.5, true);
  cmdTextRight(ctx, PAGE_W - MARGIN - 10, ctx.y - 17, `Date: ${fmtDateTimeIst(order.createdAt)}`, 8.5, false);
  cmdTextRight(ctx, PAGE_W - MARGIN - 10, ctx.y - 31, `Status: ${String(order.state || "draft").toUpperCase()}`, 8.5, true);
  ctx.y -= 56;

  const halfW = (CONTENT_W - 10) / 2;
  const buyerLines = [
    buyer.name || "Buyer Pharmacy",
    ...wrapLines(buyer.address || "-", 44),
    ...(buyer.gstin ? [`GSTIN: ${buyer.gstin}`] : []),
  ];
  const supLines = [
    supplier.name || "Supplier",
    ...wrapLines(supplier.address || "-", 44),
    ...(supplier.gstin ? [`GSTIN: ${supplier.gstin}`] : []),
  ];
  const boxH = Math.max(buyerLines.length, supLines.length) * 12 + 22;
  cmdRect(ctx, MARGIN, ctx.y - boxH, halfW, boxH);
  cmdRect(ctx, MARGIN + halfW + 10, ctx.y - boxH, halfW, boxH);
  cmdText(ctx, MARGIN + 8, ctx.y - 13, "BUYER / ORDERING BRANCH", 8, true);
  cmdText(ctx, MARGIN + halfW + 18, ctx.y - 13, "SUPPLIER", 8, true);
  buyerLines.forEach((l, i) => cmdText(ctx, MARGIN + 8, ctx.y - 27 - i * 12, l, 8, i === 0));
  supLines.forEach((l, i) => cmdText(ctx, MARGIN + halfW + 18, ctx.y - 27 - i * 12, l, 8, i === 0));
  ctx.y -= boxH + 10;

  const drawHdr = () => {
    cmdRect(ctx, MARGIN, ctx.y - 20, CONTENT_W, 20, 0.92);
    cmdRect(ctx, MARGIN, ctx.y - 20, CONTENT_W, 20);
    cmdText(ctx, MARGIN + 4, ctx.y - 13, "#", 7.5, true);
    cmdText(ctx, MARGIN + 22, ctx.y - 13, "Ordered Medicine / Generic / Manufacturer", 7.5, true);
    cmdTextRight(ctx, MARGIN + 390, ctx.y - 13, "Pack", 7.5, true);
    cmdTextRight(ctx, PAGE_W - MARGIN - 4, ctx.y - 13, "Ordered Qty", 7.5, true);
    ctx.y -= 20;
  };
  drawHdr();

  const lines = Array.isArray(order.lines) ? order.lines : [];
  lines.forEach((line: any, idx: number) => {
    const snap = line.medicineSnapshot || {};
    const unit = line.unitSnapshot || {};
    const label = [snap.name, snap.strength, snap.genericName].filter(Boolean).join(" · ") || "Item";
    const descLines = wrapLines(label, 52);
    const meta = snap.manufacturer ? `Mfr: ${snap.manufacturer}` : "";
    const rowH = Math.max(22, (descLines.length + (meta ? 1 : 0)) * 10 + 8);
    if (ctx.y - rowH < MARGIN + 60) {
      addPage(ctx);
      drawHdr();
    }
    const topY = ctx.y;
    cmdText(ctx, MARGIN + 4, topY - 12, String(idx + 1), 8, false);
    descLines.forEach((l, li) => cmdText(ctx, MARGIN + 22, topY - 12 - li * 10, l, 8, li === 0));
    if (meta) cmdText(ctx, MARGIN + 22, topY - 12 - descLines.length * 10, meta, 7, false);
    cmdTextRight(ctx, MARGIN + 390, topY - 12, unit.packUnit ? `${unit.unitsPerPack || 1}/${unit.packUnit}` : "-", 8, false);
    cmdTextRight(ctx, PAGE_W - MARGIN - 4, topY - 12, `${line.quantity ?? 0} ${unit.baseUnit || "unit"}`, 8, true);
    cmdLine(ctx, MARGIN, topY - rowH, PAGE_W - MARGIN, topY - rowH, 0.3);
    ctx.y -= rowH;
  });

  ensureSpace(ctx, 48);
  cmdText(ctx, MARGIN, ctx.y - 18, "Rates, GST split, batches, and delivery remain subject to pharmacy verification upon receipt.", 8, false);
  cmdText(ctx, MARGIN, MARGIN + 6, `Purchase Order ${order.reference || ""}`, 7, false);
  return serializePdf(ctx);
}

/** Generate Consolidated B2B Customer Period Statement PDF (statutory alternative to prohibited consolidated tax invoices). */
export function buildCustomerStatementPdf(statement: any): Buffer {
  const period = statement.period || {};
  const pSummary = statement.periodSummary || {};
  const cSummary = statement.creditSummary || {};
  const ageing = statement.ageing || {};

  const ctx: DrawContext = { pages: [], y: PAGE_H - MARGIN };
  addPage(ctx);

  cmdRect(ctx, MARGIN, ctx.y - 50, CONTENT_W, 50, 0.95);
  cmdRect(ctx, MARGIN, ctx.y - 50, CONTENT_W, 50);
  cmdText(ctx, MARGIN + 10, ctx.y - 18, "CONSOLIDATED CUSTOMER ACCOUNT STATEMENT (B2B)", 11.5, true);
  cmdText(ctx, MARGIN + 10, ctx.y - 34, `Customer: ${statement.customerName || "-"} | GSTIN: ${statement.gstin || "Unregistered"} | State: ${statement.stateCode || "-"}`, 8.5, true);
  cmdTextRight(ctx, PAGE_W - MARGIN - 10, ctx.y - 17, `Period: ${period.startDate || "Opening"} to ${period.endDate || fmtDateIst(statement.asOf)}`, 8, true);
  cmdTextRight(ctx, PAGE_W - MARGIN - 10, ctx.y - 31, `Generated: ${fmtDateTimeIst(statement.asOf)}`, 7.5, false);
  ctx.y -= 58;

  const summaryRows: Array<[string, string]> = [
    ["Opening Balance Before Period", formatInr(pSummary.openingDuePaise ?? 0)],
    ["Period Billed Invoices", formatInr(pSummary.periodBilledPaise ?? statement.totals?.totalPaise ?? 0)],
    ["Period Collections & Adjustments", formatInr(pSummary.periodCollectedPaise ?? statement.totals?.paidPaise ?? 0)],
    ["Period Credit Notes Issued", formatInr(pSummary.periodCreditedPaise ?? statement.totals?.creditedPaise ?? 0)],
    ["Closing Receivable Due (Branch)", formatInr(statement.totals?.duePaise ?? 0)],
    ["Unadjusted Customer Advance", formatInr(statement.totals?.advanceBalancePaise ?? 0)],
    ["Pending PDC (Not Cleared)", formatInr(statement.totals?.pendingPdcPaise ?? 0)],
    ["Org Outstanding / Credit Limit", `${formatInr(cSummary.orgOutstandingPaise ?? 0)} / ${cSummary.limitPaise != null ? formatInr(cSummary.limitPaise) : "No Limit"}`],
  ];
  const sumH = Math.ceil(summaryRows.length / 2) * 14 + 14;
  cmdRect(ctx, MARGIN, ctx.y - sumH, CONTENT_W, sumH, 0.97);
  cmdRect(ctx, MARGIN, ctx.y - sumH, CONTENT_W, sumH);
  const colW = (CONTENT_W - 24) / 2;
  summaryRows.forEach(([label, val], idx) => {
    const col = idx % 2;
    const row = Math.floor(idx / 2);
    const xBase = MARGIN + 8 + col * (colW + 8);
    const yPos = ctx.y - 15 - row * 14;
    cmdText(ctx, xBase, yPos, `${label}:`, 8, idx === 4);
    cmdTextRight(ctx, xBase + colW, yPos, val, 8, true);
  });
  ctx.y -= sumH + 8;

  // Ageing strip
  cmdRect(ctx, MARGIN, ctx.y - 24, CONTENT_W, 24);
  cmdText(
    ctx,
    MARGIN + 8,
    ctx.y - 15,
    `Ageing Due — Current: ${formatInr(ageing.currentPaise ?? 0)} | 1-30d: ${formatInr(ageing.days1To30Paise ?? 0)} | 31-60d: ${formatInr(ageing.days31To60Paise ?? 0)} | 61-90d: ${formatInr(ageing.days61To90Paise ?? 0)} | 90+d: ${formatInr(ageing.daysOver90Paise ?? 0)}`,
    7.5,
    true,
  );
  ctx.y -= 34;

  // Invoices Table
  const drawInvHdr = () => {
    cmdRect(ctx, MARGIN, ctx.y - 20, CONTENT_W, 20, 0.92);
    cmdRect(ctx, MARGIN, ctx.y - 20, CONTENT_W, 20);
    cmdText(ctx, MARGIN + 6, ctx.y - 13, "Invoice No & Compliance", 7.5, true);
    cmdText(ctx, MARGIN + 190, ctx.y - 13, "Date / Due Date", 7.5, true);
    cmdTextRight(ctx, MARGIN + 350, ctx.y - 13, "Invoice Total", 7.5, true);
    cmdTextRight(ctx, MARGIN + 435, ctx.y - 13, "Paid / Credited", 7.5, true);
    cmdTextRight(ctx, PAGE_W - MARGIN - 6, ctx.y - 13, "Balance Due", 7.5, true);
    ctx.y -= 20;
  };
  cmdText(ctx, MARGIN, ctx.y - 4, "B2B Tax Invoices & Ledger Activity", 9, true);
  ctx.y -= 10;
  drawInvHdr();

  const invoices = Array.isArray(statement.invoices) ? statement.invoices : [];
  if (invoices.length === 0) {
    cmdText(ctx, MARGIN + 8, ctx.y - 14, "No invoices in the selected period.", 8, false);
    ctx.y -= 22;
  } else {
    invoices.forEach((inv: any) => {
      const hasSub = Boolean(inv.eInvoice?.irn || inv.eWayBill?.ewbNo);
      const rowH = hasSub ? 28 : 18;
      if (ctx.y - rowH < MARGIN + 55) {
        addPage(ctx);
        drawInvHdr();
      }
      const topY = ctx.y;
      cmdText(ctx, MARGIN + 6, topY - 12, `${inv.invoiceNumber || "-"} (${inv.status || "-"})`, 8, true);
      if (hasSub) {
        cmdText(
          ctx,
          MARGIN + 6,
          topY - 23,
          `${inv.eInvoice?.irn ? `IRN ${String(inv.eInvoice.irn).slice(0, 18)}...` : ""}${inv.eWayBill?.ewbNo ? ` EWB ${inv.eWayBill.ewbNo}` : ""}`.trim(),
          7,
          false,
        );
      }
      cmdText(ctx, MARGIN + 190, topY - 12, `${fmtDateIst(inv.issuedAt)}${inv.creditDueAt ? ` / Due ${fmtDateIst(inv.creditDueAt)}` : ""}`, 7.5, false);
      cmdTextRight(ctx, MARGIN + 350, topY - 12, formatInr(inv.totalPaise ?? 0), 8, false);
      cmdTextRight(ctx, MARGIN + 435, topY - 12, formatInr((inv.paidPaise ?? 0) + (inv.creditedPaise ?? 0)), 8, false);
      cmdTextRight(ctx, PAGE_W - MARGIN - 6, topY - 12, formatInr(inv.balancePaise ?? 0), 8, true);
      cmdLine(ctx, MARGIN, topY - rowH, PAGE_W - MARGIN, topY - rowH, 0.35);
      ctx.y -= rowH;
    });
  }

  const openChallans = Array.isArray(statement.openChallans) ? statement.openChallans : [];
  if (openChallans.length > 0) {
    ensureSpace(ctx, 50);
    ctx.y -= 10;
    cmdText(ctx, MARGIN, ctx.y, "Open CGST Rule 55 Delivery Challans (Pending Tax Invoice Conversion or Return)", 8.5, true);
    ctx.y -= 14;
    openChallans.forEach((ch: any) => {
      ensureSpace(ctx, 18);
      cmdText(ctx, MARGIN + 8, ctx.y, `${ch.challanNumber} | ${CHALLAN_REASON_LABELS[ch.movementReason] || ch.movementReason} | Issued ${fmtDateIst(ch.issuedAt)} | Provisional ${formatInr(ch.provisionalTotalPaise ?? 0)}`, 7.5, false);
      ctx.y -= 13;
    });
  }

  ensureSpace(ctx, 45);
  ctx.y -= 10;
  const noticeLines = wrapLines(
    "STATEMENT OF ACCOUNT ONLY — NOT A CONSOLIDATED GST TAX INVOICE. Under CGST Rule 46, each registered B2B taxable supply requires an individual Tax Invoice (and IRN where applicable). Reference individual invoice numbers above for GST returns and Input Tax Credit.",
    108,
  );
  noticeLines.forEach((line, idx) => {
    cmdText(ctx, MARGIN, MARGIN + 26 - idx * 10, line, 7.2, idx === 0);
  });

  return serializePdf(ctx);
}
