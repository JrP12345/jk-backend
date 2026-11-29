import { describe, expect, it } from "vitest";
import {
  buildGstr1Payload,
  formatGstr1Date,
  formatGstr1Period,
  GSTR1_B2CL_THRESHOLD_PAISE,
  normalizeGstr1Uqc,
  type Gstr1SourceCreditNote,
  type Gstr1SourceInvoice,
} from "../utilities/pharmacyGstr1.ts";
import {
  accountingExportOptions,
  accountingLedgers,
  pharmacyTallyXml,
} from "../utilities/pharmacyAccountingExport.ts";
import type { PharmacyReportPage } from "../services/PharmacyReportService.ts";

const baseLedgers = {
  receivable: "Debtors & Trade",
  sales: "Pharma Sales",
  cgst: "Output CGST",
  sgst: "Output SGST",
  utgst: "Output UTGST",
  igst: "Output IGST",
  rounding: "Round Off",
};

const sampleDigest = "a".repeat(64);
const sampleLocationId = "1".repeat(24);

describe("GSTN GSTR-1 JSON builder and UQC normalization", () => {
  it("normalizes pharmacy units to official GSTN UQC codes and formats return dates", () => {
    expect(normalizeGstr1Uqc("TAB")).toBe("TBS");
    expect(normalizeGstr1Uqc("str")).toBe("PAC");
    expect(normalizeGstr1Uqc("bot")).toBe("BTL");
    expect(normalizeGstr1Uqc("AMP")).toBe("OTH");
    expect(normalizeGstr1Uqc("unknown")).toBe("OTH");
    expect(GSTR1_B2CL_THRESHOLD_PAISE).toBe(10_000_000);
    expect(formatGstr1Period("2026-11-30")).toBe("112026");
    expect(formatGstr1Date(new Date("2026-11-20T18:45:00.000Z"), "Asia/Kolkata")).toBe("21-11-2026");
  });

  it("builds official Phase-3 GSTR-1 JSON with B2B, B2CL, B2CS, CDNR, separated Table 12 HSN, Doc Issue, and excludes commercial CNs", () => {
    const invoices: Gstr1SourceInvoice[] = [
      {
        id: "inv-b2b-intra",
        invoiceNumber: "WHL-2026-0001",
        invoiceSeries: "WHL-2026",
        issuedAt: new Date("2026-11-10T06:00:00.000Z"),
        documentVersion: 4,
        invoiceType: "tax_invoice",
        status: "issued",
        placeOfSupply: "24",
        isInterstate: false,
        customerName: "MedPlus Gujarat",
        customerGstin: "24AABCM1111F1Z5",
        payablePaise: 112000, // 1000.00 base + 120.00 tax (60+60) = 1120.00
        baseAmountPaise: 100000,
        cgstPaise: 6000,
        sgstPaise: 6000,
        utgstPaise: 0,
        igstPaise: 0,
        roundOffPaise: 0,
        lines: [
          {
            hsnCode: "3004",
            description: "Azithromycin 500",
            unitCode: "TAB",
            quantity: 120, // 100 billed + 20 scheme free -> HSN qty includes free units
            gstRateBps: 1200,
            baseAmountPaise: 100000,
            cgstPaise: 6000,
            sgstPaise: 6000,
            utgstPaise: 0,
            igstPaise: 0,
          },
        ],
      },
      {
        id: "inv-b2b-inter",
        invoiceNumber: "WHL-2026-0002",
        invoiceSeries: "WHL-2026",
        issuedAt: new Date("2026-11-12T06:00:00.000Z"),
        documentVersion: 4,
        invoiceType: "tax_invoice",
        status: "issued",
        placeOfSupply: "27",
        isInterstate: true,
        customerName: "Sahyadri Distributors",
        customerGstin: "27AABCS2222F1Z5",
        payablePaise: 52500,
        baseAmountPaise: 50000,
        cgstPaise: 0,
        sgstPaise: 0,
        utgstPaise: 0,
        igstPaise: 2500,
        roundOffPaise: 0,
        lines: [
          {
            hsnCode: "30049099",
            description: "Paracetamol Syrup",
            unitCode: "BOT",
            quantity: 50,
            gstRateBps: 500,
            baseAmountPaise: 50000,
            cgstPaise: 0,
            sgstPaise: 0,
            utgstPaise: 0,
            igstPaise: 2500,
          },
        ],
      },
      {
        // Inter-state unregistered > Rs 1,00,000 -> must classify into B2CL & hsn_b2c
        id: "inv-b2cl",
        invoiceNumber: "RET-2026-0001",
        invoiceSeries: "RET-2026",
        issuedAt: new Date("2026-11-15T06:00:00.000Z"),
        documentVersion: 2,
        invoiceType: "tax_invoice",
        status: "issued",
        placeOfSupply: "29",
        isInterstate: true,
        payablePaise: 10640000, // 95,000 base + 12% IGST 11,400 = 1,06,400 > B2CL threshold (1,00,000)
        baseAmountPaise: 9500000,
        cgstPaise: 0,
        sgstPaise: 0,
        utgstPaise: 0,
        igstPaise: 1140000,
        roundOffPaise: 0,
        lines: [
          {
            hsnCode: "9018",
            description: "Surgical Monitor",
            unitCode: "NOS",
            quantity: 1,
            gstRateBps: 1200,
            baseAmountPaise: 9500000,
            cgstPaise: 0,
            sgstPaise: 0,
            utgstPaise: 0,
            igstPaise: 1140000,
          },
        ],
      },
      {
        // Retail Intra-State -> maps CGST+SGST under B2CS INTRA & hsn_b2c
        id: "inv-b2cs-intra",
        invoiceNumber: "RET-2026-0002",
        invoiceSeries: "RET-2026",
        issuedAt: new Date("2026-11-16T06:00:00.000Z"),
        documentVersion: 2,
        invoiceType: "tax_invoice",
        status: "issued",
        placeOfSupply: "24",
        isInterstate: false,
        payablePaise: 1050,
        baseAmountPaise: 1000,
        cgstPaise: 25,
        sgstPaise: 25,
        utgstPaise: 0,
        igstPaise: 0,
        roundOffPaise: 0,
        lines: [
          {
            hsnCode: "3004",
            description: "Retail Strips",
            unitCode: "STR",
            quantity: 5,
            gstRateBps: 500,
            baseAmountPaise: 1000,
            cgstPaise: 25,
            sgstPaise: 25,
            utgstPaise: 0,
            igstPaise: 0,
          },
        ],
      },
    ];

    const creditNotes: Gstr1SourceCreditNote[] = [
      {
        id: "cn-gst-b2b",
        creditNoteNumber: "CN-2026-0001",
        noteKind: "gst_credit_note",
        issuedAt: new Date("2026-11-20T06:00:00.000Z"),
        sourceInvoiceId: "inv-b2b-intra",
        sourceInvoiceNumber: "WHL-2026-0001",
        sourceIssuedAt: new Date("2026-11-10T06:00:00.000Z"),
        sourceDocumentVersion: 4,
        customerGstin: "24AABCM1111F1Z5",
        placeOfSupply: "24",
        isInterstate: false,
        payablePaise: 11200,
        baseAmountPaise: 10000,
        cgstPaise: 600,
        sgstPaise: 600,
        utgstPaise: 0,
        igstPaise: 0,
        roundOffPaise: 0,
        lines: [
          {
            hsnCode: "3004",
            description: "Azithromycin 500",
            unitCode: "TAB",
            quantity: 12,
            gstRateBps: 1200,
            baseAmountPaise: 10000,
            cgstPaise: 600,
            sgstPaise: 600,
            utgstPaise: 0,
            igstPaise: 0,
          },
        ],
      },
      {
        id: "cn-comm-excluded",
        creditNoteNumber: "CN-COMM-0002",
        noteKind: "commercial_credit_note",
        issuedAt: new Date("2026-11-21T06:00:00.000Z"),
        sourceInvoiceId: "inv-b2b-inter",
        sourceInvoiceNumber: "WHL-2026-0002",
        sourceIssuedAt: new Date("2026-11-12T06:00:00.000Z"),
        sourceDocumentVersion: 4,
        customerGstin: "27AABCS2222F1Z5",
        placeOfSupply: "27",
        isInterstate: true,
        payablePaise: 5000,
        baseAmountPaise: 5000,
        cgstPaise: 0,
        sgstPaise: 0,
        utgstPaise: 0,
        igstPaise: 0,
        roundOffPaise: 0,
        lines: [
          {
            hsnCode: "30049099",
            description: "Paracetamol Syrup",
            unitCode: "BOT",
            quantity: 5,
            gstRateBps: 500,
            baseAmountPaise: 5000,
            cgstPaise: 0,
            sgstPaise: 0,
            utgstPaise: 0,
            igstPaise: 0,
          },
        ],
      },
    ];

    const result = buildGstr1Payload({
      sellerRegistration: "regular",
      sellerGstin: "24AAACE1234F1Z5",
      sellerStateCode: "24",
      startDate: "2026-11-01",
      endDate: "2026-11-30",
      timezone: "Asia/Kolkata",
      invoices,
      creditNotes,
    });

    const allowedTopKeys = new Set(["gstin", "fp", "gt", "cur_gt", "b2b", "b2cl", "b2cs", "cdnr", "cdnur", "hsn", "doc_issue"]);
    for (const k of Object.keys(result.payload)) {
      expect(allowedTopKeys.has(k)).toBe(true);
    }

    expect(result.payload.gstin).toBe("24AAACE1234F1Z5");
    expect(result.payload.fp).toBe("112026");
    expect(result.payload.b2b).toHaveLength(2);
    expect(result.payload.b2b![0]).toMatchObject({
      ctin: "24AABCM1111F1Z5",
      inv: [{ inum: "WHL-2026-0001", idt: "10-11-2026", val: 1120, pos: "24", inv_typ: "R" }],
    });
    expect(result.payload.b2cl).toHaveLength(1);
    expect(result.payload.b2cl![0].pos).toBe("29");
    expect(result.payload.b2cs).toEqual([
      expect.objectContaining({ sply_ty: "INTRA", pos: "24", rt: 5, txval: 10, camt: 0.25, samt: 0.25, iamt: 0 }),
    ]);

    // Only GST credit note enters CDNR; commercial CN is excluded
    expect(result.payload.cdnr).toHaveLength(1);
    expect(result.payload.cdnr![0].nt[0].nt_num).toBe("CN-2026-0001");
    expect(result.reconciliation.commercialExcludedCount).toBe(1);
    expect(result.reconciliation.commercialExcludedPaise).toBe(5000);

    // Table 12 HSN split strictly between hsn_b2b (net of GST CN) and hsn_b2c
    expect(result.payload.hsn.hsn_b2b).toHaveLength(2);
    const hsn3004B2b = result.payload.hsn.hsn_b2b!.find(h => h.hsn_sc === "3004")!;
    expect(hsn3004B2b).toMatchObject({
      uqc: "TBS",
      qty: 108, // 120 supplied (100+20 free) - 12 returned on GST CN
      txval: 900,
      camt: 54,
      samt: 54,
      val: 1008,
    });
    const hsn30049099B2b = result.payload.hsn.hsn_b2b!.find(h => h.hsn_sc === "30049099")!;
    expect(hsn30049099B2b).toMatchObject({ uqc: "BTL", qty: 50, txval: 500, iamt: 25 }); // commercial CN did NOT reduce hsn_b2b

    expect(result.payload.hsn.hsn_b2c).toHaveLength(2);
    expect(result.reconciliation.crossTableBalanced).toBe(true);
    expect(result.payload.doc_issue?.doc_det.map(d => d.doc_num)).toEqual([1, 5]);
  });

  it("maps Intra-UT UTGST into samt for union territory seller", () => {
    const utResult = buildGstr1Payload({
      sellerRegistration: "regular",
      sellerGstin: "04AAACE1234F1Z5",
      sellerStateCode: "04",
      startDate: "2026-11-01",
      endDate: "2026-11-30",
      timezone: "Asia/Kolkata",
      invoices: [
        {
          id: "inv-ut-1",
          invoiceNumber: "UT-01",
          issuedAt: new Date("2026-11-05T06:00:00.000Z"),
          documentVersion: 2,
          invoiceType: "tax_invoice",
          status: "issued",
          placeOfSupply: "04",
          isInterstate: false,
          payablePaise: 1050,
          baseAmountPaise: 1000,
          cgstPaise: 25,
          sgstPaise: 0,
          utgstPaise: 25,
          igstPaise: 0,
          roundOffPaise: 0,
          lines: [
            {
              hsnCode: "3004",
              description: "UT Tablets",
              unitCode: "TAB",
              quantity: 5,
              gstRateBps: 500,
              baseAmountPaise: 1000,
              cgstPaise: 25,
              sgstPaise: 0,
              utgstPaise: 25,
              igstPaise: 0,
            },
          ],
        },
      ],
      creditNotes: [],
    });
    expect(utResult.payload.b2cs).toEqual([
      expect.objectContaining({ sply_ty: "INTRA", pos: "04", rt: 5, txval: 10, camt: 0.25, samt: 0.25, iamt: 0 }),
    ]);
    expect(utResult.payload.hsn.hsn_b2c?.[0]).toMatchObject({ uqc: "TBS", camt: 0.25, samt: 0.25, iamt: 0 });
  });

  it("rejects non-regular or invalid GSTIN when exporting GSTR-1 JSON", () => {
    expect(() =>
      buildGstr1Payload({
        sellerRegistration: "regular",
        sellerGstin: "INVALID",
        sellerStateCode: "24",
        startDate: "2026-11-01",
        endDate: "2026-11-30",
        timezone: "Asia/Kolkata",
        invoices: [],
        creditNotes: [],
      })
    ).toThrow(/Regular GSTIN/);
    expect(() =>
      buildGstr1Payload({
        sellerRegistration: "composition",
        sellerGstin: "24AAACE1234F1Z5",
        sellerStateCode: "24",
        startDate: "2026-11-01",
        endDate: "2026-11-30",
        timezone: "Asia/Kolkata",
        invoices: [],
        creditNotes: [],
      })
    ).toThrow(/Regular GSTIN/);
  });
});

function makePage(kind: PharmacyReportPage["kind"], rows: PharmacyReportPage["rows"]): PharmacyReportPage {
  return {
    kind,
    label: `Test ${kind}`,
    locationId: sampleLocationId,
    currency: "INR",
    timezone: "Asia/Kolkata",
    asOf: "2026-11-25T10:00:00.000Z",
    startDate: "2026-11-01",
    endDate: "2026-11-30",
    days: 90,
    limit: 25,
    cursor: null,
    digest: sampleDigest,
    totalScope: "complete",
    totals: {},
    columns: [],
    rows,
    nextCursor: null,
    scanned: rows.length,
    basis: "test",
  };
}

describe("Tally Prime XML wholesale B2B, credit notes, collections & receipts", () => {
  it("validates options and rejects colliding receipt and receivable ledgers", () => {
    const ledgers = accountingLedgers(baseLedgers);
    expect(() => accountingLedgers({ ...baseLedgers, igst: baseLedgers.sales })).toThrow(/separate ledger/);
    expect(() =>
      accountingExportOptions({ partyByName: true, receiptLedgers: { cash: "Debtors & Trade" } }, ledgers)
    ).toThrow(/separate from the receivable/);
    expect(accountingExportOptions({ partyByName: true, companyName: "Ekavyu Depot" }, ledgers)).toEqual({
      partyByName: true,
      companyName: "Ekavyu Depot",
    });
  });

  it("emits identical canonical GUIDs for B2B invoices across tax and gstr1_b2b with party ledger, GSTIN, POS & bill allocations", () => {
    const ledgers = accountingLedgers(baseLedgers);
    const sharedRow = {
      id: "674010000000000000000001",
      number: "WHL-2026-0001",
      channel: "B2B",
      customer: "Nirmaan & Sons <Chemist>",
      gstin: "24AABCN1111F1Z5",
      placeOfSupply: "24",
      issuedAt: "2026-11-10T06:00:00.000Z",
      baseAmountPaise: 10000,
      cgstPaise: 600,
      sgstPaise: 600,
      utgstPaise: 0,
      igstPaise: 0,
      unallocatedTaxPaise: 0,
      roundOffPaise: 0,
      payablePaise: 11200,
    };

    const opts = { partyByName: true, companyName: "Ekavyu & Pharma" };
    const taxXml = pharmacyTallyXml(makePage("tax", [sharedRow]), ledgers, opts);
    const b2bXml = pharmacyTallyXml(makePage("gstr1_b2b", [sharedRow]), ledgers, opts);

    const taxGuid = /<GUID>([^<]+)<\/GUID>/.exec(taxXml)?.[1];
    const b2bGuid = /<GUID>([^<]+)<\/GUID>/.exec(b2bXml)?.[1];
    expect(taxGuid).toBeTruthy();
    expect(taxGuid).toBe(b2bGuid);
    expect(b2bXml).toContain("<SVCURRENTCOMPANY>Ekavyu &amp; Pharma</SVCURRENTCOMPANY>");
    expect(b2bXml).toContain("<PARTYLEDGERNAME>Nirmaan &amp; Sons &lt;Chemist&gt;</PARTYLEDGERNAME>");
    expect(b2bXml).toContain("<PARTYGSTIN>24AABCN1111F1Z5</PARTYGSTIN>");
    expect(b2bXml).toContain("<STATENAME>Gujarat</STATENAME>");
    expect(b2bXml).toContain("<BILLTYPE>New Ref</BILLTYPE>");
    expect(b2bXml).toContain("<AMOUNT>-112.00</AMOUNT>");
    expect(b2bXml).toContain("<AMOUNT>100.00</AMOUNT>");
    expect(b2bXml).toContain("<AMOUNT>6.00</AMOUNT>");
  });

  it("differentiates GST credit notes vs commercial credit notes and exports deduplicated collections & cash_events", () => {
    const ledgers = accountingLedgers(baseLedgers);
    const cdnXml = pharmacyTallyXml(
      makePage("gstr1_cdn", [
        {
          id: "674010000000000000000010",
          number: "CN-GST-1",
          invoice: "WHL-2026-0001",
          channel: "B2B",
          noteKind: "gst_credit_note",
          customer: "Nirmaan Chemist",
          gstin: "24AABCN1111F1Z5",
          placeOfSupply: "24",
          recordedAt: "2026-11-12T06:00:00.000Z",
          basePaise: 5000,
          cgstPaise: 300,
          sgstPaise: 300,
          utgstPaise: 0,
          igstPaise: 0,
          roundOffPaise: 0,
          creditPaise: 5600,
        },
        {
          id: "674010000000000000000011",
          number: "CN-COM-2",
          invoice: "WHL-2026-0001",
          channel: "B2B",
          noteKind: "commercial_credit_note",
          customer: "Nirmaan Chemist",
          gstin: "24AABCN1111F1Z5",
          placeOfSupply: "24",
          recordedAt: "2026-11-13T06:00:00.000Z",
          basePaise: 2000,
          cgstPaise: 0,
          sgstPaise: 0,
          utgstPaise: 0,
          igstPaise: 0,
          roundOffPaise: 0,
          creditPaise: 2000,
        },
      ]),
      ledgers,
      { partyByName: true, receiptLedgers: { salesReturn: "Sales Return A/c" } },
    );
    expect(cdnXml).toContain("<VOUCHERTYPENAME>Credit Note</VOUCHERTYPENAME>");
    expect(cdnXml).toContain("Sales Return A/c");
    expect(cdnXml).toContain("Commercial CN");
    expect(cdnXml).toContain("<AMOUNT>-50.00</AMOUNT>");
    expect(cdnXml).toContain("<AMOUNT>-20.00</AMOUNT>");
    expect(cdnXml).toContain("<BILLTYPE>Against Ref</BILLTYPE>");

    // Split counter collection grouped under ONE Receipt voucher
    const colXml = pharmacyTallyXml(
      makePage("collections", [
        {
          id: "rcp1:cash",
          receiptId: "rcp-single-1",
          number: "WHL-2026-0001",
          channel: "B2B",
          customer: "Nirmaan Chemist",
          gstin: "24AABCN1111F1Z5",
          collectedAt: "2026-11-11T08:00:00.000Z",
          method: "cash",
          reference: "CSH-1",
          receivedPaise: 4000,
        },
        {
          id: "rcp1:upi",
          receiptId: "rcp-single-1",
          number: "WHL-2026-0001",
          channel: "B2B",
          customer: "Nirmaan Chemist",
          gstin: "24AABCN1111F1Z5",
          collectedAt: "2026-11-11T08:00:00.000Z",
          method: "upi",
          reference: "UPI-9",
          receivedPaise: 6000,
        },
      ]),
      ledgers,
      { partyByName: true, receiptLedgers: { cash: "Main Cash", upi: "HDFC UPI" } },
    );
    expect(colXml.match(/<VOUCHER /g)).toHaveLength(1);
    expect(colXml).toContain("<VOUCHERTYPENAME>Receipt</VOUCHERTYPENAME>");
    expect(colXml).toContain("Main Cash");
    expect(colXml).toContain("HDFC UPI");
    expect(colXml).toContain("<AMOUNT>100.00</AMOUNT>");
    expect(colXml).toContain("<AMOUNT>-40.00</AMOUNT>");
    expect(colXml).toContain("<AMOUNT>-60.00</AMOUNT>");

    // cash_events: export confirmed customer_receipt (multi-bill + advance) and skip pending PDC / bounce / adjustment
    const cashEventsXml = pharmacyTallyXml(
      makePage("cash_events", [
        {
          id: "674010000000000000000099",
          kind: "customer_receipt",
          customer: "Deccan Distributors",
          gstin: "36AABCD2222F1Z5",
          recordedAt: "2026-11-14T09:00:00.000Z",
          method: "neft_rtgs",
          reference: "UTR-MULTI-1",
          inPaise: 25000,
          billAllocations: "WHL-1:10000;WHL-2:5000",
        },
        {
          id: "674010000000000000000098",
          kind: "customer_pdc",
          customer: "Deccan Distributors",
          recordedAt: "2026-11-14T09:00:00.000Z",
          method: "cheque",
          reference: "PDC-PENDING",
          inPaise: 10000,
          billAllocations: "",
        },
        {
          id: "674010000000000000000097",
          kind: "customer_advance_adjustment",
          customer: "Deccan Distributors",
          recordedAt: "2026-11-14T09:00:00.000Z",
          method: "bank",
          reference: "ADV-ADJ",
          inPaise: 4000,
          billAllocations: "WHL-3:4000",
        },
      ]),
      ledgers,
      { partyByName: true, receiptLedgers: { neft_rtgs: "HDFC Current A/c" } },
    );
    expect(cashEventsXml.match(/<VOUCHER /g)).toHaveLength(1);
    expect(cashEventsXml).toContain("HDFC Current A/c");
    expect(cashEventsXml).toContain("<NAME>WHL-1</NAME>");
    expect(cashEventsXml).toContain("<NAME>WHL-2</NAME>");
    expect(cashEventsXml).toContain("<BILLTYPE>Advance</BILLTYPE>");
    expect(cashEventsXml).not.toContain("PDC-PENDING");
    expect(cashEventsXml).not.toContain("ADV-ADJ");

    // Unregistered B2B buyer must emit Unregistered/Consumer, NEVER <PARTYGSTIN>Unregistered</PARTYGSTIN>
    const unregB2bXml = pharmacyTallyXml(
      makePage("gstr1_b2b", [
        {
          id: "674010000000000000000088",
          number: "WHL-UNREG-1",
          channel: "B2B",
          customer: "Charitable Trust Hospital",
          gstin: "Unregistered",
          placeOfSupply: "24",
          issuedAt: "2026-11-15T06:00:00.000Z",
          baseAmountPaise: 10000,
          cgstPaise: 600,
          sgstPaise: 600,
          utgstPaise: 0,
          igstPaise: 0,
          unallocatedTaxPaise: 0,
          roundOffPaise: 0,
          payablePaise: 11200,
        },
      ]),
      ledgers,
      { partyByName: true },
    );
    expect(unregB2bXml).not.toContain("<PARTYGSTIN>Unregistered</PARTYGSTIN>");
    expect(unregB2bXml).toContain("<GSTREGISTRATIONTYPE>Unregistered/Consumer</GSTREGISTRATIONTYPE>");
  });
});
