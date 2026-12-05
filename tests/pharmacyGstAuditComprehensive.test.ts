import crypto from "node:crypto";
import mongoose from "mongoose";
import { beforeAll, describe, expect, it } from "vitest";
import { app } from "../index.ts";
import { Invoice } from "../models/Invoice.ts";
import { InvoiceCreditNote } from "../models/InvoiceCreditNote.ts";
import { Location } from "../models/Location.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { Organization } from "../models/Organization.ts";
import { PharmacyFinancialNote } from "../models/PharmacyFinancialNote.ts";
import { PharmacyItcEntry } from "../models/PharmacyItcEntry.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { Role } from "../models/Role.ts";
import { User } from "../models/User.ts";
import { receivePharmacyStock } from "../services/PharmacyStockReceiptService.ts";
import { createAuthSession } from "../utilities/helpers.ts";
import { locationDateKey } from "../utilities/locationTime.ts";
import {
  buildNicEinvoiceJson,
  ewayConsignmentValuePaise,
} from "../utilities/pharmacyCompliance.ts";
import {
  resolveEffectiveMedicineTax,
  resolvePharmacyDocumentKind,
} from "../utilities/pharmacyTax.ts";
import { resolveWholesaleTaxContext } from "../utilities/pharmacyWholesaleGst.ts";

const key = () => crypto.randomUUID();

beforeAll(async () => {
  await app.ready();
  await Promise.all(Object.values(mongoose.models).map(model => model.init()));
});

async function createOrgWithBranch(options: {
  stateCode?: string;
  registration?: "regular" | "composition" | "unregistered";
  gstin?: string;
  wholesaleEnabled?: boolean;
}) {
  const stateCode = options.stateCode ?? "24";
  const registration = options.registration ?? "regular";
  const gstin = registration === "unregistered" ? undefined : (options.gstin ?? `${stateCode}AAACE1234F1Z5`);
  const organizationId = (
    await Organization.create({ name: `GST Audit Org ${key().slice(0, 6)}`, city: "Test", countryCode: "IN", currency: "INR" })
  ).id;
  const locationId = (
    await Location.create({
      organizationId,
      name: `Branch ${stateCode}`,
      city: "Test City",
      timezone: "Asia/Kolkata",
      pharmacyCapability: {
        enabled: true,
        retailEnabled: true,
        wholesaleEnabled: options.wholesaleEnabled ?? true,
        inventoryMode: "tracked",
        revision: 1,
      },
    })
  ).id;

  const permissions = [
    "MANAGE_ORGANIZATION",
    "MANAGE_MEDICINES",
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
    "PHARMACY_TRANSFER",
  ];
  const role = `gst_${key()}`;
  await Role.create({ organizationId, name: role, permissions });
  const user = await User.create({ name: "GST Auditor", email: `${key()}@example.test`, role });
  await OrgMember.create({ organizationId, userId: user.id, role, locationAccess: { mode: "all" } });
  const session = await createAuthSession({ id: user.id, role, email: user.email!, organization_id: organizationId });
  const headers = { authorization: `Bearer ${session.accessToken}` };

  const profile = await PharmacyTaxProfile.create({
    organizationId,
    locationId,
    revision: 1,
    registration,
    legalName: `Ekavyu Pharma ${stateCode} Pvt Ltd`,
    address: "Main Pharma Hub",
    city: "Test City",
    pincode: "380001",
    stateCode,
    ...(gstin ? { gstin } : {}),
    drugLicenceNumbers: [`${stateCode}-20-100`, `${stateCode}-21-101`],
    wholesaleDrugLicenceNumbers: [`${stateCode}-20B-200`, `${stateCode}-21B-201`],
    drugLicences: [
      { formType: "20", number: `${stateCode}-20-100`, validUntil: "2099-12-31", stateCode, status: "active" },
      { formType: "21", number: `${stateCode}-21-101`, validUntil: "2099-12-31", stateCode, status: "active" },
      { formType: "20B", number: `${stateCode}-20B-200`, validUntil: "2099-12-31", stateCode, status: "active" },
      { formType: "21B", number: `${stateCode}-21B-201`, validUntil: "2099-12-31", stateCode, status: "active" },
    ],
    authorisedSignatory: "Authorised Signatory",
    wholesaleAuthorisedSignatory: "Wholesale Signatory",
    reviewReference: "REV-GST-AUDIT",
    pricesIncludeTax: true,
    minimumHsnDigits: 4,
    electronicReportingRequired: false,
    complianceConfig:
      registration === "regular"
        ? {
            eInvoiceMode: "manual_portal",
            eWayBillEnabled: true,
            eWayBillMode: "manual_portal",
            enforceIrnBeforeDispatch: false,
            enforceEwbBeforeDispatch: false,
          }
        : {
            eInvoiceMode: "blocked",
            eWayBillEnabled: false,
            eWayBillMode: "none",
          },
    confirmedBy: user.id,
    confirmedAt: new Date(),
  });

  return { organizationId, locationId, user, headers, profile, stateCode, gstin };
}

async function createReviewedProductWithLot(params: {
  organizationId: string;
  locationId: string;
  userId: string;
  name: string;
  gstRate: number;
  taxTreatment?: "taxable" | "exempt" | "nil_rated" | "zero_rated" | "non_gst";
  sellingPricePaise: number;
  mrpPaise: number;
  ptrPaise?: number;
  hsnCode?: string;
  effectiveFrom?: string;
  batchNumber?: string;
  packs?: number;
}) {
  const treatment = params.taxTreatment ?? (params.gstRate > 0 ? "taxable" : "nil_rated");
  const hsnCode = params.hsnCode ?? "30049011";
  const med = await Medicine.create({
    locationId: params.locationId,
    name: params.name,
    genericName: params.name,
    manufacturer: "Audit Lab",
    stockQuantity: 0,
    price: params.sellingPricePaise / 100,
    scheduleType: "general",
    unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
    wholesalePricing: {
      defaultRatePaise: params.ptrPaise ?? 1000,
      ptrPaise: params.ptrPaise ?? 1000,
      ptsPaise: 900,
    },
    dispensingRevision: 1,
    dispensingReview: { scheduleType: "general", confirmedBy: params.userId, confirmedAt: new Date(), reviewReference: "REV-DISP" },
    hsnCode,
    gstRate: params.gstRate,
    taxRevision: 1,
    taxClassification: {
      hsnCode,
      unitCode: "TBS",
      gstRate: params.gstRate,
      treatment,
      ...(params.effectiveFrom ? { effectiveFrom: params.effectiveFrom } : {}),
      confirmedBy: params.userId,
      confirmedAt: new Date(),
      reviewReference: "REV-TAX-1",
      taxRateHistory: [
        {
          hsnCode,
          unitCode: "TBS",
          gstRate: params.gstRate,
          treatment,
          effectiveFrom: params.effectiveFrom ?? "2020-01-01",
          confirmedBy: params.userId,
          confirmedAt: new Date(),
          reviewReference: "REV-TAX-1",
        },
      ],
    },
  });

  const receipt = await receivePharmacyStock(
    { organizationId: params.organizationId, locationId: params.locationId, actorId: params.userId },
    key(),
    {
      medicineId: med.id,
      locationId: params.locationId,
      kind: "opening",
      receiptLineId: key(),
      expectedUnitVersion: 1,
      packs: params.packs ?? 5,
      looseUnits: 0,
      batchNumber: params.batchNumber ?? `BATCH-${key().slice(0, 6)}`,
      expiry: { precision: "month", value: "2029-12" },
      purchaseTotalPaise: 1000,
      sellingPricePaise: params.sellingPricePaise,
      mrpPaise: params.mrpPaise,
      openingSourceReference: "Opening GST audit lot",
    },
  );
  return { med, batchId: receipt.batchId };
}

describe("Accountant-verifiable Ekavyu Pharmacy GST Audit Suite", () => {
  it("enforces UTGST across 04,26,31,35,38,97, SGST across state UTs 01,07,34, rejects merged 25, and computes UTGST retail returns", async () => {
    const f = await createOrgWithBranch({ stateCode: "24" });
    const badProfile = await app.inject({
      method: "PUT",
      url: `/api/pharmacy/locations/${f.locationId}/tax-profile`,
      headers: f.headers,
      payload: {
        expectedRevision: 1,
        registration: "regular",
        legalName: "Bad State 25",
        address: "Daman",
        stateCode: "25",
        gstin: "25AAACE1234F1Z5",
        drugLicenceNumbers: ["DD-20"],
        drugLicences: [{ formType: "20", number: "DD-20", validUntil: "2099-12-31", stateCode: "25", status: "active" }],
        authorisedSignatory: "Sign",
        reviewReference: "REV-25",
        pricesIncludeTax: true,
        minimumHsnDigits: 4,
        electronicReportingRequired: false,
      },
    });
    expect([400, 409], badProfile.body).toContain(badProfile.statusCode);

    for (const utCode of ["04", "26", "31", "35", "38", "97"] as const) {
      const utBranch = await createOrgWithBranch({ stateCode: utCode });
      const { med } = await createReviewedProductWithLot({
        organizationId: utBranch.organizationId,
        locationId: utBranch.locationId,
        userId: utBranch.user.id,
        name: `UT Med ${utCode}`,
        gstRate: 12,
        sellingPricePaise: 11200,
        mrpPaise: 12000,
      });

      const quoteRes = await app.inject({
        method: "POST",
        url: "/api/pharmacy/sales/quote",
        headers: utBranch.headers,
        payload: {
          locationId: utBranch.locationId,
          lines: [{ lineId: "ret-ut-1", medicineId: med.id, quantity: 2, expectedUnitVersion: 1, discountPaise: 0 }],
        },
      });
      expect(quoteRes.statusCode, quoteRes.body).toBe(200);
      const quote = quoteRes.json().data;
      expect(quote.calculation.taxMode).toBe("utgst");
      expect(quote.calculation.totals).toMatchObject({
        baseAmountPaise: 20000,
        cgstPaise: 1200,
        sgstPaise: 0,
        utgstPaise: 1200,
        igstPaise: 0,
        payablePaise: 22400,
      });

      const issueRes = await app.inject({
        method: "POST",
        url: "/api/pharmacy/sales",
        headers: { ...utBranch.headers, "idempotency-key": key() },
        payload: { ...quote.issueInput, includeDocument: true },
      });
      expect(issueRes.statusCode, issueRes.body).toBe(201);
      const inv = await Invoice.findById(issueRes.json().data.invoiceId).lean();
      expect(inv).toMatchObject({
        subtotal: 200,
        tax: 24,
        cgstTotal: 12,
        sgstTotal: 0,
        utgstTotal: 12,
        igstTotal: 0,
        totalAmount: 224,
        placeOfSupply: utCode,
        isInterstate: false,
      });
      expect((inv!.taxDocument as any).supplyType).toBe("intra_ut");

      // Verify retail return in UTGST preserves CGST + UTGST split cleanly
      if (utCode === "26") {
        const src = await app.inject({
          method: "GET",
          url: `/api/pharmacy/invoices/${inv!._id}/return-source?locationId=${utBranch.locationId}`,
          headers: utBranch.headers,
        });
        const srcLine = src.json().data.lines[0];
        const retQuote = await app.inject({
          method: "POST",
          url: `/api/pharmacy/invoices/${inv!._id}/returns/quote`,
          headers: utBranch.headers,
          payload: {
            locationId: utBranch.locationId,
            reason: "Returned strip",
            reviewReference: "RET-UT-1",
            confirmedQuarantine: true,
            lines: [{ sourceLineId: srcLine.sourceLineId, sourceBatchId: srcLine.sourceBatchId, quantity: 1, condition: "unopened" }],
          },
        });
        expect(retQuote.statusCode, retQuote.body).toBe(200);
        expect(retQuote.json().data.totals).toMatchObject({
          baseAmountPaise: 10000,
          cgstPaise: 600,
          sgstPaise: 0,
          utgstPaise: 600,
          igstPaise: 0,
          payablePaise: 11200,
        });
        const retCommit = await app.inject({
          method: "POST",
          url: `/api/pharmacy/invoices/${inv!._id}/returns`,
          headers: { ...utBranch.headers, "idempotency-key": key() },
          payload: retQuote.json().data.issueInput,
        });
        expect(retCommit.statusCode, retCommit.body).toBe(201);
        const cn = await InvoiceCreditNote.findById(retCommit.json().data.creditNoteId).lean();
        expect(cn).toMatchObject({ cgstPaise: 600, sgstPaise: 0, utgstPaise: 600, igstPaise: 0, payablePaise: 11200 });
      }
    }

    for (const stateUt of ["01", "07", "34"] as const) {
      const stateBranch = await createOrgWithBranch({ stateCode: stateUt });
      const { med } = await createReviewedProductWithLot({
        organizationId: stateBranch.organizationId,
        locationId: stateBranch.locationId,
        userId: stateBranch.user.id,
        name: `State UT Med ${stateUt}`,
        gstRate: 12,
        sellingPricePaise: 11200,
        mrpPaise: 12000,
      });
      const quoteRes = await app.inject({
        method: "POST",
        url: "/api/pharmacy/sales/quote",
        headers: stateBranch.headers,
        payload: {
          locationId: stateBranch.locationId,
          lines: [{ lineId: "ret-st-1", medicineId: med.id, quantity: 1, expectedUnitVersion: 1, discountPaise: 0 }],
        },
      });
      expect(quoteRes.statusCode, quoteRes.body).toBe(200);
      expect(quoteRes.json().data.calculation.taxMode).toBe("sgst");
      expect(quoteRes.json().data.calculation.totals).toMatchObject({
        cgstPaise: 600,
        sgstPaise: 600,
        utgstPaise: 0,
      });
    }
  });

  it("handles Wholesale Sec 10(1)(a) ordinary vs Sec 10(1)(b) third-party bill-to/ship-to vs Sec 10(1)(c) counter pickup with NIC JSON", async () => {
    const f = await createOrgWithBranch({ stateCode: "24" });
    const { med } = await createReviewedProductWithLot({
      organizationId: f.organizationId,
      locationId: f.locationId,
      userId: f.user.id,
      name: "B2B Cefixime",
      gstRate: 12,
      sellingPricePaise: 1500,
      mrpPaise: 2000,
      ptrPaise: 1000,
      packs: 100,
    });

    const buyerGJ = await PharmacyParty.create({
      organizationId: f.organizationId,
      locationIds: [f.locationId],
      kinds: ["customer"],
      customerType: "distributor",
      name: "Gujarat Pharma Distributor",
      normalizedName: "gujarat pharma distributor",
      address: "Ashram Road",
      city: "Ahmedabad",
      pincode: "380009",
      stateCode: "24",
      gstRegistration: "registered",
      gstin: "24AABCG1111F1Z5",
      licence: { formType: "20B", number: "GJ-20B-B2B1", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      createdBy: f.user.id,
      updatedBy: f.user.id,
    });

    const buyerMH = await PharmacyParty.create({
      organizationId: f.organizationId,
      locationIds: [f.locationId],
      kinds: ["customer"],
      customerType: "stockist",
      name: "Maharashtra Stockist",
      normalizedName: "maharashtra stockist",
      address: "Andheri East",
      city: "Mumbai",
      pincode: "400069",
      stateCode: "27",
      gstRegistration: "registered",
      gstin: "27AABCM1111F1Z5",
      licence: { formType: "20B", number: "MH-20B-B2B2", validUntil: "2099-12-31", stateCode: "27", status: "active" },
      createdBy: f.user.id,
      updatedBy: f.user.id,
    });

    // 1) Sec 10(1)(b) Third-Party Bill-To (24 GJ buyer) / Ship-To (27 MH consignee with MH 20B DL & direction ref)
    //    Over Rs 50,000 so EWB transactionType = 2 is also populated cleanly!
    const q10b = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: f.headers,
      payload: {
        locationId: f.locationId,
        customerId: buyerGJ.id,
        supplyNature: "third_party_bill_to_ship_to",
        thirdPartyShipTo: {
          legalName: "Mumbai Consignee Depot",
          gstin: "27AABCC9999F1Z5",
          address: "Bhiwandi Pharma Gala 12",
          city: "Thane",
          pincode: "421302",
          stateCode: "27",
          licenceNumber: "MH-20B-CONSIGNEE",
          licenceFormType: "20B",
          directionReference: "BUYER-DIR-2026-01",
        },
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "whl-10b-1", medicineId: med.id, expectedUnitVersion: 1, packs: 6, looseUnits: 0, priceBasis: "ptr" }],
      },
    });
    expect(q10b.statusCode, q10b.body).toBe(200);
    const q10bData = q10b.json().data;
    expect(q10bData.taxContext).toMatchObject({
      placeOfSupplyStateCode: "24",
      shippingStateCode: "27",
      supplyBasis: "billing_state",
      placeOfSupplyRule: "igst_sec_10_1_b",
      supplyType: "intra_state",
      taxMode: "sgst",
    });
    // 6 strips * 10 tablets * 1000 paise = 60,000 paise -> 12% = 3,600 CGST + 3,600 SGST = 67,200 paise
    expect(q10bData.calculation.totals).toMatchObject({
      baseAmountPaise: 60000,
      cgstPaise: 3600,
      sgstPaise: 3600,
      utgstPaise: 0,
      igstPaise: 0,
      payablePaise: 67200,
    });

    const issue10b = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...f.headers, "idempotency-key": key() },
      payload: {
        locationId: f.locationId,
        customerId: buyerGJ.id,
        expectedCustomerRevision: 0,
        expectedProfileRevision: 1,
        expectedTotalPaise: 67200,
        expectedQuoteHash: q10bData.quoteHash,
        supplyNature: "third_party_bill_to_ship_to",
        thirdPartyShipTo: {
          legalName: "Mumbai Consignee Depot",
          gstin: "27AABCC9999F1Z5",
          address: "Bhiwandi Pharma Gala 12",
          city: "Thane",
          pincode: "421302",
          stateCode: "27",
          licenceNumber: "MH-20B-CONSIGNEE",
          licenceFormType: "20B",
          directionReference: "BUYER-DIR-2026-01",
        },
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        dispatch: {
          mode: "delivery",
          transportMode: "road",
          distanceKm: 500,
          vehicleNo: "GJ01AB1234",
          shippingAddress: "Bhiwandi Pharma Gala 12",
          shippingCity: "Thane",
          shippingStateCode: "27",
          shippingPinCode: "421302",
        },
        lines: [
          {
            lineId: "whl-10b-1",
            medicineId: med.id,
            expectedUnitVersion: 1,
            expectedStockRevision: 1,
            packs: 6,
            looseUnits: 0,
            priceBasis: "ptr",
          },
        ],
      },
    });
    expect(issue10b.statusCode, issue10b.body).toBe(201);
    const inv10b = await Invoice.findById(issue10b.json().data.invoiceId).lean();
    expect(inv10b).toMatchObject({ placeOfSupply: "24", isInterstate: false });
    expect((inv10b!.taxDocument as any).placeOfSupplyRule).toBe("igst_sec_10_1_b");
    expect((inv10b!.taxDocument as any).recipient.shippingStateCode).toBe("27");

    // Verify live NIC E-Invoice & EWB JSON endpoints reflect Bill-To (24) vs physical Ship-To (27) & transactionType 2
    const einvRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/wholesale/invoices/${inv10b!._id}/e-invoice/json?locationId=${f.locationId}`,
      headers: f.headers,
    });
    expect(einvRes.statusCode, einvRes.body).toBe(200);
    const nicInv = einvRes.json().data.payload;
    expect(nicInv.DocDtls.Typ).toBe("INV");
    expect(nicInv.BuyerDtls.Stcd).toBe("24");
    expect(nicInv.BuyerDtls.Pos).toBe("24");
    expect(nicInv.ShipDtls.Gstin).toBe("27AABCC9999F1Z5");
    expect(nicInv.ShipDtls.Stcd).toBe("27");

    const ewbRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/wholesale/invoices/${inv10b!._id}/e-way-bill/json?locationId=${f.locationId}`,
      headers: f.headers,
    });
    expect(ewbRes.statusCode, ewbRes.body).toBe(200);
    const nicEwb = ewbRes.json().data.payload;
    expect(nicEwb.transactionType).toBe(2);
    expect(nicEwb.toStateCode).toBe(24);
    expect(nicEwb.actToStateCode).toBe(27);
    expect(nicEwb.shipToGSTIN).toBe("27AABCC9999F1Z5");

    // 2) Sec 10(1)(c) Counter pickup: MH buyer picks up at GJ counter -> PoS = "24" (CGST + SGST)
    const q10c = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: f.headers,
      payload: {
        locationId: f.locationId,
        customerId: buyerMH.id,
        supplyNature: "counter_pickup",
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "whl-10c-1", medicineId: med.id, expectedUnitVersion: 1, packs: 1, looseUnits: 0, priceBasis: "ptr" }],
      },
    });
    expect(q10c.statusCode, q10c.body).toBe(200);
    expect(q10c.json().data.taxContext).toMatchObject({
      placeOfSupplyStateCode: "24",
      supplyBasis: "seller_location",
      placeOfSupplyRule: "igst_sec_10_1_c",
      supplyType: "intra_state",
      taxMode: "sgst",
    });

    // 3) Sec 10(1)(a) Ordinary inter-state delivery to MH buyer -> PoS = "27", IGST
    const q10a = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: f.headers,
      payload: {
        locationId: f.locationId,
        customerId: buyerMH.id,
        supplyNature: "ordinary_delivery",
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "whl-10a-1", medicineId: med.id, expectedUnitVersion: 1, packs: 1, looseUnits: 0, priceBasis: "ptr" }],
      },
    });
    expect(q10a.statusCode, q10a.body).toBe(200);
    expect(q10a.json().data.taxContext).toMatchObject({
      placeOfSupplyStateCode: "27",
      placeOfSupplyRule: "igst_sec_10_1_a",
      supplyType: "inter_state",
      taxMode: "igst",
    });
    expect(q10a.json().data.calculation.totals).toMatchObject({
      baseAmountPaise: 10000,
      cgstPaise: 0,
      sgstPaise: 0,
      igstPaise: 1200,
      payablePaise: 11200,
    });
  });

  it("blocks composition inter-state supply per Sec 10(2)(c) and restricts purchase ITC to regular+registered pairs", async () => {
    // Pure tax/pos check for composition seller inter-state block
    expect(() =>
      resolveWholesaleTaxContext({
        sellerStateCode: "24",
        buyerBillingStateCode: "27",
        sellerRegistration: "composition",
      }),
    ).toThrow(/10\(2\)\(c\)/);

    const compBranch = await createOrgWithBranch({ stateCode: "24", registration: "composition", wholesaleEnabled: true });
    const { med: compMed } = await createReviewedProductWithLot({
      organizationId: compBranch.organizationId,
      locationId: compBranch.locationId,
      userId: compBranch.user.id,
      name: "Comp Tablet",
      gstRate: 12,
      sellingPricePaise: 1000,
      mrpPaise: 1200,
    });

    const retailQuote = await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales/quote",
      headers: compBranch.headers,
      payload: {
        locationId: compBranch.locationId,
        lines: [{ lineId: "comp-ret-1", medicineId: compMed.id, quantity: 2, expectedUnitVersion: 1, discountPaise: 0 }],
      },
    });
    expect(retailQuote.statusCode, retailQuote.body).toBe(200);
    expect(retailQuote.json().data.calculation.taxMode).toBe("none");
    expect(retailQuote.json().data.calculation.totals).toMatchObject({
      baseAmountPaise: 2000,
      cgstPaise: 0,
      sgstPaise: 0,
      utgstPaise: 0,
      igstPaise: 0,
      payablePaise: 2000,
    });

    // Purchase ITC: regular buyer in UT 26 + registered supplier in UT 26 -> creates UTGST ITC;
    // regular buyer + composition supplier -> ZERO ITC
    const utBuyer = await createOrgWithBranch({ stateCode: "26" });
    const { med: purMed } = await createReviewedProductWithLot({
      organizationId: utBuyer.organizationId,
      locationId: utBuyer.locationId,
      userId: utBuyer.user.id,
      name: "Purchase Test Med",
      gstRate: 12,
      sellingPricePaise: 11200,
      mrpPaise: 12000,
    });

    const regSupRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/parties",
      headers: { ...utBuyer.headers, "idempotency-key": key() },
      payload: {
        locationId: utBuyer.locationId,
        name: "UT Regular Supplier",
        address: "Silvassa Industrial Estate 396230",
        stateCode: "26",
        kinds: ["supplier"],
        gstRegistration: "registered",
        gstin: "26AABCR1111F1Z5",
        licence: { number: "UT-20B-SUP1", validUntil: "2099-12-31" },
      },
    });
    expect(regSupRes.statusCode, regSupRes.body).toBe(201);
    const regSup = regSupRes.json().data;
    const compSupRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/parties",
      headers: { ...utBuyer.headers, "idempotency-key": key() },
      payload: {
        locationId: utBuyer.locationId,
        name: "UT Composition Supplier",
        address: "Daman Coastal Pharma Park 396210",
        stateCode: "26",
        kinds: ["supplier"],
        gstRegistration: "composition",
        gstin: "26AABCC1111F1Z5",
        licence: { number: "UT-20B-SUP2", validUntil: "2099-12-31" },
      },
    });
    expect(compSupRes.statusCode, compSupRes.body).toBe(201);
    const compSup = compSupRes.json().data;

    // 1) Purchase from registered supplier -> UTGST ITC credit + proportional supplier return ITC reversal
    const purRegRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/purchases",
      headers: { ...utBuyer.headers, "idempotency-key": key() },
      payload: {
        locationId: utBuyer.locationId,
        supplierId: regSup.id,
        expectedSupplierRevision: 0,
        supplierInvoiceNumber: `UT-SUP-${key().slice(0, 6)}`,
        invoiceDate: "2026-10-15",
        statedTotalPaise: 11200,
        lines: [
          {
            lineId: "pur-line-1",
            medicineId: purMed.id,
            expectedUnitVersion: 1,
            packs: 1,
            looseUnits: 0,
            freePacks: 0,
            freeLooseUnits: 0,
            baseAmountPaise: 10000,
            discountPaise: 0,
            gstRateBps: 1200,
            hsnCode: "30049011",
            sellingPricePaise: 11200,
            mrpPaise: 12000,
          },
        ],
      },
    });
    expect(purRegRes.statusCode, purRegRes.body).toBe(201);
    const purRegId = purRegRes.json().data.id;

    const postRegRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/purchases/${purRegId}/post`,
      headers: { ...utBuyer.headers, "idempotency-key": key() },
      payload: {
        locationId: utBuyer.locationId,
        expectedRevision: 0,
        expectedSupplierRevision: 0,
        supplierStateCode: "26",
        taxMode: "utgst",
        costTreatment: "exclude_tax",
        roundOffPaise: 0,
        reviewReference: "REV-UT-PUR",
      },
    });
    expect(postRegRes.statusCode, postRegRes.body).toBe(200);
    const regItc = await PharmacyItcEntry.findOne({ organizationId: utBuyer.organizationId, sourceId: purRegId, entryKind: "eligible_purchase" }).lean();
    expect(regItc).toMatchObject({
      direction: "credit",
      taxablePaise: 10000,
      cgstPaise: 600,
      sgstPaise: 0,
      utgstPaise: 600,
      igstPaise: 0,
      totalTaxPaise: 1200,
    });

    // Receive 10 units and return 5 units -> proportional UTGST ITC reversal (baseAmountPaise = 5000, cgst = 300, utgst = 300)
    const recvRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/purchases/${purRegId}/receipts`,
      headers: { ...utBuyer.headers, "idempotency-key": key() },
      payload: {
        locationId: utBuyer.locationId,
        expectedRevision: 1,
        deliveryReference: `DEL-${key().slice(0, 6)}`,
        lines: [{ lineId: key(), purchaseLineId: "pur-line-1", billedBaseUnits: 10, freeBaseUnits: 0, batchNumber: "UT-PUR-B1", expiry: { precision: "month", value: "2029-12" } }],
      },
    });
    expect(recvRes.statusCode, recvRes.body).toBe(201);
    const retSrc = await app.inject({
      method: "GET",
      url: `/api/pharmacy/purchases/${purRegId}/return-source?locationId=${utBuyer.locationId}`,
      headers: utBuyer.headers,
    });
    const srcLine = retSrc.json().data.lines[0];
    const retQuote = await app.inject({
      method: "POST",
      url: `/api/pharmacy/purchases/${purRegId}/returns/quote`,
      headers: utBuyer.headers,
      payload: {
        locationId: utBuyer.locationId,
        reason: "Half returned",
        reviewReference: "RET-PUR-UT",
        lines: [{ receiptId: srcLine.receiptId, receiptLineId: srcLine.receiptLineId, quantity: 5 }],
      },
    });
    expect(retQuote.statusCode, retQuote.body).toBe(200);
    const retCommit = await app.inject({
      method: "POST",
      url: `/api/pharmacy/purchases/${purRegId}/returns`,
      headers: { ...utBuyer.headers, "idempotency-key": key() },
      payload: retQuote.json().data.issueInput,
    });
    expect(retCommit.statusCode, retCommit.body).toBe(201);
    const revItc = await PharmacyItcEntry.findOne({ organizationId: utBuyer.organizationId, entryKind: "supplier_return_reversal" }).lean();
    expect(revItc).toMatchObject({
      direction: "reversal",
      taxablePaise: 5000,
      cgstPaise: 300,
      sgstPaise: 0,
      utgstPaise: 300,
      igstPaise: 0,
      totalTaxPaise: 600,
    });

    // 2) Purchase from composition supplier collecting GST -> blocked 409 (Sec 10(4));
    //    when billed at 0% GST -> posts 200 with ZERO ITC created (Sec 16 / 17(5))
    const purCompGstRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/purchases",
      headers: { ...utBuyer.headers, "idempotency-key": key() },
      payload: {
        locationId: utBuyer.locationId,
        supplierId: compSup.id,
        expectedSupplierRevision: 0,
        supplierInvoiceNumber: `COMP-BAD-${key().slice(0, 6)}`,
        invoiceDate: "2026-10-15",
        statedTotalPaise: 11200,
        lines: [
          {
            lineId: "pur-comp-bad",
            medicineId: purMed.id,
            expectedUnitVersion: 1,
            packs: 1,
            looseUnits: 0,
            freePacks: 0,
            freeLooseUnits: 0,
            baseAmountPaise: 10000,
            discountPaise: 0,
            gstRateBps: 1200,
            hsnCode: "30049011",
            sellingPricePaise: 11200,
            mrpPaise: 12000,
          },
        ],
      },
    });
    expect(purCompGstRes.statusCode, purCompGstRes.body).toBe(201);
    const purCompBadId = purCompGstRes.json().data.id;
    const postCompBadRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/purchases/${purCompBadId}/post`,
      headers: { ...utBuyer.headers, "idempotency-key": key() },
      payload: {
        locationId: utBuyer.locationId,
        expectedRevision: 0,
        expectedSupplierRevision: 0,
        supplierStateCode: "26",
        taxMode: "utgst",
        costTreatment: "include_tax",
        roundOffPaise: 0,
        reviewReference: "REV-COMP-BAD",
      },
    });
    expect(postCompBadRes.statusCode, postCompBadRes.body).toBe(409);

    const purCompRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/purchases",
      headers: { ...utBuyer.headers, "idempotency-key": key() },
      payload: {
        locationId: utBuyer.locationId,
        supplierId: compSup.id,
        expectedSupplierRevision: 0,
        supplierInvoiceNumber: `COMP-SUP-${key().slice(0, 6)}`,
        invoiceDate: "2026-10-15",
        statedTotalPaise: 10000,
        lines: [
          {
            lineId: "pur-comp-1",
            medicineId: purMed.id,
            expectedUnitVersion: 1,
            packs: 1,
            looseUnits: 0,
            freePacks: 0,
            freeLooseUnits: 0,
            baseAmountPaise: 10000,
            discountPaise: 0,
            gstRateBps: 0,
            hsnCode: "30049011",
            sellingPricePaise: 10000,
            mrpPaise: 12000,
          },
        ],
      },
    });
    expect(purCompRes.statusCode, purCompRes.body).toBe(201);
    const purCompId = purCompRes.json().data.id;
    const postCompRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/purchases/${purCompId}/post`,
      headers: { ...utBuyer.headers, "idempotency-key": key() },
      payload: {
        locationId: utBuyer.locationId,
        expectedRevision: 0,
        expectedSupplierRevision: 0,
        supplierStateCode: "26",
        taxMode: "utgst",
        costTreatment: "include_tax",
        roundOffPaise: 0,
        reviewReference: "REV-COMP-PUR",
      },
    });
    expect(postCompRes.statusCode, postCompRes.body).toBe(200);
    expect(await PharmacyItcEntry.countDocuments({ organizationId: utBuyer.organizationId, sourceId: purCompId })).toBe(0);
  });

  it("handles Sec 14 effective-date tax rate transitions, zero_rated/non_gst Rule 46A & Rule 138 EWB, Debit Notes & GSTR-1 Table 8, and UT branch transfers", async () => {
    const branchA = await createOrgWithBranch({ stateCode: "26", gstin: "26AAAAA1111A1Z5" });
    const todayKey = locationDateKey(new Date(), "Asia/Kolkata");

    // 1) Medicine originally 12%, batch received at 12%, then Sec 14 rate change to 5% effective 2025-09-22
    const { med: rateMed } = await createReviewedProductWithLot({
      organizationId: branchA.organizationId,
      locationId: branchA.locationId,
      userId: branchA.user.id,
      name: "Insulin Pen",
      gstRate: 12,
      sellingPricePaise: 10500,
      mrpPaise: 12000,
      effectiveFrom: "2020-01-01",
    });

    const updateTax = await app.inject({
      method: "PUT",
      url: `/api/pharmacy/medicines/${rateMed.id}/tax-classification`,
      headers: branchA.headers,
      payload: {
        expectedRevision: 1,
        hsnCode: "30049011",
        unitCode: "TBS",
        gstRate: 5,
        treatment: "taxable",
        effectiveFrom: "2025-09-22",
        reviewReference: "NOTIF-5PCT-SEPT22",
      },
    });
    expect(updateTax.statusCode, updateTax.body).toBe(200);
    const updatedMed = await Medicine.findById(rateMed.id).lean();
    const resolved = resolveEffectiveMedicineTax(updatedMed!, todayKey);
    expect(resolved.gstRate).toBe(5);
    expect(Array.from(resolved.allowedBatchGstRates)).toEqual(expect.arrayContaining([5, 12]));

    // Selling the older 12% batch on todayKey (>= 2025-09-22) quotes & charges 5% GST seamlessly!
    const rateQuote = await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales/quote",
      headers: branchA.headers,
      payload: {
        locationId: branchA.locationId,
        lines: [{ lineId: "sec14-line-1", medicineId: rateMed.id, quantity: 1, expectedUnitVersion: 1, discountPaise: 0 }],
      },
    });
    expect(rateQuote.statusCode, rateQuote.body).toBe(200);
    expect(rateQuote.json().data.calculation.totals).toMatchObject({
      baseAmountPaise: 10000,
      cgstPaise: 250,
      sgstPaise: 0,
      utgstPaise: 250,
      payablePaise: 10500,
    });

    // 2) zero_rated / non_gst document kind & Rule 138(14) EWB exclusion
    expect(resolvePharmacyDocumentKind("regular", ["taxable", "zero_rated"])).toBe("tax_invoice");
    expect(resolvePharmacyDocumentKind("regular", ["taxable", "non_gst"])).toBe("invoice_cum_bill_of_supply");
    expect(resolvePharmacyDocumentKind("regular", ["non_gst"])).toBe("bill_of_supply");
    expect(resolvePharmacyDocumentKind("composition", ["taxable"])).toBe("bill_of_supply");
    expect(resolvePharmacyDocumentKind("unregistered", ["taxable"])).toBe("ordinary_bill");

    expect(
      ewayConsignmentValuePaise([
        { gstRate: 12, taxTreatment: "taxable", grossAmountPaise: 4_500_000 },
        { gstRate: 0, taxTreatment: "exempt", grossAmountPaise: 3_000_000 },
        { gstRate: 0, taxTreatment: "non_gst", grossAmountPaise: 2_000_000 },
      ]),
    ).toBe(4_500_000);
    expect(
      ewayConsignmentValuePaise([
        { gstRate: 12, taxTreatment: "taxable", grossAmountPaise: 4_500_000 },
        { gstRate: 0, taxTreatment: "zero_rated", grossAmountPaise: 2_000_000 },
      ]),
    ).toBe(6_500_000);

    // 3) Financial Debit Note linked to UTGST B2B invoice -> locks to cgst_utgst + NIC DBN + GSTR-1 ntty:"D" & nil Table 8
    const b2bBuyer = await PharmacyParty.create({
      organizationId: branchA.organizationId,
      locationIds: [branchA.locationId],
      kinds: ["customer"],
      customerType: "distributor",
      name: "DNH B2B Buyer",
      normalizedName: "dnh b2b buyer",
      address: "Silvassa",
      stateCode: "26",
      gstRegistration: "registered",
      gstin: "26AABCB1111F1Z5",
      licence: { formType: "20B", number: "DNH-20B-1", validUntil: "2099-12-31", stateCode: "26", status: "active" },
      createdBy: branchA.user.id,
      updatedBy: branchA.user.id,
    });
    const whlQ = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: branchA.headers,
      payload: {
        locationId: branchA.locationId,
        customerId: b2bBuyer.id,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "dn-whl-1", medicineId: rateMed.id, expectedUnitVersion: 1, packs: 1, looseUnits: 0, priceBasis: "ptr" }],
      },
    });
    expect(whlQ.statusCode, whlQ.body).toBe(200);
    const whlIssue = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...branchA.headers, "idempotency-key": key() },
      payload: {
        locationId: branchA.locationId,
        customerId: b2bBuyer.id,
        expectedCustomerRevision: 0,
        expectedProfileRevision: 1,
        expectedTotalPaise: whlQ.json().data.calculation.totals.payablePaise,
        expectedQuoteHash: whlQ.json().data.quoteHash,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "dn-whl-1", medicineId: rateMed.id, expectedUnitVersion: 1, expectedStockRevision: updatedMed!.stockRevision, packs: 1, looseUnits: 0, priceBasis: "ptr" }],
      },
    });
    expect(whlIssue.statusCode, whlIssue.body).toBe(201);
    const utWhlInv = await Invoice.findById(whlIssue.json().data.invoiceId).lean();

    // Caller tries passing mismatched "igst" -> rejected 409; then matching "cgst_utgst" succeeds 201
    const dnMismatch = await app.inject({
      method: "POST",
      url: "/api/pharmacy/financial-notes",
      headers: { ...branchA.headers, "idempotency-key": key() },
      payload: {
        locationId: branchA.locationId,
        partyId: b2bBuyer.id,
        partyRole: "customer",
        noteKind: "debit_note",
        taxTreatment: "gst_adjusted",
        reasonCategory: "rate_difference",
        sourceDate: todayKey,
        baseAmountPaise: 2000,
        gstRate: 5,
        taxMode: "igst",
        sourceInvoiceId: String(utWhlInv!._id),
        applyToSource: true,
        reason: "Rate difference recovery",
        reviewReference: "REV-DN-UT-BAD",
      },
    });
    expect(dnMismatch.statusCode, dnMismatch.body).toBe(409);

    const dnRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/financial-notes",
      headers: { ...branchA.headers, "idempotency-key": key() },
      payload: {
        locationId: branchA.locationId,
        partyId: b2bBuyer.id,
        partyRole: "customer",
        noteKind: "debit_note",
        taxTreatment: "gst_adjusted",
        reasonCategory: "rate_difference",
        sourceDate: todayKey,
        baseAmountPaise: 2000,
        gstRate: 5,
        taxMode: "cgst_utgst",
        sourceInvoiceId: String(utWhlInv!._id),
        applyToSource: true,
        reason: "Rate difference recovery",
        reviewReference: "REV-DN-UT",
      },
    });
    expect(dnRes.statusCode, dnRes.body).toBe(201);
    const savedDn = await PharmacyFinancialNote.findById(dnRes.json().data.id).lean();
    expect(savedDn).toMatchObject({
      noteKind: "debit_note",
      taxMode: "cgst_utgst",
      baseAmountPaise: 2000,
      cgstPaise: 50,
      sgstPaise: 0,
      utgstPaise: 50,
      igstPaise: 0,
      totalPaise: 2100,
    });

    const nicDbn = buildNicEinvoiceJson({
      docType: "DBN",
      docNo: savedDn!.noteNumber,
      issuedAt: savedDn!.issuedAt,
      seller: {
        gstin: branchA.gstin!,
        legalName: branchA.profile.legalName,
        address: branchA.profile.address,
        city: branchA.profile.city || "Silvassa",
        pincode: branchA.profile.pincode || "396230",
        stateCode: "26",
      },
      buyer: {
        gstin: b2bBuyer.gstin!,
        legalName: b2bBuyer.name,
        pos: "26",
        address: b2bBuyer.address,
        city: "Silvassa",
        pincode: "396230",
        stateCode: "26",
      },
      lines: [
        {
          slNo: 1,
          description: "Rate difference recovery",
          hsnCode: "30049011",
          quantity: 1,
          unitCode: "TBS",
          unitRatePaise: 2000,
          totAmtPaise: 2000,
          discountPaise: 0,
          assAmtPaise: 2000,
          gstRate: 5,
          igstPaise: 0,
          cgstPaise: 50,
          sgstPaise: 50,
          totItemValPaise: 2100,
        },
      ],
      totals: {
        assValPaise: 2000,
        cgstValPaise: 50,
        sgstValPaise: 50,
        igstValPaise: 0,
        discountPaise: 0,
        roundOffPaise: 0,
        totInvValPaise: 2100,
      },
    });
    expect((nicDbn.DocDtls as any).Typ).toBe("DBN");

    // Create a retail B2C exempt sale so GSTR-1 Table 8 (nil) & Debit Note (ntty:"D") both appear cleanly
    const { med: nilMed } = await createReviewedProductWithLot({
      organizationId: branchA.organizationId,
      locationId: branchA.locationId,
      userId: branchA.user.id,
      name: "Blood Exempt Supply",
      gstRate: 0,
      taxTreatment: "exempt",
      sellingPricePaise: 5000,
      mrpPaise: 5000,
    });
    const nilQ = await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales/quote",
      headers: branchA.headers,
      payload: {
        locationId: branchA.locationId,
        lines: [{ lineId: "nil-ret-1", medicineId: nilMed.id, quantity: 1, expectedUnitVersion: 1, discountPaise: 0 }],
      },
    });
    expect(nilQ.statusCode, nilQ.body).toBe(200);
    const nilSale = await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales",
      headers: { ...branchA.headers, "idempotency-key": key() },
      payload: { ...nilQ.json().data.issueInput },
    });
    expect(nilSale.statusCode, nilSale.body).toBe(201);
    const nilInv = await Invoice.findById(nilSale.json().data.invoiceId).lean();

    const completeB2bRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/reports/gstr1_b2b/complete?locationId=${branchA.locationId}`,
      headers: branchA.headers,
    });
    expect(completeB2bRes.statusCode, completeB2bRes.body).toBe(200);
    const completeB2b = completeB2bRes.json().data;
    const gstr1Res = await app.inject({
      method: "POST",
      url: "/api/pharmacy/reports/gstr1/json-export",
      headers: branchA.headers,
      payload: {
        kind: "gstr1_b2b",
        filters: {
          locationId: branchA.locationId,
          startDate: completeB2b.startDate,
          endDate: completeB2b.endDate,
          expectedDigest: completeB2b.digest,
        },
      },
    });
    expect(gstr1Res.statusCode, gstr1Res.body).toBe(200);
    const gstr1 = JSON.parse(gstr1Res.body);
    expect(gstr1.cdnr).toHaveLength(1);
    expect(gstr1.cdnr[0].nt[0].ntty).toBe("D");
    expect(gstr1.nil).toBeDefined();
    expect(gstr1.nil.inv).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sply_ty: "INTRAB2C", expt_amt: 50 }),
      ]),
    );
    expect(gstr1.doc_issue.doc_det.some((d: any) => d.doc_num === 4)).toBe(true);
    expect(nilInv).toBeTruthy();

    // 4) Intra-UT Distinct-GSTIN Branch Transfer (26 GSTIN-A -> 26 GSTIN-B) issues CGST+UTGST invoice
    const branchB = await Location.create({
      organizationId: branchA.organizationId,
      name: "Branch 26 B",
      city: "Daman",
      timezone: "Asia/Kolkata",
      pharmacyCapability: { enabled: true, retailEnabled: true, wholesaleEnabled: true, inventoryMode: "tracked", revision: 1 },
    });
    await PharmacyTaxProfile.create({
      organizationId: branchA.organizationId,
      locationId: branchB.id,
      revision: 1,
      registration: "regular",
      legalName: "Ekavyu Daman Branch B Pvt Ltd",
      address: "Daman Coastal Hub",
      stateCode: "26",
      gstin: "26AAAAA1111A2Z5",
      drugLicenceNumbers: ["DD-20-900", "DD-21-901"],
      wholesaleDrugLicenceNumbers: ["DD-20B-900", "DD-21B-901"],
      drugLicences: [
        { formType: "20", number: "DD-20-900", validUntil: "2099-12-31", stateCode: "26", status: "active" },
        { formType: "21", number: "DD-21-901", validUntil: "2099-12-31", stateCode: "26", status: "active" },
        { formType: "20B", number: "DD-20B-900", validUntil: "2099-12-31", stateCode: "26", status: "active" },
        { formType: "21B", number: "DD-21B-901", validUntil: "2099-12-31", stateCode: "26", status: "active" },
      ],
      authorisedSignatory: "Sign B",
      reviewReference: "REV-BR-B",
      pricesIncludeTax: true,
      minimumHsnDigits: 4,
      electronicReportingRequired: false,
      complianceConfig: { eInvoiceMode: "manual_portal", eWayBillEnabled: false, eWayBillMode: "none" },
      confirmedBy: branchA.user.id,
      confirmedAt: new Date(),
    });
    const destMed = await Medicine.create({
      locationId: branchB.id,
      name: "Insulin Pen",
      genericName: "Insulin Pen",
      manufacturer: "Audit Lab",
      stockQuantity: 0,
      price: 105,
      scheduleType: "general",
      unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
      dispensingRevision: 1,
      dispensingReview: { scheduleType: "general", confirmedBy: branchA.user.id, confirmedAt: new Date(), reviewReference: "REV-DISP-B" },
      hsnCode: "30049011",
      gstRate: 5,
      taxRevision: 1,
      taxClassification: {
        hsnCode: "30049011",
        unitCode: "TBS",
        gstRate: 5,
        treatment: "taxable",
        confirmedBy: branchA.user.id,
        confirmedAt: new Date(),
        reviewReference: "REV-TAX-B",
      },
    });
    const srcBatch = await MedicineBatch.findOne({ medicineId: rateMed.id, quantity: { $gt: 0 } }).lean();
    const trCreate = await app.inject({
      method: "POST",
      url: "/api/pharmacy/transfers",
      headers: { ...branchA.headers, "idempotency-key": key() },
      payload: {
        locationId: branchA.locationId,
        destinationLocationId: branchB.id,
        sourceMedicineId: rateMed.id,
        destinationMedicineId: destMed.id,
        sourceBatchId: String(srcBatch!._id),
        quantity: 10,
        reviewReference: "INTRA-UT-XFER",
        transportReference: "XFER-26-01",
      },
    });
    expect(trCreate.statusCode, trCreate.body).toBe(201);
    const trId = trCreate.json().data.id;
    expect(
      (await app.inject({ method: "POST", url: `/api/pharmacy/transfers/${trId}/approve`, headers: { ...branchA.headers, "idempotency-key": key() }, payload: { locationId: branchA.locationId, expectedRevision: 0, reviewReference: "APPROVE-UT" } })).statusCode,
    ).toBe(200);
    const prepRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/transfers/${trId}/prepare_documents`,
      headers: { ...branchA.headers, "idempotency-key": key() },
      payload: { locationId: branchA.locationId, expectedRevision: 1, reviewReference: "Reviewed intra-UT transfer preparation" },
    });
    expect(prepRes.statusCode, prepRes.body).toBe(200);
    const xferInv = await Invoice.findById(prepRes.json().data.interBranchInvoiceId).lean();
    expect(xferInv).toBeTruthy();
    expect((xferInv!.calculation as any).taxMode).toBe("utgst");
    expect(xferInv!.utgstTotal).toBeGreaterThan(0);
    expect(xferInv!.sgstTotal).toBe(0);
  });
});
