import crypto from "node:crypto";
import mongoose from "mongoose";
import { beforeAll, describe, expect, it } from "vitest";
import { app } from "../index.ts";
import { Invoice } from "../models/Invoice.ts";
import { InvoiceCollectionReceipt } from "../models/InvoiceCollectionReceipt.ts";
import { InvoiceCreditNote } from "../models/InvoiceCreditNote.ts";
import { Location } from "../models/Location.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { Organization } from "../models/Organization.ts";
import { PharmacyCashEvent } from "../models/PharmacyCashEvent.ts";
import { PharmacyDispense } from "../models/PharmacyDispense.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { Role } from "../models/Role.ts";
import { StockMovement } from "../models/StockMovement.ts";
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
  const user = await User.create({ name: "Wholesale Billing Staff", email: `${key()}@example.test`, role });
  await OrgMember.create({ organizationId, userId: user.id, role, locationAccess: { mode: "selected", locationIds: [locationId] } });
  const session = await createAuthSession({ id: user.id, role, email: user.email!, organization_id: organizationId });
  return { user, headers: { authorization: `Bearer ${session.accessToken}` } };
}

async function setupWholesaleSaleFixture(options: { stateCode?: string; gstin?: string; electronicReportingRequired?: boolean } = {}) {
  const sellerState = options.stateCode ?? "24";
  const sellerGstin = options.gstin ?? "24AAACE1234F1Z5";
  const organizationId = (await Organization.create({ name: "Ekavyu Pharma Wholesale", city: "Ahmedabad", countryCode: "IN", currency: "INR" })).id;
  const locationId = (await Location.create({
    organizationId,
    name: "B2B Depot",
    city: "Ahmedabad",
    pharmacyCapability: { enabled: true, wholesaleEnabled: true, inventoryMode: "tracked", revision: 1 },
  })).id;

  const owner = await createActor(organizationId, locationId, ["MANAGE_ORGANIZATION", "MANAGE_MEDICINES"]);
  const wholesaleClerk = await createActor(organizationId, locationId, [
    "PHARMACY_VIEW_WHOLESALE",
    "PHARMACY_SELL_WHOLESALE",
    "PHARMACY_VIEW_STOCK",
    "PHARMACY_VIEW_SALES",
    "PHARMACY_COLLECT_PAYMENT",
    "PHARMACY_VIEW_REPORTS",
    "PHARMACY_RETURN",
  ]);
  const noSellUser = await createActor(organizationId, locationId, ["PHARMACY_VIEW_WHOLESALE", "PHARMACY_VIEW_STOCK"]);

  const profile = await PharmacyTaxProfile.create({
    organizationId,
    locationId,
    revision: 1,
    registration: "regular",
    legalName: "Ekavyu Wholesale Depot Pvt Ltd",
    address: "Sanand Pharma Park, Ahmedabad",
    stateCode: sellerState,
    gstin: sellerGstin,
    drugLicenceNumbers: ["GJ-20-100"],
    wholesaleDrugLicenceNumbers: ["GJ-20B-880", "GJ-21B-881"],
    drugLicences: [
      { formType: "20", number: "GJ-20-100", validUntil: "2099-12-31", stateCode: sellerState, status: "active" },
      { formType: "21", number: "GJ-21-101", validUntil: "2099-12-31", stateCode: sellerState, status: "active" },
      { formType: "20B", number: "GJ-20B-880", validUntil: "2099-12-31", stateCode: sellerState, status: "active" },
      { formType: "21B", number: "GJ-21B-881", validUntil: "2099-12-31", stateCode: sellerState, status: "active" },
    ],
    authorisedSignatory: "Jay Prajapati",
    wholesaleAuthorisedSignatory: "Jay Wholesale Signatory",
    reviewReference: "REV-B2B-1",
    pricesIncludeTax: false,
    electronicReportingRequired: options.electronicReportingRequired ?? false,
    minimumHsnDigits: 4,
    confirmedBy: owner.user.id,
    confirmedAt: new Date(),
  });

  const openTill = await app.inject({
    method: "POST",
    url: "/api/pharmacy/till/open",
    headers: { ...wholesaleClerk.headers, "idempotency-key": `till-${key()}` },
    payload: { locationId, drawerCode: "B2B-REG-1", openingFloatPaise: 100000 },
  });
  expect(openTill.statusCode, openTill.body).toBe(201);

  const expiryEarlier = lotExpiry({ precision: "day", value: "2028-06-30" }, "Asia/Kolkata");
  const expiryLater = lotExpiry({ precision: "day", value: "2029-12-31" }, "Asia/Kolkata");

  // Med A (Schedule H, 12% GST, strip of 10): TWO active batches for manual multi-batch selection + manufacturer
  const medA = await Medicine.create({
    locationId,
    name: "Azithromycin 500mg",
    genericName: "Azithromycin",
    manufacturer: "Cipla MedLabs Ltd",
    barcodes: ["8901234567890"],
    price: 20,
    costPrice: 8,
    wholesalePricing: { defaultRatePaise: 1200, ptrPaise: 1200, ptsPaise: 1100 },
    stockQuantity: 30,
    stockRevision: 0,
    hsnCode: "3004",
    gstRate: 12,
    taxRevision: 1,
    taxClassification: { confirmedAt: new Date(), confirmedBy: owner.user.id, reviewReference: "TAX-A", hsnCode: "3004", unitCode: "TAB", gstRate: 12, treatment: "taxable" },
    scheduleType: "schedule_h",
    dispensingRevision: 1,
    dispensingReview: { confirmedAt: new Date(), confirmedBy: owner.user.id, reviewReference: "DISP-H-A", scheduleType: "schedule_h" },
    unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
  });
  const batchA1 = await MedicineBatch.create({
    organizationId,
    locationId,
    medicineId: medA._id,
    batchNumber: "AZM-EARLY-01",
    expiryDate: expiryEarlier.cutoff,
    expirySnapshot: expiryEarlier,
    lotVersion: 1,
    receiptLineId: `line_${key()}`,
    receiptKind: "receipt",
    receivedAt: new Date(Date.now() - 86400000),
    receivedQuantity: 10,
    quantity: 10,
    costBasis: { totalPaise: 8000, receivedBaseUnits: 10, currency: "INR" },
    purchaseCost: 8,
    sellingPrice: 18,
    sellingPricePaise: 1800,
    mrp: 20,
    mrpPaise: 2000,
    ptrPaise: 1200,
    ptsPaise: 1100,
    hsnCode: "3004",
    gstRate: 12,
    unitSnapshot: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
  });
  const batchA2 = await MedicineBatch.create({
    organizationId,
    locationId,
    medicineId: medA._id,
    batchNumber: "AZM-LATE-02",
    expiryDate: expiryLater.cutoff,
    expirySnapshot: expiryLater,
    lotVersion: 1,
    receiptLineId: `line_${key()}`,
    receiptKind: "receipt",
    receivedAt: new Date(),
    receivedQuantity: 20,
    quantity: 20,
    costBasis: { totalPaise: 17000, receivedBaseUnits: 20, currency: "INR" },
    purchaseCost: 8.5,
    sellingPrice: 18,
    sellingPricePaise: 1800,
    mrp: 20,
    mrpPaise: 2000,
    ptrPaise: 1300, // batch-specific PTR
    ptsPaise: 1150,
    hsnCode: "3004",
    gstRate: 12,
    unitSnapshot: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
  });

  // Med B (General, 5% GST) for FEFO & retail counter coexistence check
  const medB = await Medicine.create({
    locationId,
    name: "Paracetamol 650mg",
    genericName: "Paracetamol",
    manufacturer: "Sun Pharma Ind",
    barcodes: ["8900000000022"],
    price: 3,
    costPrice: 1,
    wholesalePricing: { defaultRatePaise: 200, ptrPaise: 200, ptsPaise: 180 },
    stockQuantity: 20,
    stockRevision: 0,
    hsnCode: "3004",
    gstRate: 5,
    taxRevision: 1,
    taxClassification: { confirmedAt: new Date(), confirmedBy: owner.user.id, reviewReference: "TAX-B", hsnCode: "3004", unitCode: "TAB", gstRate: 5, treatment: "taxable" },
    scheduleType: "general",
    dispensingRevision: 1,
    dispensingReview: { confirmedAt: new Date(), confirmedBy: owner.user.id, reviewReference: "DISP-G-B", scheduleType: "general" },
    unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
  });
  const batchB1 = await MedicineBatch.create({
    organizationId,
    locationId,
    medicineId: medB._id,
    batchNumber: "PCM-01",
    expiryDate: expiryLater.cutoff,
    expirySnapshot: expiryLater,
    lotVersion: 1,
    receiptLineId: `line_${key()}`,
    receiptKind: "receipt",
    receivedAt: new Date(),
    receivedQuantity: 20,
    quantity: 20,
    costBasis: { totalPaise: 2000, receivedBaseUnits: 20, currency: "INR" },
    purchaseCost: 1,
    sellingPrice: 3,
    sellingPricePaise: 300,
    mrp: 3,
    mrpPaise: 300,
    ptrPaise: 200,
    ptsPaise: 180,
    hsnCode: "3004",
    gstRate: 5,
    unitSnapshot: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
  });

  // Med X (Schedule X - MUST be blocked from live wholesale billing)
  const medX = await Medicine.create({
    locationId,
    name: "Restricted Schedule X",
    genericName: "Ketamine",
    price: 100,
    wholesalePricing: { defaultRatePaise: 8000, ptrPaise: 8000 },
    stockQuantity: 5,
    stockRevision: 0,
    hsnCode: "3004",
    gstRate: 12,
    taxRevision: 1,
    taxClassification: { confirmedAt: new Date(), confirmedBy: owner.user.id, reviewReference: "TAX-X", hsnCode: "3004", unitCode: "TAB", gstRate: 12, treatment: "taxable" },
    scheduleType: "schedule_x",
    dispensingRevision: 1,
    dispensingReview: { confirmedAt: new Date(), confirmedBy: owner.user.id, reviewReference: "DISP-X", scheduleType: "schedule_x" },
    unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 5 },
  });

  // Buyers
  const buyerChemist = await PharmacyParty.create({
    organizationId,
    locationIds: [locationId],
    name: "Nirmaan Medical Store",
    normalizedName: "nirmaan medical store",
    kinds: ["customer"],
    customerType: "chemist",
    address: "Navrangpura, Ahmedabad",
    stateCode: sellerState,
    gstRegistration: "registered",
    gstin: `${sellerState}AABCN1111F1Z5`,
    licence: { number: "GJ-20-777", formType: "20_21", validUntil: "2099-12-31", stateCode: sellerState },
    creditPolicy: { limitPaise: 50_000_00, termsDays: 30, blockOverdue: true },
    revision: 0,
    createdBy: owner.user.id,
    updatedBy: owner.user.id,
  });

  const interBuyer = await PharmacyParty.create({
    organizationId,
    locationIds: [locationId],
    name: "Deccan Distributors Pvt Ltd",
    normalizedName: "deccan distributors pvt ltd",
    kinds: ["customer"],
    customerType: "distributor",
    address: "Banjara Hills, Hyderabad",
    stateCode: "36",
    gstRegistration: "registered",
    gstin: "36AABCD2222F1Z5",
    licence: { number: "TS-20B-900", formType: "20B_21B", validUntil: "2099-12-31", stateCode: "36" },
    creditPolicy: { limitPaise: 15_000, termsDays: 14, blockOverdue: true }, // tighter cap (Rs 150) for credit-policy tests
    revision: 0,
    createdBy: owner.user.id,
    updatedBy: owner.user.id,
  });

  return {
    organizationId,
    locationId,
    owner,
    wholesaleClerk,
    noSellUser,
    profile,
    medA,
    batchA1,
    batchA2,
    medB,
    batchB1,
    medX,
    buyerChemist,
    interBuyer,
  };
}

describe("Pharmacy direct wholesale B2B billing workflow", () => {
  it("completes end-to-end B2B billing with barcode lookup, multi-batch allocation, Schedule H, partial payment + receivable, stock movement, PDF, and immutability", async () => {
    const f = await setupWholesaleSaleFixture();

    // 1) Product + barcode lookup returns eligible batches and stockRevision
    const barcodeRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/wholesale/products?locationId=${f.locationId}&barcode=8901234567890`,
      headers: f.wholesaleClerk.headers,
    });
    expect(barcodeRes.statusCode, barcodeRes.body).toBe(200);
    const medAItem = barcodeRes.json().data.items[0];
    expect(medAItem.eligibleBatches).toHaveLength(2);
    expect(medAItem.manufacturer).toBe("Cipla MedLabs Ltd");

    // 2) Manual multi-batch selection across LOT A1 (5 from 1200 paise) + LOT A2 (10 from 1300 paise) + Med B FEFO (5 from 200 paise)
    //    Line 1 (Med A, 12% GST, manual split 5*1200 + 10*1300 = 19000 paise, 10% trade disc = 1900 -> base = 17100 -> 12% GST = 2052 (1026+1026) -> total 19152)
    //    Line 2 (Med B, 5% GST, FEFO 5*200 = 1000 paise -> base = 1000 -> 5% GST = 50 (25+25) -> total 1050)
    //    Grand total = 19152 + 1050 = 20202 paise (Rs 202.02); partial payment Rs 100.00 cash (10000 paise), remaining Rs 102.02 receivable
    const idempKey = `whl-sale-${key()}`;
    const payload = {
      locationId: f.locationId,
      customerId: f.buyerChemist.id,
      expectedCustomerRevision: 0,
      expectedProfileRevision: 1,
      expectedInventoryMode: "tracked",
      expectedTotalPaise: 20202,
      includeDocument: true,
      invoiceDiscountPaise: 0,
      roundOffPaise: 0,
      payment: {
        locationId: f.locationId,
        expectedPaymentRevision: 0,
        expectedBalancePaise: 20202,
        manualConfirmed: true,
        cashTenderedPaise: 10000,
        entries: [{ componentId: "comp_cash_1", amountPaise: 10000, paymentMethod: "cash" }],
      },
      lines: [
        {
          lineId: "line_azm_multi",
          medicineId: f.medA.id,
          expectedUnitVersion: 1,
          expectedStockRevision: 0,
          packs: 1,
          looseUnits: 5,
          priceBasis: "ptr",
          tradeDiscountBps: 1000,
          discountPaise: 0,
          batchAllocations: [
            { batchId: f.batchA1.id, quantity: 5 },
            { batchId: f.batchA2.id, quantity: 10 },
          ],
          expectedLineTotalPaise: 19152,
        },
        {
          lineId: "line_pcm_fefo",
          medicineId: f.medB.id,
          expectedUnitVersion: 1,
          expectedStockRevision: 0,
          packs: 0,
          looseUnits: 5,
          priceBasis: "ptr",
          tradeDiscountBps: 0,
          discountPaise: 0,
          expectedLineTotalPaise: 1050,
        },
      ],
    };

    const issueRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...f.wholesaleClerk.headers, "idempotency-key": idempKey },
      payload,
    });
    expect(issueRes.statusCode, issueRes.body).toBe(201);
    const issued = issueRes.json().data;
    expect(issued.channel).toBe("wholesale");
    expect(issued.status).toBe("partially_paid");
    expect(issued.totalPaise).toBe(20202);
    expect(issued.paidPaise).toBe(10000);
    expect(issued.balanceDuePaise).toBe(10202);
    expect(issued.creditDueAt).toBeTruthy();

    // 3) Verify stock deduction, StockMovement logs, Invoice snapshot, and immutability
    const updatedMedA = await Medicine.findById(f.medA.id).lean();
    const updatedA1 = await MedicineBatch.findById(f.batchA1.id).lean();
    const updatedA2 = await MedicineBatch.findById(f.batchA2.id).lean();
    const updatedMedB = await Medicine.findById(f.medB.id).lean();
    expect(updatedMedA!.stockQuantity).toBe(15); // 30 - 15
    expect(updatedMedA!.stockRevision).toBe(1);
    expect(updatedA1!.quantity).toBe(5);
    expect(updatedA2!.quantity).toBe(10);
    expect(updatedMedB!.stockQuantity).toBe(15); // 20 - 5

    const movements = await StockMovement.find({ medicineId: f.medA._id, kind: "dispense" }).lean();
    expect(movements).toHaveLength(1);
    expect(movements[0].allocations).toHaveLength(2);

    const savedInvoice = await Invoice.findById(issued.invoiceId).lean();
    expect(savedInvoice).toMatchObject({
      kind: "pharmacy",
      documentVersion: 4,
      invoiceType: "B2B",
      supplierGstin: "24AAACE1234F1Z5",
      customerGstin: "24AABCN1111F1Z5",
      placeOfSupply: "24",
      isInterstate: false,
      creditAtIssuePaise: 10202,
      status: "partially_paid",
    });

    // Immutability check: cannot rewrite issued B2B invoice fields
    await expect(Invoice.updateOne({ _id: issued.invoiceId }, { $set: { totalAmount: 1 } })).rejects.toThrow(/immutable|rewritten/i);

    // 4) Duplicate submission with identical key & payload replays cleanly without double deduction; conflicting key rejects
    const replayRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...f.wholesaleClerk.headers, "idempotency-key": idempKey },
      payload,
    });
    expect(replayRes.statusCode).toBe(201);
    expect(replayRes.json().data.replayed).toBe(true);
    expect(replayRes.json().data.invoiceId).toBe(issued.invoiceId);
    expect((await Medicine.findById(f.medA.id).lean())!.stockQuantity).toBe(15);

    const recoverRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/wholesale/operations/${idempKey}?locationId=${f.locationId}`,
      headers: f.wholesaleClerk.headers,
    });
    expect(recoverRes.statusCode).toBe(200);
    expect(recoverRes.json().data.invoiceId).toBe(issued.invoiceId);

    // 5) Existing invoice history, statement, collection settlement, tax report & B2B PDF generation all reuse shared pipeline
    const listRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/invoices?locationId=${f.locationId}&invoiceType=B2B`,
      headers: f.wholesaleClerk.headers,
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().data.items).toHaveLength(1);
    expect(listRes.json().data.items[0].invoiceType).toBe("B2B");

    const pdfRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/wholesale/invoices/${issued.invoiceId}/pdf?locationId=${f.locationId}`,
      headers: f.wholesaleClerk.headers,
    });
    expect(pdfRes.statusCode).toBe(200);
    expect(pdfRes.headers["content-type"]).toContain("application/pdf");
    const pdfText = pdfRes.rawPayload.toString("latin1");
    expect(pdfText.startsWith("%PDF-1.4")).toBe(true);
    expect(pdfText).toContain("%%EOF");
    expect(pdfText).toContain("24AAACE1234F1Z5");
    expect(pdfText).toContain("24AABCN1111F1Z5");
    expect(pdfText).toContain("GJ-20B-880");
    expect(pdfText).toContain("GJ-20-777");
    expect(pdfText).toContain("Cipla MedLabs Ltd");
    expect(pdfText).toContain("AZM-EARLY-01");
    expect(pdfText).toContain("AZM-LATE-02");
    expect(pdfText).toContain("HSN 3004");

    // Settle remaining receivable via existing collection endpoint
    const collectRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/invoices/${issued.invoiceId}/collections`,
      headers: { ...f.wholesaleClerk.headers, "idempotency-key": `collect-${key()}` },
      payload: {
        locationId: f.locationId,
        expectedPaymentRevision: 1,
        expectedBalancePaise: 10202,
        manualConfirmed: true,
        cashTenderedPaise: 0,
        entries: [{ componentId: "comp_upi_settle", amountPaise: 10202, paymentMethod: "upi", referenceNumber: "UPI-REF-9001" }],
      },
    });
    expect(collectRes.statusCode, collectRes.body).toBe(201);
    expect(collectRes.json().data.status).toBe("paid");

    // Tax report includes B2B invoice totals
    const taxReportRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/reports/tax?locationId=${f.locationId}`,
      headers: f.wholesaleClerk.headers,
    });
    expect(taxReportRes.statusCode, taxReportRes.body).toBe(200);
    expect(taxReportRes.json().data.rows[0].number).toBe(issued.invoiceNumber);
  });

  it("enforces credit limit & owner override, IGST receivable, regulatory e-invoice / Schedule X blocks, concurrent stock safety, and retail non-regression", async () => {
    // A) Electronic reporting required -> quote previews with warning, live issuance restricted (409)
    const restricted = await setupWholesaleSaleFixture({ electronicReportingRequired: true });
    const quoteRestricted = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: restricted.wholesaleClerk.headers,
      payload: {
        locationId: restricted.locationId,
        customerId: restricted.buyerChemist.id,
        lines: [{ lineId: "line_q_res", medicineId: restricted.medB.id, expectedUnitVersion: 1, quantity: 1, priceBasis: "ptr" }],
      },
    });
    expect(quoteRestricted.statusCode).toBe(200);
    expect(quoteRestricted.json().data.issuanceEligible).toBe(false);

    const blockedIssue = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...restricted.wholesaleClerk.headers, "idempotency-key": `blk-${key()}` },
      payload: {
        locationId: restricted.locationId,
        customerId: restricted.buyerChemist.id,
        expectedCustomerRevision: 0,
        expectedProfileRevision: 1,
        expectedTotalPaise: 210,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "line_b_res", medicineId: restricted.medB.id, expectedUnitVersion: 1, expectedStockRevision: 0, quantity: 1, priceBasis: "ptr" }],
      },
    });
    expect(blockedIssue.statusCode).toBe(409);

    // B) Credit policy enforcement + IGST receivable + Schedule X block + concurrency
    const f = await setupWholesaleSaleFixture();

    // Schedule X blocked
    const schedXRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...f.wholesaleClerk.headers, "idempotency-key": `x-${key()}` },
      payload: {
        locationId: f.locationId,
        customerId: f.interBuyer.id,
        expectedCustomerRevision: 0,
        expectedProfileRevision: 1,
        expectedTotalPaise: 8960,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "line_sch_x", medicineId: f.medX.id, expectedUnitVersion: 1, expectedStockRevision: 0, quantity: 1, priceBasis: "ptr" }],
      },
    });
    expect(schedXRes.statusCode).toBe(409);

    // Inter-state credit limit check: interBuyer cap is 15000 paise (Rs 150). Order of 10 * 1800 base = 18000 + 12% IGST (2160) = 20160 -> blocked for clerk!
    // Wait: using batchA1 (10 * 1200 * 1.12 = 13440 <= 15000) succeeds; 10 * 1200 + 2 * 1300 = 14600 + 12% IGST = 16352 > 15000!
    const overCreditPayload = {
      locationId: f.locationId,
      customerId: f.interBuyer.id,
      expectedCustomerRevision: 0,
      expectedProfileRevision: 1,
      expectedTotalPaise: 16352,
      invoiceDiscountPaise: 0,
      roundOffPaise: 0,
      lines: [{ lineId: "line_igst_ov", medicineId: f.medA.id, expectedUnitVersion: 1, expectedStockRevision: 0, packs: 1, looseUnits: 2, priceBasis: "ptr" }],
    };
    const blockedCredit = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...f.wholesaleClerk.headers, "idempotency-key": `cr-blk-${key()}` },
      payload: overCreditPayload,
    });
    expect(blockedCredit.statusCode, blockedCredit.body).toBe(409);
    expect(blockedCredit.json().details?.code, blockedCredit.body).toBe("CUSTOMER_CREDIT_POLICY");

    // Non-owner clerk cannot pass creditOverrideReference (403); owner CAN override credit limit!
    const clerkOverride = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...f.wholesaleClerk.headers, "idempotency-key": `cr-ov-deny-${key()}` },
      payload: { ...overCreditPayload, creditOverrideReference: "CLK-TRY" },
    });
    expect(clerkOverride.statusCode).toBe(403);

    const ownerOverride = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...f.owner.headers, "idempotency-key": `cr-ov-ok-${key()}` },
      payload: { ...overCreditPayload, creditOverrideReference: "OWNER-APPROVED-DIR-1" },
    });
    expect(ownerOverride.statusCode, ownerOverride.body).toBe(201);
    const interInvoice = await Invoice.findById(ownerOverride.json().data.invoiceId).lean();
    expect(interInvoice!.isInterstate).toBe(true);
    expect(interInvoice!.igstTotal).toBe(17.52);
    expect(interInvoice!.status).toBe("unpaid");

    // Concurrent stock race on remaining 18 units of medA (batchA2 has 18 left after A1=10 + 2 of A2 consumed -> 18 left)
    const medAAfter = await Medicine.findById(f.medA.id).lean();
    const racePayload = {
      locationId: f.locationId,
      customerId: f.buyerChemist.id,
      expectedCustomerRevision: f.buyerChemist.revision,
      expectedProfileRevision: 1,
      expectedTotalPaise: 21840, // 15 * 1300 = 19500 + 12% GST (2340) = 21840 (since A2 has 18 left, 15 is valid once, NOT twice!)
      invoiceDiscountPaise: 0,
      roundOffPaise: 0,
      lines: [
        {
          lineId: "line_race_1",
          medicineId: f.medA.id,
          expectedUnitVersion: 1,
          expectedStockRevision: medAAfter!.stockRevision,
          packs: 1,
          looseUnits: 5,
          priceBasis: "ptr",
        },
      ],
    };
    const [r1, r2] = await Promise.all([
      app.inject({ method: "POST", url: "/api/pharmacy/wholesale/invoices", headers: { ...f.wholesaleClerk.headers, "idempotency-key": `race1-${key()}` }, payload: racePayload }),
      app.inject({ method: "POST", url: "/api/pharmacy/wholesale/invoices", headers: { ...f.wholesaleClerk.headers, "idempotency-key": `race2-${key()}` }, payload: racePayload }),
    ]);
    const codes = [r1.statusCode, r2.statusCode].sort();
    expect(codes).toEqual([201, 409]);
    expect((await Medicine.findById(f.medA.id).lean())!.stockQuantity).toBe(3);

    // Retail billing non-regression: retail sale on medB works cleanly with inclusive profile, AND retail quote still blocks B2B GSTIN buyers
    await PharmacyTaxProfile.updateOne({ _id: f.profile._id }, { $set: { pricesIncludeTax: true } });
    const retailBlocked = await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales/quote",
      headers: f.owner.headers,
      payload: {
        locationId: f.locationId,
        customerId: f.buyerChemist.id,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "line_ret_gst", medicineId: f.medB.id, expectedUnitVersion: 1, quantity: 1, discountPaise: 0 }],
      },
    });
    expect(retailBlocked.statusCode).toBe(409);

    const retailOk = await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales/quote",
      headers: f.owner.headers,
      payload: {
        locationId: f.locationId,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "line_ret_ok", medicineId: f.medB.id, expectedUnitVersion: 1, quantity: 2, discountPaise: 0 }],
      },
    });
    expect(retailOk.statusCode, retailOk.body).toBe(200);
  });

  it("issues multi-batch 10+2 B2B scheme invoice, deducts billed+free stock, prints scheme & rate on PDF, reports margin with free cost, and enforces proportional/free-only returns", async () => {
    const f = await setupWholesaleSaleFixture();
    const fullActor = await createActor(f.organizationId, f.locationId, [
      "PHARMACY_VIEW_WHOLESALE",
      "PHARMACY_SELL_WHOLESALE",
      "PHARMACY_VIEW_STOCK",
      "PHARMACY_VIEW_SALES",
      "PHARMACY_VIEW_COST",
      "PHARMACY_VIEW_REPORTS",
      "PHARMACY_RETURN",
      "PHARMACY_APPROVE_REFUND",
    ]);

    const expiryEarly = lotExpiry({ precision: "day", value: "2028-06-30" }, "Asia/Kolkata");
    const expiryLate = lotExpiry({ precision: "day", value: "2029-12-31" }, "Asia/Kolkata");
    const medScheme = await Medicine.create({
      locationId: f.locationId,
      name: "Scheme Cefpodoxime 200",
      genericName: "Cefpodoxime",
      manufacturer: "Alkem Labs",
      price: 200,
      costPrice: 60,
      wholesalePricing: {
        defaultRatePaise: 10000,
        ptrPaise: 10000,
        ptsPaise: 9000,
        schemes: [{ label: "10+2", buyQuantity: 10, freeQuantity: 2, unit: "base", active: true }],
      },
      stockQuantity: 30,
      stockRevision: 0,
      hsnCode: "3004",
      gstRate: 12,
      taxRevision: 1,
      taxClassification: { confirmedAt: new Date(), confirmedBy: f.owner.user.id, reviewReference: "TAX-SCH", hsnCode: "3004", unitCode: "TAB", gstRate: 12, treatment: "taxable" },
      scheduleType: "schedule_h",
      dispensingRevision: 1,
      dispensingReview: { confirmedAt: new Date(), confirmedBy: f.owner.user.id, reviewReference: "DISP-SCH", scheduleType: "schedule_h" },
      unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
    });
    // Batch 1 has 7 units @ Rs 60 cost; Batch 2 has 23 units @ Rs 65 cost
    const lot1 = await MedicineBatch.create({
      organizationId: f.organizationId,
      locationId: f.locationId,
      medicineId: medScheme._id,
      batchNumber: "SCH-LOT-01",
      expiryDate: expiryEarly.cutoff,
      expirySnapshot: expiryEarly,
      lotVersion: 1,
      receiptLineId: `line_${key()}`,
      receiptKind: "receipt",
      receivedAt: new Date(Date.now() - 86400000),
      receivedQuantity: 7,
      quantity: 7,
      costBasis: { totalPaise: 7 * 6000, receivedBaseUnits: 7, currency: "INR" },
      purchaseCost: 60,
      sellingPrice: 180,
      sellingPricePaise: 18000,
      mrp: 200,
      mrpPaise: 20000,
      ptrPaise: 10000,
      ptsPaise: 9000,
      hsnCode: "3004",
      gstRate: 12,
      unitSnapshot: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
    });
    const lot2 = await MedicineBatch.create({
      organizationId: f.organizationId,
      locationId: f.locationId,
      medicineId: medScheme._id,
      batchNumber: "SCH-LOT-02",
      expiryDate: expiryLate.cutoff,
      expirySnapshot: expiryLate,
      lotVersion: 1,
      receiptLineId: `line_${key()}`,
      receiptKind: "receipt",
      receivedAt: new Date(),
      receivedQuantity: 23,
      quantity: 23,
      costBasis: { totalPaise: 23 * 6500, receivedBaseUnits: 23, currency: "INR" },
      purchaseCost: 65,
      sellingPrice: 180,
      sellingPricePaise: 18000,
      mrp: 200,
      mrpPaise: 20000,
      ptrPaise: 10000,
      ptsPaise: 9000,
      hsnCode: "3004",
      gstRate: 12,
      unitSnapshot: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
    });

    // Quote first to obtain quoteHash & verify 10+2 at Rs 100 -> Rs 1,000 taxable + Rs 120 GST = Rs 1,120 across 12 units (cost = 7*6000 + 5*6500 = 74500)
    const quoteRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: fullActor.headers,
      payload: {
        locationId: f.locationId,
        customerId: f.buyerChemist.id,
        lines: [{
          lineId: "line_sch_1",
          medicineId: medScheme.id,
          expectedUnitVersion: 1,
          packs: 1,
          looseUnits: 0,
          scheme: { mode: "configured", label: "10+2", buyQuantity: 10, freeQuantity: 2, unit: "base" },
          priceBasis: "ptr",
        }],
      },
    });
    expect(quoteRes.statusCode, quoteRes.body).toBe(200);
    const quote = quoteRes.json().data;
    expect(quote.lines[0]).toMatchObject({
      billedQuantity: 10,
      freeQuantity: 2,
      quantity: 12,
      billedRateNumeratorPaise: 10000,
      billedRateDenominatorUnits: 1,
      taxableAmountPaise: 100000,
      cgstPaise: 6000,
      sgstPaise: 6000,
      lineTotalPaise: 112000,
      effectiveCostPaise: 74500,
      marginPaise: 25500,
    });
    expect(quote.lines[0].batches).toEqual([
      expect.objectContaining({ batchNumber: "SCH-LOT-01", quantity: 7, billedQuantity: 7, freeQuantity: 0 }),
      expect.objectContaining({ batchNumber: "SCH-LOT-02", quantity: 5, billedQuantity: 3, freeQuantity: 2 }),
    ]);

    // Issue B2B invoice
    const issueRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...fullActor.headers, "idempotency-key": `sch-inv-${key()}` },
      payload: {
        locationId: f.locationId,
        customerId: f.buyerChemist.id,
        expectedCustomerRevision: 0,
        expectedProfileRevision: 1,
        expectedInventoryMode: "tracked",
        expectedTotalPaise: 112000,
        expectedQuoteHash: quote.quoteHash,
        includeDocument: true,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{
          lineId: "line_sch_1",
          medicineId: medScheme.id,
          expectedUnitVersion: 1,
          expectedStockRevision: 0,
          packs: 1,
          looseUnits: 0,
          scheme: { mode: "configured", label: "10+2", buyQuantity: 10, freeQuantity: 2, unit: "base" },
          priceBasis: "ptr",
          expectedLineTotalPaise: 112000,
        }],
      },
    });
    expect(issueRes.statusCode, issueRes.body).toBe(201);
    const issued = issueRes.json().data;
    expect(issued.totalPaise).toBe(112000);

    // Stock deducted by 12 units (lot1: 0, lot2: 18, medicine: 18)
    expect((await Medicine.findById(medScheme._id).lean())!.stockQuantity).toBe(18);
    expect((await MedicineBatch.findById(lot1._id).lean())!.quantity).toBe(0);
    expect((await MedicineBatch.findById(lot2._id).lean())!.quantity).toBe(18);

    // Movement & immutable snapshots capture billed/free split & scheme label
    const mv = await StockMovement.findOne({ medicineId: medScheme._id, kind: "dispense" }).lean();
    expect(mv).toMatchObject({
      quantityDelta: -12,
      wholesaleSupply: { billedQuantity: 10, freeQuantity: 2, schemeLabel: "10+2" },
    });
    expect(mv!.notes).toContain("10 billed + 2 free");

    const dispenseDoc = await PharmacyDispense.findById(issued.dispenseId).lean();
    expect(dispenseDoc!.lines[0]).toMatchObject({
      billedQuantity: 10,
      freeQuantity: 2,
      quantity: 12,
      billedRateNumeratorPaise: 10000,
      billedRateDenominatorUnits: 1,
      scheme: expect.objectContaining({ label: "10+2" }),
    });

    // PDF shows scheme, billed rate Rs 100.00, and Rs 1,000.00 taxable base
    const pdfRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/wholesale/invoices/${issued.invoiceId}/pdf?locationId=${f.locationId}`,
      headers: fullActor.headers,
    });
    expect(pdfRes.statusCode).toBe(200);
    const pdfText = pdfRes.rawPayload.toString("latin1");
    expect(pdfText).toContain("Scheme: 10+2");
    expect(pdfText).toContain("10+2");
    expect(pdfText).toContain("Rs. 100.00");
    expect(pdfText).toContain("Rs. 1,000.00");

    // Reports show billedUnits, freeUnits, schemes, and true cost margin incl. free units
    const salesReport = await app.inject({ method: "GET", url: `/api/pharmacy/reports/sales?locationId=${f.locationId}`, headers: fullActor.headers });
    expect(salesReport.statusCode).toBe(200);
    expect(salesReport.json().data.rows[0]).toMatchObject({ billedUnits: 10, freeUnits: 2, schemes: "10+2", totalPaise: 112000 });

    const mvReport = await app.inject({ method: "GET", url: `/api/pharmacy/reports/movements?locationId=${f.locationId}`, headers: fullActor.headers });
    expect(mvReport.statusCode).toBe(200);
    expect(mvReport.json().data.rows.some((r: any) => r.delta === -12 && r.details.includes("10 billed + 2 free"))).toBe(true);

    const marginBeforeReturn = await app.inject({ method: "GET", url: `/api/pharmacy/reports/gross_margin?locationId=${f.locationId}`, headers: fullActor.headers });
    expect(marginBeforeReturn.statusCode).toBe(200);
    expect(marginBeforeReturn.json().data.rows[0]).toMatchObject({
      billedUnits: 10,
      freeUnits: 2,
      schemes: "10+2",
      revenuePaise: 100000,
      costPaise: 74500,
      marginPaise: 25500,
    });

    // Returns handling: read return source & test anti-gaming, cross-batch proportionality (5+1), free-only (0+1), and full reversal
    const srcRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/invoices/${issued.invoiceId}/return-source?locationId=${f.locationId}`,
      headers: fullActor.headers,
    });
    expect(srcRes.statusCode).toBe(200);
    const srcLines = srcRes.json().data.lines;
    const srcLot1 = srcLines.find((l: any) => l.batchNumber === "SCH-LOT-01");
    const srcLot2 = srcLines.find((l: any) => l.batchNumber === "SCH-LOT-02");
    expect(srcLot1).toMatchObject({ soldBilledQuantity: 7, soldFreeQuantity: 0, remainingBilledQuantity: 7, remainingFreeQuantity: 0 });
    expect(srcLot2).toMatchObject({ soldBilledQuantity: 3, soldFreeQuantity: 2, remainingBilledQuantity: 3, remainingFreeQuantity: 2 });

    // Anti-gaming check: returning 5 billed + 0 free on a 10+2 line MUST be rejected!
    const billedOnlyDenied = await app.inject({
      method: "POST",
      url: `/api/pharmacy/invoices/${issued.invoiceId}/returns/quote`,
      headers: fullActor.headers,
      payload: {
        locationId: f.locationId,
        reason: "Customer claims billed units only",
        reviewReference: "REV-ANTI-GAME",
        confirmedQuarantine: true,
        lines: [{
          sourceLineId: srcLot1.sourceLineId,
          sourceBatchId: srcLot1.sourceBatchId,
          quantity: 5,
          billedQuantity: 5,
          freeQuantity: 0,
          condition: "unopened",
        }],
      },
    });
    expect(billedOnlyDenied.statusCode).toBe(409);

    // Partial proportional cross-batch return: 5 billed (lot1) + 1 free (lot2) -> credit for 5 billed = Rs 560.00 (56000 paise)
    const propQuoteRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/invoices/${issued.invoiceId}/returns/quote`,
      headers: fullActor.headers,
      payload: {
        locationId: f.locationId,
        reason: "Partial 5+1 scheme return",
        reviewReference: "REV-5-1",
        confirmedQuarantine: true,
        lines: [
          { sourceLineId: srcLot1.sourceLineId, sourceBatchId: srcLot1.sourceBatchId, quantity: 5, billedQuantity: 5, freeQuantity: 0, condition: "unopened" },
          { sourceLineId: srcLot2.sourceLineId, sourceBatchId: srcLot2.sourceBatchId, quantity: 1, billedQuantity: 0, freeQuantity: 1, condition: "unopened" },
        ],
      },
    });
    expect(propQuoteRes.statusCode, propQuoteRes.body).toBe(200);
    expect(propQuoteRes.json().data.totals).toMatchObject({ baseAmountPaise: 50000, cgstPaise: 3000, sgstPaise: 3000, payablePaise: 56000 });

    const propCommitRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/invoices/${issued.invoiceId}/returns`,
      headers: { ...fullActor.headers, "idempotency-key": `ret-prop-${key()}` },
      payload: propQuoteRes.json().data.issueInput,
    });
    expect(propCommitRes.statusCode, propCommitRes.body).toBe(201);
    expect(propCommitRes.json().data).toMatchObject({ creditedPaise: 56000, balancePaise: 56000, disposition: "quarantined" });

    // Free-only return of remaining 1 free unit (0 billed + 1 free) -> Rs 0 credit, quarantined
    const freeOnlyQuoteRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/invoices/${issued.invoiceId}/returns/quote`,
      headers: fullActor.headers,
      payload: {
        locationId: f.locationId,
        reason: "Damaged free bonus unit",
        reviewReference: "REV-FREE-ONLY",
        confirmedQuarantine: true,
        lines: [{
          sourceLineId: srcLot2.sourceLineId,
          sourceBatchId: srcLot2.sourceBatchId,
          quantity: 1,
          billedQuantity: 0,
          freeQuantity: 1,
          condition: "damaged",
        }],
      },
    });
    expect(freeOnlyQuoteRes.statusCode, freeOnlyQuoteRes.body).toBe(200);
    expect(freeOnlyQuoteRes.json().data.totals).toMatchObject({ baseAmountPaise: 0, cgstPaise: 0, sgstPaise: 0, payablePaise: 0 });

    const freeOnlyCommitRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/invoices/${issued.invoiceId}/returns`,
      headers: { ...fullActor.headers, "idempotency-key": `ret-free-${key()}` },
      payload: freeOnlyQuoteRes.json().data.issueInput,
    });
    expect(freeOnlyCommitRes.statusCode, freeOnlyCommitRes.body).toBe(201);
    expect(freeOnlyCommitRes.json().data.creditedPaise).toBe(0);

    // Remaining reversal: 2 billed from lot1 + 3 billed from lot2 -> exact remaining Rs 560.00 credited, total 112000
    const finalQuoteRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/invoices/${issued.invoiceId}/returns/quote`,
      headers: fullActor.headers,
      payload: {
        locationId: f.locationId,
        reason: "Final remaining return",
        reviewReference: "REV-FINAL",
        confirmedQuarantine: true,
        lines: [
          { sourceLineId: srcLot1.sourceLineId, sourceBatchId: srcLot1.sourceBatchId, quantity: 2, billedQuantity: 2, freeQuantity: 0, condition: "unopened" },
          { sourceLineId: srcLot2.sourceLineId, sourceBatchId: srcLot2.sourceBatchId, quantity: 3, billedQuantity: 3, freeQuantity: 0, condition: "unopened" },
        ],
      },
    });
    expect(finalQuoteRes.statusCode, finalQuoteRes.body).toBe(200);
    const finalCommitRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/invoices/${issued.invoiceId}/returns`,
      headers: { ...fullActor.headers, "idempotency-key": `ret-final-${key()}` },
      payload: finalQuoteRes.json().data.issueInput,
    });
    expect(finalCommitRes.statusCode, finalCommitRes.body).toBe(201);
    expect(finalCommitRes.json().data).toMatchObject({ creditedPaise: 56000, totalCreditedPaise: 112000, balancePaise: 0 });
    expect(await MedicineBatch.countDocuments({ medicineId: medScheme._id, status: "quarantined" })).toBeGreaterThanOrEqual(4);
  });

  it("supports B2B NEFT/RTGS, bank transfer, cheque and partial payments without mandatory till for bank-only instruments and reconciles collections report", async () => {
    const f = await setupWholesaleSaleFixture();
    // Create a second clerk who has NO open cashier drawer
    const bankOnlyClerk = await createActor(f.organizationId, f.locationId, [
      "PHARMACY_VIEW_WHOLESALE",
      "PHARMACY_SELL_WHOLESALE",
      "PHARMACY_COLLECT_PAYMENT",
      "PHARMACY_VIEW_STOCK",
      "PHARMACY_VIEW_SALES",
    ]);

    // Bank-only NEFT + Cheque split at issue (5 units = 6000 + 720 GST = 6720 paise; split 4000 NEFT + 2720 Cheque) succeeds WITHOUT an open cashier till
    const bankSplitRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...bankOnlyClerk.headers, "idempotency-key": `bnk-${key()}` },
      payload: {
        locationId: f.locationId,
        customerId: f.buyerChemist.id,
        expectedCustomerRevision: f.buyerChemist.revision,
        expectedProfileRevision: 1,
        expectedTotalPaise: 6720,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        payment: {
          locationId: f.locationId,
          expectedPaymentRevision: 0,
          expectedBalancePaise: 6720,
          manualConfirmed: true,
          cashTenderedPaise: 0,
          entries: [
            { componentId: "comp_neft_01", amountPaise: 4000, paymentMethod: "neft_rtgs", referenceNumber: "UTR20261128001", bankName: "HDFC Bank" },
            { componentId: "comp_chq_01", amountPaise: 2720, paymentMethod: "cheque", referenceNumber: "CHQ-445511", chequeDate: "2026-11-28", bankName: "SBI" },
          ],
        },
        lines: [{ lineId: "line_bank_01", medicineId: f.medA.id, expectedUnitVersion: 1, expectedStockRevision: 0, packs: 0, looseUnits: 5, priceBasis: "ptr" }],
      },
    });
    expect(bankSplitRes.statusCode, bankSplitRes.body).toBe(201);
    expect(bankSplitRes.json().data).toMatchObject({ status: "paid", paidPaise: 6720, balanceDuePaise: 0 });
    const bankReceipt = await InvoiceCollectionReceipt.findOne({ invoiceId: bankSplitRes.json().data.invoiceId }).lean();
    expect(bankReceipt).toBeTruthy();
    expect(bankReceipt!.shiftId).toBeUndefined();

    // Cash partial payment by bankOnlyClerk (no open drawer) STILL fails with 428
    const partialCashBlocked = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...bankOnlyClerk.headers, "idempotency-key": `cash-blk-${key()}` },
      payload: {
        locationId: f.locationId,
        customerId: f.buyerChemist.id,
        expectedCustomerRevision: f.buyerChemist.revision,
        expectedProfileRevision: 1,
        expectedTotalPaise: 6720,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        payment: {
          locationId: f.locationId,
          expectedPaymentRevision: 0,
          expectedBalancePaise: 6720,
          manualConfirmed: true,
          cashTenderedPaise: 3000,
          entries: [{ componentId: "comp_cash_01", amountPaise: 3000, paymentMethod: "cash" }],
        },
        lines: [{ lineId: "line_cash_part1", medicineId: f.medA.id, expectedUnitVersion: 1, expectedStockRevision: 1, packs: 0, looseUnits: 5, priceBasis: "ptr" }],
      },
    });
    expect(partialCashBlocked.statusCode).toBe(428);

    // Partial cash payment by wholesaleClerk (has active drawer B2B-REG-1) succeeds cleanly
    const partialCashOk = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...f.wholesaleClerk.headers, "idempotency-key": `cash-ok-${key()}` },
      payload: {
        locationId: f.locationId,
        customerId: f.buyerChemist.id,
        expectedCustomerRevision: f.buyerChemist.revision,
        expectedProfileRevision: 1,
        expectedTotalPaise: 6720,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        payment: {
          locationId: f.locationId,
          expectedPaymentRevision: 0,
          expectedBalancePaise: 6720,
          manualConfirmed: true,
          cashTenderedPaise: 3000,
          entries: [{ componentId: "comp_cash_02", amountPaise: 3000, paymentMethod: "cash" }],
        },
        lines: [{ lineId: "line_cash_part2", medicineId: f.medA.id, expectedUnitVersion: 1, expectedStockRevision: 1, packs: 0, looseUnits: 5, priceBasis: "ptr" }],
      },
    });
    expect(partialCashOk.statusCode, partialCashOk.body).toBe(201);
    expect(partialCashOk.json().data).toMatchObject({ status: "partially_paid", paidPaise: 3000, balanceDuePaise: 3720 });

    // Collections report includes bank/cheque receipts without shiftId alongside cash receipt
    const colReport = await app.inject({
      method: "GET",
      url: `/api/pharmacy/reports/collections?locationId=${f.locationId}`,
      headers: f.owner.headers,
    });
    expect(colReport.statusCode, colReport.body).toBe(200);
    const colRows = colReport.json().data.rows as Array<{ method: string; drawer: string; receivedPaise: number }>;
    expect(colRows.some(r => r.method === "neft_rtgs" && r.drawer === "Bank / Office" && r.receivedPaise === 4000)).toBe(true);
    expect(colRows.some(r => r.method === "cheque" && r.drawer === "Bank / Office" && r.receivedPaise === 2720)).toBe(true);
    expect(colRows.some(r => r.method === "cash" && r.drawer === "B2B-REG-1" && r.receivedPaise === 3000)).toBe(true);
  });

  it("enforces concurrent credit limits, payment terms and overdue blocking, and audits PHARMACY_OVERRIDE_CREDIT_LIMIT", async () => {
    const f = await setupWholesaleSaleFixture();
    // Create custom credit approver with PHARMACY_OVERRIDE_CREDIT_LIMIT (WITHOUT MANAGE_ORGANIZATION)
    const creditApprover = await createActor(f.organizationId, f.locationId, [
      "PHARMACY_VIEW_WHOLESALE",
      "PHARMACY_SELL_WHOLESALE",
      "PHARMACY_OVERRIDE_CREDIT_LIMIT",
      "PHARMACY_VIEW_STOCK",
      "PHARMACY_VIEW_SALES",
    ]);

    // Raise interBuyer limit to 16000 paise (160 INR) so 1 unit of batchA1 (10 * 1200 * 1.12 = 13440) fits once, NOT twice concurrently!
    await PharmacyParty.updateOne({ _id: f.interBuyer.id }, { $set: { "creditPolicy.limitPaise": 16000, "creditPolicy.termsDays": 14, "creditPolicy.blockOverdue": true } });
    // Replenish stock with plenty of units on medB so stock contention does not trigger first — only credit-limit contention!
    await Medicine.updateOne({ _id: f.medB.id }, { $set: { stockQuantity: 200 } });
    await MedicineBatch.updateOne({ _id: f.batchB1.id }, { $set: { quantity: 200 } });

    // 50 units of medB @ 200 paise + 5% IGST = 10000 + 500 = 10500 paise per bill (two parallel bills = 21000 > 16000 cap)
    const makeCreditOrder = (tag: string) => ({
      locationId: f.locationId,
      customerId: f.interBuyer.id,
      expectedCustomerRevision: 0,
      expectedProfileRevision: 1,
      expectedTotalPaise: 10500,
      invoiceDiscountPaise: 0,
      roundOffPaise: 0,
      lines: [{ lineId: `line_credit_${tag}`, medicineId: f.medB.id, expectedUnitVersion: 1, expectedStockRevision: 0, packs: 5, looseUnits: 0, priceBasis: "ptr" }],
    });
    const [c1, c2] = await Promise.all([
      app.inject({ method: "POST", url: "/api/pharmacy/wholesale/invoices", headers: { ...f.wholesaleClerk.headers, "idempotency-key": `cc1-${key()}` }, payload: makeCreditOrder("1") }),
      app.inject({ method: "POST", url: "/api/pharmacy/wholesale/invoices", headers: { ...f.wholesaleClerk.headers, "idempotency-key": `cc2-${key()}` }, payload: makeCreditOrder("2") }),
    ]);
    const statuses = [c1.statusCode, c2.statusCode].sort();
    expect(statuses, `${c1.body} | ${c2.body}`).toEqual([201, 409]);
    const winner = c1.statusCode === 201 ? c1 : c2;
    const winnerId = winner.json().data.invoiceId;

    // Backdate winner creditDueAt by 10 days (raw collection to simulate clock passing without triggering immutable-field guard) so customer becomes overdue; even a tiny Rs 21 credit order is now blocked by blockOverdue!
    await Invoice.collection.updateOne({ _id: new mongoose.Types.ObjectId(winnerId) }, { $set: { creditDueAt: new Date(Date.now() - 10 * 86400000) } });

    const tinyBlocked = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...f.wholesaleClerk.headers, "idempotency-key": `ovd-blk-${key()}` },
      payload: {
        locationId: f.locationId,
        customerId: f.interBuyer.id,
        expectedCustomerRevision: 0,
        expectedProfileRevision: 1,
        expectedTotalPaise: 210,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "line_tiny_01", medicineId: f.medB.id, expectedUnitVersion: 1, expectedStockRevision: 1, packs: 0, looseUnits: 1, priceBasis: "ptr" }],
      },
    });
    expect(tinyBlocked.statusCode).toBe(409);
    expect(tinyBlocked.json().details?.code).toBe("CUSTOMER_CREDIT_POLICY");

    // Over-policy payment terms (30 days > 14 policy days) rejected without override
    const termsBlocked = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...f.wholesaleClerk.headers, "idempotency-key": `trm-blk-${key()}` },
      payload: {
        locationId: f.locationId,
        customerId: f.interBuyer.id,
        expectedCustomerRevision: 0,
        expectedProfileRevision: 1,
        expectedTotalPaise: 210,
        paymentTermsDays: 30,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "line_terms_01", medicineId: f.medB.id, expectedUnitVersion: 1, expectedStockRevision: 1, packs: 0, looseUnits: 1, priceBasis: "ptr" }],
      },
    });
    expect(termsBlocked.statusCode).toBe(409);

    // Custom-role creditApprover CAN override overdue + cap + extended terms with written audit reason
    const approvedOverride = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...creditApprover.headers, "idempotency-key": `ov-perm-${key()}` },
      payload: {
        locationId: f.locationId,
        customerId: f.interBuyer.id,
        expectedCustomerRevision: 0,
        expectedProfileRevision: 1,
        expectedTotalPaise: 10500,
        paymentTermsDays: 45,
        creditOverrideReference: "CREDIT-COM-99",
        creditOverrideReason: "Committed cheque in transit per regional manager",
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "line_ovrd_ok1", medicineId: f.medB.id, expectedUnitVersion: 1, expectedStockRevision: 1, packs: 5, looseUnits: 0, priceBasis: "ptr" }],
      },
    });
    expect(approvedOverride.statusCode, approvedOverride.body).toBe(201);
    expect(approvedOverride.json().data.creditOverride).toMatchObject({ reference: "CREDIT-COM-99", reason: "Committed cheque in transit per regional manager" });

    // Customer statement reflects org exposure, overdue stats, available credit = 0, and override audit history
    const stmt = await app.inject({
      method: "GET",
      url: `/api/pharmacy/customers/${f.interBuyer.id}/statement?locationId=${f.locationId}`,
      headers: creditApprover.headers,
    });
    expect(stmt.statusCode, stmt.body).toBe(200);
    const data = stmt.json().data;
    expect(data.creditSummary).toMatchObject({ orgOutstandingPaise: 21000, availableCreditPaise: 0, overdueInvoiceCount: 1, overduePaise: 10500 });
    expect(data.creditOverrides).toHaveLength(1);
    expect(data.creditOverrides[0]).toMatchObject({ reference: "CREDIT-COM-99", reason: "Committed cheque in transit per regional manager", approvedBy: creditApprover.user.id });
  });

  it("isolates dual-role party supplier vs customer ledgers, allocates multi-invoice receipts & advances, and guards concurrent PDC clear/bounce", async () => {
    const f = await setupWholesaleSaleFixture();
    // Configure buyerChemist as dual-role ("supplier" + "customer") with supplier opening payable Rs 500
    await PharmacyParty.updateOne({ _id: f.buyerChemist.id }, { $set: { kinds: ["customer", "supplier"] } });
    const supObRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/opening-balances",
      headers: { ...f.owner.headers, "idempotency-key": `sup-ob-${key()}` },
      payload: {
        locationId: f.locationId,
        partyId: f.buyerChemist.id,
        expectedPartyRevision: 0,
        kind: "supplier_due",
        amountPaise: 50000,
        sourceDate: "2026-10-15",
        sourceReference: "SUP-OB-DUAL-001",
        reviewReference: "Dual-party supplier opening balance",
        confirmedSource: true,
      },
    });
    expect(supObRes.statusCode, supObRes.body).toBe(201);

    // Issue 2 B2B credit invoices for dual-role party: 5 units of medB = 1000 + 50 GST = 1050 paise each
    const inv1 = (await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...f.wholesaleClerk.headers, "idempotency-key": `dual-i1-${key()}` },
      payload: { locationId: f.locationId, customerId: f.buyerChemist.id, expectedCustomerRevision: 0, expectedProfileRevision: 1, expectedTotalPaise: 1050, invoiceDiscountPaise: 0, roundOffPaise: 0, lines: [{ lineId: "line_dual_01", medicineId: f.medB.id, expectedUnitVersion: 1, expectedStockRevision: 0, packs: 0, looseUnits: 5, priceBasis: "ptr" }] },
    })).json().data;
    const inv2 = (await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...f.wholesaleClerk.headers, "idempotency-key": `dual-i2-${key()}` },
      payload: { locationId: f.locationId, customerId: f.buyerChemist.id, expectedCustomerRevision: 0, expectedProfileRevision: 1, expectedTotalPaise: 1050, invoiceDiscountPaise: 0, roundOffPaise: 0, lines: [{ lineId: "line_dual_02", medicineId: f.medB.id, expectedUnitVersion: 1, expectedStockRevision: 1, packs: 0, looseUnits: 5, priceBasis: "ptr" }] },
    })).json().data;

    // Issue inv3 WITH a Post-Dated Cheque on issue for remaining balance (1050 paise)
    const inv3Res = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...f.wholesaleClerk.headers, "idempotency-key": `dual-i3-${key()}` },
      payload: {
        locationId: f.locationId,
        customerId: f.buyerChemist.id,
        expectedCustomerRevision: 0,
        expectedProfileRevision: 1,
        expectedTotalPaise: 1050,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        postDatedCheque: { referenceNumber: "PDC-9001", chequeDate: "2026-12-28", bankName: "ICICI Bank", amountPaise: 1050, manualConfirmed: true },
        lines: [{ lineId: "line_dual_03", medicineId: f.medB.id, expectedUnitVersion: 1, expectedStockRevision: 2, packs: 0, looseUnits: 5, priceBasis: "ptr" }],
      },
    });
    expect(inv3Res.statusCode, inv3Res.body).toBe(201);
    const inv3 = inv3Res.json().data;
    expect(inv3.balanceDuePaise).toBe(1050); // PDC does NOT mark invoice paid before clearance!

    // One multi-invoice NEFT receipt of 2500 paise -> 1050 to inv1 + 500 to inv2 + 950 excess retained as customer advance
    const neftMulti = await app.inject({
      method: "POST",
      url: "/api/pharmacy/settlements/customer-receipt",
      headers: { ...f.owner.headers, "idempotency-key": `neft-multi-${key()}` },
      payload: {
        locationId: f.locationId,
        customerId: f.buyerChemist.id,
        amountPaise: 2500,
        paymentMethod: "neft_rtgs",
        referenceNumber: "UTR-MULTI-7788",
        bankName: "HDFC",
        reviewReference: "NEFT covering bill 1 + partial bill 2 + advance",
        saveRemainderAsAdvance: true,
        manualConfirmed: true,
        allocations: [
          { invoiceId: inv1.invoiceId, amountPaise: 1050, expectedPaymentRevision: 0 },
          { invoiceId: inv2.invoiceId, amountPaise: 500, expectedPaymentRevision: 0 },
        ],
      },
    });
    expect(neftMulti.statusCode, neftMulti.body).toBe(201);
    expect(neftMulti.json().data.unallocatedAmountPaise).toBe(950);

    // Duplicate UTR reference under another key rejected with 409
    const dupUtr = await app.inject({
      method: "POST",
      url: "/api/pharmacy/settlements/customer-receipt",
      headers: { ...f.owner.headers, "idempotency-key": `neft-dup-${key()}` },
      payload: {
        locationId: f.locationId,
        customerId: f.buyerChemist.id,
        amountPaise: 550,
        paymentMethod: "neft_rtgs",
        referenceNumber: "utr-multi-7788",
        reviewReference: "Duplicate UTR check",
        manualConfirmed: true,
        allocations: [{ invoiceId: inv2.invoiceId, amountPaise: 550, expectedPaymentRevision: 1 }],
      },
    });
    expect(dupUtr.statusCode).toBe(409);

    // Concurrent PDC clear vs bounce race on inv3.pdcEventId -> exactly one wins (201 vs 409)!
    const [pdcR1, pdcR2] = await Promise.all([
      app.inject({
        method: "POST",
        url: `/api/pharmacy/customers/${f.buyerChemist.id}/pdc/${inv3.pdcEventId}/clear`,
        headers: { ...f.owner.headers, "idempotency-key": `clr-${key()}` },
        payload: { locationId: f.locationId, clearanceReference: "CLR-77", reviewReference: "Cleared in HDFC", manualConfirmed: true },
      }),
      app.inject({
        method: "POST",
        url: `/api/pharmacy/customers/${f.buyerChemist.id}/pdc/${inv3.pdcEventId}/bounce`,
        headers: { ...f.owner.headers, "idempotency-key": `bnc-${key()}` },
        payload: { locationId: f.locationId, bounceReason: "Drawer signature differs", reviewReference: "Return memo 1", manualConfirmed: true },
      }),
    ]);
    expect([pdcR1.statusCode, pdcR2.statusCode].sort()).toEqual([201, 409]);

    // Issue inv4 applying Rs 4.00 (400 paise) of existing customer advance
    const inv4Res = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...f.wholesaleClerk.headers, "idempotency-key": `adv-use-${key()}` },
      payload: {
        locationId: f.locationId,
        customerId: f.buyerChemist.id,
        expectedCustomerRevision: 0,
        expectedProfileRevision: 1,
        expectedTotalPaise: 1050,
        advanceAppliedPaise: 400,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "line_dual_04", medicineId: f.medB.id, expectedUnitVersion: 1, expectedStockRevision: 3, packs: 0, looseUnits: 5, priceBasis: "ptr" }],
      },
    });
    expect(inv4Res.statusCode, inv4Res.body).toBe(201);
    expect(inv4Res.json().data).toMatchObject({ paidPaise: 400, advanceAppliedPaise: 400, balanceDuePaise: 650, status: "partially_paid" });

    // Strict ledger isolation: Supplier statement shows ONLY supplier opening payable (50000) and zero customer invoices/events; Customer statement shows ONLY customer receivables!
    const supStmt = (await app.inject({ method: "GET", url: `/api/pharmacy/suppliers/${f.buyerChemist.id}/statement?locationId=${f.locationId}`, headers: f.owner.headers })).json().data;
    const custStmt = (await app.inject({ method: "GET", url: `/api/pharmacy/customers/${f.buyerChemist.id}/statement?locationId=${f.locationId}`, headers: f.owner.headers })).json().data;
    expect(supStmt.totals).toMatchObject({ openingDuePaise: 50000, payablePaise: 50000, paidPaise: 0, duePaise: 50000 });
    expect(supStmt.openingBalances).toHaveLength(1);
    expect(supStmt.purchases).toHaveLength(0);
    expect(custStmt.invoices.some((i: any) => i.openingBalanceId)).toBe(false);
    // Advance left: 950 (from multi NEFT) - 400 (applied to inv4) = 550!
    expect(custStmt.creditSummary.advanceBalancePaise).toBe(550);
  });

  it("handles B2B unopened restock vs damaged quarantine, GST vs Commercial credit notes, credit-note cross-invoice allocation and ageing/gross-margin reports", async () => {
    const f = await setupWholesaleSaleFixture();
    // Issue 2 inter-state taxable B2B invoices (IGST 12%): invPaid (paid in full via NEFT -> 10 units @ 1200 + 12% = 13440), invDue (unpaid credit -> 10 units of medB @ 200 + 5% = 2100)
    await Medicine.updateOne({ _id: f.medB.id }, { $set: { stockQuantity: 50 } });
    await MedicineBatch.updateOne({ _id: f.batchB1.id }, { $set: { quantity: 50 } });
    await PharmacyParty.updateOne({ _id: f.interBuyer.id }, { $set: { "creditPolicy.limitPaise": 500000 } });

    const invPaidRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...f.wholesaleClerk.headers, "idempotency-key": `ret-src-1-${key()}` },
      payload: {
        locationId: f.locationId,
        customerId: f.interBuyer.id,
        expectedCustomerRevision: 0,
        expectedProfileRevision: 1,
        expectedTotalPaise: 13440,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        payment: {
          locationId: f.locationId,
          expectedPaymentRevision: 0,
          expectedBalancePaise: 13440,
          manualConfirmed: true,
          cashTenderedPaise: 0,
          entries: [{ componentId: "neft_paid", amountPaise: 13440, paymentMethod: "neft_rtgs", referenceNumber: "UTR-PAID-INV-1" }],
        },
        lines: [{ lineId: "line_restock_1", medicineId: f.medA.id, expectedUnitVersion: 1, expectedStockRevision: 0, packs: 1, looseUnits: 0, priceBasis: "ptr" }],
      },
    });
    expect(invPaidRes.statusCode, invPaidRes.body).toBe(201);
    const invPaid = invPaidRes.json().data;

    const invDueRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...f.wholesaleClerk.headers, "idempotency-key": `ret-src-2-${key()}` },
      payload: {
        locationId: f.locationId,
        customerId: f.interBuyer.id,
        expectedCustomerRevision: 0,
        expectedProfileRevision: 1,
        expectedTotalPaise: 2100,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "line_due_02", medicineId: f.medB.id, expectedUnitVersion: 1, expectedStockRevision: 0, packs: 1, looseUnits: 0, priceBasis: "ptr" }],
      },
    });
    expect(invDueRes.statusCode, invDueRes.body).toBe(201);
    const invDue = invDueRes.json().data;

    const returnSrc = (await app.inject({
      method: "GET",
      url: `/api/pharmacy/invoices/${invPaid.invoiceId}/return-source?locationId=${f.locationId}`,
      headers: f.owner.headers,
    })).json().data;
    const lot1 = returnSrc.lines[0];

    // 1) Restock rejected for damaged goods
    const damagedRestock = await app.inject({
      method: "POST",
      url: `/api/pharmacy/invoices/${invPaid.invoiceId}/returns/quote`,
      headers: f.owner.headers,
      payload: {
        locationId: f.locationId,
        reason: "Attempt restock damaged",
        reviewReference: "REV-BAD",
        confirmedInspection: true,
        lines: [{ sourceLineId: lot1.sourceLineId, sourceBatchId: lot1.sourceBatchId, quantity: 2, condition: "damaged", disposition: "restock" }],
      },
    });
    expect(damagedRestock.statusCode).toBe(400);

    // 2) Return 4 unopened unexpired units of medA for RESTOCK with GST Credit Note (4800 base + 576 IGST = 5376 paise)
    const gstRestockQuote = await app.inject({
      method: "POST",
      url: `/api/pharmacy/invoices/${invPaid.invoiceId}/returns/quote`,
      headers: f.owner.headers,
      payload: {
        locationId: f.locationId,
        reason: "Unopened sealed packs returned within expiry",
        reviewReference: "QC-RESTOCK-1",
        confirmedInspection: true,
        noteKind: "gst_credit_note",
        lines: [{ sourceLineId: lot1.sourceLineId, sourceBatchId: lot1.sourceBatchId, quantity: 4, condition: "unopened", disposition: "restock" }],
      },
    });
    expect(gstRestockQuote.statusCode, gstRestockQuote.body).toBe(200);
    expect(gstRestockQuote.json().data).toMatchObject({
      disposition: "restocked",
      noteKind: "gst_credit_note",
      totals: { baseAmountPaise: 4800, igstPaise: 576, payablePaise: 5376 },
    });

    const gstRestockCommit = await app.inject({
      method: "POST",
      url: `/api/pharmacy/invoices/${invPaid.invoiceId}/returns`,
      headers: { ...f.owner.headers, "idempotency-key": `ret-rst-${key()}` },
      payload: gstRestockQuote.json().data.issueInput,
    });
    expect(gstRestockCommit.statusCode, gstRestockCommit.body).toBe(201);
    const cnGst = gstRestockCommit.json().data;
    expect(cnGst).toMatchObject({ disposition: "restocked", noteKind: "gst_credit_note", creditedPaise: 5376, refundPayablePaise: 5376 });

    // Confirm a restocked batch is ACTIVE & saleable (while a damaged return below stays QUARANTINED)
    const activeRestockLot = await MedicineBatch.findOne({ medicineId: f.medA.id, receiptKind: "return", returnDisposition: "restocked", status: "active" }).lean();
    expect(activeRestockLot).toBeTruthy();
    expect(activeRestockLot!.quantity).toBe(4);
    expect((await Medicine.findById(f.medA.id).lean())!.stockQuantity).toBe(24); // 30 - 10 + 4 = 24

    // 3) Return 2 damaged units on a Commercial Credit Note (no GST adjustment -> only 2400 base, 0 IGST) -> batch stays quarantined
    const commQuote = await app.inject({
      method: "POST",
      url: `/api/pharmacy/invoices/${invPaid.invoiceId}/returns/quote`,
      headers: f.owner.headers,
      payload: {
        locationId: f.locationId,
        reason: "Damaged post-tax-window return",
        reviewReference: "COMM-CN-2",
        confirmedQuarantine: true,
        noteKind: "commercial_credit_note",
        lines: [{ sourceLineId: lot1.sourceLineId, sourceBatchId: lot1.sourceBatchId, quantity: 2, condition: "damaged", disposition: "quarantined" }],
      },
    });
    expect(commQuote.statusCode, commQuote.body).toBe(200);
    expect(commQuote.json().data).toMatchObject({
      disposition: "quarantined",
      noteKind: "commercial_credit_note",
      totals: { baseAmountPaise: 2400, cgstPaise: 0, sgstPaise: 0, igstPaise: 0, payablePaise: 2400 },
    });
    const commCommit = await app.inject({
      method: "POST",
      url: `/api/pharmacy/invoices/${invPaid.invoiceId}/returns`,
      headers: { ...f.owner.headers, "idempotency-key": `ret-comm-${key()}` },
      payload: commQuote.json().data.issueInput,
    });
    expect(commCommit.statusCode, commCommit.body).toBe(201);
    const cnNote = await InvoiceCreditNote.findById(commCommit.json().data.creditNoteId).lean();
    expect(cnNote!.noteKind).toBe("commercial_credit_note");
    expect(cnNote!.taxAdjustment).toBe("commercial_no_gst_adjustment");
    expect(await MedicineBatch.countDocuments({ medicineId: f.medA.id, status: "quarantined", returnDisposition: "quarantined" })).toBe(1);

    // 4) Allocate Rs 21.00 (2100 paise) of unabsorbed GST Credit Note from invPaid onto unpaid invDue -> invDue paid, invPaid refundPayable reduced (prevents double refund!)
    const cnTransfer = await app.inject({
      method: "POST",
      url: "/api/pharmacy/settlements/customer-credit-allocation",
      headers: { ...f.owner.headers, "idempotency-key": `cn-xfer-${key()}` },
      payload: {
        locationId: f.locationId,
        customerId: f.interBuyer.id,
        creditNoteId: cnGst.creditNoteId,
        amountPaise: 2100,
        paymentMethod: "credit_note",
        referenceNumber: "CN-ADJ-INV2",
        reviewReference: "Adjust return CN against open invoice",
        manualConfirmed: true,
        allocations: [{ invoiceId: invDue.invoiceId, amountPaise: 2100, expectedPaymentRevision: 0 }],
      },
    });
    expect(cnTransfer.statusCode, cnTransfer.body).toBe(201);
    expect(cnTransfer.json().data.after.sourceRefundPayablePaise).toBe(5676); // 5376 + 2400 - 2100 = 5676
    expect((await Invoice.findById(invDue.invoiceId).lean())!.balanceDue).toBe(0);

    // 5) Open drawer for owner & attempt refunding more than remaining 5676 on invPaid -> 409 (no double-refund)
    await app.inject({
      method: "POST",
      url: "/api/pharmacy/till/open",
      headers: { ...f.owner.headers, "idempotency-key": `own-till-${key()}` },
      payload: { locationId: f.locationId, drawerCode: "OWN-B2B-1", openingFloatPaise: 10000 },
    });
    const invPaidDoc = await Invoice.findById(invPaid.invoiceId).lean();
    const doubleRefund = await app.inject({
      method: "POST",
      url: "/api/pharmacy/settlements/customer-refund",
      headers: { ...f.owner.headers, "idempotency-key": `dbl-ref-${key()}` },
      payload: {
        locationId: f.locationId,
        invoiceId: invPaid.invoiceId,
        expectedPaymentRevision: invPaidDoc!.paymentRevision,
        expectedRefundPayablePaise: 5676,
        amountPaise: 6000,
        paymentMethod: "bank",
        referenceNumber: "REF-TOO-MUCH",
        reviewReference: "Over refund check",
        manualConfirmed: true,
      },
    });
    expect(doubleRefund.statusCode).toBe(409);

    // 6) Verify receivables_ageing, customer_dues, sales_returns, cash_events and gross_margin reports execute and reconcile cleanly
    for (const rptKind of ["receivables_ageing", "customer_dues", "sales_returns", "cash_events", "gross_margin"]) {
      const rptRes = await app.inject({
        method: "GET",
        url: `/api/pharmacy/reports/${rptKind}?locationId=${f.locationId}`,
        headers: f.owner.headers,
      });
      expect(rptRes.statusCode, `${rptKind}: ${rptRes.body}`).toBe(200);
    }
    const custEvents = await PharmacyCashEvent.countDocuments({ organizationId: f.organizationId, kind: "customer_credit_allocation" });
    expect(custEvents).toBe(1);
  });
});
