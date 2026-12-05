import crypto from "node:crypto";
import mongoose from "mongoose";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { app } from "../index.ts";
import { Invoice } from "../models/Invoice.ts";
import { Location } from "../models/Location.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { Organization } from "../models/Organization.ts";
import { PharmacyDeliveryChallan } from "../models/PharmacyDeliveryChallan.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyPurchase } from "../models/PharmacyPurchase.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { PharmacyDispense } from "../models/PharmacyDispense.ts";
import { PharmacyCashEvent } from "../models/PharmacyCashEvent.ts";
import { InvoiceCreditNote } from "../models/InvoiceCreditNote.ts";
import { Role } from "../models/Role.ts";
import { User } from "../models/User.ts";
import { createAuthSession } from "../utilities/helpers.ts";
import { setIrpQrVerificationPublicKeysForTesting } from "../utilities/pharmacyCompliance.ts";
import { lotExpiry } from "../utilities/pharmacyLot.ts";
import { buildDeliveryChallanTallyXml, pharmacyTallyXml } from "../utilities/pharmacyAccountingExport.ts";
import { createTestIrpKeypair, signTestNicIrnEvidence } from "./helpers/eInvoiceTestSigner.ts";

const uid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);
const testTransferKeypair = createTestIrpKeypair();

beforeAll(async () => {
  await app.ready();
  await Promise.all(Object.values(mongoose.models).map(m => m.init()));
});

afterEach(() => {
  setIrpQrVerificationPublicKeysForTesting(null);
});

async function setupMultiBranchOrg(opts: { dstStateCode?: string; dstGstin?: string } = {}) {
  const organizationId = (await Organization.create({ name: "Phase 3 Chain Org", city: "Ahmedabad", countryCode: "IN", currency: "INR" })).id;
  const srcLocationId = (await Location.create({
    organizationId,
    name: "Hub Depot",
    city: "Ahmedabad",
    facilityType: "pharmacy",
    pharmacyCapability: { enabled: true, retailEnabled: true, wholesaleEnabled: true, inventoryMode: "tracked", revision: 1 },
  })).id;
  const dstLocationId = (await Location.create({
    organizationId,
    name: opts.dstStateCode ? "Mumbai Branch" : "Satellite Branch",
    city: opts.dstStateCode ? "Mumbai" : "Ahmedabad",
    facilityType: "pharmacy",
    pharmacyCapability: { enabled: true, retailEnabled: true, wholesaleEnabled: true, inventoryMode: "tracked", revision: 1 },
  })).id;

  const permissions = [
    "MANAGE_ORGANIZATION",
    "MANAGE_MEDICINES",
    "PHARMACY_MANAGE_SETTINGS",
    "PHARMACY_TRANSFER",
    "PHARMACY_VIEW_COST",
    "PHARMACY_VIEW_STOCK",
    "PHARMACY_SELL",
    "PHARMACY_VIEW_SALES",
    "PHARMACY_COLLECT_PAYMENT",
    "PHARMACY_OVERRIDE_CREDIT_LIMIT",
    "PHARMACY_SETTLE_FINANCE",
    "PHARMACY_VIEW_SETTLEMENTS",
    "PHARMACY_VIEW_REPORTS",
    "PHARMACY_EXPORT_REPORTS",
  ];
  const role = `p3_role_${uid()}`;
  await Role.create({ name: role, organizationId, permissions });
  const user = await User.create({ name: "Phase 3 Admin", email: `${uid()}@example.test`, role });
  await OrgMember.create({ organizationId, userId: user.id, role, locationAccess: { mode: "all", locationIds: [] } });
  const session = await createAuthSession({ id: user.id, role, email: user.email!, organization_id: organizationId });
  const headers = { authorization: `Bearer ${session.accessToken}` };

  const srcProfile = await PharmacyTaxProfile.create({
    organizationId,
    locationId: srcLocationId,
    revision: 1,
    registration: "regular",
    legalName: "Phase 3 Pharmacy Chain",
    address: "SG Highway, Ahmedabad",
    city: "Ahmedabad",
    pincode: "380015",
    stateCode: "24",
    gstin: "24AAACE1234F1Z5",
    drugLicenceNumbers: ["GJ-20-300"],
    wholesaleDrugLicenceNumbers: ["GJ-20B-301"],
    drugLicences: [
      { formType: "20", number: "GJ-20-300", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      { formType: "21", number: "GJ-21-300", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      { formType: "20B", number: "GJ-20B-301", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      { formType: "21B", number: "GJ-21B-301", validUntil: "2099-12-31", stateCode: "24", status: "active" },
    ],
    authorisedSignatory: "Jay Signatory",
    reviewReference: "REV-P3-1",
    pricesIncludeTax: true,
    electronicReportingRequired: false,
    minimumHsnDigits: 4,
    confirmedBy: user.id,
    confirmedAt: new Date(),
  });

  await PharmacyTaxProfile.create({
    organizationId,
    locationId: dstLocationId,
    revision: 1,
    registration: "regular",
    legalName: "Phase 3 Pharmacy Chain",
    address: opts.dstStateCode ? "Andheri, Mumbai" : "Navrangpura, Ahmedabad",
    city: opts.dstStateCode ? "Mumbai" : "Ahmedabad",
    pincode: opts.dstStateCode ? "400053" : "380009",
    stateCode: opts.dstStateCode || "24",
    gstin: opts.dstGstin || "24AAACE1234F1Z5",
    drugLicenceNumbers: ["DL-302"],
    wholesaleDrugLicenceNumbers: ["DL-20B-302"],
    drugLicences: [
      { formType: "20", number: "DL-302", validUntil: "2099-12-31", stateCode: opts.dstStateCode || "24", status: "active" },
      { formType: "21", number: "DL-21-302", validUntil: "2099-12-31", stateCode: opts.dstStateCode || "24", status: "active" },
      { formType: "20B", number: "DL-20B-302", validUntil: "2099-12-31", stateCode: opts.dstStateCode || "24", status: "active" },
      { formType: "21B", number: "DL-21B-302", validUntil: "2099-12-31", stateCode: opts.dstStateCode || "24", status: "active" },
    ],
    authorisedSignatory: "Jay Signatory",
    reviewReference: "REV-P3-2",
    pricesIncludeTax: true,
    electronicReportingRequired: false,
    minimumHsnDigits: 4,
    confirmedBy: user.id,
    confirmedAt: new Date(),
  });

  const baseMed = {
    organizationId,
    name: "Paracetamol 650",
    genericName: "Paracetamol",
    manufacturer: "GSK",
    category: "tablet" as const,
    price: 30,
    costPrice: 20,
    hsnCode: "3004",
    gstRate: 12,
    taxRevision: 1,
    taxClassification: {
      confirmedAt: new Date(),
      confirmedBy: user.id,
      reviewReference: "TAX-P3",
      hsnCode: "3004",
      unitCode: "TAB",
      gstRate: 12,
      treatment: "taxable" as const,
    },
    scheduleType: "general" as const,
    unitDefinition: { version: 1, baseUnit: "tablet" as const, packUnit: "strip" as const, unitsPerPack: 10 },
  };
  const srcMed = await Medicine.create({ ...baseMed, locationId: srcLocationId, stockQuantity: 50, stockRevision: 0 });
  const dstMed = await Medicine.create({ ...baseMed, locationId: dstLocationId, stockQuantity: 0, stockRevision: 0 });

  const exp = lotExpiry({ precision: "day", value: "2029-12-31" }, "Asia/Kolkata");
  const lot = await MedicineBatch.create({
    organizationId,
    locationId: srcLocationId,
    medicineId: srcMed._id,
    batchNumber: "PCM-P3-01",
    expiryDate: exp.cutoff,
    expirySnapshot: exp,
    lotVersion: 1,
    receiptLineId: `line_${uid()}`,
    receiptKind: "opening",
    openingSourceReference: "OPEN-P3",
    receivedAt: new Date(Date.now() - 86400000),
    receivedQuantity: 50,
    quantity: 50,
    costBasis: { totalPaise: 100000, receivedBaseUnits: 50, currency: "INR" },
    purchaseCost: 20,
    mrp: 35,
    mrpPaise: 3500,
    sellingPrice: 30,
    sellingPricePaise: 3000,
    hsnCode: "3004",
    gstRate: 12,
    unitSnapshot: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
    status: "active",
  });

  return { organizationId, srcLocationId, dstLocationId, user, headers, srcProfile, srcMed, dstMed, lot };
}

describe("Pharmacy Phase 3 Enterprise & Compliance Workflows", () => {
  it("3A clearance: prepares once, records real-format portal evidence and dispatches each transfer document without duplicate stock", async () => {
    for (const distinct of [false, true]) {
      const fx = await setupMultiBranchOrg(distinct ? { dstStateCode: "24", dstGstin: "24AAACE1234F2Z5" } : {});
      await PharmacyTaxProfile.updateOne({ locationId: fx.srcLocationId }, { $set: { electronicReportingRequired: true, complianceConfig: { turnoverTier: "5cr_to_10cr", eInvoiceMode: "manual_portal", eWayBillEnabled: true, eWayBillMode: "manual_portal", eWayIntrastateThresholdPaise: 1 } } });
      const draft = await app.inject({ method: "POST", url: "/api/pharmacy/transfers", headers: { ...fx.headers, "idempotency-key": uid() }, payload: { locationId: fx.srcLocationId, destinationLocationId: fx.dstLocationId, sourceMedicineId: fx.srcMed.id, destinationMedicineId: fx.dstMed.id, sourceBatchId: fx.lot.id, quantity: 3, transportReference: "Portal cleared branch delivery", reviewReference: "Reviewed transfer clearance" } });
      expect(draft.statusCode, draft.body).toBe(201);
      const id = draft.json().data.id;
      const stage = (action: string, revision: number, key = uid(), locationId = fx.srcLocationId) => app.inject({ method: "POST", url: `/api/pharmacy/transfers/${id}/${action}`, headers: { ...fx.headers, "idempotency-key": key }, payload: { locationId, expectedRevision: revision, reviewReference: "Reviewed physical custody stage" } });
      expect((await stage("approve", 0)).statusCode).toBe(200);
      const preparationKey = uid();
      const prepared = await stage("prepare_documents", 1, preparationKey);
      expect(prepared.statusCode, prepared.body).toBe(200);
      expect(prepared.json().data).toMatchObject({ status: "approved", revision: 2, dispatchedQuantity: 0 });
      const replayed = await stage("prepare_documents", 1, preparationKey); expect(replayed.statusCode, replayed.body).toBe(200); expect(replayed.json().data.replayed).toBe(true);
      expect((await stage("prepare_documents", 2)).statusCode).toBe(409);
      expect((await Medicine.findById(fx.srcMed.id))!.stockQuantity).toBe(50);
      expect((await stage("dispatch", 2)).statusCode).toBe(409);
      const compliance = (op: string, input: object, key = uid(), locationId = fx.srcLocationId) => app.inject({ method: "POST", url: `/api/pharmacy/transfers/${id}/compliance/${op}`, headers: { ...fx.headers, "idempotency-key": key }, payload: { ...input, locationId } });
      expect((await compliance("ewb_manual", {}, uid(), fx.dstLocationId)).statusCode).toBe(403);
      const foreignOrg = await Organization.create({ name: "Other clearance tenant", city: "Pune" });
      const foreignLocation = await Location.create({ organizationId: foreignOrg._id, name: "Other clearance branch", city: "Pune" });
      expect((await compliance("ewb_manual", {}, uid(), foreignLocation.id)).statusCode).toBe(404);
      const get = (op: string) => app.inject({ method: "GET", url: `/api/pharmacy/transfers/${id}/compliance/${op}?locationId=${fx.srcLocationId}`, headers: fx.headers });
      expect((await get("irn_generate")).statusCode).toBe(405);
      const transport = { expectedDispatchRevision: 0, mode: "delivery", status: "packed", transportMode: "road", vehicleNo: "GJ01AB1234", distanceKm: 30 };
      const savedTransport = await compliance("dispatch", transport); expect(savedTransport.statusCode, savedTransport.body).toBe(200);
      expect((await compliance("dispatch", { ...transport, status: "dispatched", expectedDispatchRevision: 1 })).statusCode).toBe(409);
      const ewbJson = await get("ewb_json"); expect(ewbJson.statusCode, ewbJson.body).toBe(200);
      if (distinct) {
        setIrpQrVerificationPublicKeysForTesting([testTransferKeypair.publicKeyPem]);
        const json = await get("einvoice_json"); expect(json.statusCode, json.body).toBe(200);
        expect(json.json().data.payload.ItemList[0]).toMatchObject({ Qty: 3, AssAmt: 60 });
        expect((await compliance("irn_manual", { irn: "bad", ackNo: "12345", ackDt: new Date().toISOString(), signedQrCode: "TEST-QR-placeholder-content" })).statusCode).toBe(400);
        const transferInv = await Invoice.findOne({ transferId: id }).lean();
        const irnInput = signTestNicIrnEvidence({
          privateKeyPem: testTransferKeypair.privateKeyPem,
          sellerGstin: String(transferInv!.supplierGstin || transferInv!.taxDocument?.issuer?.gstin),
          buyerGstin: String(transferInv!.customerGstin || transferInv!.taxDocument?.recipient?.gstin),
          docType: "INV",
          docNo: transferInv!.invoiceNumber,
          issuedAt: transferInv!.issuedAt!,
          totalValuePaise: Number(transferInv!.calculation?.totals?.payablePaise ?? Math.round((transferInv!.totalAmount || 0) * 100)),
          ackNo: "123456789012345",
          ackDt: new Date().toISOString(),
        });
        const irnKey = uid(); expect((await compliance("irn_manual", irnInput, irnKey)).statusCode).toBe(200);
        expect((await compliance("irn_manual", irnInput, irnKey)).json().data.replayed).toBe(true);
      }
      const ewbInput = { ewbNo: distinct ? "123456789013" : "123456789012", ewbDate: new Date().toISOString(), validUntil: new Date(Date.now() - 60000).toISOString(), transportMode: "road", vehicleNo: "GJ01AB1234" };
      expect((await compliance("ewb_manual", ewbInput)).statusCode).toBe(200);
      const expired = await stage("dispatch", 2); expect(expired.statusCode, expired.body).toBe(409); expect(expired.json().message).toContain("validity");
      // The existing gateway also returns NIC's DD/MM/YYYY local timestamp format.
      expect((await compliance("ewb_manual", { ...ewbInput, validUntil: distinct ? "31/12/2099 23:59:00" : new Date(Date.now() + 86400000).toISOString() })).statusCode).toBe(200);
      const dispatchKey = uid(), dispatched = await stage("dispatch", 2, dispatchKey);
      expect(dispatched.statusCode, dispatched.body).toBe(200); expect(dispatched.json().data.dispatchedQuantity).toBe(3);
      expect((await stage("dispatch", 2, dispatchKey)).json().data.replayed).toBe(true);
      expect((await Medicine.findById(fx.srcMed.id))!.stockQuantity).toBe(47);
      expect((await MedicineBatch.findById(fx.lot.id))!.quantity).toBe(47);
      expect(await Invoice.countDocuments({ transferId: id })).toBe(distinct ? 1 : 0);
      expect(await PharmacyDeliveryChallan.countDocuments({ transferId: id })).toBe(distinct ? 0 : 1);
      if (!distinct) {
        const challan = await PharmacyDeliveryChallan.findOne({ transferId: id });
        expect(challan).toMatchObject({ stockDeducted: true, status: "dispatched" });
        const returned = await app.inject({ method: "POST", url: `/api/pharmacy/wholesale/challans/${challan!.id}/return`, headers: { ...fx.headers, "idempotency-key": uid() }, payload: { locationId: fx.srcLocationId, expectedChallanRevision: 0, reason: "Reviewed physical return" } });
        expect(returned.statusCode, returned.body).toBe(409);
        expect(returned.json().message).toContain("Transfers");
      }
      const received = await stage("receive", 3, uid(), fx.dstLocationId);
      // Missing explicit custody quantity must never default to the dispatched quantity.
      expect(received.statusCode).toBe(400);
      const receive = await app.inject({ method: "POST", url: `/api/pharmacy/transfers/${id}/receive`, headers: { ...fx.headers, "idempotency-key": uid() }, payload: { locationId: fx.dstLocationId, expectedRevision: 3, quantity: 3, disposition: "saleable", reviewReference: "Actual destination receipt review" } });
      expect(receive.statusCode, receive.body).toBe(200);
      expect((await Medicine.findById(fx.dstMed.id))!.stockQuantity).toBe(3);
    }
  });
  it("3A: supports same-state distinct registrations and rejects unrelated PANs and foreign document scopes", async () => {
    const fx = await setupMultiBranchOrg({ dstStateCode: "24", dstGstin: "24AAACE1234F2Z5" });
    const create = async () => app.inject({ method: "POST", url: "/api/pharmacy/transfers", headers: { ...fx.headers, "idempotency-key": uid() }, payload: { locationId: fx.srcLocationId, destinationLocationId: fx.dstLocationId, sourceMedicineId: fx.srcMed.id, destinationMedicineId: fx.dstMed.id, sourceBatchId: fx.lot.id, quantity: 3, transportReference: "Same state branch delivery", reviewReference: "Distinct registration transfer" } });
    const draft = await create(); expect(draft.statusCode, draft.body).toBe(201);
    const id = draft.json().data.id;
    expect(draft.json().data.transferTaxKind).toBe("inter_branch_same_state_invoice");
    for (const [stage, revision] of [["approve", 0], ["dispatch", 1]] as const) {
      const response = await app.inject({ method: "POST", url: `/api/pharmacy/transfers/${id}/${stage}`, headers: { ...fx.headers, "idempotency-key": uid() }, payload: { locationId: fx.srcLocationId, expectedRevision: revision, reviewReference: "Reviewed branch physical dispatch" } });
      expect(response.statusCode, response.body).toBe(200);
    }
    const inv = await Invoice.findOne({ transferId: id });
    expect(inv).toMatchObject({ isInterstate: false, cgstTotal: 3.6, sgstTotal: 3.6, igstTotal: 0 });
    const foreignOrg = await Organization.create({ name: "Unrelated tenant", city: "Pune" });
    const foreignLocation = await Location.create({ organizationId: foreignOrg._id, name: "Foreign branch", city: "Pune" });
    const foreignDoc = await app.inject({ method: "GET", url: `/api/pharmacy/transfers/${id}/document?locationId=${foreignLocation.id}`, headers: fx.headers });
    expect(foreignDoc.statusCode).toBe(404);
    await PharmacyTaxProfile.updateOne({ locationId: fx.srcLocationId }, { $set: { complianceConfig: { turnoverTier: "5cr_to_10cr", eInvoiceMode: "manual_portal" } } });
    const gatedDraft = await create(); expect(gatedDraft.statusCode).toBe(201);
    const gatedId = gatedDraft.json().data.id;
    expect((await app.inject({ method: "POST", url: `/api/pharmacy/transfers/${gatedId}/approve`, headers: { ...fx.headers, "idempotency-key": uid() }, payload: { locationId: fx.srcLocationId, expectedRevision: 0, reviewReference: "Mandated reporting preparation" } })).statusCode).toBe(200);
    const gated = await app.inject({ method: "POST", url: `/api/pharmacy/transfers/${gatedId}/dispatch`, headers: { ...fx.headers, "idempotency-key": uid() }, payload: { locationId: fx.srcLocationId, expectedRevision: 1, reviewReference: "Mandated reporting dispatch" } });
    expect(gated.statusCode, gated.body).toBe(409);
    expect((await Medicine.findById(fx.srcMed.id))!.stockQuantity).toBe(47);
    expect(await Invoice.countDocuments({ organizationId: fx.organizationId })).toBe(1);
    await PharmacyTaxProfile.updateOne({ locationId: fx.dstLocationId }, { $set: { gstin: "24ABCDE1234F1Z5" } });
    const rejected = await create(); expect(rejected.statusCode).toBe(409);
    expect(rejected.json().message).toContain("same PAN");
  });
  it("3A-same-GSTIN: intra-state transfer auto-issues CGST Rule 55 Delivery Challan without PharmacyParty GSTIN collision", async () => {
    const fx = await setupMultiBranchOrg();
    const createRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/transfers",
      headers: { ...fx.headers, "idempotency-key": `tr_c_${uid()}` },
      payload: {
        locationId: fx.srcLocationId,
        destinationLocationId: fx.dstLocationId,
        sourceMedicineId: fx.srcMed.id,
        destinationMedicineId: fx.dstMed.id,
        sourceBatchId: fx.lot.id,
        quantity: 10,
        transportReference: "LR-AHM-101",
        reviewReference: "Hub to Satellite replenishment",
      },
    });
    expect(createRes.statusCode, createRes.body).toBe(201);
    const tr = createRes.json().data;
    expect(tr.transferTaxKind).toBe("same_gstin_challan");

    const appRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/transfers/${tr.id}/approve`,
      headers: { ...fx.headers, "idempotency-key": `tr_a_${uid()}` },
      payload: { locationId: fx.srcLocationId, expectedRevision: 0, reviewReference: "Approved intra-state" },
    });
    expect(appRes.statusCode, appRes.body).toBe(200);

    const dispRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/transfers/${tr.id}/dispatch`,
      headers: { ...fx.headers, "idempotency-key": `tr_d_${uid()}` },
      payload: { locationId: fx.srcLocationId, expectedRevision: 1, reviewReference: "Dispatched with Rule 55 challan" },
    });
    expect(dispRes.statusCode, dispRes.body).toBe(200);
    const disp = dispRes.json().data;
    expect(disp.challanNumber).toMatch(/^DC/);

    const challan = await PharmacyDeliveryChallan.findById(disp.challanId).lean();
    expect(challan?.movementReason).toBe("stock_transfer_same_state");
    expect(String(challan?.destinationLocationId)).toBe(fx.dstLocationId);
    const challanPdf = await app.inject({ method: "GET", url: `/api/pharmacy/transfers/${tr.id}/document?locationId=${fx.dstLocationId}`, headers: fx.headers });
    expect(challanPdf.statusCode, challanPdf.body).toBe(200);
    expect(challanPdf.headers["content-type"]).toContain("application/pdf");

    // GSTR-1 JSON includes Table 13 doc_num: 10 for Delivery Challans
    const today = new Date().toISOString().slice(0, 10);
    const repRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/reports/tax/complete?locationId=${fx.srcLocationId}&startDate=${today}&endDate=${today}`,
      headers: fx.headers,
    });
    expect(repRes.statusCode).toBe(200);
    const digest = repRes.json().data.digest;
    const gstr1Res = await app.inject({
      method: "POST",
      url: "/api/pharmacy/reports/gstr1/json-export",
      headers: fx.headers,
      payload: { kind: "tax", filters: { locationId: fx.srcLocationId, startDate: today, endDate: today, expectedDigest: digest } },
    });
    expect(gstr1Res.statusCode, gstr1Res.body).toBe(200);
    const gstr1Payload = gstr1Res.json();
    const dcBlock = gstr1Payload.doc_issue?.doc_det?.find((d: any) => d.doc_num === 10);
    expect(dcBlock?.docs?.[0]?.totnum).toBe(1);

    // Tally Delivery Note XML
    const dcXml = buildDeliveryChallanTallyXml({
      locationId: fx.srcLocationId,
      timezone: "Asia/Kolkata",
      challans: [{ id: String(challan!._id), challanNumber: challan!.challanNumber, issuedAt: challan!.issuedAt, movementReason: challan!.movementReason, buyerName: challan!.buyerSnapshot!.name, payablePaise: challan!.totals!.payablePaise, status: challan!.status }],
    });
    expect(dcXml).toContain("<VOUCHERTYPENAME>Delivery Note</VOUCHERTYPENAME>");
    const dcReport = await app.inject({ method: "GET", url: `/api/pharmacy/reports/delivery_challans/complete?locationId=${fx.srcLocationId}`, headers: fx.headers });
    expect(dcReport.statusCode, dcReport.body).toBe(200);
    const dcExport = await app.inject({ method: "POST", url: "/api/pharmacy/reports/delivery_challans/accounting-export", headers: fx.headers, payload: { filters: { locationId: fx.srcLocationId, expectedDigest: dcReport.json().data.digest }, ledgers: { receivable: "Receivables", sales: "Sales", cgst: "CGST", sgst: "SGST", utgst: "UTGST", igst: "IGST", rounding: "Rounding" } } });
    expect(dcExport.statusCode, dcExport.body).toBe(200);
    expect(dcExport.body).toContain(challan!.challanNumber);
  });

  it("3A-interstate: distinct-GSTIN inter-state transfer auto-issues B2B IGST Invoice + destination Purchase Draft", async () => {
    const fx = await setupMultiBranchOrg({ dstStateCode: "27", dstGstin: "27AAACE1234F1Z2" });
    const createRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/transfers",
      headers: { ...fx.headers, "idempotency-key": `it_c_${uid()}` },
      payload: {
        locationId: fx.srcLocationId,
        destinationLocationId: fx.dstLocationId,
        sourceMedicineId: fx.srcMed.id,
        destinationMedicineId: fx.dstMed.id,
        sourceBatchId: fx.lot.id,
        quantity: 20,
        transportReference: "EWB-MH-202",
        reviewReference: "GJ to MH stock transfer",
      },
    });
    expect(createRes.statusCode, createRes.body).toBe(201);
    const tr = createRes.json().data;
    expect(tr.transferTaxKind).toBe("inter_branch_igst_invoice");

    await app.inject({
      method: "POST",
      url: `/api/pharmacy/transfers/${tr.id}/approve`,
      headers: { ...fx.headers, "idempotency-key": `it_a_${uid()}` },
      payload: { locationId: fx.srcLocationId, expectedRevision: 0, reviewReference: "Approved interstate" },
    });
    const dispRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/transfers/${tr.id}/dispatch`,
      headers: { ...fx.headers, "idempotency-key": `it_d_${uid()}` },
      payload: { locationId: fx.srcLocationId, expectedRevision: 1, reviewReference: "Dispatched IGST" },
    });
    expect(dispRes.statusCode, dispRes.body).toBe(200);
    const disp = dispRes.json().data;
    expect(disp.interBranchInvoiceNumber).toBeTruthy();
    expect(disp.destinationPurchaseId).toBeTruthy();

    const inv = await Invoice.findById(disp.interBranchInvoiceId).lean();
    expect(inv?.isInterstate).toBe(true);
    expect(inv?.igstTotal).toBeGreaterThan(0);
    expect(inv?.customerGstin).toBe("27AAACE1234F1Z2");
    const invoicePdf = await app.inject({ method: "GET", url: `/api/pharmacy/transfers/${tr.id}/document?locationId=${fx.srcLocationId}`, headers: fx.headers });
    expect(invoicePdf.statusCode, invoicePdf.body).toBe(200);
    expect(invoicePdf.headers["content-type"]).toContain("application/pdf");
    const returnAttempt = await app.inject({ method: "GET", url: `/api/pharmacy/invoices/${inv!._id}/return-source?locationId=${fx.srcLocationId}`, headers: fx.headers });
    expect(returnAttempt.statusCode).toBe(409);

    const draft = await PharmacyPurchase.findById(disp.destinationPurchaseId).lean();
    expect(draft?.status).toBe("draft");
    expect(String(draft?.locationId)).toBe(fx.dstLocationId);
    expect(draft?.supplierInvoiceNumber).toBe(inv?.invoiceNumber);
    expect(draft?.lines[0]).toMatchObject({ packs: 2, looseUnits: 0 });
    expect(await PharmacyParty.exists({ _id: inv?.customerSnapshot?.partyId, organizationId: fx.organizationId, locationIds: fx.srcLocationId, kinds: "customer" })).toBeTruthy();
    expect(await PharmacyDispense.countDocuments({ invoiceId: inv!._id })).toBe(1);
    const receiveTransfer = async (quantity: number, revision: number) => app.inject({ method: "POST", url: `/api/pharmacy/transfers/${tr.id}/receive`, headers: { ...fx.headers, "idempotency-key": uid() }, payload: { locationId: fx.dstLocationId, expectedRevision: revision, quantity, disposition: "saleable", reviewReference: "Destination physical receipt" } });
    expect((await receiveTransfer(5, 2)).statusCode).toBe(200);
    const post = await app.inject({ method: "POST", url: `/api/pharmacy/purchases/${draft!._id}/post`, headers: { ...fx.headers, "idempotency-key": uid() }, payload: { locationId: fx.dstLocationId, expectedRevision: 0, expectedSupplierRevision: draft!.supplierSnapshot.revision, supplierStateCode: "24", taxMode: "igst", costTreatment: "exclude_tax", roundOffPaise: 0, reviewReference: "Transfer invoice reviewed" } });
    expect(post.statusCode, post.body).toBe(200);
    expect((await PharmacyPurchase.findById(draft!._id))!.receiptProgress![0].billedBaseUnits).toBe(5);
    expect((await receiveTransfer(15, 3)).statusCode).toBe(200);
    const posted = (await PharmacyPurchase.findById(draft!._id))!;
    expect(posted.receiptProgress![0].billedBaseUnits).toBe(20);
    const duplicate = await app.inject({ method: "POST", url: `/api/pharmacy/purchases/${draft!._id}/receipts`, headers: { ...fx.headers, "idempotency-key": uid() }, payload: { locationId: fx.dstLocationId, expectedRevision: posted.revision, deliveryReference: "Duplicate receipt attempt", lines: [{ lineId: uid(), purchaseLineId: "transfer-line-1", billedBaseUnits: 1, freeBaseUnits: 0, batchNumber: fx.lot.batchNumber, expiry: { precision: "day", value: "2029-12-31" } }] } });
    expect(duplicate.statusCode, duplicate.body).toBe(409);
    expect((await Medicine.findById(fx.dstMed._id))!.stockQuantity).toBe(20);
    const report = await app.inject({ method: "GET", url: `/api/pharmacy/reports/purchases/complete?locationId=${fx.dstLocationId}`, headers: fx.headers });
    expect(report.statusCode, report.body).toBe(200);
    expect(report.json().data.rows[0]).toMatchObject({ baseAmountPaise: 40000, igstPaise: 4800, payablePaise: 44800 });
    const xml = await app.inject({ method: "POST", url: "/api/pharmacy/reports/purchases/accounting-export", headers: fx.headers, payload: { filters: { locationId: fx.dstLocationId, expectedDigest: report.json().data.digest }, ledgers: { receivable: "Supplier Payable", sales: "Purchases", cgst: "Input CGST", sgst: "Input SGST", utgst: "Input UTGST", igst: "Input IGST", rounding: "Rounding" } } });
    expect(xml.statusCode, xml.body).toBe(200);
    expect(xml.body).toContain("Input IGST");
  });

  it("3B & 3C: supports Composition→Regular ITC-01 transition history, CMP-08 summary, Purchase Tally XML, and Beat Bulk Collection", async () => {
    const fx = await setupMultiBranchOrg();

    // Record Composition -> Regular ITC-01 transition
    const compSet = await app.inject({
      method: "PUT",
      url: `/api/pharmacy/locations/${fx.srcLocationId}/tax-profile`,
      headers: fx.headers,
      payload: {
        expectedRevision: 1,
        registration: "composition",
        legalName: "Phase 3 Pharmacy Chain",
        address: "SG Highway, Ahmedabad",
        stateCode: "24",
        gstin: "24AAACE1234F1Z5",
        drugLicenceNumbers: ["GJ-20-300"],
        drugLicences: [
          { formType: "20", number: "GJ-20-300", validUntil: "2099-12-31", stateCode: "24", status: "active" },
          { formType: "21", number: "GJ-21-300", validUntil: "2099-12-31", stateCode: "24", status: "active" },
        ],
        authorisedSignatory: "Jay Signatory",
        reviewReference: "Switch to composition",
        pricesIncludeTax: true,
        electronicReportingRequired: false,
        minimumHsnDigits: 4,
        effectiveFrom: "2026-11-01",
      },
    });
    expect(compSet.statusCode, compSet.body).toBe(200);
    expect(compSet.json().data.registrationHistory).toHaveLength(1);

    // CMP-08 summary appears for composition seller
    const catRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/reports?locationId=${fx.srcLocationId}`,
      headers: fx.headers,
    });
    expect(catRes.statusCode).toBe(200);
    expect(catRes.json().data.items.some((i: any) => i.kind === "cmp08_summary")).toBe(true);
    // Synthetic report-only snapshots verify mid-year registration and return arithmetic.
    const compInvoiceId = new mongoose.Types.ObjectId();
    await Invoice.collection.insertMany([
      { _id: compInvoiceId, invoiceNumber: "CMP-001", organizationId: new mongoose.Types.ObjectId(fx.organizationId), locationId: new mongoose.Types.ObjectId(fx.srcLocationId), kind: "pharmacy", issuedAt: new Date(), status: "unpaid", taxDocument: { issuer: { registration: "composition" } }, calculation: { totals: { payablePaise: 11200 } } },
      { _id: new mongoose.Types.ObjectId(), invoiceNumber: "REG-001", organizationId: new mongoose.Types.ObjectId(fx.organizationId), locationId: new mongoose.Types.ObjectId(fx.srcLocationId), kind: "pharmacy", issuedAt: new Date(), status: "unpaid", taxDocument: { issuer: { registration: "regular" } }, calculation: { totals: { payablePaise: 50000 } } },
    ] as any);
    await InvoiceCreditNote.collection.insertOne({ organizationId: new mongoose.Types.ObjectId(fx.organizationId), locationId: new mongoose.Types.ObjectId(fx.srcLocationId), invoiceId: compInvoiceId, issuedAt: new Date(), payablePaise: 2000 } as any);
    const cmp08 = await app.inject({ method: "GET", url: `/api/pharmacy/reports/cmp08_summary/complete?locationId=${fx.srcLocationId}`, headers: fx.headers });
    expect(cmp08.statusCode, cmp08.body).toBe(200);
    expect(cmp08.json().data.rows[0]).toMatchObject({ invoiceCount: 1, turnoverPaise: 9200, cgstPaise: 46, sgstPaise: 46, totalTaxPaise: 92 });
    const regular = await app.inject({ method: "PUT", url: `/api/pharmacy/locations/${fx.srcLocationId}/tax-profile`, headers: fx.headers, payload: {
      expectedRevision: 2, registration: "regular", legalName: "Phase 3 Pharmacy Chain", address: "SG Highway, Ahmedabad", stateCode: "24", gstin: "24AAACE1234F1Z5", drugLicenceNumbers: ["GJ-20-300"],
      drugLicences: [
        { formType: "20", number: "GJ-20-300", validUntil: "2099-12-31", stateCode: "24", status: "active" },
        { formType: "21", number: "GJ-21-300", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      ],
      authorisedSignatory: "Jay Signatory", reviewReference: "Reviewed ITC-01 transition", pricesIncludeTax: true, electronicReportingRequired: false, minimumHsnDigits: 4,
      effectiveFrom: "2026-11-29", itc01ClaimReference: "ITC01-REVIEW-001", openingStockValuePaise: 10000,
    } });
    expect(regular.statusCode, regular.body).toBe(200);
    expect(regular.json().data.registrationHistory.at(-1)).toMatchObject({ previousRegistration: "composition", newRegistration: "regular", itc01ClaimReference: "ITC01-REVIEW-001", openingStockValuePaise: 10000 });

    // Purchase Tally XML
    const purXml = pharmacyTallyXml(
      {
        kind: "purchases",
        locationId: fx.srcLocationId,
        currency: "INR",
        timezone: "Asia/Kolkata",
        asOf: new Date().toISOString(),
        startDate: "2026-11-01",
        endDate: "2026-11-30",
        basis: "accrual",
        totalScope: "complete",
        digest: "dig-pur-1",
        columns: [],
        rows: [{ id: "pur1", number: "SUP-101", invoiceDate: "2026-11-29", supplier: "Cipla Dist", gstin: "27AAACE1234F1Z5", baseAmountPaise: 10000, cgstPaise: 600, sgstPaise: 600, utgstPaise: 0, igstPaise: 0, roundOffPaise: 0, payablePaise: 11200 }],
        totals: {},
        scanned: 1,
        nextCursor: null,
      } as any,
      { receivable: "Trade Payable", sales: "Purchases", cgst: "Input CGST", sgst: "Input SGST", utgst: "Input UTGST", igst: "Input IGST", rounding: "Round Off" },
      { partyByName: true },
    );
    expect(purXml).toContain("<VOUCHERTYPENAME>Purchase</VOUCHERTYPENAME>");

    // Route Beat Bulk Collection across 2 customers (UPI)
    const c1 = await PharmacyParty.create({
      organizationId: fx.organizationId,
      locationIds: [fx.srcLocationId],
      kinds: ["customer"],
      name: "Chemist North 1",
      normalizedName: "chemist north 1",
      address: "Zone A",
      gstRegistration: "unregistered",
      routeBeat: "North Zone - Tue",
      createdBy: fx.user.id,
      updatedBy: fx.user.id,
    });
    const c2 = await PharmacyParty.create({
      organizationId: fx.organizationId,
      locationIds: [fx.srcLocationId],
      kinds: ["customer"],
      name: "Chemist North 2",
      normalizedName: "chemist north 2",
      address: "Zone A",
      gstRegistration: "unregistered",
      routeBeat: "North Zone - Tue",
      createdBy: fx.user.id,
      updatedBy: fx.user.id,
    });
    const updatedRoute = await app.inject({ method: "PUT", url: `/api/pharmacy/parties/${c1.id}`, headers: fx.headers, payload: { locationId: fx.srcLocationId, locationIds: [fx.srcLocationId], name: c1.name, address: c1.address, kinds: ["customer"], gstRegistration: "unregistered", archived: false, expectedRevision: 0, routeBeat: "North Zone - Tue" } });
    expect(updatedRoute.statusCode, updatedRoute.body).toBe(200);
    const parties = await app.inject({ method: "GET", url: `/api/pharmacy/settlement-parties?locationId=${fx.srcLocationId}&kind=customer&routeBeat=${encodeURIComponent("north zone - tue")}`, headers: fx.headers });
    expect(parties.statusCode, parties.body).toBe(200);
    expect(parties.json().data.items).toHaveLength(2);
    expect(parties.json().data.items[0].routeBeat).toBe("North Zone - Tue");

    const beatRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/settlements/beat-collection",
      headers: { ...fx.headers, "idempotency-key": `beat_${uid()}` },
      payload: {
        locationId: fx.srcLocationId,
        routeBeat: "North Zone - Tue",
        paymentMethod: "upi",
        reviewReference: "Tue salesman UPI batch",
        entries: [
          { customerId: c1.id, amountPaise: 15000, referenceNumber: "UPI-101" },
          { customerId: c2.id, amountPaise: 25000, referenceNumber: "UPI-102" },
        ],
      },
    });
    expect(beatRes.statusCode, beatRes.body).toBe(201);
    expect(beatRes.json().data.count).toBe(2);
    expect(beatRes.json().data.totalCollectedPaise).toBe(40000);
    const retryDuplicate = await app.inject({ method: "POST", url: "/api/pharmacy/settlements/beat-collection", headers: { ...fx.headers, "idempotency-key": `beat_${uid()}` }, payload: { locationId: fx.srcLocationId, paymentMethod: "upi", reviewReference: "Duplicate bank receipt rejected", entries: [{ customerId: c1.id, amountPaise: 15000, referenceNumber: "UPI-101" }] } });
    expect(retryDuplicate.statusCode, retryDuplicate.body).toBe(409);
    const cheque = await app.inject({ method: "POST", url: "/api/pharmacy/settlements/beat-collection", headers: { ...fx.headers, "idempotency-key": `beat_${uid()}` }, payload: { locationId: fx.srcLocationId, paymentMethod: "cheque", reviewReference: "Cheque must use PDC", entries: [{ customerId: c1.id, amountPaise: 15000, referenceNumber: "CHQ-101" }] } });
    expect(cheque.statusCode).toBe(400);
    expect(await PharmacyCashEvent.countDocuments({ organizationId: fx.organizationId, kind: "customer_receipt" })).toBe(2);
  });
});
