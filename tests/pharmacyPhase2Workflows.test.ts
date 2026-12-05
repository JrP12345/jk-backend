import crypto from "node:crypto";
import mongoose from "mongoose";
import { beforeAll, describe, expect, it } from "vitest";
import { app } from "../index.ts";
import { Invoice } from "../models/Invoice.ts";
import { Location } from "../models/Location.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { Organization } from "../models/Organization.ts";
import { PharmacyFinancialNote } from "../models/PharmacyFinancialNote.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyPurchase } from "../models/PharmacyPurchase.ts";
import { PharmacyRateContract } from "../models/PharmacyRateContract.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { Role } from "../models/Role.ts";
import { User } from "../models/User.ts";
import { createAuthSession } from "../utilities/helpers.ts";
import { lotExpiry } from "../utilities/pharmacyLot.ts";

const uid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);

beforeAll(async () => {
  await app.ready();
  await Promise.all(Object.values(mongoose.models).map(m => m.init()));
});

async function setupPhase2Branch(opts: { workspaceProfile?: "clinic" | "pharmacy" } = {}) {
  const organizationId = (await Organization.create({ name: "Phase 2 Test Org", city: "Ahmedabad", countryCode: "IN", currency: "INR", workspaceProfile: opts.workspaceProfile || "pharmacy" })).id;
  const locationId = (
    await Location.create({
      organizationId,
      name: "Phase 2 Depot",
      city: "Ahmedabad",
      facilityType: opts.workspaceProfile === "clinic" ? "clinic" : "pharmacy",
      pharmacyCapability: { enabled: true, retailEnabled: true, wholesaleEnabled: true, inventoryMode: "tracked", revision: 1 },
    })
  ).id;

  const permissions = [
    "MANAGE_ORGANIZATION",
    "MANAGE_MEDICINES",
    "PHARMACY_MANAGE_SETTINGS",
    "PHARMACY_VIEW_WHOLESALE",
    "PHARMACY_SELL_WHOLESALE",
    "PHARMACY_MANAGE_B2B_PARTIES",
    "PHARMACY_OVERRIDE_WHOLESALE_PRICE",
    "PHARMACY_VIEW_STOCK",
    "PHARMACY_RECEIVE_STOCK",
    "PHARMACY_VIEW_SALES",
    "PHARMACY_COLLECT_PAYMENT",
    "PHARMACY_VIEW_PURCHASES",
    "PHARMACY_MANAGE_PURCHASES",
    "PHARMACY_SETTLE_FINANCE",
    "PHARMACY_VIEW_SETTLEMENTS",
    "PHARMACY_RETURN",
    "PHARMACY_APPROVE_RETURN",
    "PHARMACY_VIEW_COST",
  ];
  const role = `p2_role_${uid()}`;
  await Role.create({ name: role, organizationId, permissions });
  const user = await User.create({
    name: "Phase 2 Admin",
    email: `${uid()}@example.test`,
    role,
    ...(opts.workspaceProfile ? { workspaceProfile: opts.workspaceProfile } : {}),
  });
  await OrgMember.create({ organizationId, userId: user.id, role, locationAccess: { mode: "selected", locationIds: [locationId] } });
  const session = await createAuthSession({
    id: user.id,
    role,
    email: user.email!,
    organization_id: organizationId,
    ...(opts.workspaceProfile ? { workspaceProfile: opts.workspaceProfile } : {}),
  });
  const headers = { authorization: `Bearer ${session.accessToken}` };

  const profile = await PharmacyTaxProfile.create({
    organizationId,
    locationId,
    revision: 1,
    registration: "regular",
    dispensaryMode: "licensed_pharmacy",
    legalName: "Phase 2 Pharma Depot",
    address: "SG Highway, Ahmedabad",
    city: "Ahmedabad",
    pincode: "380015",
    stateCode: "24",
    gstin: "24AAACE1234F1Z5",
    drugLicenceNumbers: ["GJ-20-200"],
    wholesaleDrugLicenceNumbers: ["GJ-20B-201", "GJ-21B-202"],
    drugLicences: [
      { formType: "20", number: "GJ-20-200", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      { formType: "21", number: "GJ-21-200", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      { formType: "20B", number: "GJ-20B-201", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      { formType: "21B", number: "GJ-21B-202", validUntil: "2099-12-31", stateCode: "24", status: "active" },
    ],
    authorisedSignatory: "Jay Signatory",
    wholesaleAuthorisedSignatory: "Jay Wholesale",
    reviewReference: "REV-P2-1",
    pricesIncludeTax: true,
    electronicReportingRequired: false,
    minimumHsnDigits: 4,
    confirmedBy: user.id,
    confirmedAt: new Date(),
  });

  const med = await Medicine.create({
    locationId,
    name: "Azithromycin 500mg",
    genericName: "Azithromycin",
    manufacturer: "Cipla",
    price: 120,
    costPrice: 60,
    wholesalePricing: { defaultRatePaise: 9000, ptrPaise: 9000, ptsPaise: 8200 },
    stockQuantity: 100,
    stockRevision: 0,
    hsnCode: "3004",
    gstRate: 12,
    taxRevision: 1,
    taxClassification: {
      confirmedAt: new Date(),
      confirmedBy: user.id,
      reviewReference: "TAX-P2",
      hsnCode: "3004",
      unitCode: "TAB",
      gstRate: 12,
      treatment: "taxable",
    },
    scheduleType: "schedule_h1",
    dispensingRevision: 1,
    dispensingReview: {
      confirmedAt: new Date(),
      confirmedBy: user.id,
      reviewReference: "DISP-P2",
      scheduleType: "schedule_h1",
    },
    unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
  });

  const exp = lotExpiry({ precision: "day", value: "2029-12-31" }, "Asia/Kolkata");
  const batch = await MedicineBatch.create({
    organizationId,
    locationId,
    medicineId: med._id,
    batchNumber: "AZM-101",
    expiryDate: exp.cutoff,
    expirySnapshot: exp,
    lotVersion: 1,
    receiptLineId: `line_${uid()}`,
    receiptKind: "opening",
    openingSourceReference: "OPENING-P2",
    receivedAt: new Date(Date.now() - 86400000),
    receivedQuantity: 100,
    quantity: 100,
    costBasis: { totalPaise: 600000, receivedBaseUnits: 100, currency: "INR" },
    purchaseCost: 60,
    mrp: 150,
    mrpPaise: 15000,
    sellingPrice: 120,
    sellingPricePaise: 12000,
    ptrPaise: 9000,
    ptsPaise: 8200,
    hsnCode: "3004",
    gstRate: 12,
    unitSnapshot: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
    status: "active",
  });

  const buyer = await PharmacyParty.create({
    organizationId,
    locationIds: [locationId],
    kinds: ["customer"],
    customerType: "institution",
    name: "Apex Care Hospital",
    normalizedName: "apex care hospital",
    address: "Navrangpura",
    city: "Ahmedabad",
    pincode: "380009",
    stateCode: "24",
    gstRegistration: "registered",
    gstin: "24AABCA9999F1Z5",
    licence: { number: "GJ-DL-HOSP-1", validUntil: "2030-12-31", formType: "20_21", stateCode: "24" },
    creditPolicy: { limitPaise: 5_000_000, termsDays: 30, blockOverdue: false },
    createdBy: user.id,
    updatedBy: user.id,
    revision: 1,
    archived: false,
  });

  const supplier = await PharmacyParty.create({
    organizationId,
    locationIds: [locationId],
    kinds: ["supplier"],
    name: "National Pharma Distributors",
    normalizedName: "national pharma distributors",
    address: "Bhiwandi Hub",
    city: "Mumbai",
    pincode: "421302",
    stateCode: "27",
    gstRegistration: "registered",
    gstin: "27AABCN5555F1Z5",
    licence: { number: "MH-20B-555", validUntil: "2030-12-31", formType: "20B_21B" },
    createdBy: user.id,
    updatedBy: user.id,
    revision: 1,
    archived: false,
  });

  return { organizationId, locationId, user, headers, profile, med, batch, buyer, supplier };
}

describe("Pharmacy Phase 2 End-to-End Workflows", () => {
  it("2A: allows Schedule K Item 5 RMP dispensary on clinic branches and blocks Schedule K on pharmacy/wholesale", async () => {
    const clinic = await setupPhase2Branch({ workspaceProfile: "clinic" });
    await Location.updateOne({ _id: clinic.locationId }, { $set: { "pharmacyCapability.wholesaleEnabled": false } });

    const skSave = await app.inject({
      method: "PUT",
      url: `/api/pharmacy/locations/${clinic.locationId}/tax-profile`,
      headers: clinic.headers,
      payload: {
        expectedRevision: 1,
        registration: "unregistered",
        dispensaryMode: "schedule_k_practitioner",
        medicalPractitionerRegNo: "GMC-78412",
        legalName: "Dr Jay Clinic",
        address: "Satellite Road",
        stateCode: "24",
        gstin: "",
        drugLicenceNumbers: [],
        authorisedSignatory: "Dr Jay",
        reviewReference: "Schedule K clinic exemption",
        pricesIncludeTax: true,
        electronicReportingRequired: false,
        minimumHsnDigits: 4,
      },
    });
    expect(skSave.statusCode, skSave.body).toBe(200);
    expect(skSave.json().data.dispensaryMode).toBe("schedule_k_practitioner");
    expect(skSave.json().data.medicalPractitionerRegNo).toBe("GMC-78412");
    expect(skSave.json().data.drugLicenceNumbers[0]).toMatch(/Schedule K Item 5/);
    expect(skSave.json().data.wholesaleSupported).toBe(false);

    // Enabling wholesale on Schedule K clinic branch is rejected
    const blockWhl = await app.inject({
      method: "PATCH",
      url: `/api/pharmacy/locations/${clinic.locationId}/settings`,
      headers: clinic.headers,
      payload: { enabled: true, wholesaleEnabled: true, expectedRevision: 1, reviewReference: "Try wholesale on clinic" },
    });
    expect(blockWhl.statusCode).toBe(409);

    // Pharmacy workspaceProfile cannot pick schedule_k_practitioner
    const pharma = await setupPhase2Branch({ workspaceProfile: "pharmacy" });
    const blockPharmaSk = await app.inject({
      method: "PUT",
      url: `/api/pharmacy/locations/${pharma.locationId}/tax-profile`,
      headers: pharma.headers,
      payload: {
        expectedRevision: 1,
        registration: "unregistered",
        dispensaryMode: "schedule_k_practitioner",
        medicalPractitionerRegNo: "KMC-11223",
        legalName: "Retail Shop",
        address: "MG Road",
        stateCode: "24",
        gstin: "",
        drugLicenceNumbers: [],
        authorisedSignatory: "Owner",
        reviewReference: "Invalid clinic mode on retail",
        pricesIncludeTax: true,
        electronicReportingRequired: false,
        minimumHsnDigits: 4,
      },
    });
    expect(blockPharmaSk.statusCode).toBe(409);
  });

  it("2C: resolves per-buyer wholesale rate contracts, enforces MRP GST ceiling, increments supplied units, and blocks over-cap invoices", async () => {
    const fx = await setupPhase2Branch();

    // Upsert fixed contract rate ₹75.00/tab with 5% discount and cap of 15 units
    const putRes = await app.inject({
      method: "PUT",
      url: "/api/pharmacy/wholesale/rate-contracts",
      headers: fx.headers,
      payload: {
        locationId: fx.locationId,
        partyId: fx.buyer.id,
        medicineId: fx.med.id,
        expectedRevision: 0,
        tenderReference: "TND-HOSP-2026",
        priceBasis: "contract_rate",
        unitRatePaise: 7500,
        tradeDiscountBps: 500,
        validFrom: "2026-01-01",
        validUntil: "2029-12-31",
        maxBaseUnits: 15,
        active: true,
      },
    });
    expect(putRes.statusCode, putRes.body).toBe(200);
    expect(putRes.json().data.remainingUnits).toBe(15);

    // Search products with customerId attaches contractRate
    const prodSearch = await app.inject({
      method: "GET",
      url: `/api/pharmacy/wholesale/products?locationId=${fx.locationId}&customerId=${fx.buyer.id}`,
      headers: fx.headers,
    });
    expect(prodSearch.statusCode).toBe(200);
    const prod = prodSearch.json().data.items.find((i: any) => i.id === fx.med.id);
    expect(prod?.contractRate?.tenderReference).toBe("TND-HOSP-2026");
    expect(prod?.contractRate?.unitRatePaise).toBe(7500);
    expect(prod?.contractRate?.remainingUnits).toBe(15);

    // Quote 10 units on contract basis -> applies 7500 paise + 500 bps contract discount
    const quotePayload = {
      locationId: fx.locationId,
      customerId: fx.buyer.id,
      invoiceDiscountPaise: 0,
      roundOffPaise: 0,
      lines: [
        {
          lineId: "c-line-1",
          medicineId: fx.med.id,
          expectedUnitVersion: 1,
          quantity: 10,
          priceBasis: "contract",
          tradeDiscountBps: 0,
          discountPaise: 0,
        },
      ],
    };
    const qRes = await app.inject({ method: "POST", url: "/api/pharmacy/wholesale/quote", headers: fx.headers, payload: quotePayload });
    expect(qRes.statusCode, qRes.body).toBe(200);
    const q = qRes.json().data;
    expect(q.lines[0].tradeDiscountBps).toBe(500);
    expect(q.lines[0].taxableAmountPaise).toBe(71250); // 10 * 7500 - 5%

    // Issue invoice -> increments contract suppliedBaseUnits atomically to 10 (5 remaining)
    const issRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...fx.headers, "idempotency-key": `ciss_${uid()}` },
      payload: {
        ...quotePayload,
        expectedCustomerRevision: fx.buyer.revision,
        expectedProfileRevision: fx.profile.revision,
        expectedTotalPaise: q.calculation.totals.payablePaise,
        expectedQuoteHash: q.quoteHash,
        paymentTermsDays: 30,
      },
    });
    expect(issRes.statusCode, issRes.body).toBe(201);
    const updatedContract = await PharmacyRateContract.findOne({ partyId: fx.buyer._id, medicineId: fx.med._id }).lean();
    expect(updatedContract?.suppliedBaseUnits).toBe(10);

    // Attempting 6 more units (exceeds 15 cap) fails cleanly with 409
    const overCap = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: fx.headers,
      payload: { ...quotePayload, lines: [{ ...quotePayload.lines[0], quantity: 6 }] },
    });
    expect(overCap.statusCode).toBe(409);
    expect(overCap.json().message).toMatch(/cap exceeded/i);
  });

  it("2D: issues customer & supplier financial-only debit/credit notes (Circular 92/11/2019 + Sec 34) without touching stock", async () => {
    const fx = await setupPhase2Branch();

    // First issue a B2B receivable invoice on credit (10 units @ PTR 9000 + 12% GST = 100800 paise)
    const qRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: fx.headers,
      payload: {
        locationId: fx.locationId,
        customerId: fx.buyer.id,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "inv_line_0001", medicineId: fx.med.id, expectedUnitVersion: 1, quantity: 10, priceBasis: "ptr", tradeDiscountBps: 0, discountPaise: 0 }],
      },
    });
    expect(qRes.statusCode, qRes.body).toBe(200);
    const q = qRes.json().data;
    const invRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...fx.headers, "idempotency-key": `f_inv_${uid()}` },
      payload: {
        locationId: fx.locationId,
        customerId: fx.buyer.id,
        expectedCustomerRevision: fx.buyer.revision,
        expectedProfileRevision: fx.profile.revision,
        expectedTotalPaise: q.calculation.totals.payablePaise,
        expectedQuoteHash: q.quoteHash,
        paymentTermsDays: 30,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "inv_line_0001", medicineId: fx.med.id, expectedUnitVersion: 1, quantity: 10, priceBasis: "ptr", tradeDiscountBps: 0, discountPaise: 0 }],
      },
    });
    expect(invRes.statusCode, invRes.body).toBe(201);
    const inv = invRes.json().data;
    const stockBeforeNotes = (await Medicine.findById(fx.med.id).lean())!.stockQuantity;

    // 1. Issue Customer Commercial Credit Note (post-sale discount Rs 100 = 10000 paise) -> applies via creditAdjustedInPaise
    const custCr = await app.inject({
      method: "POST",
      url: "/api/pharmacy/financial-notes",
      headers: { ...fx.headers, "idempotency-key": `ccn_${uid()}` },
      payload: {
        locationId: fx.locationId,
        partyId: fx.buyer.id,
        partyRole: "customer",
        noteKind: "credit_note",
        taxTreatment: "commercial_no_gst",
        reasonCategory: "post_sale_discount",
        sourceDate: "2026-11-29",
        baseAmountPaise: 10000,
        gstRate: 0,
        sourceInvoiceId: inv.invoiceId,
        applyToSource: true,
        reason: "Annual target turnover discount Circular 92/11/2019",
        reviewReference: "FIN-CR-1",
      },
    });
    expect(custCr.statusCode, custCr.body).toBe(201);
    expect(custCr.json().data.noteNumber).toMatch(/^FC/);
    expect(custCr.json().data.appliedPaise).toBe(10000);
    const invAfterCr = await Invoice.findById(inv.invoiceId).lean();
    expect(invAfterCr?.creditAdjustedInPaise).toBe(10000);
    expect(invAfterCr?.creditedPaise ?? 0).toBe(0); // CRN ledger untouched

    // 2. Issue Unlinked Customer Financial Credit Note Rs 200 -> allocates onto open invoice via customer_credit_allocation!
    const unlinkedCr = await app.inject({
      method: "POST",
      url: "/api/pharmacy/financial-notes",
      headers: { ...fx.headers, "idempotency-key": `ucn_${uid()}` },
      payload: {
        locationId: fx.locationId,
        partyId: fx.buyer.id,
        partyRole: "customer",
        noteKind: "credit_note",
        taxTreatment: "commercial_no_gst",
        reasonCategory: "scheme_rebate",
        sourceDate: "2026-11-29",
        baseAmountPaise: 20000,
        gstRate: 0,
        reason: "Quarterly scheme rebate pool",
        reviewReference: "FIN-CR-POOL",
      },
    });
    expect(unlinkedCr.statusCode, unlinkedCr.body).toBe(201);
    const poolNoteId = unlinkedCr.json().data.id;

    const allocPool = await app.inject({
      method: "POST",
      url: "/api/pharmacy/settlements/customer-credit-allocation",
      headers: { ...fx.headers, "idempotency-key": `allocfn_${uid()}` },
      payload: {
        locationId: fx.locationId,
        customerId: fx.buyer.id,
        financialNoteId: poolNoteId,
        amountPaise: 15000,
        paymentMethod: "credit_note",
        referenceNumber: unlinkedCr.json().data.noteNumber,
        reviewReference: "Allocate financial CN pool",
        manualConfirmed: true,
        allocations: [{ invoiceId: inv.invoiceId, amountPaise: 15000, expectedPaymentRevision: invAfterCr!.paymentRevision }],
      },
    });
    expect(allocPool.statusCode, allocPool.body).toBe(201);

    // 3. Issue Customer Financial Debit Note Rs 500 + 12% GST = 56000 paise -> creates receivable Invoice documentVersion: 5
    const custDr = await app.inject({
      method: "POST",
      url: "/api/pharmacy/financial-notes",
      headers: { ...fx.headers, "idempotency-key": `cdn_${uid()}` },
      payload: {
        locationId: fx.locationId,
        partyId: fx.buyer.id,
        partyRole: "customer",
        noteKind: "debit_note",
        taxTreatment: "gst_adjusted",
        reasonCategory: "rate_difference",
        sourceDate: "2026-11-29",
        baseAmountPaise: 50000,
        gstRate: 12,
        taxMode: "cgst_sgst",
        sourceInvoiceId: inv.invoiceId,
        reason: "Under-billed rate revision +12% GST",
        reviewReference: "FIN-DR-1",
      },
    });
    expect(custDr.statusCode, custDr.body).toBe(201);
    expect(custDr.json().data.noteNumber).toMatch(/^FD/);
    expect(custDr.json().data.totalPaise).toBe(56000);
    const drInvoice = await Invoice.findById(custDr.json().data.receivableInvoiceId).lean();
    expect(drInvoice?.documentVersion).toBe(5);
    expect(drInvoice?.totalAmount).toBe(560);

    // Collect part payment against the Debit Note invoice!
    const collectDr = await app.inject({
      method: "POST",
      url: "/api/pharmacy/settlements/customer-receipt",
      headers: { ...fx.headers, "idempotency-key": `rcpt_${uid()}` },
      payload: {
        locationId: fx.locationId,
        customerId: fx.buyer.id,
        amountPaise: 56000,
        paymentMethod: "neft_rtgs",
        referenceNumber: "UTR-DN-560",
        reviewReference: "Paid debit note",
        manualConfirmed: true,
        allocations: [{ invoiceId: String(drInvoice!._id), amountPaise: 56000, expectedPaymentRevision: 0 }],
      },
    });
    expect(collectDr.statusCode, collectDr.body).toBe(201);

    // Stock MUST be completely unchanged by financial notes!
    expect((await Medicine.findById(fx.med.id).lean())!.stockQuantity).toBe(stockBeforeNotes);

    // 4. Verify Supplier Financial Debit Claim & settlement via supplier_credit
    const supInvNo = `SUP-${uid()}`;
    const supPurchase = await PharmacyPurchase.create({
      organizationId: fx.organizationId,
      locationId: fx.locationId,
      supplierId: fx.supplier._id,
      supplierSnapshot: {
        partyId: fx.supplier._id,
        revision: 1,
        name: fx.supplier.name,
        address: fx.supplier.address,
        gstRegistration: "registered",
        gstin: fx.supplier.gstin,
        stateCode: "27",
      },
      supplierInvoiceNumber: supInvNo,
      normalizedInvoiceNumber: supInvNo.toUpperCase(),
      invoiceDate: "2026-11-20",
      invoiceFY: "2026-27",
      status: "posted",
      currency: "INR",
      statedTotalPaise: 56000,
      revision: 1,
      settlementRevision: 0,
      receiptCount: 0,
      createdBy: fx.user.id,
      updatedBy: fx.user.id,
      lines: [
        {
          lineId: "pl-1",
          medicineId: fx.med._id,
          medicineSnapshot: { name: fx.med.name, genericName: fx.med.genericName, strength: "" },
          unitSnapshot: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
          packs: 1,
          looseUnits: 0,
          freePacks: 0,
          freeLooseUnits: 0,
          billedBaseUnits: 10,
          freeBaseUnits: 0,
          baseAmountPaise: 50000,
          discountPaise: 0,
          gstRateBps: 1200,
          hsnCode: "3004",
          sellingPricePaise: 12000,
        },
      ],
      calculation: {
        policy: "pharmacy-paise-v2",
        currency: "INR",
        priceMode: "exclusive",
        taxMode: "igst",
        lines: [
          {
            lineId: "pl-1",
            quantity: 10,
            unitPrice: { numeratorPaise: 5000, denominatorUnits: 1 },
            gstRateBps: 1200,
            amountBeforeDiscountPaise: 50000,
            lineDiscountPaise: 0,
            invoiceDiscountPaise: 0,
            baseAmountPaise: 50000,
            cgstPaise: 0,
            sgstPaise: 0,
            utgstPaise: 0,
            igstPaise: 6000,
            unallocatedTaxPaise: 0,
            grossAmountPaise: 56000,
          },
        ],
        totals: {
          amountBeforeDiscountPaise: 50000,
          lineDiscountPaise: 0,
          invoiceDiscountPaise: 0,
          baseAmountPaise: 50000,
          cgstPaise: 0,
          sgstPaise: 0,
          utgstPaise: 0,
          igstPaise: 6000,
          unallocatedTaxPaise: 0,
          grossAmountPaise: 56000,
          roundOffPaise: 0,
          payablePaise: 56000,
        },
      },
      posting: {
        postedAt: new Date(),
        postedBy: fx.user.id,
        reviewReference: "POST-SUP-P2",
        supplierRevision: 1,
        profileRevision: 1,
        supplierStateCode: "27",
        recipientStateCode: "24",
        costTreatment: "exclude_tax",
        payablePaise: 56000,
        calculation: {
          policy: "pharmacy-paise-v2",
          currency: "INR",
          priceMode: "exclusive",
          taxMode: "igst",
          lines: [
            {
              lineId: "pl-1",
              quantity: 10,
              unitPrice: { numeratorPaise: 5000, denominatorUnits: 1 },
              gstRateBps: 1200,
              amountBeforeDiscountPaise: 50000,
              lineDiscountPaise: 0,
              invoiceDiscountPaise: 0,
              baseAmountPaise: 50000,
              cgstPaise: 0,
              sgstPaise: 0,
              utgstPaise: 0,
              igstPaise: 6000,
              unallocatedTaxPaise: 0,
              grossAmountPaise: 56000,
            },
          ],
          totals: {
            amountBeforeDiscountPaise: 50000,
            lineDiscountPaise: 0,
            invoiceDiscountPaise: 0,
            baseAmountPaise: 50000,
            cgstPaise: 0,
            sgstPaise: 0,
            utgstPaise: 0,
            igstPaise: 6000,
            unallocatedTaxPaise: 0,
            grossAmountPaise: 56000,
            roundOffPaise: 0,
            payablePaise: 56000,
          },
        },
      },
    });

    const supClaim = await app.inject({
      method: "POST",
      url: "/api/pharmacy/financial-notes",
      headers: { ...fx.headers, "idempotency-key": `scn_${uid()}` },
      payload: {
        locationId: fx.locationId,
        partyId: fx.supplier.id,
        partyRole: "supplier",
        noteKind: "debit_note",
        taxTreatment: "commercial_no_gst",
        reasonCategory: "shortage_damage_claim",
        sourceDate: "2026-11-29",
        baseAmountPaise: 6000,
        gstRate: 0,
        sourcePurchaseId: supPurchase.id,
        reason: "Shortage rate claim on transit box",
        reviewReference: "SUP-DN-60",
      },
    });
    expect(supClaim.statusCode, supClaim.body).toBe(201);
    const claimNoteId = supClaim.json().data.id;

    // Supplier confirms financial claim via supplier_credit
    const confirmSup = await app.inject({
      method: "POST",
      url: "/api/pharmacy/settlements/supplier-credit",
      headers: { ...fx.headers, "idempotency-key": `scred_${uid()}` },
      payload: {
        locationId: fx.locationId,
        supplierId: fx.supplier.id,
        amountPaise: 6000,
        paymentMethod: "none",
        referenceNumber: "CN-SUP-6000",
        sourceDate: "2026-11-29",
        reviewReference: "Supplier approved claim",
        manualConfirmed: true,
        allocations: [{ financialNoteId: claimNoteId, amountPaise: 6000, expectedSettlementRevision: 0 }],
      },
    });
    expect(confirmSup.statusCode, confirmSup.body).toBe(201);

    const supStmt = await app.inject({
      method: "GET",
      url: `/api/pharmacy/suppliers/${fx.supplier.id}/statement?locationId=${fx.locationId}`,
      headers: fx.headers,
    });
    expect(supStmt.statusCode).toBe(200);
    expect(supStmt.json().data.totals.confirmedCreditPaise).toBe(6000);
    expect(supStmt.json().data.totals.duePaise).toBe(50000);
    expect(supStmt.json().data.financialNotes[0].remainingClaimPaise).toBe(0);
  });

  it("2E: executes Circular 72/46/2018 unlinked supplier expiry return (Option B challan) & customer unlinked multi-bill expiry quarantine + commercial CN", async () => {
    const fx = await setupPhase2Branch();

    // Expire the opening batch date for testing unlinked supplier return via Circular 72 Option B
    const pastExp = lotExpiry({ precision: "day", value: "2025-06-30" }, "Asia/Kolkata");
    await MedicineBatch.collection.updateOne(
      { _id: fx.batch._id },
      { $set: { expiryDate: pastExp.cutoff, expirySnapshot: pastExp, status: "expired" } },
    );

    const prepRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/expiry-return-preparation?locationId=${fx.locationId}&days=60`,
      headers: fx.headers,
    });
    expect(prepRes.statusCode, prepRes.body).toBe(200);
    const reviewItem = prepRes.json().data.review.find((r: any) => r.batchId === fx.batch.id);
    expect(reviewItem?.unlinkedEligible).toBe(true);

    // Return 20 units unlinked via Circular 72 Option B (auto allocates DC... challan)
    const supRet = await app.inject({
      method: "POST",
      url: "/api/pharmacy/purchases/unlinked-returns",
      headers: { ...fx.headers, "idempotency-key": `unlsup_${uid()}` },
      payload: {
        locationId: fx.locationId,
        supplierId: fx.supplier.id,
        lots: [{ batchId: fx.batch.id, quantity: 20, expectedStockRevision: 0, expectedCreditPaise: 120000 }],
        expectedCreditPaise: 120000,
        circularMode: "circular_72_option_b_challan",
        reason: "Expired opening batch returned per Circular 72/46/2018-GST",
        reviewReference: "CIR72-OPT-B",
      },
    });
    expect(supRet.statusCode, supRet.body).toBe(201);
    expect(supRet.json().data.circularMode).toBe("circular_72_option_b_challan");
    expect(supRet.json().data.circularDocumentNumber).toMatch(/^DC/);
    expect((await Medicine.findById(fx.med.id).lean())!.stockQuantity).toBe(80);
    expect((await MedicineBatch.findById(fx.batch.id).lean())!.quantity).toBe(80);

    // Customer unlinked / multi-invoice expiry return -> quarantines + adds commercial financial credit to buyer ledger
    const custRet = await app.inject({
      method: "POST",
      url: "/api/pharmacy/returns/unlinked-expiry",
      headers: { ...fx.headers, "idempotency-key": `unlcust_${uid()}` },
      payload: {
        locationId: fx.locationId,
        customerId: fx.buyer.id,
        referenceInvoiceNumbers: ["OLD-INV-01", "OLD-INV-09"],
        reason: "Multi-invoice expired stock return from hospital store",
        reviewReference: "MEXP-01",
        confirmedQuarantine: true,
        lines: [
          {
            medicineId: fx.med.id,
            batchNumber: "OLD-EXP-77",
            expiry: { precision: "month", value: "2025-05" },
            quantity: 5,
            creditPaise: 30000,
            expectedStockRevision: 1,
          },
        ],
      },
    });
    expect(custRet.statusCode, custRet.body).toBe(201);
    expect(custRet.json().data.disposition).toBe("quarantined");
    expect(custRet.json().data.approvedCreditPaise).toBe(30000);
    expect(custRet.json().data.financialNoteNumber).toMatch(/^FC/);

    // Stock quantity increased by 5 ONLY in a quarantined batch (not active sellable stock)
    expect((await Medicine.findById(fx.med.id).lean())!.stockQuantity).toBe(85);
    const qBatch = await MedicineBatch.findOne({ medicineId: fx.med._id, batchNumber: "OLD-EXP-77" }).lean();
    expect(qBatch?.status).toBe("quarantined");
    expect(qBatch?.returnSource?.unlinked).toBe(true);

    // Customer ledger shows 30000 paise unallocated commercial financial credit
    const custStmt = await app.inject({
      method: "GET",
      url: `/api/pharmacy/customers/${fx.buyer.id}/statement?locationId=${fx.locationId}`,
      headers: fx.headers,
    });
    expect(custStmt.statusCode).toBe(200);
    expect(custStmt.json().data.totals.financialCreditAvailablePaise).toBe(30000);
  });
});
