import crypto from "node:crypto";
import mongoose from "mongoose";
import { beforeAll, describe, expect, it } from "vitest";
import { app } from "../index.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { Location } from "../models/Location.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { Organization } from "../models/Organization.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { Role } from "../models/Role.ts";
import { User } from "../models/User.ts";
import { createAuthSession } from "../utilities/helpers.ts";
import { lotExpiry } from "../utilities/pharmacyLot.ts";

const key = () => crypto.randomUUID();

beforeAll(async () => {
  await app.ready();
  await Promise.all(Object.values(mongoose.models).map(model => model.init()));
});

async function createActor(organizationId: string, locationId: string, permissions: string[]) {
  const role = `role_${key()}`;
  await Role.create({ name: role, organizationId, permissions });
  const user = await User.create({ name: "Wholesale Reports User", email: `${key()}@example.test`, role });
  await OrgMember.create({ organizationId, userId: user.id, role, locationAccess: { mode: "selected", locationIds: [locationId] } });
  const session = await createAuthSession({ id: user.id, role, email: user.email!, organization_id: organizationId });
  return { user, headers: { authorization: `Bearer ${session.accessToken}` } };
}

async function setupWholesaleReportScenario() {
  const organizationId = (await Organization.create({ name: "Ekavyu Wholesale Reports Org", city: "Ahmedabad", countryCode: "IN", currency: "INR" })).id;
  const locationId = (await Location.create({
    organizationId,
    name: "Wholesale Export Hub",
    city: "Ahmedabad",
    pharmacyCapability: { enabled: true, wholesaleEnabled: true, inventoryMode: "tracked", revision: 1 },
  })).id;

  const fullGrants = [
    "MANAGE_ORGANIZATION",
    "MANAGE_MEDICINES",
    "PHARMACY_VIEW_WHOLESALE",
    "PHARMACY_SELL_WHOLESALE",
    "PHARMACY_SELL",
    "PHARMACY_VIEW_STOCK",
    "PHARMACY_VIEW_COST",
    "PHARMACY_VIEW_SALES",
    "PHARMACY_VIEW_FINANCE",
    "PHARMACY_VIEW_REPORTS",
    "PHARMACY_COLLECT_PAYMENT",
    "PHARMACY_RETURN",
    "PHARMACY_APPROVE_REFUND",
  ];
  const owner = await createActor(organizationId, locationId, fullGrants);
  const clerkNoCost = await createActor(organizationId, locationId, [
    "PHARMACY_VIEW_REPORTS",
    "PHARMACY_VIEW_STOCK",
    "PHARMACY_VIEW_SALES",
    "PHARMACY_VIEW_FINANCE",
  ]);

  await PharmacyTaxProfile.create({
    organizationId,
    locationId,
    revision: 1,
    registration: "regular",
    legalName: "Ekavyu Wholesale Depot Pvt Ltd",
    address: "Sanand Pharma Park, Ahmedabad",
    stateCode: "24",
    gstin: "24AAACE1234F1Z5",
    drugLicenceNumbers: ["GJ-20-100"],
    wholesaleDrugLicenceNumbers: ["GJ-20B-880"],
    drugLicences: [
      { formType: "20", number: "GJ-20-100", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      { formType: "21", number: "GJ-21-101", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      { formType: "20B", number: "GJ-20B-880", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      { formType: "21B", number: "GJ-21B-881", validUntil: "2099-12-31", stateCode: "24", status: "active" },
    ],
    authorisedSignatory: "Jay Signatory",
    wholesaleAuthorisedSignatory: "Jay Wholesale Signatory",
    reviewReference: "REV-RPT-1",
    pricesIncludeTax: false,
    electronicReportingRequired: false,
    minimumHsnDigits: 4,
    confirmedBy: owner.user.id,
    confirmedAt: new Date(),
  });

  const openTill = await app.inject({
    method: "POST",
    url: "/api/pharmacy/till/open",
    headers: { ...owner.headers, "idempotency-key": `till-${key()}` },
    payload: { locationId, drawerCode: "WHL-RPT-1", openingFloatPaise: 100000 },
  });
  expect(openTill.statusCode, openTill.body).toBe(201);

  const expiry = lotExpiry({ precision: "day", value: "2029-12-31" }, "Asia/Kolkata");

  // medA: 12% GST, HSN 3004, TAB, batch AZM-RPT-01 qty 30, cost = 500p/unit, PTR = 1200p
  const medA = await Medicine.create({
    locationId,
    name: "Azithromycin 500mg",
    genericName: "Azithromycin",
    manufacturer: "Cipla MedLabs",
    price: 20,
    costPrice: 5,
    wholesalePricing: {
      defaultRatePaise: 1200,
      ptrPaise: 1200,
      ptsPaise: 1100,
      schemes: [{ label: "10+2", buyQuantity: 10, freeQuantity: 2, unit: "base", active: true }],
    },
    stockQuantity: 30,
    stockRevision: 0,
    hsnCode: "3004",
    gstRate: 12,
    taxRevision: 1,
    taxClassification: { confirmedAt: new Date(), confirmedBy: owner.user.id, reviewReference: "TAX-A", hsnCode: "3004", unitCode: "TAB", gstRate: 12, treatment: "taxable" },
    scheduleType: "schedule_h",
    dispensingRevision: 1,
    dispensingReview: { confirmedAt: new Date(), confirmedBy: owner.user.id, reviewReference: "DISP-A", scheduleType: "schedule_h" },
    unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
  });
  const batchA = await MedicineBatch.create({
    organizationId,
    locationId,
    medicineId: medA._id,
    batchNumber: "AZM-RPT-01",
    expiryDate: expiry.cutoff,
    expirySnapshot: expiry,
    lotVersion: 1,
    receiptLineId: `lot-${key()}`,
    receiptKind: "receipt",
    receivedAt: new Date(),
    receivedQuantity: 30,
    quantity: 30,
    costBasis: { totalPaise: 15000, receivedBaseUnits: 30, currency: "INR" }, // 500 paise/unit
    purchaseCost: 5,
    sellingPrice: 20,
    sellingPricePaise: 2000,
    mrp: 22,
    mrpPaise: 2200,
    ptrPaise: 1200,
    ptsPaise: 1100,
    hsnCode: "3004",
    gstRate: 12,
    unitSnapshot: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
  });

  // medB: 5% GST, HSN 30049099, TAB, batch PCM-RPT-01 qty 30, cost = 100p/unit, PTR = 200p, retail = 300p
  const medB = await Medicine.create({
    locationId,
    name: "Paracetamol 650mg",
    genericName: "Paracetamol",
    manufacturer: "Sun Pharma",
    price: 3,
    costPrice: 1,
    wholesalePricing: { defaultRatePaise: 200, ptrPaise: 200, ptsPaise: 180 },
    stockQuantity: 30,
    stockRevision: 0,
    hsnCode: "30049099",
    gstRate: 5,
    taxRevision: 1,
    taxClassification: { confirmedAt: new Date(), confirmedBy: owner.user.id, reviewReference: "TAX-B", hsnCode: "30049099", unitCode: "TAB", gstRate: 5, treatment: "taxable" },
    scheduleType: "general",
    dispensingRevision: 1,
    dispensingReview: { confirmedAt: new Date(), confirmedBy: owner.user.id, reviewReference: "DISP-B", scheduleType: "general" },
    unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
  });
  const batchB = await MedicineBatch.create({
    organizationId,
    locationId,
    medicineId: medB._id,
    batchNumber: "PCM-RPT-01",
    expiryDate: expiry.cutoff,
    expirySnapshot: expiry,
    lotVersion: 1,
    receiptLineId: `lot-${key()}`,
    receiptKind: "receipt",
    receivedAt: new Date(),
    receivedQuantity: 30,
    quantity: 30,
    costBasis: { totalPaise: 3000, receivedBaseUnits: 30, currency: "INR" }, // 100 paise/unit
    purchaseCost: 1,
    sellingPrice: 3,
    sellingPricePaise: 300,
    mrp: 4,
    mrpPaise: 400,
    ptrPaise: 200,
    ptsPaise: 180,
    hsnCode: "30049099",
    gstRate: 5,
    unitSnapshot: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
  });

  const buyerIntra = await PharmacyParty.create({
    organizationId,
    locationIds: [locationId],
    name: "Nirmaan Medical Store",
    normalizedName: "nirmaan medical store",
    kinds: ["customer"],
    customerType: "chemist",
    address: "Navrangpura, Ahmedabad",
    stateCode: "24",
    gstRegistration: "registered",
    gstin: "24AABCN1111F1Z5",
    licence: { number: "GJ-20-777", formType: "20_21", validUntil: "2099-12-31", stateCode: "24" },
    creditPolicy: { limitPaise: 500000, termsDays: 30, blockOverdue: true },
    revision: 0,
    createdBy: owner.user.id,
    updatedBy: owner.user.id,
  });

  const buyerInter = await PharmacyParty.create({
    organizationId,
    locationIds: [locationId],
    name: "Sahyadri Distributors",
    normalizedName: "sahyadri distributors",
    kinds: ["customer"],
    customerType: "distributor",
    address: "Andheri East, Mumbai",
    stateCode: "27",
    gstRegistration: "registered",
    gstin: "27AABCS2222F1Z5",
    licence: { number: "MH-20B-900", formType: "20B_21B", validUntil: "2099-12-31", stateCode: "27" },
    creditPolicy: { limitPaise: 500000, termsDays: 14, blockOverdue: true },
    revision: 0,
    createdBy: owner.user.id,
    updatedBy: owner.user.id,
  });

  // 1) B2B Intra-state invoice with 10+2 scheme on medA (10 billed @ 1200 + 2 free):
  //    base 12000, CGST 720, SGST 720, total 13440; partial cash 10000 -> due 3440.
  const invIntraRes = await app.inject({
    method: "POST",
    url: "/api/pharmacy/wholesale/invoices",
    headers: { ...owner.headers, "idempotency-key": `inv-intra-${key()}` },
    payload: {
      locationId,
      customerId: buyerIntra.id,
      expectedCustomerRevision: 0,
      expectedProfileRevision: 1,
      expectedInventoryMode: "tracked",
      expectedTotalPaise: 13440,
      invoiceDiscountPaise: 0,
      roundOffPaise: 0,
      payment: {
        locationId,
        expectedPaymentRevision: 0,
        expectedBalancePaise: 13440,
        manualConfirmed: true,
        cashTenderedPaise: 10000,
        entries: [{ componentId: "comp_cash_1", amountPaise: 10000, paymentMethod: "cash" }],
      },
      lines: [{
        lineId: "line_intra_scheme",
        medicineId: medA.id,
        expectedUnitVersion: 1,
        expectedStockRevision: 0,
        packs: 1,
        looseUnits: 0,
        scheme: { mode: "configured", label: "10+2", buyQuantity: 10, freeQuantity: 2, unit: "base" },
        priceBasis: "ptr",
        expectedLineTotalPaise: 13440,
      }],
    },
  });
  expect(invIntraRes.statusCode, invIntraRes.body).toBe(201);
  const invIntra = invIntraRes.json().data;

  // 2) B2B Inter-state credit invoice: medA 5 units @ 1200 + 12% IGST (6000 + 720 = 6720)
  //    + medB 10 units @ 200 + 5% IGST (2000 + 100 = 2100) => total 8820 unpaid.
  const invInterRes = await app.inject({
    method: "POST",
    url: "/api/pharmacy/wholesale/invoices",
    headers: { ...owner.headers, "idempotency-key": `inv-inter-${key()}` },
    payload: {
      locationId,
      customerId: buyerInter.id,
      expectedCustomerRevision: 0,
      expectedProfileRevision: 1,
      expectedInventoryMode: "tracked",
      expectedTotalPaise: 8820,
      invoiceDiscountPaise: 0,
      roundOffPaise: 0,
      lines: [
        {
          lineId: "line_inter_a",
          medicineId: medA.id,
          expectedUnitVersion: 1,
          expectedStockRevision: 1,
          packs: 0,
          looseUnits: 5,
          priceBasis: "ptr",
          expectedLineTotalPaise: 6720,
        },
        {
          lineId: "line_inter_b",
          medicineId: medB.id,
          expectedUnitVersion: 1,
          expectedStockRevision: 0,
          packs: 1,
          looseUnits: 0,
          priceBasis: "ptr",
          expectedLineTotalPaise: 2100,
        },
      ],
    },
  });
  expect(invInterRes.statusCode, invInterRes.body).toBe(201);
  const invInter = invInterRes.json().data;

  // 3) Retail B2C sale on medB (2 tablets @ sellingPrice 300p inclusive 5% GST)
  await PharmacyTaxProfile.updateOne({ locationId }, { $set: { pricesIncludeTax: true } });
  const retailQuoteRes = await app.inject({
    method: "POST",
    url: "/api/pharmacy/sales/quote",
    headers: owner.headers,
    payload: {
      locationId,
      invoiceDiscountPaise: 0,
      roundOffPaise: 0,
      lines: [{ lineId: "line_ret_b", medicineId: medB.id, quantity: 2, expectedUnitVersion: 1, discountPaise: 0 }],
    },
  });
  expect(retailQuoteRes.statusCode, retailQuoteRes.body).toBe(200);
  const retailQuote = retailQuoteRes.json().data;
  const retailSaleRes = await app.inject({
    method: "POST",
    url: "/api/pharmacy/sales",
    headers: { ...owner.headers, "idempotency-key": `ret-${key()}` },
    payload: retailQuote.issueInput,
  });
  expect(retailSaleRes.statusCode, retailSaleRes.body).toBe(201);

  // 4) B2B Returns on invIntra:
  //    (a) 2 unopened units on GST Credit Note with restock (2400 base + 144 CGST + 144 SGST = 2688, restock cost recovered = 1000)
  //    (b) 1 damaged unit on Commercial Credit Note with quarantine (1200 base + 0 GST = 1200, quarantined so 0 cost recovered)
  const retSrc = (await app.inject({
    method: "GET",
    url: `/api/pharmacy/invoices/${invIntra.invoiceId}/return-source?locationId=${locationId}`,
    headers: owner.headers,
  })).json().data;
  const srcLot = retSrc.lines[0];

  const qGst = await app.inject({
    method: "POST",
    url: `/api/pharmacy/invoices/${invIntra.invoiceId}/returns/quote`,
    headers: owner.headers,
    payload: {
      locationId,
      reason: "Sealed return",
      reviewReference: "QC-1",
      confirmedInspection: true,
      noteKind: "gst_credit_note",
      lines: [{ sourceLineId: srcLot.sourceLineId, sourceBatchId: srcLot.sourceBatchId, quantity: 2, condition: "unopened", disposition: "restock" }],
    },
  });
  expect(qGst.statusCode, qGst.body).toBe(200);
  const cGst = await app.inject({
    method: "POST",
    url: `/api/pharmacy/invoices/${invIntra.invoiceId}/returns`,
    headers: { ...owner.headers, "idempotency-key": `cn-gst-${key()}` },
    payload: qGst.json().data.issueInput,
  });
  expect(cGst.statusCode, cGst.body).toBe(201);

  const qComm = await app.inject({
    method: "POST",
    url: `/api/pharmacy/invoices/${invIntra.invoiceId}/returns/quote`,
    headers: owner.headers,
    payload: {
      locationId,
      reason: "Damaged transit box",
      reviewReference: "QC-2",
      confirmedQuarantine: true,
      noteKind: "commercial_credit_note",
      lines: [{ sourceLineId: srcLot.sourceLineId, sourceBatchId: srcLot.sourceBatchId, quantity: 1, condition: "damaged", disposition: "quarantined" }],
    },
  });
  expect(qComm.statusCode, qComm.body).toBe(200);
  const cComm = await app.inject({
    method: "POST",
    url: `/api/pharmacy/invoices/${invIntra.invoiceId}/returns`,
    headers: { ...owner.headers, "idempotency-key": `cn-comm-${key()}` },
    payload: qComm.json().data.issueInput,
  });
  expect(cComm.statusCode, cComm.body).toBe(201);

  // 5) Multi-bill NEFT settlement of 5000 paise against invInter (leaving 3820 due)
  const neftRes = await app.inject({
    method: "POST",
    url: "/api/pharmacy/settlements/customer-receipt",
    headers: { ...owner.headers, "idempotency-key": `neft-${key()}` },
    payload: {
      locationId,
      customerId: buyerInter.id,
      amountPaise: 5000,
      paymentMethod: "neft_rtgs",
      referenceNumber: "UTR-RPT-1001",
      bankName: "SBI",
      reviewReference: "NEFT partial payment",
      manualConfirmed: true,
      allocations: [{ invoiceId: invInter.invoiceId, amountPaise: 5000, expectedPaymentRevision: 0 }],
    },
  });
  expect(neftRes.statusCode, neftRes.body).toBe(201);

  return {
    organizationId,
    locationId,
    owner,
    clerkNoCost,
    medA,
    batchA,
    medB,
    batchB,
    buyerIntra,
    buyerInter,
    invIntra,
    invInter,
    retailPayablePaise: retailQuote.calculation.totals.payablePaise,
    retailBasePaise: retailQuote.calculation.totals.baseAmountPaise,
    retailCgstPaise: retailQuote.calculation.totals.cgstPaise,
    retailSgstPaise: retailQuote.calculation.totals.sgstPaise,
  };
}

describe("Wholesale pharmacy reports, GSTR-1 JSON, Tally XML & reconciliation", () => {
  it("reconciles GSTR-1 B2B, CDN, separated B2B/B2C HSN, tax-rate, customer/product/batch reports, gross profit with free scheme & cost redaction", async () => {
    const f = await setupWholesaleReportScenario();

    const read = async (kind: string, extra = "", headers = f.owner.headers) => {
      const res = await app.inject({
        method: "GET",
        url: `/api/pharmacy/reports/${kind}?locationId=${f.locationId}${extra}`,
        headers,
      });
      expect(res.statusCode, res.body).toBe(200);
      return res.json().data;
    };

    // 1) gstr1_b2b
    const b2b = await read("gstr1_b2b");
    expect(b2b.rows).toHaveLength(2);
    expect(b2b.totals).toMatchObject({
      baseAmountPaise: 20000,
      cgstPaise: 720,
      sgstPaise: 720,
      igstPaise: 820,
      payablePaise: 22260,
    });
    const intraRow = b2b.rows.find((r: any) => r.number === f.invIntra.invoiceNumber);
    expect(intraRow).toMatchObject({ gstin: "24AABCN1111F1Z5", placeOfSupply: "24", supplyType: "Intra-State", freeUnits: 2, invTyp: "R" });

    // Sales report carries channel, billed/free split & scheme label
    const whlSales = await read("sales", "&channel=wholesale");
    expect(whlSales.rows.find((r: any) => r.number === f.invIntra.invoiceNumber)).toMatchObject({
      channel: "B2B",
      billedUnits: 10,
      freeUnits: 2,
      schemes: "10+2",
    });

    // 2) gstr1_cdn includes both notes and reflects zero GST on commercial CN
    //    On 10+2 scheme return: qty 2 cumulative floor = 1 billed + 1 free -> GST CN = 1200 base + 72 CGST + 72 SGST = 1344
    //    Next return qty 1 = 1 billed + 0 free -> Commercial CN = 1200 base + 0 GST = 1200
    const cdn = await read("gstr1_cdn");
    expect(cdn.rows).toHaveLength(2);
    expect(cdn.totals).toMatchObject({
      basePaise: 2400,
      cgstPaise: 72,
      sgstPaise: 72,
      creditPaise: 2544,
    });

    // 3) gstr1_hsn separates B2B and B2C, deducts ONLY GST credit notes, includes free qty
    const hsnAll = await read("gstr1_hsn");
    const b2b3004 = hsnAll.rows.find((r: any) => r.segment === "B2B" && r.hsnCode === "3004");
    expect(b2b3004).toMatchObject({
      uqc: "TBS",
      billedQty: 15,
      freeQty: 2,
      totalQty: 17,
      returnedQty: 2,
      netQty: 15, // 12 (10+2 free) + 5 - 2 (GST CN only)
      taxablePaise: 16800, // 12000 + 6000 - 1200
      cgstPaise: 648, // 720 - 72
      sgstPaise: 648,
      igstPaise: 720,
      totalValuePaise: 18816,
    });
    const b2c30049099 = hsnAll.rows.find((r: any) => r.segment === "B2C" && r.hsnCode === "30049099");
    expect(b2c30049099).toMatchObject({ uqc: "TBS", netQty: 2, taxablePaise: f.retailBasePaise });

    // Channel + GST rate filtering on gstr1_hsn & tax_rate_summary
    const hsnWhl12 = await read("gstr1_hsn", "&channel=wholesale&gstRate=12");
    expect(hsnWhl12.rows).toHaveLength(1);
    expect(hsnWhl12.rows[0].segment).toBe("B2B");

    const taxRate = await read("tax_rate_summary");
    expect(taxRate.totals.netTaxablePaise).toBe(20000 + f.retailBasePaise - 1200);

    // 4) wholesale_customers, wholesale_products, wholesale_batches + cost redaction for clerkNoCost
    const wc = await read("wholesale_customers");
    expect(wc.rows).toHaveLength(2);
    expect(wc.totals).toMatchObject({
      taxablePaise: 20000,
      creditNotePaise: 2544,
      paidPaise: 15000,
    });
    expect(wc.rows.reduce((s: number, r: any) => s + r.billedUnits, 0)).toBe(25);
    expect(wc.rows.reduce((s: number, r: any) => s + r.freeUnits, 0)).toBe(2);

    const wpOwner = await read("wholesale_products");
    const wpA = wpOwner.rows.find((r: any) => r.product === "Azithromycin 500mg");
    expect(wpA).toMatchObject({
      billedQty: 15,
      freeQty: 2,
      totalQty: 17,
      taxablePaise: 18000,
      returnBasePaise: 2400,
      costPaise: 8500,
      freeSchemeCostPaise: 1000,
      restockedCostPaise: 1000,
      marginPaise: 8100,
    });

    const wpNoCost = await read("wholesale_products", "", f.clerkNoCost.headers);
    expect(wpNoCost.rows[0]).not.toHaveProperty("costPaise");
    expect(wpNoCost.rows[0]).not.toHaveProperty("marginPaise");

    const wbNoCost = await read("wholesale_batches", "", f.clerkNoCost.headers);
    expect(wbNoCost.rows[0]).not.toHaveProperty("costPaise");
    expect(wbNoCost.rows[0]).not.toHaveProperty("marginPaise");

    // 5) gross_margin with wholesale filter verifies free scheme cost and restock recovery
    const gmWhl = await read("gross_margin", "&channel=wholesale");
    expect(gmWhl.totals.freeSchemeCostPaise).toBe(1000);
    expect(gmWhl.totals.restockedCostPaise).toBe(1000);
    // Wholesale COGS: invIntra (12 * 500 = 6000) + invInter (5*500 + 10*100 = 3500) = 9500 gross, -1000 restocked = 8500 net cost
    expect(gmWhl.totals.netCostPaise).toBe(8500);
    const gmRet = await read("gross_margin", "&channel=retail");
    expect(gmRet.rows).toHaveLength(1);

    // 6) receivables_ageing & channel filter on current dues (rejects startDate)
    expect((await app.inject({
      method: "GET",
      url: `/api/pharmacy/reports/receivables_ageing?locationId=${f.locationId}&startDate=2026-11-01&endDate=2026-11-30`,
      headers: f.owner.headers,
    })).statusCode).toBe(400);
    const ageing = await read("receivables_ageing", "&channel=wholesale");
    expect(ageing.rows.some((r: any) => r.customer === "Sahyadri Distributors" && r.totalDuePaise === 3820)).toBe(true);

    // 7) Statutory GSTR-1 JSON export + digest check + audit log
    const completeB2b = await read("gstr1_b2b/complete");
    const jsonExport = await app.inject({
      method: "POST",
      url: "/api/pharmacy/reports/gstr1/json-export",
      headers: f.owner.headers,
      payload: {
        kind: "gstr1_b2b",
        filters: {
          locationId: f.locationId,
          startDate: completeB2b.startDate,
          endDate: completeB2b.endDate,
          expectedDigest: completeB2b.digest,
        },
      },
    });
    expect(jsonExport.statusCode, jsonExport.body).toBe(200);
    expect(jsonExport.headers["content-type"]).toContain("application/json");
    expect(jsonExport.headers["content-disposition"]).toContain("GSTR1_24AAACE1234F1Z5_");
    const gstrPayload = JSON.parse(jsonExport.body);
    expect(gstrPayload.b2b).toHaveLength(2);
    expect(gstrPayload.cdnr).toHaveLength(1); // only GST CN
    expect(gstrPayload.hsn.hsn_b2b).toHaveLength(2);
    expect(gstrPayload.hsn.hsn_b2c).toHaveLength(1);
    expect(await AuditLog.countDocuments({ organizationId: f.organizationId, action: "PHARMACY_GSTR1_EXPORTED" })).toBe(1);

    // Mismatched digest rejected 409
    expect((await app.inject({
      method: "POST",
      url: "/api/pharmacy/reports/gstr1/json-export",
      headers: f.owner.headers,
      payload: {
        kind: "gstr1_b2b",
        filters: { locationId: f.locationId, expectedDigest: "f".repeat(64) },
      },
    })).statusCode).toBe(409);

    // 8) Extended Tally Prime XML across gstr1_b2b, gstr1_cdn, collections, cash_events
    const baseLedgers = {
      receivable: "Pharmacy receivables",
      sales: "Pharmacy sales",
      cgst: "Output CGST",
      sgst: "Output SGST",
      utgst: "Output UTGST",
      igst: "Output IGST",
      rounding: "Round off",
    };

    const tallyB2b = await app.inject({
      method: "POST",
      url: "/api/pharmacy/reports/gstr1_b2b/accounting-export",
      headers: f.owner.headers,
      payload: {
        filters: { locationId: f.locationId, startDate: completeB2b.startDate, endDate: completeB2b.endDate, expectedDigest: completeB2b.digest },
        ledgers: baseLedgers,
        options: { partyByName: true },
      },
    });
    expect(tallyB2b.statusCode, tallyB2b.body).toBe(200);
    expect(tallyB2b.body).toContain("<PARTYLEDGERNAME>Nirmaan Medical Store</PARTYLEDGERNAME>");
    expect(tallyB2b.body).toContain("<PARTYGSTIN>24AABCN1111F1Z5</PARTYGSTIN>");

    const completeCashEvents = await read("cash_events/complete");
    const tallyReceipts = await app.inject({
      method: "POST",
      url: "/api/pharmacy/reports/cash_events/accounting-export",
      headers: f.owner.headers,
      payload: {
        filters: { locationId: f.locationId, startDate: completeCashEvents.startDate, endDate: completeCashEvents.endDate, expectedDigest: completeCashEvents.digest },
        ledgers: baseLedgers,
        options: { partyByName: true, receiptLedgers: { neft_rtgs: "SBI Current A/c" } },
      },
    });
    expect(tallyReceipts.statusCode, tallyReceipts.body).toBe(200);
    expect(tallyReceipts.body).toContain("<VOUCHERTYPENAME>Receipt</VOUCHERTYPENAME>");
    expect(tallyReceipts.body).toContain("SBI Current A/c");
    expect(tallyReceipts.body).toContain(`<NAME>${f.invInter.invoiceNumber}</NAME>`);
  });
});
