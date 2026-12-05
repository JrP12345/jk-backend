import crypto from "node:crypto";
import mongoose from "mongoose";
import { beforeAll, describe, expect, it } from "vitest";
import { app } from "../index.ts";
import { Location } from "../models/Location.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { Organization } from "../models/Organization.ts";
import { PharmacyGlobalProduct } from "../models/PharmacyGlobalProduct.ts";
import { PharmacyItcEntry } from "../models/PharmacyItcEntry.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyPurchase } from "../models/PharmacyPurchase.ts";
import { PharmacyPurchaseOrder } from "../models/PharmacyPurchaseOrder.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { Role } from "../models/Role.ts";
import { User } from "../models/User.ts";
import { createAuthSession } from "../utilities/helpers.ts";
import { parseGs1Qr } from "../utilities/gs1QrParser.ts";
import { invoiceExtractionProjection } from "../services/PharmacyInvoiceExtractionService.ts";

const uid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);

beforeAll(async () => {
  await app.ready();
  await Promise.all(Object.values(mongoose.models).map(m => m.init()));
});

async function setupOrg(name = "Phase 4 Pharmacy Org", gstin = "24AABCU9603R1ZM") {
  const organizationId = (
    await Organization.create({ name, city: "Ahmedabad", countryCode: "IN", currency: "INR" })
  ).id;
  const locationId = (
    await Location.create({
      organizationId,
      name: `${name} Main`,
      city: "Ahmedabad",
      facilityType: "pharmacy",
      pharmacyCapability: { enabled: true, retailEnabled: true, wholesaleEnabled: true, inventoryMode: "tracked", revision: 1 },
    })
  ).id;

  const permissions = [
    "MANAGE_ORGANIZATION",
    "MANAGE_MEDICINES",
    "MANAGE_PHARMACY_INVENTORY",
    "PHARMACY_VIEW_PURCHASES",
    "PHARMACY_MANAGE_PURCHASES",
    "PHARMACY_RECEIVE_STOCK",
    "PHARMACY_VIEW_COST",
    "PHARMACY_VIEW_WHOLESALE",
    "PHARMACY_MANAGE_WHOLESALE_PARTIES",
    "PHARMACY_MANAGE_CATALOG",
  ];
  const roleName = `p4_role_${uid()}`;
  await Role.create({ organizationId, name: roleName, permissions });
  const user = await User.create({
    name: "Phase4 Tester",
    email: `p4_${uid()}@example.com`,
    role: roleName,
  });
  await OrgMember.create({ organizationId, userId: user.id, role: roleName, locationAccess: { mode: "all", locationIds: [] } });
  const session = await createAuthSession({
    id: user.id,
    role: roleName,
    email: user.email!,
    organization_id: organizationId,
  });

  await PharmacyTaxProfile.create({
    organizationId,
    locationId,
    registration: "regular",
    legalName: name,
    gstin,
    stateCode: gstin.slice(0, 2),
    address: "100 MG Road",
    city: "Ahmedabad",
    pincode: "380001",
    drugLicenceNumbers: ["GJ-AMD-20B-001"],
    wholesaleDrugLicenceNumbers: ["GJ-AMD-20B-002"],
    drugLicences: [
      { formType: "20", number: "GJ-AMD-20-001", validUntil: "2099-12-31", stateCode: gstin.slice(0, 2), status: "active" },
      { formType: "21", number: "GJ-AMD-21-001", validUntil: "2099-12-31", stateCode: gstin.slice(0, 2), status: "active" },
      { formType: "20B", number: "GJ-AMD-20B-002", validUntil: "2099-12-31", stateCode: gstin.slice(0, 2), status: "active" },
      { formType: "21B", number: "GJ-AMD-21B-002", validUntil: "2099-12-31", stateCode: gstin.slice(0, 2), status: "active" },
    ],
    authorisedSignatory: "Phase 4 Signatory",
    reviewReference: "REV-P4-1",
    minimumHsnDigits: 6,
    electronicReportingRequired: false,
    pricesIncludeTax: true,
    confirmedAt: new Date(),
    confirmedBy: user._id,
    revision: 1,
  });

  const supplier = await PharmacyParty.create({
    organizationId,
    locationIds: [locationId],
    name: "Sunrise Pharma Distributors",
    normalizedName: "sunrise pharma distributors",
    kinds: ["supplier"],
    address: "200 Pharma Hub",
    city: "Ahmedabad",
    stateCode: "24",
    gstRegistration: "registered",
    gstin: "24AABCS1429B1Z5",
    licence: { number: "GJ-20B-999", validUntil: "2029-12-31", formType: "20B_21B" },
    revision: 1,
    createdBy: user._id,
    updatedBy: user._id,
  });

  const medicine = await Medicine.create({
    locationId,
    name: `Amoxicillin 500 ${uid()}`,
    genericName: "Amoxicillin",
    category: "tablet",
    price: 120,
    gstRate: 12,
    hsnCode: "30041010",
    stockQuantity: 0,
    unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
  });

  return { organizationId, locationId, userId: user.id, token: session.accessToken, supplierId: supplier.id, medicineId: medicine.id };
}

describe("Phase 4 Pharmacy Workflows", () => {
  it("4A: inward delivery challan receives stock once and reconciles to a posted invoice without duplicating stock", async () => {
    const ctx = await setupOrg("Phase 4A Org");
    const auth = { authorization: `Bearer ${ctx.token}` };

    const request = {
      method: "POST" as const,
      url: "/api/pharmacy/inward-challans",
      headers: { ...auth, "idempotency-key": `ic_${uid()}` },
      payload: {
        locationId: ctx.locationId,
        supplierId: ctx.supplierId,
        challanNumber: "DC-2026-01",
        challanDate: "2026-11-29",
        lines: [
          {
            medicineId: ctx.medicineId,
            batchNumber: "B-CHALLAN-1",
            expiry: { precision: "month", value: "2028-06" },
            gs1Qr: "(01)08901234567890(10)B-CHALLAN-1(17)280600(21)SCAN-001",
            packs: 5,
            looseUnits: 0,
            costTotalPaise: 50000,
            sellingPricePaise: 12000,
            mrpPaise: 15000,
          },
        ],
      },
    };
    const mismatched = structuredClone(request);
    mismatched.payload.lines[0].batchNumber = "WRONG-BATCH";
    expect((await app.inject(mismatched)).statusCode).toBe(400);
    const challanRes = await app.inject(request);
    expect(challanRes.statusCode).toBe(201);
    const challanId = challanRes.json().data.id;
    const replay = await app.inject(request);
    expect(replay.json().data).toMatchObject({ id: challanId, replayed: true });
    const list = await app.inject({
      method: "GET",
      url: `/api/pharmacy/inward-challans?locationId=${ctx.locationId}`,
      headers: auth,
    });
    expect(list.statusCode).toBe(200);
    expect(list.json().data.items[0].lines[0].gs1Scan).toEqual({
      rawQr: request.payload.lines[0].gs1Qr,
      gtin: "08901234567890",
      serial: "SCAN-001",
    });

    const medAfterChallan = await Medicine.findById(ctx.medicineId).lean();
    expect(medAfterChallan?.stockQuantity).toBe(50);

    const purchase = await PharmacyPurchase.create({
      organizationId: ctx.organizationId,
      locationId: ctx.locationId,
      supplierId: ctx.supplierId,
      supplierSnapshot: {
        partyId: ctx.supplierId,
        revision: 1,
        name: "Sunrise Pharma Distributors",
        address: "200 Pharma Hub",
        stateCode: "24",
        gstRegistration: "registered",
        gstin: "24AABCS1429B1Z5",
      },
      supplierInvoiceNumber: "INV-2026-100",
      normalizedInvoiceNumber: "INV2026100",
      invoiceDate: "2026-11-29",
      invoiceFY: "2026-27",
      currency: "INR",
      statedTotalPaise: 56000,
      status: "posted",
      revision: 1,
      lines: [
        {
          lineId: "l1",
          medicineId: ctx.medicineId,
          medicineSnapshot: { name: "Amoxicillin 500" },
          unitSnapshot: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
          packs: 5,
          looseUnits: 0,
          freePacks: 0,
          freeLooseUnits: 0,
          billedBaseUnits: 50,
          freeBaseUnits: 0,
          baseAmountPaise: 50000,
          discountPaise: 0,
          gstRateBps: 1200,
          hsnCode: "30041010",
          sellingPricePaise: 12000,
        },
      ],
      createdBy: ctx.userId,
      updatedBy: ctx.userId,
    });

    const recRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/inward-challans/${challanId}/reconcile`,
      headers: auth,
      payload: {
        locationId: ctx.locationId,
        purchaseId: purchase.id,
        expectedChallanRevision: 0,
      },
    });
    expect(recRes.statusCode).toBe(200);
    expect(recRes.json().data.status).toBe("reconciled");

    const medAfterReconcile = await Medicine.findById(ctx.medicineId).lean();
    expect(medAfterReconcile?.stockQuantity).toBe(50);
  });

  it("4B: ITC register records eligible purchases, sample reversals, GSTR-2B match, and OCR freeQuantity", async () => {
    const ctx = await setupOrg("Phase 4B Org");
    const auth = { authorization: `Bearer ${ctx.token}` };

    const draftRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/purchases",
      headers: { ...auth, "idempotency-key": `draft_${uid()}` },
      payload: {
        locationId: ctx.locationId,
        supplierId: ctx.supplierId,
        expectedSupplierRevision: 1,
        supplierInvoiceNumber: "SUP-ITC-01",
        invoiceDate: "2026-11-29",
        statedTotalPaise: 11200,
        lines: [
          {
            lineId: "line_itc_01",
            medicineId: ctx.medicineId,
            expectedUnitVersion: 1,
            packs: 1,
            looseUnits: 0,
            freePacks: 0,
            freeLooseUnits: 0,
            baseAmountPaise: 10000,
            discountPaise: 0,
            gstRateBps: 1200,
            hsnCode: "30041010",
            sellingPricePaise: 12000,
          },
        ],
      },
    });
    expect(draftRes.statusCode).toBe(201);
    const purchaseId = draftRes.json().data.id;

    const postRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/purchases/${purchaseId}/post`,
      headers: { ...auth, "idempotency-key": `post_${uid()}` },
      payload: {
        locationId: ctx.locationId,
        expectedRevision: 0,
        expectedSupplierRevision: 1,
        supplierStateCode: "24",
        taxMode: "sgst",
        costTreatment: "exclude_tax",
        roundOffPaise: 0,
        reviewReference: "Verified against supplier bill",
      },
    });
    expect(postRes.statusCode).toBe(200);

    const sampleRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/itc/sample-reversal",
      headers: auth,
      payload: {
        locationId: ctx.locationId,
        taxablePaise: 2000,
        cgstPaise: 120,
        sgstPaise: 120,
        igstPaise: 0,
        reason: "Physician sample pack",
      },
    });
    expect(sampleRes.statusCode).toBe(201);

    const matchRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/itc/gstr2b-match",
      headers: auth,
      payload: {
        locationId: ctx.locationId,
        b2b: [
          {
            ctin: "24AABCS1429B1Z5",
            inv: [{ inum: "SUP-ITC-01", itms: [{ itm_det: { camt: 6, samt: 6, iamt: 0 } }] }],
          },
        ],
      },
    });
    expect(matchRes.statusCode).toBe(200);
    expect(matchRes.json().data.matched).toBe(1);

    const listRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/itc?locationId=${ctx.locationId}`,
      headers: auth,
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().data.summary.eligiblePaise).toBe(1200);
    expect(listRes.json().data.summary.reversedPaise).toBe(240);
    expect(listRes.json().data.summary.netItcPaise).toBe(960);

    const ocr = invoiceExtractionProjection({
      documents: [
        {
          fields: {
            VendorName: { content: "Sunrise" },
            InvoiceId: { content: "INV-1" },
            InvoiceDate: { content: "2026-11-29" },
            InvoiceTotal: { content: "1000" },
            Items: {
              valueArray: [
                { valueObject: { Description: { content: "Amox" }, Quantity: { content: "10+2" } }, confidence: 0.95 },
              ],
            },
          },
        },
      ],
    });
    expect(ocr.rows[0].quantity).toBe("10");
    expect(ocr.rows[0].freeQuantity).toBe("2");
  });

  it("4C: parses CDSCO Rule 96 GS1 QR and quarantines cold-chain excursion batches", async () => {
    const hri = parseGs1Qr("(01)08901234567890(10)BATCH96(17)280630(21)SER007");
    expect(hri.gtin).toBe("08901234567890");
    expect(hri.batchNumber).toBe("BATCH96");
    expect(hri.expiry).toEqual({ precision: "day", value: "2028-06-30" });
    expect(hri.serial).toBe("SER007");

    const fnc1 = parseGs1Qr("010890123456789010LOT22\x1d1727120021SN88");
    expect(fnc1.gtin).toBe("08901234567890");
    expect(fnc1.batchNumber).toBe("LOT22");
    expect(fnc1.expiry).toEqual({ precision: "month", value: "2027-12" });
    expect(fnc1.serial).toBe("SN88");

    const ctx = await setupOrg("Phase 4C Org");
    const auth = { authorization: `Bearer ${ctx.token}` };
    const batch = await MedicineBatch.create({
      organizationId: ctx.organizationId,
      locationId: ctx.locationId,
      medicineId: ctx.medicineId,
      batchNumber: "INS-01",
      expiryDate: new Date("2028-06-30"),
      quantity: 10,
      sellingPrice: 120,
      purchaseCost: 100,
      receiptKind: "receipt",
      status: "active",
    });

    const excRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/batches/${batch.id}/cold-chain-excursion`,
      headers: auth,
      payload: {
        locationId: ctx.locationId,
        temperatureCelsius: 14.5,
        minAllowedCelsius: 2,
        maxAllowedCelsius: 8,
        notes: "Fridge door ajar 45 mins",
      },
    });
    expect(excRes.statusCode).toBe(200);
    expect(excRes.json().data.outOfRange).toBe(true);
    expect(excRes.json().data.status).toBe("quarantined");
  });

  it("4D: links Ekavyu B2B partner orgs with strict tenant isolation and inherits global catalogue tax/units", async () => {
    const buyer = await setupOrg("Buyer Pharmacy Org", "24AABCB1111B1Z1");
    const supplier = await setupOrg("Supplier Wholesale Org", "24AABCS2222B1Z2");
    const bystander = await setupOrg("Bystander Org", "24AABCB3333B1Z3");

    const linkRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/partner-links",
      headers: { authorization: `Bearer ${buyer.token}` },
      payload: {
        locationId: buyer.locationId,
        partyId: buyer.supplierId,
        targetOrganizationId: supplier.organizationId,
        targetLocationId: supplier.locationId,
        action: "accept",
      },
    });
    expect(linkRes.statusCode).toBe(200);
    expect(linkRes.json().data.partnerLinkStatus).toBe("active");

    const po = await PharmacyPurchaseOrder.create({
      organizationId: buyer.organizationId,
      locationId: buyer.locationId,
      supplierId: buyer.supplierId,
      supplierSnapshot: {
        partyId: buyer.supplierId,
        revision: 1,
        name: "Sunrise Pharma Distributors",
        address: "200 Pharma Hub",
        gstRegistration: "registered",
      },
      reference: `PO-${uid()}`,
      normalizedReference: `PO${uid()}`,
      buyerSnapshot: { name: "Buyer Pharmacy Org", branch: "Buyer Pharmacy Org Main" },
      state: "submitted",
      lines: [
        {
          lineId: "l1",
          medicineId: buyer.medicineId,
          medicineSnapshot: { name: "Amoxicillin 500" },
          unitSnapshot: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
          packs: 10,
          looseUnits: 0,
          quantity: 100,
        },
      ],
      createdBy: buyer.userId,
      updatedBy: buyer.userId,
    });

    const pushRequest = {
      method: "POST" as const,
      url: `/api/pharmacy/purchase-orders/${po.id}/push-to-partner`,
      headers: { authorization: `Bearer ${buyer.token}` },
      payload: { locationId: buyer.locationId },
    };
    await Location.updateOne({ _id: supplier.locationId }, { $set: { "pharmacyCapability.wholesaleEnabled": false } });
    const disabledPartner = await app.inject(pushRequest);
    expect(disabledPartner.statusCode, disabledPartner.body).toBe(409);
    expect(disabledPartner.body).toContain("not accepting wholesale orders");
    await Location.updateOne({ _id: supplier.locationId }, { $set: { "pharmacyCapability.wholesaleEnabled": true } });
    const pushRes = await app.inject(pushRequest);
    expect(pushRes.statusCode).toBe(201);

    const supplierQueue = await app.inject({
      method: "GET",
      url: `/api/pharmacy/wholesale/partner-orders?locationId=${supplier.locationId}`,
      headers: { authorization: `Bearer ${supplier.token}` },
    });
    expect(supplierQueue.statusCode).toBe(200);
    expect(supplierQueue.json().data.items.length).toBe(1);
    expect(supplierQueue.json().data.items[0].buyerOrderNumber).toBe(po.reference);

    const bystanderQueue = await app.inject({
      method: "GET",
      url: `/api/pharmacy/wholesale/partner-orders?locationId=${bystander.locationId}`,
      headers: { authorization: `Bearer ${bystander.token}` },
    });
    expect(bystanderQueue.statusCode).toBe(200);
    expect(bystanderQueue.json().data.items.length).toBe(0);

    const globalProd = await PharmacyGlobalProduct.create({
      provider: "reviewed",
      sourceId: `REV-${uid()}`,
      name: `Dolo 650 ${uid()}`,
      genericName: "Paracetamol 650mg",
      hsnCode: "30049099",
      gstRate: 12,
      taxClassification: "taxable",
      unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 15 },
      source: {
        release: "2026-11",
        reference: "CDCI",
        licenceSha256: "abc",
        reviewReference: "REV-1",
        fileSha256: "def",
        rowSha256: "ghi",
        importedAt: new Date(),
      },
    });

    const adoptRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/catalogue/global/${globalProd.id}/adopt`,
      headers: { authorization: `Bearer ${buyer.token}` },
      payload: {
        locationId: buyer.locationId,
        expectedRevision: 1,
        sellingPricePaise: 3000,
        category: "tablet",
        confirmedIdentity: true,
      },
    });
    expect(adoptRes.statusCode).toBe(200);
    expect(adoptRes.json().data.medicine.hsnCode).toBe("30049099");
    expect(adoptRes.json().data.medicine.gstRate).toBe(12);
    expect(adoptRes.json().data.medicine.unitDefinition.unitsPerPack).toBe(15);
  });
});
