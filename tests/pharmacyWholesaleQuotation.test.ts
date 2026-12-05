import crypto from "node:crypto";
import mongoose from "mongoose";
import { beforeAll, describe, expect, it } from "vitest";
import { app } from "../index.ts";
import { Organization } from "../models/Organization.ts";
import { Location } from "../models/Location.ts";
import { User } from "../models/User.ts";
import { Role } from "../models/Role.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { createAuthSession } from "../utilities/helpers.ts";
import { lotExpiry } from "../utilities/pharmacyLot.ts";

const key = () => crypto.randomUUID();
beforeAll(async () => {
  await app.ready();
  await Promise.all(Object.values(mongoose.models).map(model => model.init()));
});

async function createActor(
  organizationId: string,
  locationId: string,
  permissions: string[],
) {
  const role = `role_${key()}`;
  await Role.create({ name: role, organizationId, permissions });
  const user = await User.create({ name: "Wholesale User", email: `${key()}@example.test`, role });
  await OrgMember.create({ organizationId, userId: user.id, role, locationAccess: { mode: "selected", locationIds: [locationId] } });
  const session = await createAuthSession({ id: user.id, role, email: user.email!, organization_id: organizationId });
  return { user, headers: { authorization: `Bearer ${session.accessToken}` } };
}

async function setupWholesaleFixture(sellerStateCode = "24", sellerGstin = "24AAACE1234F1Z5") {
  const organizationId = (await Organization.create({ name: "Ekavyu Wholesale Org", city: "Ahmedabad", countryCode: "IN", currency: "INR" })).id;
  const locationId = (await Location.create({
    organizationId,
    name: "Wholesale Hub",
    city: "Ahmedabad",
    pharmacyCapability: { enabled: true, wholesaleEnabled: true, inventoryMode: "tracked", revision: 1 },
  })).id;

  const owner = await createActor(organizationId, locationId, ["MANAGE_ORGANIZATION", "MANAGE_MEDICINES"]);
  const wholesaleNoCost = await createActor(organizationId, locationId, ["PHARMACY_VIEW_WHOLESALE", "PHARMACY_SELL_WHOLESALE", "PHARMACY_VIEW_STOCK"]);
  const wholesaleWithOverrideNoCost = await createActor(organizationId, locationId, ["PHARMACY_SELL_WHOLESALE", "PHARMACY_OVERRIDE_WHOLESALE_PRICE"]);
  const retailCashier = await createActor(organizationId, locationId, ["PHARMACY_SELL"]);

  await PharmacyTaxProfile.create({
    organizationId,
    locationId,
    revision: 1,
    registration: "regular",
    legalName: "Ekavyu Distributors Pvt Ltd",
    address: "SG Highway, Ahmedabad",
    stateCode: sellerStateCode,
    gstin: sellerGstin,
    drugLicenceNumbers: ["GJ-20-100"],
    wholesaleDrugLicenceNumbers: ["GJ-20B-200", "GJ-21B-201"],
    drugLicences: [
      { formType: "20", number: "GJ-20-100", validUntil: "2099-12-31", stateCode: sellerStateCode, status: "active" },
      { formType: "21", number: "GJ-21-101", validUntil: "2099-12-31", stateCode: sellerStateCode, status: "active" },
      { formType: "20B", number: "GJ-20B-200", validUntil: "2099-12-31", stateCode: sellerStateCode, status: "active" },
      { formType: "21B", number: "GJ-21B-201", validUntil: "2099-12-31", stateCode: sellerStateCode, status: "active" },
    ],
    authorisedSignatory: "Jay Prajapati",
    reviewReference: "REV-WHL-1",
    pricesIncludeTax: false,
    electronicReportingRequired: false,
    minimumHsnDigits: 4,
    confirmedBy: owner.user.id,
    confirmedAt: new Date(),
  });

  const expiry = lotExpiry({ precision: "day", value: "2099-12-31" }, "Asia/Kolkata");

  // Med A: 12% GST, strip of 10 tablets, PTR=1000 paise/tab (10 Rs), PTS=900 paise/tab, Default=950, MRP=1500, Cost=700/tab
  const medA = await Medicine.create({
    locationId,
    name: "Cefixime 200mg",
    genericName: "Cefixime",
    price: 15,
    costPrice: 7,
    wholesalePricing: { defaultRatePaise: 950, ptrPaise: 1000, ptsPaise: 900 },
    stockQuantity: 100,
    stockRevision: 1,
    hsnCode: "3004",
    gstRate: 12,
    taxRevision: 1,
    taxClassification: { confirmedAt: new Date(), confirmedBy: owner.user.id, reviewReference: "TAX-1", hsnCode: "3004", unitCode: "TAB", gstRate: 12, treatment: "taxable" },
    scheduleType: "schedule_h",
    dispensingRevision: 1,
    dispensingReview: { confirmedAt: new Date(), confirmedBy: owner.user.id, reviewReference: "DISP-1", scheduleType: "schedule_h" },
    unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
  });
  await MedicineBatch.create({
    organizationId,
    locationId,
    medicineId: medA._id,
    batchNumber: "LOT-CEF-01",
    expiryDate: expiry.cutoff,
    expirySnapshot: expiry,
    lotVersion: 1,
    receiptLineId: `line_${key()}`,
    receiptKind: "receipt",
    receivedAt: new Date(),
    receivedQuantity: 100,
    quantity: 100,
    costBasis: { totalPaise: 70000, receivedBaseUnits: 100, currency: "INR" },
    purchaseCost: 7,
    sellingPrice: 14,
    sellingPricePaise: 1400,
    mrp: 15,
    mrpPaise: 1500,
    ptrPaise: 1000,
    ptsPaise: 900,
    hsnCode: "3004",
    gstRate: 12,
    unitSnapshot: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
  });

  // Med B: 0% exempt product, odd-paise test on Med C: 5% GST, PTR=333 paise
  const medB = await Medicine.create({
    locationId,
    name: "IV Saline Exempt",
    genericName: "Sodium Chloride",
    price: 50,
    costPrice: 20,
    wholesalePricing: { defaultRatePaise: 2500, ptrPaise: 2600, ptsPaise: 2400 },
    stockQuantity: 50,
    stockRevision: 1,
    hsnCode: "3004",
    gstRate: 0,
    taxRevision: 1,
    taxClassification: { confirmedAt: new Date(), confirmedBy: owner.user.id, reviewReference: "TAX-2", hsnCode: "3004", unitCode: "BTL", gstRate: 0, treatment: "exempt" },
    scheduleType: "general",
    dispensingRevision: 1,
    dispensingReview: { confirmedAt: new Date(), confirmedBy: owner.user.id, reviewReference: "DISP-2", scheduleType: "general" },
    unitDefinition: { version: 1, baseUnit: "piece", packUnit: "box", unitsPerPack: 5 },
  });
  await MedicineBatch.create({
    organizationId,
    locationId,
    medicineId: medB._id,
    batchNumber: "LOT-SAL-01",
    expiryDate: expiry.cutoff,
    expirySnapshot: expiry,
    lotVersion: 1,
    receiptLineId: `line_${key()}`,
    receiptKind: "receipt",
    receivedAt: new Date(),
    receivedQuantity: 50,
    quantity: 50,
    costBasis: { totalPaise: 100000, receivedBaseUnits: 50, currency: "INR" },
    purchaseCost: 20,
    sellingPrice: 40,
    sellingPricePaise: 4000,
    mrp: 50,
    mrpPaise: 5000,
    ptrPaise: 2600,
    ptsPaise: 2400,
    hsnCode: "3004",
    gstRate: 0,
    unitSnapshot: { version: 1, baseUnit: "piece", packUnit: "box", unitsPerPack: 5 },
  });

  // Med C: 5% GST for odd-paise half-up rounding checks (e.g. 510 paise * 5% = 25.5 -> 26 paise tax -> 13 CGST + 13 SGST; or 5% on 500 paise = 25 paise -> 12 CGST + 13 SGST)
  const medC = await Medicine.create({
    locationId,
    name: "Calcium 5% GST",
    genericName: "Calcium Carbonate",
    price: 10,
    costPrice: 3,
    wholesalePricing: { defaultRatePaise: 500, ptrPaise: 510, ptsPaise: 480 },
    stockQuantity: 40,
    stockRevision: 1,
    hsnCode: "3004",
    gstRate: 5,
    taxRevision: 1,
    taxClassification: { confirmedAt: new Date(), confirmedBy: owner.user.id, reviewReference: "TAX-3", hsnCode: "3004", unitCode: "TAB", gstRate: 5, treatment: "taxable" },
    scheduleType: "general",
    dispensingRevision: 1,
    dispensingReview: { confirmedAt: new Date(), confirmedBy: owner.user.id, reviewReference: "DISP-3", scheduleType: "general" },
    unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
  });
  await MedicineBatch.create({
    organizationId,
    locationId,
    medicineId: medC._id,
    batchNumber: "LOT-CAL-01",
    expiryDate: expiry.cutoff,
    expirySnapshot: expiry,
    lotVersion: 1,
    receiptLineId: `line_${key()}`,
    receiptKind: "receipt",
    receivedAt: new Date(),
    receivedQuantity: 40,
    quantity: 40,
    costBasis: { totalPaise: 12000, receivedBaseUnits: 40, currency: "INR" },
    purchaseCost: 3,
    sellingPrice: 8,
    sellingPricePaise: 800,
    mrp: 10,
    mrpPaise: 1000,
    ptrPaise: 510,
    ptsPaise: 480,
    hsnCode: "3004",
    gstRate: 5,
    unitSnapshot: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
  });

  // Buyers
  const intraChemist = await PharmacyParty.create({
    organizationId, locationIds: [locationId], name: "Ahmedabad Chemist", normalizedName: "ahmedabad chemist",
    kinds: ["customer"], customerType: "chemist", address: "CG Road, Ahmedabad", stateCode: "24",
    gstRegistration: "registered", gstin: "24AABCA1111F1Z5",
    licence: { number: "GJ-20-500", validUntil: "2099-12-31", formType: "20_21", stateCode: "24" },
    revision: 0, createdBy: owner.user.id, updatedBy: owner.user.id,
  });

  const interDistributor = await PharmacyParty.create({
    organizationId, locationIds: [locationId], name: "Mumbai Distributor", normalizedName: "mumbai distributor",
    kinds: ["customer"], customerType: "distributor", address: "Andheri East, Mumbai", stateCode: "27",
    shippingAddress: "Gujarat Depot, Surat", shippingStateCode: "24",
    gstRegistration: "registered", gstin: "27AABCM2222F1Z5",
    licence: { number: "MH-20B-600", validUntil: "2099-12-31", formType: "20B_21B", stateCode: "24" },
    revision: 0, createdBy: owner.user.id, updatedBy: owner.user.id,
  });

  const retailParty = await PharmacyParty.create({
    organizationId, locationIds: [locationId], name: "Walk-in Registered GST", normalizedName: "walk-in registered gst",
    kinds: ["customer"], customerType: "retail", address: "Local St", stateCode: "24",
    gstRegistration: "registered", gstin: "24AABCR3333F1Z5",
    revision: 0, createdBy: owner.user.id, updatedBy: owner.user.id,
  });

  const expiredParty = await PharmacyParty.create({
    organizationId, locationIds: [locationId], name: "Expired Chemist", normalizedName: "expired chemist",
    kinds: ["customer"], customerType: "chemist", address: "Old St", stateCode: "24",
    gstRegistration: "registered", gstin: "24AABCE4444F1Z5",
    licence: { number: "GJ-OLD", validUntil: "2020-01-01", formType: "20_21" },
    revision: 0, createdBy: owner.user.id, updatedBy: owner.user.id,
  });

  return {
    organizationId, locationId, owner, wholesaleNoCost, wholesaleWithOverrideNoCost, retailCashier,
    medA, medB, medC, intraChemist, interDistributor, retailParty, expiredParty,
  };
}

describe("Pharmacy outbound B2B / wholesale pricing and GST quotation", () => {
  it("quotes intra-state mixed-GST wholesale with PTR/PTS/default, pack/loose units, trade discounts, and rounding", async () => {
    const f = await setupWholesaleFixture("24", "24AAACE1234F1Z5");

    // 1) Med A (12% GST): 2 strips + 3 tablets = 23 tablets, PTR = 1000 paise/tab -> base before = 23000 paise.
    //    5% trade discount (500 bps) = 1150 paise + 50 paise flat = 1200 paise discount -> net taxable = 21800 paise.
    //    12% GST = 2616 paise -> 1308 CGST + 1308 SGST -> line total = 24416 paise.
    // 2) Med B (0% GST exempt): 1 box (5 bottles), PTS = 2400 paise/btl -> base = 12000 -> 0 GST -> total = 12000.
    // 3) Med C (5% GST): 1 tablet at wholesale default = 500 paise -> 5% GST = 25 paise (odd paise: 12 CGST + 13 SGST) -> line total = 525.
    //    No invoice discount, roundOffPaise = -41 paise -> payable = 24416 + 12000 + 525 - 41 = 36900 paise (Rs 369.00).
    const res = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: f.owner.headers,
      payload: {
        locationId: f.locationId,
        customerId: f.intraChemist.id,
        roundOffPaise: -41,
        lines: [
          { lineId: "line_med_a_1", medicineId: f.medA.id, expectedUnitVersion: 1, packs: 2, looseUnits: 3, priceBasis: "ptr", tradeDiscountBps: 500, discountPaise: 50 },
          { lineId: "line_med_b_1", medicineId: f.medB.id, expectedUnitVersion: 1, packs: 1, looseUnits: 0, priceBasis: "pts" },
          { lineId: "line_med_c_1", medicineId: f.medC.id, expectedUnitVersion: 1, quantity: 1, priceBasis: "wholesale_default" },
        ],
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    const q = res.json().data;
    expect(q.channel).toBe("wholesale");
    expect(q.taxContext).toMatchObject({
      sellerStateCode: "24",
      buyerBillingStateCode: "24",
      placeOfSupplyStateCode: "24",
      supplyBasis: "billing_state",
      supplyType: "intra_state",
      taxMode: "sgst",
    });
    expect(q.lines[0]).toMatchObject({
      quantity: 23,
      packs: 2,
      looseUnits: 3,
      priceBasis: "ptr",
      amountBeforeDiscountPaise: 23000,
      lineDiscountPaise: 1200,
      taxableAmountPaise: 21800,
      cgstPaise: 1308,
      sgstPaise: 1308,
      utgstPaise: 0,
      igstPaise: 0,
      lineTotalPaise: 24416,
      effectiveCostPaise: 23 * 700, // 16100
      marginPaise: 21800 - 16100, // 5700
    });
    expect(q.lines[1]).toMatchObject({
      quantity: 5,
      priceBasis: "pts",
      taxableAmountPaise: 12000,
      cgstPaise: 0,
      sgstPaise: 0,
      lineTotalPaise: 12000,
    });
    expect(q.lines[2]).toMatchObject({
      quantity: 1,
      taxableAmountPaise: 500,
      cgstPaise: 12,
      sgstPaise: 13,
      lineTotalPaise: 525,
    });
    expect(q.calculation.totals).toMatchObject({
      baseAmountPaise: 34300,
      cgstPaise: 1320,
      sgstPaise: 1321,
      utgstPaise: 0,
      igstPaise: 0,
      lineDiscountPaise: 1200,
      invoiceDiscountPaise: 0,
      roundOffPaise: -41,
      payablePaise: 36900,
    });
    expect(q.costVisibility).toBe(true);
    expect(q.profitability.totalCostPaise).toBe(16100 + 10000 + 300); // 26400
    expect(q.profitability.totalMarginPaise).toBe(34300 - 26400); // 7900
  });

  it("switches Bill-To vs Ship-To Place of Supply between IGST and SGST, and supports UTGST territories", async () => {
    const f = await setupWholesaleFixture("24", "24AAACE1234F1Z5");

    // Mumbai Distributor has billing stateCode=27, shippingStateCode=24 (Gujarat Depot).
    // Default (using saved shippingStateCode=24) matches seller 24 -> intra_state CGST+SGST!
    const shipIntra = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: f.owner.headers,
      payload: {
        locationId: f.locationId,
        customerId: f.interDistributor.id,
        lines: [{ lineId: "line_pos_1", medicineId: f.medC.id, expectedUnitVersion: 1, quantity: 10, priceBasis: "ptr" }],
      },
    });
    expect(shipIntra.statusCode, shipIntra.body).toBe(200);
    expect(shipIntra.json().data.taxContext).toMatchObject({
      placeOfSupplyStateCode: "24",
      supplyBasis: "shipping_state",
      supplyType: "intra_state",
      taxMode: "sgst",
    });
    // 10 * 510 = 5100 paise -> 5% GST = 255 -> 127 CGST + 128 SGST
    expect(shipIntra.json().data.calculation.totals).toMatchObject({ cgstPaise: 127, sgstPaise: 128, igstPaise: 0, payablePaise: 5355 });

    // Overriding shippingStateCode to "27" (Maharashtra) for a buyer whose drug licence is in Gujarat ("24") is rejected (409)
    const unlicensedShipOverride = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: f.owner.headers,
      payload: {
        locationId: f.locationId,
        customerId: f.interDistributor.id,
        shippingStateCode: "27",
        invoiceDiscountPaise: 100,
        lines: [{ lineId: "line_pos_blocked", medicineId: f.medC.id, expectedUnitVersion: 1, quantity: 10, priceBasis: "ptr" }],
      },
    });
    expect(unlicensedShipOverride.statusCode, unlicensedShipOverride.body).toBe(409);

    // Inter-state IGST supply to a buyer licensed in Maharashtra ("27") -> IGST!
    // Plus invoiceDiscountPaise = 100 paise -> taxable = 5000 -> 5% IGST = 250 -> total = 5250
    const mhLicensedDistributor = await PharmacyParty.create({
      organizationId: f.organizationId,
      locationIds: [f.locationId],
      name: "Pune Licensed Wholesaler",
      normalizedName: "pune licensed wholesaler",
      kinds: ["customer"],
      customerType: "distributor",
      address: "Shivajinagar, Pune",
      stateCode: "27",
      gstRegistration: "registered",
      gstin: "27AABCP3333F1Z5",
      licence: { number: "MH-20B-601", validUntil: "2099-12-31", formType: "20B_21B", stateCode: "27" },
      revision: 0,
      createdBy: f.owner.user.id,
      updatedBy: f.owner.user.id,
    });
    const shipInter = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: f.owner.headers,
      payload: {
        locationId: f.locationId,
        customerId: mhLicensedDistributor.id,
        shippingStateCode: "27",
        invoiceDiscountPaise: 100,
        lines: [{ lineId: "line_pos_2", medicineId: f.medC.id, expectedUnitVersion: 1, quantity: 10, priceBasis: "ptr" }],
      },
    });
    expect(shipInter.statusCode, shipInter.body).toBe(200);
    expect(shipInter.json().data.taxContext).toMatchObject({
      placeOfSupplyStateCode: "27",
      supplyBasis: "shipping_state",
      supplyType: "inter_state",
      taxMode: "igst",
    });
    expect(shipInter.json().data.calculation.totals).toMatchObject({ baseAmountPaise: 5000, cgstPaise: 0, sgstPaise: 0, igstPaise: 250, payablePaise: 5250 });

    // UTGST: Chandigarh ("04") seller supplying intra-UT to Chandigarh buyer ("04") -> CGST + UTGST
    const ut = await setupWholesaleFixture("04", "04AAACE1234F1Z5");
    const utBuyer = await PharmacyParty.create({
      organizationId: ut.organizationId, locationIds: [ut.locationId], name: "Chandigarh Stockist", normalizedName: "chandigarh stockist",
      kinds: ["customer"], customerType: "stockist", address: "Sector 17, Chandigarh", stateCode: "04",
      gstRegistration: "registered", gstin: "04AABCS1111F1Z5",
      licence: { number: "CH-20B-11", validUntil: "2099-12-31", formType: "20B_21B", stateCode: "04" },
      revision: 0, createdBy: ut.owner.user.id, updatedBy: ut.owner.user.id,
    });
    const utRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: ut.owner.headers,
      payload: {
        locationId: ut.locationId,
        customerId: utBuyer.id,
        lines: [{ lineId: "line_ut_1", medicineId: ut.medC.id, expectedUnitVersion: 1, quantity: 1, priceBasis: "wholesale_default" }],
      },
    });
    expect(utRes.statusCode, utRes.body).toBe(200);
    expect(utRes.json().data.taxContext).toMatchObject({ supplyType: "intra_ut", taxMode: "utgst" });
    expect(utRes.json().data.calculation.totals).toMatchObject({ baseAmountPaise: 500, cgstPaise: 12, sgstPaise: 0, utgstPaise: 13, igstPaise: 0, payablePaise: 525 });
  });

  it("enforces manual rate override RBAC, hides cost/margin without viewCost, blocks ineligible buyers, and preserves retail GSTIN guard", async () => {
    const f = await setupWholesaleFixture("24", "24AAACE1234F1Z5");

    // 1) Retail cashier cannot access wholesale quote
    const deniedRetailUser = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: f.retailCashier.headers,
      payload: {
        locationId: f.locationId,
        customerId: f.intraChemist.id,
        lines: [{ lineId: "line_deny_1", medicineId: f.medA.id, expectedUnitVersion: 1, quantity: 1, priceBasis: "ptr" }],
      },
    });
    expect(deniedRetailUser.statusCode).toBe(403);

    // 2) Retail counter quote STILL blocks GSTIN buyer!
    const retailBlocked = await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales/quote",
      headers: f.owner.headers,
      payload: {
        locationId: f.locationId,
        customerId: f.intraChemist.id,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "line_ret_1", medicineId: f.medC.id, expectedUnitVersion: 1, quantity: 1, discountPaise: 0 }],
      },
    });
    expect(retailBlocked.statusCode).toBe(409);

    // 3) Operator WITHOUT viewCost gets no cost/margin fields; manual override without overrideWholesalePrice gets 403
    const productListNoCost = await app.inject({
      method: "GET",
      url: `/api/pharmacy/wholesale/products?locationId=${f.locationId}`,
      headers: f.wholesaleNoCost.headers,
    });
    expect(productListNoCost.statusCode).toBe(200);
    expect(productListNoCost.json().data.costVisibility).toBe(false);
    expect(productListNoCost.json().data.items[0]).not.toHaveProperty("effectiveCostPaise");

    const quoteNoCost = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: f.wholesaleNoCost.headers,
      payload: {
        locationId: f.locationId,
        customerId: f.intraChemist.id,
        lines: [{ lineId: "line_nocost_1", medicineId: f.medA.id, expectedUnitVersion: 1, quantity: 2, priceBasis: "ptr" }],
      },
    });
    expect(quoteNoCost.statusCode).toBe(200);
    expect(quoteNoCost.json().data.costVisibility).toBe(false);
    expect(quoteNoCost.json().data).not.toHaveProperty("profitability");
    expect(quoteNoCost.json().data.lines[0]).not.toHaveProperty("effectiveCostPaise");
    expect(quoteNoCost.json().data.lines[0]).not.toHaveProperty("marginPaise");

    const manualDenied = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: f.wholesaleNoCost.headers,
      payload: {
        locationId: f.locationId,
        customerId: f.intraChemist.id,
        lines: [{ lineId: "line_man_deny", medicineId: f.medA.id, expectedUnitVersion: 1, quantity: 2, priceBasis: "manual", manualUnitPricePaise: 850, overrideReason: "Volume deal" }],
      },
    });
    expect(manualDenied.statusCode).toBe(403);

    // 4) Authorised manual override (pack rate: Rs 85.00 per strip of 10 = 850 paise/tab; still hides cost because no viewCost!)
    const manualAllowed = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: f.wholesaleWithOverrideNoCost.headers,
      payload: {
        locationId: f.locationId,
        customerId: f.intraChemist.id,
        lines: [{ lineId: "line_man_ok", medicineId: f.medA.id, expectedUnitVersion: 1, packs: 1, looseUnits: 0, priceBasis: "manual", manualUnitPricePaise: 8500, rateUnit: "pack", overrideReason: "Negotiated pack rate" }],
      },
    });
    expect(manualAllowed.statusCode, manualAllowed.body).toBe(200);
    expect(manualAllowed.json().data.costVisibility).toBe(false);
    expect(manualAllowed.json().data.lines[0]).toMatchObject({
      quantity: 10,
      taxableAmountPaise: 8500,
      cgstPaise: 510,
      sgstPaise: 510,
      lineTotalPaise: 9520,
    });

    // 5) Reject retail customer or expired-licence buyer cleanly with 409
    for (const badCustomerId of [f.retailParty.id, f.expiredParty.id]) {
      const badRes = await app.inject({
        method: "POST",
        url: "/api/pharmacy/wholesale/quote",
        headers: f.owner.headers,
        payload: {
          locationId: f.locationId,
          customerId: badCustomerId,
          lines: [{ lineId: "line_bad_cust", medicineId: f.medA.id, expectedUnitVersion: 1, quantity: 1, priceBasis: "ptr" }],
        },
      });
      expect(badRes.statusCode).toBe(409);
    }

    // 6) Reject manual override exceeding MRP with tax (Med C MRP = 1000 paise; 980 * 1.05 = 1029 > 1000)
    const exceedsMrp = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: f.owner.headers,
      payload: {
        locationId: f.locationId,
        customerId: f.intraChemist.id,
        lines: [{ lineId: "line_over_mrp", medicineId: f.medC.id, expectedUnitVersion: 1, quantity: 1, priceBasis: "manual", manualUnitPricePaise: 980 }],
      },
    });
    expect(exceedsMrp.statusCode).toBe(409);
  });

  it("supports outbound trade schemes (10+2 at Rs 100, pack/base presets, configured schemes, manual free qty), full free-unit cost in margin, and billed-rate MRP cap", async () => {
    const f = await setupWholesaleFixture("24", "24AAACE1234F1Z5");

    // 1) Configure wholesale scheme on Med A via Medicine CRUD and verify product search surfaces active schemes
    const updateRes = await app.inject({
      method: "PUT",
      url: `/api/medicines/${f.medA.id}`,
      headers: f.owner.headers,
      payload: {
        wholesalePricing: {
          defaultRatePaise: 950,
          ptrPaise: 1000,
          ptsPaise: 900,
          schemes: [
            { label: "Launch 10+2", buyQuantity: 10, freeQuantity: 2, unit: "base", active: true },
            { label: "Paused 5+1", buyQuantity: 5, freeQuantity: 1, unit: "base", active: false },
          ],
        },
      },
    });
    expect(updateRes.statusCode, updateRes.body).toBe(200);

    const searchRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/wholesale/products?locationId=${f.locationId}&search=Cefixime`,
      headers: f.owner.headers,
    });
    expect(searchRes.statusCode).toBe(200);
    expect(searchRes.json().data.items[0].wholesalePricing.schemes).toEqual([
      { label: "Launch 10+2", buyQuantity: 10, freeQuantity: 2, unit: "base" },
    ]);

    // 2) Threshold violation: quoting only 5 billed against configured 10+2 rejects cleanly
    const belowThreshold = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: f.owner.headers,
      payload: {
        locationId: f.locationId,
        customerId: f.intraChemist.id,
        lines: [{
          lineId: "line_thresh_fail",
          medicineId: f.medA.id,
          expectedUnitVersion: 1,
          quantity: 5,
          priceBasis: "ptr",
          scheme: { mode: "configured", label: "Launch 10+2", buyQuantity: 10, freeQuantity: 2, unit: "base" },
        }],
      },
    });
    expect(belowThreshold.statusCode).toBe(409);

    // 3) Create Rs 100/unit wholesale product (300 stock) to verify canonical 10+2 @ Rs 100 = Rs 1,000 before discount/GST, 12 deducted
    const expiry = lotExpiry({ precision: "day", value: "2099-12-31" }, "Asia/Kolkata");
    const medRs100 = await Medicine.create({
      locationId: f.locationId,
      name: "Scheme Syrup 100",
      genericName: "Ambroxol",
      price: 200,
      costPrice: 60,
      wholesalePricing: {
        defaultRatePaise: 10000,
        ptrPaise: 10000,
        ptsPaise: 9000,
        schemes: [{ label: "Std 10+2", buyQuantity: 10, freeQuantity: 2, unit: "base", active: true }],
      },
      stockQuantity: 300,
      stockRevision: 1,
      hsnCode: "3004",
      gstRate: 12,
      taxRevision: 1,
      taxClassification: { confirmedAt: new Date(), confirmedBy: f.owner.user.id, reviewReference: "TAX-S100", hsnCode: "3004", unitCode: "TAB", gstRate: 12, treatment: "taxable" },
      scheduleType: "general",
      dispensingRevision: 1,
      dispensingReview: { confirmedAt: new Date(), confirmedBy: f.owner.user.id, reviewReference: "DISP-S100", scheduleType: "general" },
      unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
    });
    await MedicineBatch.create({
      organizationId: f.organizationId,
      locationId: f.locationId,
      medicineId: medRs100._id,
      batchNumber: "LOT-S100",
      expiryDate: expiry.cutoff,
      expirySnapshot: expiry,
      lotVersion: 1,
      receiptLineId: `line_${key()}`,
      receiptKind: "receipt",
      receivedAt: new Date(),
      receivedQuantity: 300,
      quantity: 300,
      costBasis: { totalPaise: 300 * 6000, receivedBaseUnits: 300, currency: "INR" },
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

    // Canonical example: 10+2 at Rs 100 (10000 paise) -> Rs 1,000.00 (100000 paise) before discount & GST, 12 units allocated, cost = 12 * 6000 = 72000
    const res102 = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: f.owner.headers,
      payload: {
        locationId: f.locationId,
        customerId: f.intraChemist.id,
        lines: [
          {
            lineId: "line_10_plus_2",
            medicineId: medRs100.id,
            expectedUnitVersion: 1,
            packs: 1,
            looseUnits: 0,
            priceBasis: "ptr",
            tradeDiscountBps: 1000,
            scheme: { mode: "configured", label: "Std 10+2", buyQuantity: 10, freeQuantity: 2, unit: "base" },
          },
          {
            lineId: "line_manual_free",
            medicineId: f.medA.id,
            expectedUnitVersion: 1,
            packs: 1,
            looseUnits: 0,
            freePacks: 0,
            freeLooseUnits: 3,
            priceBasis: "ptr",
          },
        ],
      },
    });
    expect(res102.statusCode, res102.body).toBe(200);
    const q = res102.json().data;
    expect(q.lines[0]).toMatchObject({
      billedQuantity: 10,
      freeQuantity: 2,
      quantity: 12,
      billedRateNumeratorPaise: 10000,
      billedRateDenominatorUnits: 1,
      amountBeforeDiscountPaise: 100000, // Rs 1,000.00!
      lineDiscountPaise: 10000, // 10% of Rs 1,000 = Rs 100
      taxableAmountPaise: 90000,
      cgstPaise: 5400,
      sgstPaise: 5400,
      lineTotalPaise: 100800,
      effectiveCostPaise: 72000, // 12 * 6000!
      marginPaise: 18000,
    });
    expect(q.lines[1]).toMatchObject({ billedQuantity: 10, freePacks: 0, freeLooseUnits: 3, freeQuantity: 3, quantity: 13, amountBeforeDiscountPaise: 10000 });

    const res205 = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: f.owner.headers,
      payload: {
        locationId: f.locationId,
        customerId: f.intraChemist.id,
        lines: [{
          lineId: "line_20_plus_5",
          medicineId: medRs100.id,
          expectedUnitVersion: 1,
          packs: 2,
          looseUnits: 0,
          priceBasis: "ptr",
          scheme: { mode: "preset", label: "20+5", buyQuantity: 20, freeQuantity: 5, unit: "base" },
        }],
      },
    });
    expect(res205.statusCode, res205.body).toBe(200);
    expect(res205.json().data.lines[0]).toMatchObject({ billedQuantity: 20, freeQuantity: 5, quantity: 25, amountBeforeDiscountPaise: 200000 });

    const resPack101 = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: f.owner.headers,
      payload: {
        locationId: f.locationId,
        customerId: f.intraChemist.id,
        lines: [{
          lineId: "line_pack_10_plus_1",
          medicineId: medRs100.id,
          expectedUnitVersion: 1,
          packs: 10,
          looseUnits: 0,
          priceBasis: "ptr",
          scheme: { mode: "preset", label: "10+1", buyQuantity: 10, freeQuantity: 1, unit: "pack" },
        }],
      },
    });
    expect(resPack101.statusCode, resPack101.body).toBe(200);
    expect(resPack101.json().data.lines[0]).toMatchObject({ billedQuantity: 100, freePacks: 1, freeQuantity: 10, quantity: 110, amountBeforeDiscountPaise: 1000000 });

    // 4) MRP cap MUST check billed rate (1400 * 1.12 = 1568 > 1500 MRP on Med A), NOT diluted across 12 units (1400 * 10 / 12 * 1.12 = 1306 <= 1500)!
    const mrpBilledCap = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quote",
      headers: f.owner.headers,
      payload: {
        locationId: f.locationId,
        customerId: f.intraChemist.id,
        lines: [{
          lineId: "line_mrp_dilute_attempt",
          medicineId: f.medA.id,
          expectedUnitVersion: 1,
          quantity: 10,
          freeQuantity: 2,
          priceBasis: "manual",
          manualUnitPricePaise: 1400,
        }],
      },
    });
    expect(mrpBilledCap.statusCode).toBe(409);
    expect(mrpBilledCap.json().message).toMatch(/MRP/);
  });
});
