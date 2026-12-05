import crypto from "node:crypto";
import mongoose from "mongoose";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { app } from "../index.ts";
import { Invoice } from "../models/Invoice.ts";
import { InvoiceCreditNote } from "../models/InvoiceCreditNote.ts";
import { Location } from "../models/Location.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { Organization } from "../models/Organization.ts";
import { PharmacyCashEvent } from "../models/PharmacyCashEvent.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { Role } from "../models/Role.ts";
import { User } from "../models/User.ts";
import { setIrpGspAdapterForTesting } from "../services/providers/IrpGspProvider.ts";
import { createAuthSession } from "../utilities/helpers.ts";
import { locationDateKey } from "../utilities/locationTime.ts";
import { setIrpQrVerificationPublicKeysForTesting } from "../utilities/pharmacyCompliance.ts";
import { lotExpiry } from "../utilities/pharmacyLot.ts";
import { PHARMACY_ROLE_PRESETS } from "../utilities/pharmacyPermissions.ts";
import { createTestIrpKeypair, signTestNicIrnEvidence } from "./helpers/eInvoiceTestSigner.ts";

const uid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);
const testE2eKeypair = createTestIrpKeypair();

beforeAll(async () => {
  await app.ready();
  await Promise.all(Object.values(mongoose.models).map(m => m.init()));
});

afterEach(() => {
  setIrpGspAdapterForTesting(null);
  setIrpQrVerificationPublicKeysForTesting(null);
});

async function createActor(organizationId: string, locationId: string, permissions: readonly string[]) {
  const role = `role_${uid()}`;
  await Role.create({ name: role, organizationId, permissions: [...permissions] });
  const user = await User.create({ name: "E2E Staff", email: `${uid()}@example.test`, role });
  await OrgMember.create({
    organizationId,
    userId: user.id,
    role,
    locationAccess: { mode: "selected", locationIds: [locationId] },
  });
  const session = await createAuthSession({ id: user.id, role, email: user.email!, organization_id: organizationId });
  return { user, headers: { authorization: `Bearer ${session.accessToken}` } };
}

async function createMedicineWithBatch(opts: {
  organizationId: string;
  locationId: string;
  actorId: string;
  name: string;
  hsnCode: string;
  gstRate: number;
  batchNumber: string;
  qty: number;
  costPaisePerUnit: number;
  ptrPaise: number;
  mrpPaise: number;
  schemes?: Array<{ label: string; buyQuantity: number; freeQuantity: number; unit: "base" | "pack"; active: boolean }>;
}) {
  const med = await Medicine.create({
    locationId: opts.locationId,
    name: opts.name,
    genericName: opts.name,
    manufacturer: "Cipla Ltd",
    price: opts.mrpPaise / 100,
    costPrice: opts.costPaisePerUnit / 100,
    wholesalePricing: {
      defaultRatePaise: opts.ptrPaise,
      ptrPaise: opts.ptrPaise,
      ptsPaise: opts.ptrPaise - 500,
      ...(opts.schemes ? { schemes: opts.schemes } : {}),
    },
    stockQuantity: opts.qty,
    stockRevision: 0,
    hsnCode: opts.hsnCode,
    gstRate: opts.gstRate,
    taxRevision: 1,
    taxClassification: {
      confirmedAt: new Date(),
      confirmedBy: opts.actorId,
      reviewReference: `TAX-${uid()}`,
      hsnCode: opts.hsnCode,
      unitCode: "TAB",
      gstRate: opts.gstRate,
      treatment: "taxable",
    },
    scheduleType: "general",
    dispensingRevision: 1,
    dispensingReview: {
      confirmedAt: new Date(),
      confirmedBy: opts.actorId,
      reviewReference: `DISP-${uid()}`,
      scheduleType: "general",
    },
    unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
  });

  const exp = lotExpiry({ precision: "day", value: "2029-12-31" }, "Asia/Kolkata");
  const batch = await MedicineBatch.create({
    organizationId: opts.organizationId,
    locationId: opts.locationId,
    medicineId: med._id,
    batchNumber: opts.batchNumber,
    expiryDate: exp.cutoff,
    expirySnapshot: exp,
    lotVersion: 1,
    receiptLineId: `rcpt_${uid()}`,
    receiptKind: "receipt",
    receivedAt: new Date(Date.now() - 86400000),
    receivedQuantity: opts.qty,
    quantity: opts.qty,
    costBasis: { totalPaise: opts.costPaisePerUnit * opts.qty, receivedBaseUnits: opts.qty, currency: "INR" },
    purchaseCost: opts.costPaisePerUnit / 100,
    mrp: opts.mrpPaise / 100,
    mrpPaise: opts.mrpPaise,
    sellingPrice: opts.ptrPaise / 100,
    sellingPricePaise: opts.ptrPaise,
    ptrPaise: opts.ptrPaise,
    ptsPaise: opts.ptrPaise - 500,
    hsnCode: opts.hsnCode,
    gstRate: opts.gstRate,
    unitSnapshot: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
    status: "active",
  });

  return { med, batch };
}

describe("Ekavyu wholesale pharmacy end-to-end operator journey audit", () => {
  it("runs complete operator flow from B2B buyer setup, schemes, challan/PDC, returns, CRN IRN, to GSTR-1 & Tally exports with RBAC & tenant guards", async () => {
    const organizationId = (await Organization.create({
      name: "Ekavyu Audit Pharma",
      city: "Ahmedabad",
      countryCode: "IN",
      currency: "INR",
    })).id;
    const locationId = (await Location.create({
      organizationId,
      name: "Main Wholesale Hub",
      city: "Ahmedabad",
      pharmacyCapability: { enabled: true, wholesaleEnabled: true, inventoryMode: "tracked", revision: 1 },
    })).id;

    // Cross-tenant attacker organization
    const otherOrgId = (await Organization.create({ name: "Foreign Org", city: "Pune", countryCode: "IN", currency: "INR" })).id;
    const otherLocId = (await Location.create({
      organizationId: otherOrgId,
      name: "Foreign Branch",
      city: "Pune",
      pharmacyCapability: { enabled: true, wholesaleEnabled: true, inventoryMode: "tracked", revision: 1 },
    })).id;
    const foreignActor = await createActor(otherOrgId, otherLocId, ["MANAGE_ORGANIZATION", "PHARMACY_SELL_WHOLESALE", "PHARMACY_VIEW_WHOLESALE"]);

    const wholesalePreset = PHARMACY_ROLE_PRESETS.find(p => p.name === "pharmacy_wholesale_operator")!;
    const operator = await createActor(organizationId, locationId, [...wholesalePreset.permissions]);
    const owner = await createActor(organizationId, locationId, [
      "MANAGE_ORGANIZATION",
      "MANAGE_MEDICINES",
      "PHARMACY_PURCHASE",
      "PHARMACY_VIEW_PURCHASES",
      "PHARMACY_VIEW_STOCK",
      "PHARMACY_VIEW_COST",
      "PHARMACY_VIEW_WHOLESALE",
      "PHARMACY_SELL_WHOLESALE",
      "PHARMACY_MANAGE_B2B_PARTIES",
      "PHARMACY_OVERRIDE_WHOLESALE_PRICE",
      "PHARMACY_OVERRIDE_CREDIT_POLICY",
      "PHARMACY_VIEW_SALES",
      "PHARMACY_COLLECT_PAYMENT",
      "PHARMACY_SETTLE_FINANCE",
      "PHARMACY_VIEW_SETTLEMENTS",
      "PHARMACY_VIEW_FINANCE",
      "PHARMACY_RETURN",
      "PHARMACY_APPROVE_RETURN",
      "PHARMACY_VIEW_REPORTS",
    ]);

    const profile = await PharmacyTaxProfile.create({
      organizationId,
      locationId,
      revision: 1,
      registration: "regular",
      legalName: "Ekavyu Pharma Wholesale LLP",
      address: "Sarkhej Industrial Estate",
      city: "Ahmedabad",
      pincode: "380015",
      stateCode: "24",
      gstin: "24AAACE1234F1Z5",
      drugLicenceNumbers: ["GJ-20-100"],
      wholesaleDrugLicenceNumbers: ["GJ-20B-200", "GJ-21B-201"],
      drugLicences: [
        { formType: "20", number: "GJ-20-100", validUntil: "2099-12-31", stateCode: "24", status: "active" },
        { formType: "21", number: "GJ-21-101", validUntil: "2099-12-31", stateCode: "24", status: "active" },
        { formType: "20B", number: "GJ-20B-200", validUntil: "2099-12-31", stateCode: "24", status: "active" },
        { formType: "21B", number: "GJ-21B-201", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      ],
      authorisedSignatory: "Jay Signatory",
      wholesaleAuthorisedSignatory: "Jay Wholesale",
      reviewReference: "REV-E2E-1",
      pricesIncludeTax: false,
      electronicReportingRequired: true,
      minimumHsnDigits: 4,
      complianceConfig: {
        eInvoiceMode: "manual_portal",
        turnoverTier: "10cr_and_above",
        enforceIrnBeforeDispatch: true,
        eWayBillEnabled: true,
        eWayBillMode: "manual_portal",
        eWayInterstateThresholdPaise: 5_000_000,
        eWayIntrastateThresholdPaise: 5_000_000,
        enforceEwbBeforeDispatch: true,
        requireDispatchComplianceOnIssue: false,
      },
      confirmedBy: owner.user.id,
      confirmedAt: new Date(),
    });

    // Existing supplier party managed by purchase role
    const supplier = await PharmacyParty.create({
      organizationId,
      locationIds: [locationId],
      kinds: ["supplier"],
      customerType: "retail",
      name: "Cipla Depot",
      normalizedName: "cipla depot",
      address: "Bhiwandi Hub",
      stateCode: "27",
      gstRegistration: "registered",
      gstin: "27AAACC1111F1Z2",
      licence: { number: "MH-20B-900", formType: "20B_21B", validUntil: "2099-12-31" },
      createdBy: owner.user.id,
      updatedBy: owner.user.id,
    });

    // 1) RBAC: Wholesale operator CAN register a B2B customer, CANNOT create/edit Suppliers
    const forbiddenSupplierRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/parties",
      headers: { ...operator.headers, "idempotency-key": `op_sup_${uid()}` },
      payload: {
        locationId,
        name: "Unauthorized Supplier",
        kinds: ["supplier"],
        address: "MG Road",
        stateCode: "24",
        gstRegistration: "unregistered",
        licence: { number: "GJ-20B-999" },
      },
    });
    expect(forbiddenSupplierRes.statusCode).toBe(403);

    const editExistingSupplierRes = await app.inject({
      method: "PUT",
      url: `/api/pharmacy/parties/${supplier.id}`,
      headers: operator.headers,
      payload: {
        locationId,
        locationIds: [locationId],
        expectedRevision: 0,
        archived: false,
        name: "Cipla Hacked",
        kinds: ["customer"],
        customerType: "distributor",
        address: "Bhiwandi Hub",
        stateCode: "27",
        gstRegistration: "registered",
        gstin: "27AAACC1111F1Z2",
        licence: { number: "MH-20B-900", formType: "20B_21B" },
      },
    });
    expect(editExistingSupplierRes.statusCode).toBe(403);

    const buyerCreateRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/parties",
      headers: { ...operator.headers, "idempotency-key": `buy_cr_${uid()}` },
      payload: {
        locationId,
        name: "Deccan Medico Distributors",
        kinds: ["customer"],
        customerType: "distributor",
        address: "Koti Pharma Market",
        city: "Hyderabad",
        pincode: "500001",
        stateCode: "36",
        shippingAddress: "Shamshabad Logistics Bay",
        shippingCity: "Hyderabad",
        shippingPincode: "501218",
        shippingStateCode: "36",
        phone: "9876543210",
        gstRegistration: "registered",
        gstin: "36AABCD4321E1Z7",
        licence: { number: "TS-20B-4455", formType: "20B_21B", validUntil: "2099-12-31", stateCode: "36" },
      },
    });
    expect(buyerCreateRes.statusCode, buyerCreateRes.body).toBe(201);
    const buyer = buyerCreateRes.json().data;
    expect(buyer.pincode).toBe("500001");

    // Configure credit policy by owner
    const creditPolicyRes = await app.inject({
      method: "PUT",
      url: `/api/pharmacy/parties/${buyer.id}`,
      headers: owner.headers,
      payload: {
        locationId,
        locationIds: [locationId],
        expectedRevision: buyer.revision,
        archived: false,
        name: buyer.name,
        kinds: ["customer"],
        customerType: "distributor",
        address: buyer.address,
        city: buyer.city,
        pincode: buyer.pincode,
        stateCode: buyer.stateCode,
        shippingAddress: buyer.shippingAddress,
        shippingCity: buyer.shippingCity,
        shippingPincode: buyer.shippingPincode,
        shippingStateCode: buyer.shippingStateCode,
        gstRegistration: "registered",
        gstin: buyer.gstin,
        licence: buyer.licence,
        creditPolicy: { limitPaise: 5_000_000, termsDays: 30, blockOverdue: true },
      },
    });
    expect(creditPolicyRes.statusCode, creditPolicyRes.body).toBe(200);
    const buyerUpdated = creditPolicyRes.json().data;

    // Seed mixed-HSN medicines: 12% GST (HSN 3004) with 10+2 scheme & 18% GST (HSN 2106)
    const itemA = await createMedicineWithBatch({
      organizationId,
      locationId,
      actorId: owner.user.id,
      name: "Azithromycin 500mg B2B",
      hsnCode: "3004",
      gstRate: 12,
      batchNumber: "AZM-101",
      qty: 100,
      costPaisePerUnit: 700,
      ptrPaise: 1000, // ₹10/tab => 10 tabs = ₹100
      mrpPaise: 1500,
      schemes: [{ label: "10+2", buyQuantity: 10, freeQuantity: 2, unit: "base", active: true }],
    });
    const itemB = await createMedicineWithBatch({
      organizationId,
      locationId,
      actorId: owner.user.id,
      name: "Immunoboost Protein Supplement",
      hsnCode: "2106",
      gstRate: 18,
      batchNumber: "PRO-202",
      qty: 50,
      costPaisePerUnit: 1200,
      ptrPaise: 2000, // ₹20/unit => 10 units = ₹200
      mrpPaise: 2600,
    });

    // Cross-tenant attacker blocked from product catalogue & customer statement
    const crossProducts = await app.inject({
      method: "GET",
      url: `/api/pharmacy/wholesale/products?locationId=${locationId}`,
      headers: foreignActor.headers,
    });
    expect([403, 404]).toContain(crossProducts.statusCode);
    const crossStatement = await app.inject({
      method: "GET",
      url: `/api/pharmacy/customers/${buyerUpdated.id}/statement?locationId=${locationId}`,
      headers: foreignActor.headers,
    });
    expect([403, 404]).toContain(crossStatement.statusCode);

    // 2) Operator checks Quote (no cost visibility for wholesale operator vs cost visibility for owner)
    const quotePayload = {
      locationId,
      customerId: buyerUpdated.id,
      invoiceDiscountPaise: 1000, // ₹10 doc-level discount
      roundOffPaise: -2,
      lines: [
        {
          lineId: "line_azm",
          medicineId: String(itemA.med._id),
          expectedUnitVersion: 1,
          packs: 1, // 10 billed tablets
          looseUnits: 0,
          priceBasis: "ptr",
          scheme: { mode: "configured", label: "10+2", buyQuantity: 10, freeQuantity: 2, unit: "base" },
          batchAllocations: [{ batchId: String(itemA.batch._id), quantity: 12 }],
        },
        {
          lineId: "line_pro",
          medicineId: String(itemB.med._id),
          expectedUnitVersion: 1,
          packs: 1, // 10 billed units
          looseUnits: 0,
          priceBasis: "ptr",
          batchAllocations: [{ batchId: String(itemB.batch._id), quantity: 10 }],
        },
      ],
    };

    const opQuoteRes = await app.inject({ method: "POST", url: "/api/pharmacy/wholesale/quote", headers: operator.headers, payload: quotePayload });
    expect(opQuoteRes.statusCode, opQuoteRes.body).toBe(200);
    expect(opQuoteRes.json().data.costVisibility).toBe(false);
    expect(opQuoteRes.json().data.lines[0].effectiveCostPaise).toBeUndefined();

    const ownerQuoteRes = await app.inject({ method: "POST", url: "/api/pharmacy/wholesale/quote", headers: owner.headers, payload: quotePayload });
    expect(ownerQuoteRes.statusCode, ownerQuoteRes.body).toBe(200);
    const q = ownerQuoteRes.json().data;
    expect(q.costVisibility).toBe(true);
    expect(q.calculation.taxMode).toBe("igst");
    // Item A before invoice discount: ₹100.00 (10000p), Item B: ₹200.00 (20000p). Doc discount ₹10 (1000p) -> Taxable ₹290.00 (29000p)
    expect(q.calculation.totals.baseAmountPaise).toBe(29000);
    // Item A free scheme 12 units * ₹7 = ₹84 COGS (8400p)
    expect(q.lines[0].billedQuantity).toBe(10);
    expect(q.lines[0].freeQuantity).toBe(2);
    expect(q.lines[0].effectiveCostPaise).toBe(8400);

    // Issue direct B2B invoice with partial NEFT payment + balance on credit
    const issueKey = `e2e_iss_${uid()}`;
    const issueRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...operator.headers, "idempotency-key": issueKey },
      payload: {
        ...quotePayload,
        expectedCustomerRevision: buyerUpdated.revision,
        expectedProfileRevision: profile.revision,
        expectedInventoryMode: "tracked",
        expectedTotalPaise: q.calculation.totals.payablePaise,
        lines: quotePayload.lines.map(l => ({ ...l, expectedStockRevision: 0 })),
        payment: {
          locationId,
          expectedPaymentRevision: 0,
          expectedBalancePaise: q.calculation.totals.payablePaise,
          cashTenderedPaise: 0,
          manualConfirmed: true,
          entries: [{ componentId: "comp_neft_1", amountPaise: 10000, paymentMethod: "neft_rtgs", referenceNumber: "UTR998877" }],
        },
      },
    });
    expect(issueRes.statusCode, issueRes.body).toBe(201);
    const inv1 = issueRes.json().data;
    expect(inv1.status).toBe("partially_paid");
    expect(inv1.balanceDuePaise).toBe(q.calculation.totals.payablePaise - 10000);

    // Verify stock deducted: Item A 100 - 12 = 88, Item B 50 - 10 = 40
    expect((await Medicine.findById(itemA.med._id).lean())!.stockQuantity).toBe(88);
    expect((await Medicine.findById(itemB.med._id).lean())!.stockQuantity).toBe(40);

    // Update dispatch Ship-To address & PIN -> verify NIC JSON includes ShipDtls AND ValDtls.Discount == 0 (no double discount!)
    const dispUpdate = await app.inject({
      method: "PUT",
      url: `/api/pharmacy/wholesale/invoices/${inv1.invoiceId}/dispatch`,
      headers: operator.headers,
      payload: {
        locationId,
        expectedDispatchRevision: 0,
        mode: "delivery",
        status: "packed",
        shippingAddress: "Warehouse 9 MedPark",
        shippingCity: "Warangal",
        shippingPinCode: "506001",
        shippingStateCode: "36",
        transportMode: "road",
        vehicleNo: "TS09AB1234",
        distanceKm: 150,
        packageCount: 2,
      },
    });
    expect(dispUpdate.statusCode, dispUpdate.body).toBe(200);

    const nicInvRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/wholesale/invoices/${inv1.invoiceId}/e-invoice/json?locationId=${locationId}`,
      headers: operator.headers,
    });
    expect(nicInvRes.statusCode, nicInvRes.body).toBe(200);
    const nicPayload = nicInvRes.json().data.payload;
    expect(nicPayload.ShipDtls.Pin).toBe(506001);
    expect(nicPayload.ValDtls.Discount).toBe(0);
    expect(nicPayload.ValDtls.AssVal).toBe(290);
    expect(
      Math.round((nicPayload.ItemList as any[]).reduce((s, l) => s + l.AssAmt, 0) * 100),
    ).toBe(29000);
    expect(
      Math.round((nicPayload.ValDtls.AssVal + nicPayload.ValDtls.IgstVal + nicPayload.ValDtls.RndOffAmt) * 100),
    ).toBe(q.calculation.totals.payablePaise);

    // Record verified manual IRN & verify PDFs
    setIrpQrVerificationPublicKeysForTesting([testE2eKeypair.publicKeyPem]);
    const inv1Doc = await Invoice.findById(inv1.invoiceId).lean();
    const signedInv1 = signTestNicIrnEvidence({
      privateKeyPem: testE2eKeypair.privateKeyPem,
      sellerGstin: String(inv1Doc!.supplierGstin || inv1Doc!.taxDocument?.issuer?.gstin),
      buyerGstin: String(inv1Doc!.customerGstin || inv1Doc!.taxDocument?.recipient?.gstin),
      docType: "INV",
      docNo: inv1Doc!.invoiceNumber,
      issuedAt: inv1Doc!.issuedAt!,
      totalValuePaise: Number(inv1Doc!.calculation?.totals?.payablePaise ?? Math.round((inv1Doc!.totalAmount || 0) * 100)),
      ackNo: "112233445566",
      ackDt: "2026-11-29 10:30:00",
    });
    const manualIrnRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${inv1.invoiceId}/e-invoice/manual`,
      headers: { ...operator.headers, "idempotency-key": `mirn_${uid()}` },
      payload: { locationId, ...signedInv1 },
    });
    expect(manualIrnRes.statusCode, manualIrnRes.body).toBe(200);
    expect(manualIrnRes.json().data.eInvoice.status).toBe("irn_generated");

    const invPdfRes = await app.inject({ method: "GET", url: `/api/pharmacy/wholesale/invoices/${inv1.invoiceId}/pdf?locationId=${locationId}`, headers: operator.headers });
    expect(invPdfRes.statusCode).toBe(200);
    expect(invPdfRes.headers["content-type"]).toContain("application/pdf");

    const packPdfRes = await app.inject({ method: "GET", url: `/api/pharmacy/wholesale/invoices/${inv1.invoiceId}/dispatch-pdf?locationId=${locationId}&type=packing`, headers: operator.headers });
    expect(packPdfRes.statusCode).toBe(200);

    // 3) Rule 55 Delivery Challan + PDC conversion without duplicate stock deduction
    const challanRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/challans",
      headers: { ...operator.headers, "idempotency-key": `chl_${uid()}` },
      payload: {
        locationId,
        customerId: buyerUpdated.id,
        expectedCustomerRevision: buyerUpdated.revision,
        expectedProfileRevision: profile.revision,
        movementReason: "sale_on_approval",
        lines: [
          {
            lineId: "challan_line_1",
            medicineId: String(itemA.med._id),
            expectedUnitVersion: 1,
            packs: 1,
            looseUnits: 0,
            priceBasis: "ptr",
            scheme: { mode: "configured", label: "10+2", buyQuantity: 10, freeQuantity: 2, unit: "base" },
          },
        ],
      },
    });
    expect(challanRes.statusCode, challanRes.body).toBe(201);
    const challan = challanRes.json().data;
    expect((await Medicine.findById(itemA.med._id).lean())!.stockQuantity).toBe(76); // 88 - 12

    const convertRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/challans/${challan.id}/convert`,
      headers: { ...operator.headers, "idempotency-key": `conv_${uid()}` },
      payload: {
        locationId,
        expectedChallanRevision: challan.revision,
        expectedProfileRevision: profile.revision,
        expectedCustomerRevision: buyerUpdated.revision,
        includeDocument: true,
        postDatedCheque: {
          referenceNumber: "PDC-778899",
          chequeDate: "2026-12-20",
          bankName: "HDFC Bank",
          amountPaise: challan.totals.payablePaise,
          manualConfirmed: true,
        },
      },
    });
    expect(convertRes.statusCode, convertRes.body).toBe(201);
    const convInv = convertRes.json().data;
    expect((await Medicine.findById(itemA.med._id).lean())!.stockQuantity).toBe(76); // unchanged!
    expect(convInv.document.items[0].scheme?.label).toBe("10+2");

    // PDC persisted cleanly on challan conversion
    const pdcEvent = await PharmacyCashEvent.findOne({ organizationId, locationId, kind: "customer_pdc", invoiceId: convInv.invoiceId }).lean();
    expect(pdcEvent).toBeTruthy();
    expect(pdcEvent!.amountPaise).toBe(challan.totals.payablePaise);

    // Concurrent second conversion attempt rejected
    const dupConvertRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/challans/${challan.id}/convert`,
      headers: { ...operator.headers, "idempotency-key": `conv2_${uid()}` },
      payload: {
        locationId,
        expectedChallanRevision: challan.revision,
        expectedProfileRevision: profile.revision,
        expectedCustomerRevision: buyerUpdated.revision,
      },
    });
    expect(dupConvertRes.statusCode).toBe(409);

    // 4) Mixed-HSN Partial Return on Invoice 1 (12% Azm unopened restocked + 18% Protein damaged quarantined) + NIC CRN JSON
    const retSrcRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/invoices/${inv1.invoiceId}/return-source?locationId=${locationId}`,
      headers: owner.headers,
    });
    expect(retSrcRes.statusCode, retSrcRes.body).toBe(200);
    const retSrc = retSrcRes.json().data;
    const srcAzm = retSrc.lines.find((l: any) => l.description.includes("Azithromycin"));
    const srcPro = retSrc.lines.find((l: any) => l.description.includes("Immunoboost"));

    const retReqLines = [
      {
        sourceLineId: srcAzm.sourceLineId,
        sourceBatchId: srcAzm.sourceBatchId,
        quantity: 6,
        billedQuantity: 5,
        freeQuantity: 1,
        condition: "unopened",
        disposition: "restock",
      },
      {
        sourceLineId: srcPro.sourceLineId,
        sourceBatchId: srcPro.sourceBatchId,
        quantity: 2,
        condition: "damaged",
        disposition: "quarantined",
      },
    ];
    const retQuoteRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/invoices/${inv1.invoiceId}/returns/quote`,
      headers: owner.headers,
      payload: {
        locationId,
        noteKind: "gst_credit_note",
        reason: "Partial transit damage and excess strip return",
        reviewReference: "RET-E2E-1",
        confirmedQuarantine: true,
        confirmedInspection: true,
        lines: retReqLines,
      },
    });
    expect(retQuoteRes.statusCode, retQuoteRes.body).toBe(200);
    const retPostRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/invoices/${inv1.invoiceId}/returns`,
      headers: { ...owner.headers, "idempotency-key": `ret_${uid()}` },
      payload: retQuoteRes.json().data.issueInput,
    });
    expect(retPostRes.statusCode, retPostRes.body).toBe(201);
    const retData = retPostRes.json().data;

    // Restock adds 6 active units to Azithromycin (76 -> 82); Quarantine adds 2 quarantined units to aggregate (40 -> 42 total, batch quarantined)
    expect((await Medicine.findById(itemA.med._id).lean())!.stockQuantity).toBe(82);
    expect((await Medicine.findById(itemB.med._id).lean())!.stockQuantity).toBe(42);
    expect(
      await MedicineBatch.exists({ medicineId: itemB.med._id, status: "quarantined", quantity: 2 }),
    ).toBeTruthy();

    // Verify Credit Note NIC JSON preserves multi-HSN (3004 & 2106) and exact GST rates (12% & 18%), NOT hardcoded 3004!
    const crnJsonRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/returns/credit-notes/${retData.creditNoteId}/e-invoice/json?locationId=${locationId}`,
      headers: owner.headers,
    });
    expect(crnJsonRes.statusCode, crnJsonRes.body).toBe(200);
    const crnPayload = crnJsonRes.json().data.payload;
    expect(crnPayload.ItemList).toHaveLength(2);
    expect(crnPayload.ItemList[0]).toMatchObject({ HsnCd: "3004", Qty: 5, FreeQty: 1, GstRt: 12 });
    expect(crnPayload.ItemList[1]).toMatchObject({ HsnCd: "2106", Qty: 2, GstRt: 18 });

    const crnDoc = await InvoiceCreditNote.findById(retData.creditNoteId).lean();
    const signedCrn = signTestNicIrnEvidence({
      privateKeyPem: testE2eKeypair.privateKeyPem,
      sellerGstin: String(inv1Doc!.supplierGstin || inv1Doc!.taxDocument?.issuer?.gstin),
      buyerGstin: String(inv1Doc!.customerGstin || inv1Doc!.taxDocument?.recipient?.gstin),
      docType: "CRN",
      docNo: crnDoc!.creditNoteNumber,
      issuedAt: crnDoc!.issuedAt,
      totalValuePaise: crnDoc!.payablePaise,
      ackNo: "7788990011",
      ackDt: "2026-11-29 11:00:00",
    });
    const crnManualRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/returns/credit-notes/${retData.creditNoteId}/e-invoice/manual`,
      headers: { ...owner.headers, "idempotency-key": `cmirn_${uid()}` },
      payload: { locationId, ...signedCrn },
    });
    expect(crnManualRes.statusCode, crnManualRes.body).toBe(200);

    // 5) Create & Cancel IRN on a 3rd invoice -> verify GSTR-1 excludes IRN-cancelled invoice from Table 4 while counting in Table 13!
    const currentItemA = await Medicine.findById(itemA.med._id).lean();
    const inv3Quote = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: operator.headers,
      payload: {
        locationId,
        customerId: buyerUpdated.id,
        lines: [{ lineId: "inv3_line_1", medicineId: String(itemA.med._id), expectedUnitVersion: 1, packs: 1, looseUnits: 0, priceBasis: "ptr" }],
      },
    });
    expect(inv3Quote.statusCode, inv3Quote.body).toBe(200);
    const inv3Issue = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/invoices",
      headers: { ...operator.headers, "idempotency-key": `iss3_${uid()}` },
      payload: {
        locationId,
        customerId: buyerUpdated.id,
        expectedCustomerRevision: buyerUpdated.revision,
        expectedProfileRevision: profile.revision,
        expectedInventoryMode: "tracked",
        expectedTotalPaise: inv3Quote.json().data.calculation.totals.payablePaise,
        lines: [{ lineId: "inv3_line_1", medicineId: String(itemA.med._id), expectedUnitVersion: 1, expectedStockRevision: currentItemA!.stockRevision, packs: 1, looseUnits: 0, priceBasis: "ptr" }],
      },
    });
    expect(inv3Issue.statusCode, inv3Issue.body).toBe(201);
    const inv3 = inv3Issue.json().data;
    const inv3Doc = await Invoice.findById(inv3.invoiceId).lean();
    const signedInv3 = signTestNicIrnEvidence({
      privateKeyPem: testE2eKeypair.privateKeyPem,
      sellerGstin: String(inv3Doc!.supplierGstin || inv3Doc!.taxDocument?.issuer?.gstin),
      buyerGstin: String(inv3Doc!.customerGstin || inv3Doc!.taxDocument?.recipient?.gstin),
      docType: "INV",
      docNo: inv3Doc!.invoiceNumber,
      issuedAt: inv3Doc!.issuedAt!,
      totalValuePaise: Number(inv3Doc!.calculation?.totals?.payablePaise ?? Math.round((inv3Doc!.totalAmount || 0) * 100)),
      ackNo: "9988776655",
      ackDt: new Date(Date.now() - 60_000).toISOString(),
    });
    await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${inv3.invoiceId}/e-invoice/manual`,
      headers: { ...operator.headers, "idempotency-key": `mirn3_${uid()}` },
      payload: { locationId, ...signedInv3 },
    });
    const cancelIrn3 = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/invoices/${inv3.invoiceId}/e-invoice/cancel`,
      headers: operator.headers,
      payload: { locationId, cancelReasonCode: "2", cancelRemarks: "Data entry mistake cancelled on portal", manualPortalConfirmed: true },
    });
    expect(cancelIrn3.statusCode, cancelIrn3.body).toBe(200);

    // GSTR-1 review -> complete -> GSTR-1 JSON export & Tally XML
    const todayKey = locationDateKey(new Date(), "Asia/Kolkata");
    const b2bComplete = await app.inject({
      method: "GET",
      url: `/api/pharmacy/reports/gstr1_b2b/complete?locationId=${locationId}&startDate=${todayKey}&endDate=${todayKey}`,
      headers: owner.headers,
    });
    expect(b2bComplete.statusCode, b2bComplete.body).toBe(200);
    const b2bPage = b2bComplete.json().data;
    expect(b2bPage.rows).toHaveLength(2); // inv1 + convInv; inv3 IRN-cancelled is excluded!
    expect(b2bPage.rows.find((r: any) => r.id === inv1.invoiceId)?.ewayIrn).toContain(signedInv1.irn);

    const gstr1Export = await app.inject({
      method: "POST",
      url: "/api/pharmacy/reports/gstr1/json-export",
      headers: owner.headers,
      payload: { kind: "gstr1_b2b", filters: { locationId, startDate: todayKey, endDate: todayKey, expectedDigest: b2bPage.digest } },
    });
    expect(gstr1Export.statusCode, gstr1Export.body).toBe(200);
    const gstr1Json = JSON.parse(gstr1Export.body);
    expect(gstr1Json.b2b[0].inv).toHaveLength(2);
    expect(gstr1Json.cdnr[0].nt).toHaveLength(1);
    expect(gstr1Json.hsn.hsn_b2b).toHaveLength(2);
    expect(gstr1Json.doc_issue.doc_det[0].docs[0].cancel).toBe(1); // IRN-cancelled invoice counted in Table 13!

    // Tally Prime XML B2B Sales + Credit Note reconciliation check
    const tallyB2b = await app.inject({
      method: "POST",
      url: "/api/pharmacy/reports/gstr1_b2b/accounting-export",
      headers: owner.headers,
      payload: {
        filters: { locationId, startDate: todayKey, endDate: todayKey, expectedDigest: b2bPage.digest },
        ledgers: {
          receivable: "Trade Debtors",
          sales: "Wholesale Pharma Sales",
          cgst: "Output CGST",
          sgst: "Output SGST",
          utgst: "Output UTGST",
          igst: "Output IGST",
          rounding: "Round Off",
        },
        options: { partyByName: true },
      },
    });
    expect(tallyB2b.statusCode, tallyB2b.body).toBe(200);
    expect(tallyB2b.body).toContain("<PARTYLEDGERNAME>Deccan Medico Distributors</PARTYLEDGERNAME>");
    expect(tallyB2b.body).toContain(`<VOUCHERNUMBER>${inv1.invoiceNumber}</VOUCHERNUMBER>`);
    expect(tallyB2b.body).not.toContain(inv3.invoiceNumber);

    // Consolidated customer statement includes invoices, credit note & PDC
    const stmtRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/customers/${buyerUpdated.id}/statement?locationId=${locationId}&startDate=${todayKey}&endDate=${todayKey}`,
      headers: operator.headers,
    });
    expect(stmtRes.statusCode, stmtRes.body).toBe(200);
    const stmt = stmtRes.json().data;
    expect(stmt.creditSummary.pendingPdcPaise).toBe(challan.totals.payablePaise);
    expect(stmt.creditNotes).toHaveLength(1);
    expect(await Invoice.countDocuments({ organizationId, locationId, documentVersion: 4 })).toBe(3);
  });
});
