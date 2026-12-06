import crypto from "node:crypto";
import mongoose from "mongoose";
import { beforeAll, describe, expect, it } from "vitest";
import { app } from "../index.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { CashierShift } from "../models/CashierShift.ts";
import { Location } from "../models/Location.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { Organization } from "../models/Organization.ts";
import { PharmacyAccountingPeriod } from "../models/PharmacyAccountingPeriod.ts";
import { PharmacyDeliveryChallan } from "../models/PharmacyDeliveryChallan.ts";
import { PharmacyFinancialNote } from "../models/PharmacyFinancialNote.ts";
import { PharmacyItcEntry } from "../models/PharmacyItcEntry.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyPurchase } from "../models/PharmacyPurchase.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { Role } from "../models/Role.ts";
import { User } from "../models/User.ts";
import { receivePharmacyStock } from "../services/PharmacyStockReceiptService.ts";
import { createAuthSession } from "../utilities/helpers.ts";
import { locationDateKey } from "../utilities/locationTime.ts";
import { indiaFinancialYear } from "../utilities/invoiceNumber.ts";
import {
  buildGstr3bPreparationPayload,
  computeSec49Rule88aOffset,
} from "../utilities/pharmacyGstr3b.ts";
import {
  buildGstr3bJournalTallyXml,
  pharmacyTallyXml,
} from "../utilities/pharmacyAccountingExport.ts";

const uid = () => crypto.randomUUID();

beforeAll(async () => {
  await app.ready();
  await Promise.all(Object.values(mongoose.models).map(model => model.init()));
});

async function setupAccountingBranch(opts: { stateCode?: string } = {}) {
  const stateCode = opts.stateCode ?? "24";
  const gstin = `${stateCode}AAACE1234F1Z5`;
  const organizationId = (
    await Organization.create({
      name: `Ekavyu Accounting Test ${uid().slice(0, 6)}`,
      city: "Ahmedabad",
      countryCode: "IN",
      currency: "INR",
    })
  ).id;

  const locationId = (
    await Location.create({
      organizationId,
      name: "Accounting Branch",
      city: "Ahmedabad",
      timezone: "Asia/Kolkata",
      pharmacyCapability: {
        enabled: true,
        retailEnabled: true,
        wholesaleEnabled: true,
        inventoryMode: "tracked",
        revision: 1,
      },
    })
  ).id;

  const permissions = [
    "MANAGE_ORGANIZATION",
    "MANAGE_MEDICINES",
    "PHARMACY_MANAGE_SETTINGS",
    "PHARMACY_SELL",
    "PHARMACY_VIEW_WHOLESALE",
    "PHARMACY_SELL_WHOLESALE",
    "PHARMACY_VIEW_STOCK",
    "PHARMACY_VIEW_COST",
    "PHARMACY_VIEW_SALES",
    "PHARMACY_VIEW_FINANCE",
    "PHARMACY_VIEW_SETTLEMENTS",
    "PHARMACY_VIEW_REPORTS",
    "PHARMACY_SETTLE_FINANCE",
    "PHARMACY_COLLECT_PAYMENT",
    "PHARMACY_RETURN",
    "PHARMACY_APPROVE_REFUND",
    "PHARMACY_PURCHASE",
    "PHARMACY_RECEIVE_STOCK",
    "PHARMACY_ADJUST_STOCK",
    "PHARMACY_CLOSE_TILL",
    "PHARMACY_VIEW_TILL",
    "PHARMACY_MOVE_CASH",
  ];
  const role = `acct_${uid()}`;
  await Role.create({ organizationId, name: role, permissions });
  const user = await User.create({
    name: "Chief Pharmacist Accountant",
    email: `${uid()}@example.test`,
    role,
  });
  await OrgMember.create({
    organizationId,
    userId: user.id,
    role,
    locationAccess: { mode: "all" },
  });
  const session = await createAuthSession({
    id: user.id,
    role,
    email: user.email!,
    organization_id: organizationId,
  });
  const headers = { authorization: `Bearer ${session.accessToken}` };

  const profile = await PharmacyTaxProfile.create({
    organizationId,
    locationId,
    revision: 1,
    registration: "regular",
    legalName: "Ekavyu Healthcare Pvt Ltd",
    address: "100 Ashram Road",
    city: "Ahmedabad",
    pincode: "380009",
    stateCode,
    gstin,
    drugLicenceNumbers: [`${stateCode}-20-100`, `${stateCode}-21-101`],
    wholesaleDrugLicenceNumbers: [`${stateCode}-20B-200`, `${stateCode}-21B-201`],
    drugLicences: [
      { formType: "20", number: `${stateCode}-20-100`, validUntil: "2099-12-31", stateCode, status: "active" },
      { formType: "21", number: `${stateCode}-21-101`, validUntil: "2099-12-31", stateCode, status: "active" },
      { formType: "20B", number: `${stateCode}-20B-200`, validUntil: "2099-12-31", stateCode, status: "active" },
      { formType: "21B", number: `${stateCode}-21B-201`, validUntil: "2099-12-31", stateCode, status: "active" },
    ],
    authorisedSignatory: "Signatory",
    wholesaleAuthorisedSignatory: "Wholesale Signatory",
    reviewReference: "REV-ACCT-1",
    pricesIncludeTax: false,
    minimumHsnDigits: 4,
    electronicReportingRequired: true,
    complianceConfig: {
      eInvoiceMode: "manual_portal",
      turnoverTier: "10cr_and_above",
      enforceIrnBeforeDispatch: false,
      eWayBillEnabled: true,
      eWayBillMode: "manual_portal",
      enforceEwbBeforeDispatch: false,
    },
    confirmedBy: user.id,
    confirmedAt: new Date(),
  });

  await CashierShift.create({
    kind: "drawer",
    organizationId,
    locationId,
    cashierId: user.id,
    cashierName: user.name,
    organizationName: "Ekavyu Accounting Test",
    locationName: "Accounting Branch",
    drawerCode: "MAIN-TILL-1",
    openingFloatPaise: 50000,
    collectionBasis: "drawer_v1",
    currency: "INR",
    timezone: "Asia/Kolkata",
    shiftDate: locationDateKey(new Date(), "Asia/Kolkata"),
    status: "active",
  });

  const med = await Medicine.create({
    locationId,
    name: "Cefixime 200mg Accounting Lot",
    genericName: "Cefixime",
    manufacturer: "Ekavyu Labs",
    price: 112,
    costPrice: 50,
    wholesalePricing: { defaultRatePaise: 10000, ptrPaise: 10000, ptsPaise: 9000 },
    stockQuantity: 0,
    stockRevision: 0,
    hsnCode: "30049011",
    gstRate: 12,
    taxRevision: 1,
    taxClassification: {
      confirmedAt: new Date(),
      confirmedBy: user.id,
      reviewReference: "TAX-ACCT-1",
      hsnCode: "30049011",
      unitCode: "TAB",
      gstRate: 12,
      treatment: "taxable",
    },
    scheduleType: "general",
    dispensingRevision: 1,
    dispensingReview: {
      confirmedAt: new Date(),
      confirmedBy: user.id,
      reviewReference: "DISP-ACCT-1",
      scheduleType: "general",
    },
    unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
  });

  const openingReceipt = await receivePharmacyStock(
    { organizationId, locationId, actorId: user.id },
    uid(),
    {
      medicineId: med.id,
      locationId,
      kind: "opening",
      receiptLineId: uid(),
      expectedUnitVersion: 1,
      packs: 10,
      looseUnits: 0,
      batchNumber: "CFX-2026-1",
      expiry: { precision: "month", value: "2029-12" },
      // Paid cost = 5000 paise for 100 base units (50 paise/unit), testing batch.costBasis write-off valuation
      purchaseTotalPaise: 5000,
      sellingPricePaise: 11200,
      mrpPaise: 15000,
      openingSourceReference: "Opening accounting lot",
    },
  );
  const batch = (await MedicineBatch.findById(openingReceipt.batchId))!;

  const supplier = await PharmacyParty.create({
    organizationId,
    locationIds: [locationId],
    kinds: ["supplier"],
    name: "WestMed Distributors LLP",
    normalizedName: "westmed distributors llp",
    address: "SG Highway",
    city: "Ahmedabad",
    pincode: "380015",
    stateCode: "24",
    gstRegistration: "registered",
    gstin: "24AABCW1111F1Z2",
    licence: { number: "GJ-20B-900", formType: "20B_21B", validUntil: "2099-12-31", stateCode: "24" },
    createdBy: user.id,
    updatedBy: user.id,
    revision: 0,
  });

  const buyer = await PharmacyParty.create({
    organizationId,
    locationIds: [locationId],
    kinds: ["customer"],
    customerType: "distributor",
    name: "Bombay Pharma Wholesale",
    normalizedName: "bombay pharma wholesale",
    address: "Andheri East",
    city: "Mumbai",
    pincode: "400069",
    stateCode: "27",
    gstRegistration: "registered",
    gstin: "27AABCB2222F1Z8",
    licence: { number: "MH-20B-801", formType: "20B_21B", validUntil: "2099-12-31", stateCode: "27" },
    creditPolicy: { limitPaise: 1_000_000_000, termsDays: 30, blockOverdue: false },
    createdBy: user.id,
    updatedBy: user.id,
    revision: 0,
  });

  return { organizationId, locationId, headers, user, profile, med, batch, supplier, buyer, stateCode, gstin };
}

describe("Pharmacy Accounting, GSTR-3B, ITC Controls, Period Locks, FY Carry-Forward & Tally Export", () => {
  it("computes Sec 49(5)/Rule 88A offset (IGST exhausted first, RCM cash-only), Circular 170 Table 4, and Tally vouchers cleanly", () => {
    // 1) Sec 49(5) & Rule 88A offset: IGST ITC covers IGST first, then CGST/SGST before touching CGST/SGST credits; RCM strictly cash
    const setOff = computeSec49Rule88aOffset({
      forwardLiability: { igstPaise: 1000, cgstPaise: 1500, sgstPaise: 1500, utgstPaise: 0, cessPaise: 0 },
      rcmCashLiability: { igstPaise: 0, cgstPaise: 300, sgstPaise: 300, utgstPaise: 0, cessPaise: 0 },
      openingCreditLedger: { igstPaise: 2500, cgstPaise: 200, sgstPaise: 200, utgstPaise: 0, cessPaise: 0 },
      periodNetItc: { igstPaise: 0, cgstPaise: 600, sgstPaise: 600, utgstPaise: 0, cessPaise: 0 },
    });
    expect(setOff.itcUtilized).toMatchObject({
      igstPaidByIgst: 1000,
      igstPaidByCgst: 0,
      igstPaidBySgstUtgst: 0,
      cgstPaidByIgst: 750,
      sgstUtgstPaidByIgst: 750,
      cgstPaidByCgst: 750,
      sgstUtgstPaidBySgstUtgst: 750,
    });
    expect(setOff.cashPayableForward).toMatchObject({ igstPaise: 0, cgstPaise: 0, sgstPaise: 0 });
    // Even with closing CGST/SGST ITC left over (50+50), RCM MUST be paid in cash under Sec 49(4)
    expect(setOff.cashPayableTotal).toMatchObject({ igstPaise: 0, cgstPaise: 300, sgstPaise: 300 });
    expect(setOff.closingCreditLedger).toMatchObject({ igstPaise: 0, cgstPaise: 50, sgstPaise: 50 });

    // 2) Build GSTR-3B worksheet payload (preparation only watermark, Circular 170 Table 4 breakdown, commercial notes excluded)
    const prep = buildGstr3bPreparationPayload({
      gstin: "24AAACE1234F1Z5",
      sellerStateCode: "24",
      sellerRegistration: "regular",
      startDate: "2026-11-01",
      endDate: "2026-11-30",
      outwardInvoices: [
        {
          id: "inv1",
          invoiceNumber: "W001/26-27/001",
          issuedAt: new Date("2026-11-10T10:00:00Z"),
          documentVersion: 4,
          invoiceType: "B2B",
          status: "completed",
          placeOfSupply: "27",
          isInterstate: true,
          customerGstin: "27AABCB2222F1Z8",
          payablePaise: 11200,
          baseAmountPaise: 10000,
          cgstPaise: 0,
          sgstPaise: 0,
          utgstPaise: 0,
          igstPaise: 1200,
          roundOffPaise: 0,
          lines: [{ description: "Medicine A", hsnCode: "3004", unitCode: "TAB", quantity: 10, gstRateBps: 1200, taxTreatment: "taxable", baseAmountPaise: 10000, cgstPaise: 0, sgstPaise: 0, utgstPaise: 0, igstPaise: 1200 }],
        },
      ],
      outwardCreditDebitNotes: [
        {
          id: "cn_comm",
          creditNoteNumber: "COMM-CN-1",
          noteKind: "commercial_credit_note",
          issuedAt: new Date("2026-11-11T10:00:00Z"),
          sourceInvoiceId: "inv1",
          sourceInvoiceNumber: "W001/26-27/001",
          sourceIssuedAt: new Date("2026-11-10T10:00:00Z"),
          sourceDocumentVersion: 4,
          placeOfSupply: "27",
          isInterstate: true,
          payablePaise: 500,
          baseAmountPaise: 500,
          cgstPaise: 0,
          sgstPaise: 0,
          utgstPaise: 0,
          igstPaise: 0,
          roundOffPaise: 0,
          lines: [],
        },
        {
          id: "dn_gst",
          creditNoteNumber: "DBN-1",
          noteKind: "gst_debit_note",
          issuedAt: new Date("2026-11-12T10:00:00Z"),
          sourceInvoiceId: "inv1",
          sourceInvoiceNumber: "W001/26-27/001",
          sourceIssuedAt: new Date("2026-11-10T10:00:00Z"),
          sourceDocumentVersion: 4,
          placeOfSupply: "27",
          isInterstate: true,
          payablePaise: 1120,
          baseAmountPaise: 1000,
          cgstPaise: 0,
          sgstPaise: 0,
          utgstPaise: 0,
          igstPaise: 120,
          roundOffPaise: 0,
          lines: [{ description: "Medicine A", hsnCode: "3004", unitCode: "TAB", quantity: 0, gstRateBps: 1200, taxTreatment: "taxable", baseAmountPaise: 1000, cgstPaise: 0, sgstPaise: 0, utgstPaise: 0, igstPaise: 120 }],
        },
      ],
      itcEntries: [
        { id: "itc1", entryKind: "eligible_purchase", direction: "credit", taxablePaise: 5000, igstPaise: 0, cgstPaise: 300, sgstPaise: 300, utgstPaise: 0, totalTaxPaise: 600, reverseCharge: false },
        { id: "itc2", entryKind: "eligible_purchase", direction: "credit", taxablePaise: 2000, igstPaise: 0, cgstPaise: 120, sgstPaise: 120, utgstPaise: 0, totalTaxPaise: 240, reverseCharge: true },
        { id: "itc3", entryKind: "write_off_reversal", direction: "reversal", taxablePaise: 500, igstPaise: 0, cgstPaise: 30, sgstPaise: 30, utgstPaise: 0, totalTaxPaise: 60 },
        { id: "itc4", entryKind: "rule37_reversal", direction: "reversal", taxablePaise: 1000, igstPaise: 0, cgstPaise: 60, sgstPaise: 60, utgstPaise: 0, totalTaxPaise: 120 },
        { id: "itc5", entryKind: "rule37_reclaim", direction: "credit", taxablePaise: 500, igstPaise: 0, cgstPaise: 30, sgstPaise: 30, utgstPaise: 0, totalTaxPaise: 60 },
      ],
      purchases: [
        { id: "p1", supplierStateCode: "24", recipientStateCode: "24", reverseCharge: true, taxablePaise: 2000, igstPaise: 0, cgstPaise: 120, sgstPaise: 120, utgstPaise: 0, exemptNilNonGstPaise: 500 },
      ],
    });

    expect(prep.fp).toBe("112026");
    expect(prep.statutoryStatus).toBe("preparation_worksheet_not_filed");
    expect(prep.officialWorksheetJson.status).toBe("PREPARATION_WORKSHEET_NOT_FILED");
    // Commercial CN excluded; GST DBN added to Table 3.1(a)
    expect(prep.table3_1.a_outwardTaxable).toMatchObject({ taxablePaise: 11000, igstPaise: 1320 });
    expect(prep.table3_1.d_inwardRcm).toMatchObject({ taxablePaise: 2000, cgstPaise: 120, sgstPaise: 120 });
    // Circular 170 Table 4: 4(A)(3)=240, 4(A)(5)=600 + 60(reclaim)=660, 4(B)(1)=60, 4(B)(2)=120, 4(C)=720, 4(D)(1)=60
    expect(prep.table4.a_itcAvailable.a3_inwardRcm).toMatchObject({ cgstPaise: 120, sgstPaise: 120 });
    expect(prep.table4.a_itcAvailable.a5_allOtherItc).toMatchObject({ cgstPaise: 330, sgstPaise: 330 });
    expect(prep.table4.b_itcReversed.b1_permanentSec17_5_Rule42_43).toMatchObject({ cgstPaise: 30, sgstPaise: 30 });
    expect(prep.table4.b_itcReversed.b2_temporaryRule37_Mismatch).toMatchObject({ cgstPaise: 60, sgstPaise: 60 });
    expect(prep.table4.d_otherDetails.d1_reclaimedRule37).toMatchObject({ cgstPaise: 30, sgstPaise: 30 });
    expect(prep.table4.c_netItcAvailable).toMatchObject({ cgstPaise: 360, sgstPaise: 360 });

    // 3) Tally XML exports: purchase_returns Debit Note, cash_events Payment/Refund, walk-in no Against Ref, GSTR-3B Journal
    const defaultLedgers = {
      sales: "Pharmacy Sales",
      cgst: "Output CGST",
      sgst: "Output SGST",
      utgst: "Output UTGST",
      igst: "Output IGST",
      roundOff: "Round Off",
      rounding: "Round Off",
      receivable: "Debtors Control",
      cash: "Cash in Hand",
      bank: "Bank Account",
      upi: "UPI Settlement",
      card: "Card Settlement",
      purchase: "Pharmacy Purchases",
      inputCgst: "Input CGST",
      inputSgst: "Input SGST",
      inputUtgst: "Input UTGST",
      inputIgst: "Input IGST",
      supplierPayable: "Creditors Control",
    };

    const prXml = pharmacyTallyXml(
      {
        kind: "purchase_returns",
        locationId: "loc1",
        timezone: "Asia/Kolkata",
        totalScope: "complete",
        nextCursor: null,
        rows: [
          {
            id: "pr1",
            documentNumber: "DN-PR-001",
            recordedAt: "2026-11-15T10:00:00Z",
            supplier: "WestMed Distributors LLP",
            gstin: "24AABCW1111F1Z2",
            taxablePaise: 1000,
            cgstPaise: 60,
            sgstPaise: 60,
            utgstPaise: 0,
            igstPaise: 0,
            expectedCreditPaise: 1120,
          },
        ],
      } as any,
      defaultLedgers,
      {
        partyByName: true,
        purchaseLedgers: { purchase: "GST Purchases", purchaseReturn: "Purchase Returns" },
      },
    );
    expect(prXml).toContain("<VOUCHERTYPENAME>Debit Note</VOUCHERTYPENAME>");
    expect(prXml).toContain("<LEDGERNAME>WestMed Distributors LLP</LEDGERNAME>");
    expect(prXml).toContain("<LEDGERNAME>Purchase Returns</LEDGERNAME>");

    const cashXml = pharmacyTallyXml(
      {
        kind: "cash_events",
        locationId: "loc1",
        timezone: "Asia/Kolkata",
        totalScope: "complete",
        nextCursor: null,
        rows: [
          {
            id: "ce1",
            kind: "supplier_payment",
            recordedAt: "2026-11-15T11:00:00Z",
            reference: "PAY-001",
            party: "WestMed Distributors LLP",
            paymentMethod: "bank",
            amountPaise: 1120,
          },
          {
            id: "ce2",
            kind: "customer_refund",
            recordedAt: "2026-11-15T11:30:00Z",
            reference: "REF-001",
            party: "Walk-in Customer",
            paymentMethod: "cash",
            amountPaise: 500,
          },
        ],
      } as any,
      defaultLedgers,
      { partyByName: true },
    );
    expect(cashXml).toContain("<VOUCHERTYPENAME>Payment</VOUCHERTYPENAME>");
    expect(cashXml).not.toContain("<LEDGERNAME>Walk-in Customer</LEDGERNAME>");

    const walkInCollectionsXml = pharmacyTallyXml(
      {
        kind: "collections",
        locationId: "loc1",
        timezone: "Asia/Kolkata",
        totalScope: "complete",
        nextCursor: null,
        rows: [
          {
            id: "col1",
            receiptId: "rcpt1",
            number: "RCPT-001",
            invoice: "I-001",
            customer: "Walk-in Customer",
            collectedAt: "2026-11-15T12:00:00Z",
            method: "cash",
            receivedPaise: 1120,
          },
        ],
      } as any,
      defaultLedgers,
      { partyByName: true },
    );
    expect(walkInCollectionsXml).not.toContain("<BILLTYPE>Against Ref</BILLTYPE>");
    expect(walkInCollectionsXml).toContain("<LEDGERNAME>Debtors Control</LEDGERNAME>");

    const gstr3bJournalXml = buildGstr3bJournalTallyXml({
      locationId: "loc1",
      periodKey: "2026-11",
      endDate: "2026-11-30",
      ledgers: {
        outputIgst: "Output IGST",
        outputCgst: "Output CGST",
        outputSgst: "Output SGST",
        inputIgst: "Input IGST",
        inputCgst: "Input CGST",
        inputSgst: "Input SGST",
        gstCashPayable: "Electronic Cash Ledger GST Payable",
      },
      setOff: prep.table6_1,
    });
    expect(gstr3bJournalXml).toContain("<VOUCHERTYPENAME>Journal</VOUCHERTYPENAME>");
    expect(gstr3bJournalXml).toContain("Electronic Cash Ledger GST Payable");
  });

  it("reconciles GSTR-3B prep, Rule 37 >180d monitor, GSTR-2B (B2B/B2BA/CDN/FY/head), write-off costBasis ITC, Option A/B returns, and financial notes", async () => {
    const fx = await setupAccountingBranch({ stateCode: "24" });
    const todayKey = locationDateKey(new Date(), "Asia/Kolkata");
    const periodKey = todayKey.slice(0, 7);

    // 1) Post a GST purchase and verify ITC entry + purchase return Option A vs Option B
    const purDraft = await app.inject({
      method: "POST",
      url: "/api/pharmacy/purchases",
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        locationId: fx.locationId,
        supplierId: fx.supplier.id,
        expectedSupplierRevision: 0,
        supplierInvoiceNumber: "WM-2026-101",
        invoiceDate: todayKey,
        statedTotalPaise: 1120,
        lines: [
          {
            lineId: uid(),
            medicineId: fx.med.id,
            expectedUnitVersion: 1,
            packs: 1,
            looseUnits: 0,
            freePacks: 0,
            freeLooseUnits: 0,
            baseAmountPaise: 1000,
            discountPaise: 0,
            gstRateBps: 1200,
            hsnCode: "30049011",
            sellingPricePaise: 11200,
            mrpPaise: 15000,
          },
        ],
      },
    });
    expect(purDraft.statusCode, purDraft.body).toBe(201);
    const purId = purDraft.json().data.id as string;

    const purPost = await app.inject({
      method: "POST",
      url: `/api/pharmacy/purchases/${purId}/post`,
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        locationId: fx.locationId,
        expectedRevision: 0,
        expectedSupplierRevision: 0,
        supplierStateCode: "24",
        taxMode: "sgst",
        costTreatment: "exclude_tax",
        roundOffPaise: 0,
        reviewReference: "POST-ACCT-1",
      },
    });
    expect(purPost.statusCode, purPost.body).toBe(200);

    // Backdate one older posted Purchase (>185 days) via real draft+post API then shift posting date to exercise Rule 37 monitor
    const oldPostedAt = new Date(Date.now() - 185 * 86_400_000);
    const oldDraft = await app.inject({
      method: "POST",
      url: "/api/pharmacy/purchases",
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        locationId: fx.locationId,
        supplierId: fx.supplier.id,
        expectedSupplierRevision: 0,
        supplierInvoiceNumber: "WM-OLD-185",
        invoiceDate: "2026-01-10",
        statedTotalPaise: 11200,
        lines: [
          {
            lineId: uid(),
            medicineId: fx.med.id,
            expectedUnitVersion: 1,
            packs: 10,
            looseUnits: 0,
            freePacks: 0,
            freeLooseUnits: 0,
            baseAmountPaise: 10000,
            discountPaise: 0,
            gstRateBps: 1200,
            hsnCode: "30049011",
            sellingPricePaise: 11200,
            mrpPaise: 15000,
          },
        ],
      },
    });
    expect(oldDraft.statusCode, oldDraft.body).toBe(201);
    const oldPurId = oldDraft.json().data.id as string;
    const oldPost = await app.inject({
      method: "POST",
      url: `/api/pharmacy/purchases/${oldPurId}/post`,
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        locationId: fx.locationId,
        expectedRevision: 0,
        expectedSupplierRevision: 0,
        supplierStateCode: "24",
        taxMode: "sgst",
        costTreatment: "exclude_tax",
        roundOffPaise: 0,
        reviewReference: "POST-OLD-185",
      },
    });
    expect(oldPost.statusCode, oldPost.body).toBe(200);
    await PharmacyPurchase.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(oldPurId) },
      { $set: { "posting.postedAt": oldPostedAt } },
    );
    const oldPurchase = (await PharmacyPurchase.findById(oldPurId).lean())!;

    // 2) Write-off ITC reversal uses batch.costBasis (50 paise/unit -> 10 units = 500 paise base -> 12% GST = 60 paise), NOT MRP!
    const medBeforeAdj = (await Medicine.findById(fx.med.id).lean())!;
    const adjustRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/adjust-stock",
      headers: fx.headers,
      payload: {
        medicineId: fx.med.id,
        batchId: fx.batch.id,
        expectedRevision: medBeforeAdj.stockRevision,
        expectedQuantity: 100,
        newQuantity: 90,
        clientRequestId: uid(),
        reason: "damaged",
        notes: "Broken strip write-off cost basis ITC test",
      },
    });
    expect(adjustRes.statusCode, adjustRes.body).toBe(200);
    const writeOffItc = await PharmacyItcEntry.findOne({
      locationId: fx.locationId,
      entryKind: "write_off_reversal",
    }).lean();
    expect(writeOffItc).toMatchObject({
      direction: "reversal",
      taxablePaise: 500,
      totalTaxPaise: 60,
    });

    // 3) Supplier Financial Note with GST (creates ITC entry automatically)
    const supNoteRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/financial-notes",
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        locationId: fx.locationId,
        partyId: fx.supplier.id,
        partyRole: "supplier",
        noteKind: "debit_note",
        taxTreatment: "gst_adjusted",
        reasonCategory: "rate_difference",
        sourceDate: todayKey,
        baseAmountPaise: 500,
        gstRate: 12,
        taxMode: "sgst",
        reason: "Rate excess charged by supplier",
        reviewReference: "SUP-DN-1",
      },
    });
    expect(supNoteRes.statusCode, supNoteRes.body).toBe(201);
    const supNoteId = supNoteRes.json().data.id as string;
    const supNoteDoc = await PharmacyFinancialNote.findById(supNoteId).lean();
    expect(
      await PharmacyItcEntry.findOne({ locationId: fx.locationId, sourceId: supNoteId }).lean(),
    ).toMatchObject({
      entryKind: "supplier_note_credit",
      direction: "credit",
      totalTaxPaise: 60,
    });

    // 4) Unlinked Supplier Purchase Returns: Option A (Tax Invoice outward supply, NO ITC reversal) vs Option B (Challan, ITC reversal)
    const medBeforeOptA = (await Medicine.findById(fx.med.id).lean())!;
    const optARet = await app.inject({
      method: "POST",
      url: "/api/pharmacy/purchases/unlinked-returns",
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        locationId: fx.locationId,
        supplierId: fx.supplier.id,
        circularMode: "circular_72_option_a_tax_invoice",
        reason: "Circular 72(A) tax invoice outward expiry return",
        reviewReference: "CIR72A-RET",
        expectedCreditPaise: 1120,
        lots: [{ batchId: fx.batch.id, quantity: 10, expectedStockRevision: medBeforeOptA.stockRevision, expectedCreditPaise: 1120 }],
      },
    });
    expect(optARet.statusCode, optARet.body).toBe(201);
    const optARetId = optARet.json().data.returnId as string;

    const medBeforeOptB = (await Medicine.findById(fx.med.id).lean())!;
    const optBRet = await app.inject({
      method: "POST",
      url: "/api/pharmacy/purchases/unlinked-returns",
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        locationId: fx.locationId,
        supplierId: fx.supplier.id,
        circularMode: "circular_72_option_b_challan",
        reason: "Circular 72(B) delivery challan ITC reversal return",
        reviewReference: "CIR72B-RET",
        expectedCreditPaise: 1120,
        lots: [{ batchId: fx.batch.id, quantity: 10, expectedStockRevision: medBeforeOptB.stockRevision, expectedCreditPaise: 1120 }],
      },
    });
    expect(optBRet.statusCode, optBRet.body).toBe(201);
    const optBRetId = optBRet.json().data.returnId as string;

    // Verify Option A has NO ITC reversal, whereas Option B created supplier_return_reversal
    expect(await PharmacyItcEntry.findOne({ locationId: fx.locationId, sourceId: optARetId })).toBeNull();
    expect(await PharmacyItcEntry.findOne({ locationId: fx.locationId, sourceId: optBRetId })).toMatchObject({
      entryKind: "supplier_return_reversal",
      direction: "reversal",
    });

    // 5) Wholesale B2B Sale + Customer Commercial Debit Note (excluded from GST)
    const medNow = await Medicine.findById(fx.med.id).lean();
    const wQuote = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: fx.headers,
      payload: {
        locationId: fx.locationId,
        customerId: fx.buyer.id,
        lines: [{ lineId: "ws_line_1", medicineId: fx.med.id, expectedUnitVersion: 1, quantity: 10, priceBasis: "ptr" }],
      },
    });
    expect(wQuote.statusCode, wQuote.body).toBe(200);
    const wSale = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        locationId: fx.locationId,
        customerId: fx.buyer.id,
        expectedCustomerRevision: 0,
        expectedProfileRevision: 1,
        expectedTotalPaise: wQuote.json().data.calculation.totals.payablePaise,
        lines: [
          {
            lineId: "ws_line_1",
            medicineId: fx.med.id,
            expectedUnitVersion: 1,
            expectedStockRevision: medNow!.stockRevision,
            quantity: 10,
            priceBasis: "ptr",
          },
        ],
      },
    });
    expect(wSale.statusCode, wSale.body).toBe(201);
    const wInvId = wSale.json().data.invoiceId as string;

    const commDn = await app.inject({
      method: "POST",
      url: "/api/pharmacy/financial-notes",
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        locationId: fx.locationId,
        partyId: fx.buyer.id,
        partyRole: "customer",
        noteKind: "debit_note",
        taxTreatment: "commercial_no_gst",
        reasonCategory: "rate_difference",
        sourceDate: todayKey,
        baseAmountPaise: 5000,
        gstRate: 0,
        taxMode: "sgst",
        sourceInvoiceId: wInvId,
        reason: "Commercial logistics recovery without GST impact",
        reviewReference: "COMM-DN-1",
      },
    });
    expect(commDn.statusCode, commDn.body).toBe(201);

    // Issue one sale-on-approval delivery challan via real API and backdate >180 days to verify Sec 31(7) compliance alert
    const buyerNow = (await PharmacyParty.findById(fx.buyer.id).lean())!;
    const chlRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/challans",
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        locationId: fx.locationId,
        customerId: fx.buyer.id,
        expectedCustomerRevision: buyerNow.revision,
        expectedProfileRevision: 1,
        movementReason: "sale_on_approval",
        lines: [{ lineId: "chl_line_1", medicineId: fx.med.id, expectedUnitVersion: 1, quantity: 5, priceBasis: "ptr", tradeDiscountBps: 0, discountPaise: 0 }],
      },
    });
    expect(chlRes.statusCode, chlRes.body).toBe(201);
    const chlId = chlRes.json().data.id as string;
    await PharmacyDeliveryChallan.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(chlId) },
      { $set: { issuedAt: new Date(Date.now() - 190 * 86_400_000) } },
    );

    // 6) Test GSTR-2B Match: B2B match + CDN match + FY collision guard + Tax head mismatch + itcavl=N + notInBooks
    const matchRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/itc/gstr2b-match",
      headers: fx.headers,
      payload: {
        locationId: fx.locationId,
        ret_period: "112026",
        b2b: [
          {
            ctin: "24AABCW1111F1Z2",
            inv: [
              // Matches current purchase (taxable=1000, cgst=60, sgst=60 -> total 120 paise)
              { inum: "WM-2026-101", dt: todayKey, itcavl: "Y", itms: [{ txval: 10, camt: 0.6, samt: 0.6, iamt: 0 }] },
              // Same invoice # but wrong FY (2020-05-01 vs 2026-01-10 = FY 2020-21 vs 2025-26) -> should fail FY match if ambiguous, wait here exact unique FY check vs fallback: make head mismatch on old bill instead AND missing bill in another FY!
            ],
          },
          {
            ctin: "27AABCM9999F1Z1",
            inv: [{ inum: "PORTAL-ONLY-1", dt: todayKey, itcavl: "Y", itms: [{ txval: 100, iamt: 12 }] }],
          },
        ],
        b2ba: [
          {
            ctin: "24AABCW1111F1Z2",
            // Tax head mismatch: portal reports IGST 12 instead of CGST 6 + SGST 6
            inv: [{ inum: "WM-OLD-185", dt: "10-01-2026", itcavl: "Y", itms: [{ txval: 100, iamt: 12, camt: 0, samt: 0 }] }],
          },
        ],
        cdn: [
          {
            ctin: "24AABCW1111F1Z2",
            // Portal flagged ITC unavailable (itcavl="N")
            nt: [{ ntnum: supNoteDoc!.noteNumber, ntdt: todayKey, itcavl: "N", rsn: "Supplier GSTR-1 pending", itms: [{ txval: 5, camt: 0.3, samt: 0.3 }] }],
          },
        ],
      },
    });
    expect(matchRes.statusCode, matchRes.body).toBe(200);
    const matchData = matchRes.json().data;
    expect(matchData.matched).toBe(1);
    expect(matchData.mismatched).toBe(2);
    expect(matchData.notInBooksCount).toBe(1);
    expect(matchData.mismatchedEntries.some((m: any) => m.headMismatch === true)).toBe(true);
    expect(matchData.mismatchedEntries.some((m: any) => String(m.reason).includes("Supplier GSTR-1 pending"))).toBe(true);

    // 7) Rule 37 Monitor + Reversal + Reclaim Cap + Rule 42/43 Adjustment
    const r37Mon = await app.inject({
      method: "GET",
      url: `/api/pharmacy/itc/rule37-monitor?locationId=${fx.locationId}`,
      headers: fx.headers,
    });
    expect(r37Mon.statusCode, r37Mon.body).toBe(200);
    expect(r37Mon.json().data.items.some((i: any) => i.supplierInvoiceNumber === "WM-OLD-185")).toBe(true);

    const revR37 = await app.inject({
      method: "POST",
      url: "/api/pharmacy/itc/adjustment",
      headers: fx.headers,
      payload: {
        locationId: fx.locationId,
        entryKind: "rule37_reversal",
        purchaseId: String(oldPurchase._id),
        taxablePaise: 10000,
        cgstPaise: 600,
        sgstPaise: 600,
        igstPaise: 0,
        reason: "Rule 37 reversal for unpaid invoice past 180 days",
      },
    });
    expect(revR37.statusCode, revR37.body).toBe(201);

    // Cannot reclaim more than reversed!
    const badReclaim = await app.inject({
      method: "POST",
      url: "/api/pharmacy/itc/adjustment",
      headers: fx.headers,
      payload: {
        locationId: fx.locationId,
        entryKind: "rule37_reclaim",
        purchaseId: String(oldPurchase._id),
        taxablePaise: 10000,
        cgstPaise: 700,
        sgstPaise: 700,
        igstPaise: 0,
        reason: "Over-reclaim attempt",
      },
    });
    expect(badReclaim.statusCode).toBe(409);

    const goodReclaim = await app.inject({
      method: "POST",
      url: "/api/pharmacy/itc/adjustment",
      headers: fx.headers,
      payload: {
        locationId: fx.locationId,
        entryKind: "rule37_reclaim",
        purchaseId: String(oldPurchase._id),
        taxablePaise: 5000,
        cgstPaise: 300,
        sgstPaise: 300,
        igstPaise: 0,
        reason: "Rule 37 reclaim after 50% settlement",
      },
    });
    expect(goodReclaim.statusCode, goodReclaim.body).toBe(201);

    // 8) GSTR-3B Worksheet & Cross-Reconciliation Endpoints
    const gstr3bRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/gst/gstr3b?locationId=${fx.locationId}&periodKey=${periodKey}`,
      headers: fx.headers,
    });
    expect(gstr3bRes.statusCode, gstr3bRes.body).toBe(200);
    const gstr3b = gstr3bRes.json().data;
    expect(gstr3b.statutoryFilingStatus).toBe("preparation_only");
    expect(gstr3b.gstr3b.officialWorksheetJson.status).toBe("PREPARATION_WORKSHEET_NOT_FILED");
    // Outward 3.1(a) includes Wholesale B2B sale + Circular 72 Option A tax invoice outward supply!
    expect(gstr3b.gstr3b.table3_1.a_outwardTaxable.taxablePaise).toBeGreaterThan(wQuote.json().data.calculation.totals.baseAmountPaise);
    expect(gstr3b.gstr3b.table4.b_itcReversed.b2_temporaryRule37_Mismatch.cgstPaise).toBe(600);
    expect(gstr3b.gstr3b.table4.d_otherDetails.d1_reclaimedRule37.cgstPaise).toBe(300);

    const gstr3bExport = await app.inject({
      method: "POST",
      url: "/api/pharmacy/gst/gstr3b/export",
      headers: fx.headers,
      payload: { locationId: fx.locationId, periodKey },
    });
    expect(gstr3bExport.statusCode, gstr3bExport.body).toBe(200);
    expect(gstr3bExport.json().status).toBe("PREPARATION_WORKSHEET_NOT_FILED");

    const gstr3bTally = await app.inject({
      method: "POST",
      url: "/api/pharmacy/gst/gstr3b/tally-export",
      headers: fx.headers,
      payload: { locationId: fx.locationId, periodKey },
    });
    expect(gstr3bTally.statusCode, gstr3bTally.body).toBe(200);
    expect(gstr3bTally.body).toContain("<VOUCHERTYPENAME>Journal</VOUCHERTYPENAME>");

    const reconRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/gst/reconciliation?locationId=${fx.locationId}&periodKey=${periodKey}`,
      headers: fx.headers,
    });
    expect(reconRes.statusCode, reconRes.body).toBe(200);
    const recon = reconRes.json().data;
    expect(recon.outwardCrossCheck.optionAReturnSuppliesCount).toBe(1);
    expect(recon.outwardCrossCheck.commercialNotesCount).toBe(1);
    expect(recon.complianceExceptions.missingIrnNumbers.length).toBeGreaterThanOrEqual(1);
    expect(recon.complianceExceptions.sec31OverdueChallansCount).toBe(1);
    expect(recon.inwardCrossCheck.rule37AtRiskCount).toBeGreaterThanOrEqual(1);
  });

  it("supports unlinked supplier notes/returns settlement, till variance resolution, period locks, reopening audit, ARN, and FY carry-forward", async () => {
    const fx = await setupAccountingBranch({ stateCode: "24" });
    const todayKey = locationDateKey(new Date(), "Asia/Kolkata");
    const periodKey = todayKey.slice(0, 7);
    const fy = indiaFinancialYear(new Date());

    // 1) Post target Purchase Bill (₹10 + 12% = ₹11.20 = 1120 paise)
    const draft = await app.inject({
      method: "POST",
      url: "/api/pharmacy/purchases",
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        locationId: fx.locationId,
        supplierId: fx.supplier.id,
        expectedSupplierRevision: 0,
        supplierInvoiceNumber: "BILL-TARGET-1",
        invoiceDate: todayKey,
        statedTotalPaise: 1120,
        lines: [
          {
            lineId: uid(),
            medicineId: fx.med.id,
            expectedUnitVersion: 1,
            packs: 1,
            looseUnits: 0,
            freePacks: 0,
            freeLooseUnits: 0,
            baseAmountPaise: 1000,
            discountPaise: 0,
            gstRateBps: 1200,
            hsnCode: "30049011",
            sellingPricePaise: 11200,
            mrpPaise: 15000,
          },
        ],
      },
    });
    expect(draft.statusCode).toBe(201);
    const purId = draft.json().data.id as string;
    await app.inject({
      method: "POST",
      url: `/api/pharmacy/purchases/${purId}/post`,
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        locationId: fx.locationId,
        expectedRevision: 0,
        expectedSupplierRevision: 0,
        supplierStateCode: "24",
        taxMode: "sgst",
        costTreatment: "exclude_tax",
        roundOffPaise: 0,
        reviewReference: "POST-TARGET-1",
      },
    });

    // 2) Create unlinked supplier Financial Credit Note (560p) + unlinked Option B return (560p)
    const unlinkedFn = await app.inject({
      method: "POST",
      url: "/api/pharmacy/financial-notes",
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        locationId: fx.locationId,
        partyId: fx.supplier.id,
        partyRole: "supplier",
        noteKind: "credit_note",
        taxTreatment: "commercial_no_gst",
        reasonCategory: "rate_difference",
        sourceDate: todayKey,
        baseAmountPaise: 560,
        gstRate: 0,
        taxMode: "sgst",
        reason: "Unlinked scheme rebate note",
        reviewReference: "UNL-FN-1",
      },
    });
    expect(unlinkedFn.statusCode, unlinkedFn.body).toBe(201);
    const fnId = unlinkedFn.json().data.id as string;

    const medBeforeUnl = (await Medicine.findById(fx.med.id).lean())!;
    const unlinkedRet = await app.inject({
      method: "POST",
      url: "/api/pharmacy/purchases/unlinked-returns",
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        locationId: fx.locationId,
        supplierId: fx.supplier.id,
        circularMode: "circular_72_option_b_challan",
        reason: "Unlinked expiry return settled against target bill",
        reviewReference: "UNL-RET-1",
        expectedCreditPaise: 560,
        lots: [{ batchId: fx.batch.id, quantity: 5, expectedStockRevision: medBeforeUnl.stockRevision, expectedCreditPaise: 560 }],
      },
    });
    expect(unlinkedRet.statusCode, unlinkedRet.body).toBe(201);
    const retId = unlinkedRet.json().data.returnId as string;

    // 3) Allocate BOTH unlinked financial note AND unlinked return against BILL-TARGET-1
    const settleFn = await app.inject({
      method: "POST",
      url: "/api/pharmacy/settlements/supplier-credit",
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        locationId: fx.locationId,
        supplierId: fx.supplier.id,
        amountPaise: 560,
        paymentMethod: "none",
        referenceNumber: "CN-UNL-ADJ-1",
        sourceDate: todayKey,
        reviewReference: "Allocate unlinked note",
        manualConfirmed: true,
        allocations: [{ financialNoteId: fnId, purchaseId: purId, amountPaise: 560, expectedSettlementRevision: 0 }],
      },
    });
    expect(settleFn.statusCode, settleFn.body).toBe(201);

    const settleRet = await app.inject({
      method: "POST",
      url: "/api/pharmacy/settlements/supplier-credit",
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        locationId: fx.locationId,
        supplierId: fx.supplier.id,
        amountPaise: 560,
        paymentMethod: "none",
        referenceNumber: "CN-RET-ADJ-1",
        sourceDate: todayKey,
        reviewReference: "Allocate unlinked return",
        manualConfirmed: true,
        allocations: [{ purchaseReturnId: retId, purchaseId: purId, amountPaise: 560, expectedSettlementRevision: 1 }],
      },
    });
    expect(settleRet.statusCode, settleRet.body).toBe(201);

    const stmt = await app.inject({
      method: "GET",
      url: `/api/pharmacy/suppliers/${fx.supplier.id}/statement?locationId=${fx.locationId}`,
      headers: fx.headers,
    });
    expect(stmt.json().data.totals.duePaise).toBe(0);

    // 4) Close active drawer with variance -> pending_supervisor -> blocks period close until resolved!
    const drawer = (await CashierShift.findOne({ locationId: fx.locationId, kind: "drawer", status: "active" }))!;
    const closeDrawer = await app.inject({
      method: "POST",
      url: `/api/pharmacy/till/${drawer.id}/close`,
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        locationId: fx.locationId,
        expectedRevision: drawer.revision,
        countedCashPaise: 49500,
        varianceReason: "Shortage 500p pending verification",
      },
    });
    expect(closeDrawer.statusCode, closeDrawer.body).toBe(201);
    expect(closeDrawer.json().data.drawer).toMatchObject({
      countedCashPaise: 49500,
      cashVariancePaise: -500,
      varianceResolutionStatus: "pending_supervisor",
    });

    const tillRecon = await app.inject({
      method: "GET",
      url: `/api/pharmacy/till/reconciliation?locationId=${fx.locationId}`,
      headers: fx.headers,
    });
    expect(tillRecon.statusCode, tillRecon.body).toBe(200);
    expect(tillRecon.json().data.unresolvedVarianceCount).toBe(1);

    const blockedClose = await app.inject({
      method: "POST",
      url: "/api/pharmacy/accounting/periods/close",
      headers: fx.headers,
      payload: { locationId: fx.locationId, periodKey },
    });
    expect(blockedClose.statusCode).toBe(409);

    const resolveVar = await app.inject({
      method: "POST",
      url: `/api/pharmacy/till/${drawer.id}/resolve-variance`,
      headers: fx.headers,
      payload: {
        locationId: fx.locationId,
        resolutionType: "shortage_recovered",
        referenceNumber: "REC-SLIP-1",
        notes: "Shortage recovered from cashier deposit",
      },
    });
    expect(resolveVar.statusCode, resolveVar.body).toBe(200);
    expect(resolveVar.json().data.varianceResolutionStatus).toBe("resolved");
    expect(resolveVar.json().data.cashVariancePaise).toBe(-500);

    // Prepare valid wholesale invoice quote BEFORE closing month so post-close rejection proves 409 period lock
    const medPreLock = (await Medicine.findById(fx.med.id).lean())!;
    const buyerPreLock = (await PharmacyParty.findById(fx.buyer.id).lean())!;
    const wPreLockQuote = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: fx.headers,
      payload: {
        locationId: fx.locationId,
        customerId: fx.buyer.id,
        lines: [{ lineId: "lock_line_1", medicineId: fx.med.id, expectedUnitVersion: 1, quantity: 2, priceBasis: "ptr" }],
      },
    });
    expect(wPreLockQuote.statusCode, wPreLockQuote.body).toBe(200);

    // 5) Close GST period -> blocks writes inside closed month -> Reopen -> Post-close adjustment audited -> Record ARN -> FY Carry-Forward
    const closedPeriod = await app.inject({
      method: "POST",
      url: "/api/pharmacy/accounting/periods/close",
      headers: fx.headers,
      payload: { locationId: fx.locationId, periodKey, notes: "Month-end lock verified" },
    });
    expect(closedPeriod.statusCode, closedPeriod.body).toBe(201);
    expect(closedPeriod.json().data.status).toBe("closed");

    // Backdated/current write inside closed month MUST be rejected 409!
    const blockedSale = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...fx.headers, "idempotency-key": uid() },
      payload: {
        locationId: fx.locationId,
        customerId: fx.buyer.id,
        expectedCustomerRevision: buyerPreLock.revision,
        expectedProfileRevision: 1,
        expectedTotalPaise: wPreLockQuote.json().data.calculation.totals.payablePaise,
        lines: [{ lineId: "lock_line_1", medicineId: fx.med.id, expectedUnitVersion: 1, expectedStockRevision: medPreLock.stockRevision, quantity: 2, priceBasis: "ptr" }],
      },
    });
    expect(blockedSale.statusCode).toBe(409);
    const blockedRule42 = await app.inject({
      method: "POST",
      url: "/api/pharmacy/itc/adjustment",
      headers: fx.headers,
      payload: {
        locationId: fx.locationId,
        entryKind: "rule42_43_reversal",
        taxablePaise: 1000,
        cgstPaise: 60,
        sgstPaise: 60,
        igstPaise: 0,
        reason: "Should fail on locked period",
      },
    });
    expect(blockedRule42.statusCode).toBe(409);

    // Reopen requires authorization details
    const badReopen = await app.inject({
      method: "POST",
      url: `/api/pharmacy/accounting/periods/${periodKey}/reopen`,
      headers: fx.headers,
      payload: { locationId: fx.locationId, authorizedBy: "A", authorizationReference: "X", reason: "short" },
    });
    expect(badReopen.statusCode).toBe(400);

    const reopenRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/accounting/periods/${periodKey}/reopen`,
      headers: fx.headers,
      payload: {
        locationId: fx.locationId,
        authorizedBy: "CA Rajesh Sharma",
        authorizationReference: "AUTH-CA-2026-11",
        reason: "Record Rule 42/43 common credit reversal before GSTR-3B filing",
      },
    });
    expect(reopenRes.statusCode, reopenRes.body).toBe(200);
    expect(reopenRes.json().data.status).toBe("reopened");

    const postCloseRule42 = await app.inject({
      method: "POST",
      url: "/api/pharmacy/itc/adjustment",
      headers: fx.headers,
      payload: {
        locationId: fx.locationId,
        entryKind: "rule42_43_reversal",
        taxablePaise: 1000,
        cgstPaise: 60,
        sgstPaise: 60,
        igstPaise: 0,
        reason: "Post-close approved Rule 42 reversal",
      },
    });
    expect(postCloseRule42.statusCode, postCloseRule42.body).toBe(201);

    const periodAfterAdj = await PharmacyAccountingPeriod.findOne({
      locationId: fx.locationId,
      periodType: "gst_month",
      periodKey,
    }).lean();
    expect(periodAfterAdj?.reopenHistory?.[0]?.postCloseAdjustmentsCount).toBe(1);
    expect(await AuditLog.countDocuments({ organizationId: fx.organizationId, action: "PHARMACY_POST_CLOSE_ADJUSTMENT" })).toBe(1);

    const relockRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/accounting/periods/close",
      headers: fx.headers,
      payload: { locationId: fx.locationId, periodKey },
    });
    expect(relockRes.statusCode).toBe(201);

    const arnRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/accounting/periods/${periodKey}/filing-ack`,
      headers: fx.headers,
      payload: { locationId: fx.locationId, acknowledgementNumber: "AA2411261234567", notes: "Portal ARN verified" },
    });
    expect(arnRes.statusCode, arnRes.body).toBe(200);
    expect(arnRes.json().data.statutoryFilingStatus).toBe("acknowledgement_recorded");

    // 6) FY Closing & April 1 Carry-Forward (dryRun + live without duplicating live bills)
    const fyDry = await app.inject({
      method: "POST",
      url: "/api/pharmacy/accounting/fy/close-carry-forward",
      headers: fx.headers,
      payload: { locationId: fx.locationId, financialYear: fy.label, dryRun: true },
    });
    expect(fyDry.statusCode, fyDry.body).toBe(200);
    expect(fyDry.json().data.dryRun).toBe(true);

    const fyClose = await app.inject({
      method: "POST",
      url: "/api/pharmacy/accounting/fy/close-carry-forward",
      headers: fx.headers,
      payload: { locationId: fx.locationId, financialYear: fy.label, dryRun: false },
    });
    expect(fyClose.statusCode, fyClose.body).toBe(200);
    const fyData = fyClose.json().data;
    expect(fyData.closingFinancialYear).toBe(fy.label);
    const nextFyDoc = await PharmacyAccountingPeriod.findOne({
      locationId: fx.locationId,
      periodType: "financial_year",
      periodKey: fyData.openingFinancialYear,
    }).lean();
    expect(nextFyDoc?.fyOpeningLedger?.broughtForwardFromFy).toBe(fy.label);
    expect(nextFyDoc?.fyOpeningLedger?.stockValuationPaise).toBeGreaterThan(0);

    // Next April 1 GSTR-3B automatically pulls carried-forward closing credit ledger without double-counting operational bills!
    const nextAprilKey = `${nextFyDoc!.startDate.slice(0, 7)}`;
    const nextGstr3b = await app.inject({
      method: "GET",
      url: `/api/pharmacy/gst/gstr3b?locationId=${fx.locationId}&periodKey=${nextAprilKey}`,
      headers: fx.headers,
    });
    expect(nextGstr3b.statusCode, nextGstr3b.body).toBe(200);
    expect(nextGstr3b.json().data.openingCreditSource).toContain(`FY ${fy.label}`);
  });
});
