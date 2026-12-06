import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import mongoose from "mongoose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { app } from "../index.ts";
import { CashierShift } from "../models/CashierShift.ts";
import { Claim } from "../models/Claim.ts";
import { Invoice } from "../models/Invoice.ts";
import { InvoiceCollectionReceipt } from "../models/InvoiceCollectionReceipt.ts";
import { Location } from "../models/Location.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { Organization } from "../models/Organization.ts";
import { Patient } from "../models/Patient.ts";
import { PharmacyBackorder } from "../models/PharmacyBackorder.ts";
import { PharmacyCourierShipment } from "../models/PharmacyCourierShipment.ts";
import { PharmacyPartnerOrder } from "../models/PharmacyPartnerOrder.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyProfessionalReview } from "../models/PharmacyProfessionalReview.ts";
import { PharmacyStockReservation } from "../models/PharmacyStockReservation.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { PharmacyWholesaleQuote } from "../models/PharmacyWholesaleQuote.ts";
import { Role } from "../models/Role.ts";
import { StockMovement } from "../models/StockMovement.ts";
import { User } from "../models/User.ts";
import { PharmacyLanJournal, lanIntentMessage } from "../coordinator/PharmacyLanJournal.ts";
import { startPharmacyLanServer } from "../coordinator/pharmacyLanServer.ts";
import { createDeviceChallenge, enrollOfflineDevice, enrollmentProofMessage } from "../services/PharmacyOfflineDeviceService.ts";
import { offlineAuthorityProof } from "../services/PharmacyOfflineAuthorityService.ts";
import { offlineStopMessage } from "../services/PharmacyOfflineCloseService.ts";
import { offlineActivationMessage } from "../services/PharmacyOfflineGrantService.ts";
import { receivePharmacyStock } from "../services/PharmacyStockReceiptService.ts";
import { indiaFinancialYear } from "../utilities/indiaFinancialYear.ts";
import { createAuthSession } from "../utilities/helpers.ts";
import { pharmacyRetailFixture } from "./helpers/pharmacyRetailFixture.ts";

const uid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);

beforeAll(async () => {
  await app.ready();
  await Promise.all(Object.values(mongoose.models).map(m => m.init()));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("P3 Workflows: Wholesale Reservations/Partner Orders, Courier Unification, LAN Coordinator, and IPD/Insurance", () => {
  it("persists wholesale quotes with soft FEFO stock reservations and backorders, prevents overselling, and converts cleanly", async () => {
    const f = await pharmacyRetailFixture([
      "MANAGE_ORGANIZATION",
      "PHARMACY_MANAGE_CATALOG",
      "PHARMACY_RECEIVE_STOCK",
      "PHARMACY_VIEW_STOCK",
      "PHARMACY_VIEW_SALES",
      "PHARMACY_SELL",
      "PHARMACY_VIEW_WHOLESALE",
      "PHARMACY_SELL_WHOLESALE",
      "PHARMACY_MANAGE_B2B_PARTIES",
    ]);
    await Location.updateOne(
      { _id: f.locationId },
      { $set: { "pharmacyCapability.enabled": true, "pharmacyCapability.revision": 1, "pharmacyCapability.wholesaleEnabled": true, "pharmacyCapability.retailEnabled": true } },
    );
    await Medicine.updateOne(
      { _id: f.medicine.id },
      { $set: { wholesalePricing: { ptrPaise: 900, ptsPaise: 800, defaultRatePaise: 900 } } },
    );

    const buyer = await PharmacyParty.create({
      organizationId: f.organizationId,
      locationIds: [f.locationId],
      kinds: ["customer"],
      customerType: "chemist",
      name: "P3 Quote Buyer Chemist",
      normalizedName: `p3_quote_buyer_${uid()}`,
      address: "MG Road, Pune",
      city: "Pune",
      pincode: "411001",
      stateCode: "27",
      gstRegistration: "registered",
      gstin: "27AABCU9603R1ZM",
      licence: { number: "MH-20-991", formType: "20", validUntil: "2099-12-31", stateCode: "27", status: "active" },
      createdBy: f.user.id,
      updatedBy: f.user.id,
    });

    // Save a wholesale quote requesting 14 units when 10 are in stock -> reserves 10, backorders 4
    const quoteRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/wholesale/quotes",
      headers: f.headers,
      payload: {
        locationId: f.locationId,
        customerId: buyer.id,
        supplyNature: "ordinary_delivery",
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        validHours: 24,
        reserveStock: true,
        allowBackorder: true,
        lines: [
          {
            lineId: "qte_line_001",
            medicineId: f.medicine.id,
            expectedUnitVersion: 1,
            quantity: 14,
            priceBasis: "ptr",
            rateUnit: "base",
            tradeDiscountBps: 0,
            discountPaise: 0,
          },
        ],
      },
    });
    expect(quoteRes.statusCode, quoteRes.body).toBe(201);
    const savedQuote = quoteRes.json().data;
    expect(savedQuote.status).toBe("open");
    expect(savedQuote.reservationsCount).toBe(1);
    expect(savedQuote.backordersCount).toBe(1);
    expect(savedQuote.lines[0].quotedQuantity).toBe(10);
    expect(savedQuote.lines[0].shortageQuantity).toBe(4);

    // MedicineBatch.quantity must remain physically unmutated (10) while soft reservation is active
    const batch = await MedicineBatch.findOne({ medicineId: f.medicine.id }).lean();
    expect(batch?.quantity).toBe(10);
    expect(await PharmacyBackorder.countDocuments({ sourceId: savedQuote.id, shortageQuantity: 4 })).toBe(1);

    // Competing retail quote on the same medicine must fail because all 10 units are reserved
    const competingRetail = await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales/quote",
      headers: f.headers,
      payload: {
        locationId: f.locationId,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        lines: [{ lineId: "ret_comp_01", medicineId: f.medicine.id, quantity: 2, expectedUnitVersion: 1, discountPaise: 0 }],
      },
    });
    expect(competingRetail.statusCode).toBe(409);

    // Convert the persistent wholesale quote into a B2B invoice consuming its own reservation
    const convertRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/quotes/${savedQuote.id}/convert`,
      headers: { ...f.headers, "idempotency-key": `conv_${uid()}` },
      payload: { locationId: f.locationId },
    });
    expect(convertRes.statusCode, convertRes.body).toBe(201);
    const convertedInvoice = convertRes.json().data;
    expect(convertedInvoice.invoiceNumber).toBeTruthy();

    const quoteAfter = await PharmacyWholesaleQuote.findById(savedQuote.id).lean();
    expect(quoteAfter?.status).toBe("converted");
    expect(String(quoteAfter?.convertedInvoiceId)).toBe(convertedInvoice.invoiceId);
    expect((await PharmacyStockReservation.findOne({ sourceId: savedQuote.id }).lean())?.status).toBe("fulfilled");
    expect((await Medicine.findById(f.medicine.id).lean())?.stockQuantity).toBe(0);
  });

  it("supports PharmacyPartnerOrder accept (with reservation/backorder), reject, and conversion to Invoice", async () => {
    const f = await pharmacyRetailFixture([
      "MANAGE_ORGANIZATION",
      "PHARMACY_VIEW_WHOLESALE",
      "PHARMACY_SELL_WHOLESALE",
      "PHARMACY_VIEW_PURCHASES",
    ]);
    await Location.updateOne(
      { _id: f.locationId },
      { $set: { "pharmacyCapability.enabled": true, "pharmacyCapability.revision": 1, "pharmacyCapability.wholesaleEnabled": true } },
    );
    await Medicine.updateOne(
      { _id: f.medicine.id },
      { $set: { wholesalePricing: { ptrPaise: 900, defaultRatePaise: 900 } } },
    );
    const buyer = await PharmacyParty.create({
      organizationId: f.organizationId,
      locationIds: [f.locationId],
      kinds: ["customer"],
      customerType: "chemist",
      name: "Partner Store Buyer",
      normalizedName: `partner_buyer_${uid()}`,
      address: "FC Road, Pune",
      city: "Pune",
      pincode: "411004",
      stateCode: "27",
      gstRegistration: "registered",
      gstin: "27AABCP1234R1Z2",
      licence: { number: "MH-20-551", formType: "20", validUntil: "2099-12-31", stateCode: "27", status: "active" },
      createdBy: f.user.id,
      updatedBy: f.user.id,
    });

    const acceptOrder = await PharmacyPartnerOrder.create({
      buyerOrganizationId: new mongoose.Types.ObjectId(),
      buyerLocationId: new mongoose.Types.ObjectId(),
      buyerPartyName: "Partner Store Buyer",
      buyerGstin: "27AABCP1234R1Z2",
      buyerOrderId: new mongoose.Types.ObjectId(),
      buyerOrderNumber: `PO-${uid()}`,
      supplierOrganizationId: f.organizationId,
      supplierLocationId: f.locationId,
      supplierPartyId: buyer._id,
      status: "received",
      lines: [{ lineId: "l1", medicineName: "Ordinary product", quantity: 4, unitLabel: "tablet" }],
    });

    const accRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/partner-orders/${acceptOrder.id}/accept`,
      headers: f.headers,
      payload: { locationId: f.locationId, reserveStock: true },
    });
    expect(accRes.statusCode, accRes.body).toBe(200);
    expect(accRes.json().data.status).toBe("accepted");
    expect(accRes.json().data.reservationsCount).toBe(1);

    const convRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/partner-orders/${acceptOrder.id}/convert`,
      headers: { ...f.headers, "idempotency-key": `po_conv_${uid()}` },
      payload: { locationId: f.locationId, customerId: buyer.id },
    });
    expect(convRes.statusCode, convRes.body).toBe(201);
    const invId = convRes.json().data.invoiceId;
    const updatedOrder = await PharmacyPartnerOrder.findById(acceptOrder.id).lean();
    expect(updatedOrder?.status).toBe("converted");
    expect(String(updatedOrder?.convertedInvoiceId)).toBe(invId);
    expect((await Medicine.findById(f.medicine.id).lean())?.stockQuantity).toBe(6);

    const rejOrder = await PharmacyPartnerOrder.create({
      buyerOrganizationId: new mongoose.Types.ObjectId(),
      buyerLocationId: new mongoose.Types.ObjectId(),
      buyerPartyName: "Rejected Partner",
      buyerOrderId: new mongoose.Types.ObjectId(),
      buyerOrderNumber: `PO-${uid()}`,
      supplierOrganizationId: f.organizationId,
      supplierLocationId: f.locationId,
      supplierPartyId: buyer._id,
      status: "received",
      lines: [{ lineId: "l1", medicineName: "Ordinary product", quantity: 3, unitLabel: "tablet" }],
    });
    const rejRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/wholesale/partner-orders/${rejOrder.id}/reject`,
      headers: f.headers,
      payload: { locationId: f.locationId, reason: "Out of seasonal quota" },
    });
    expect(rejRes.statusCode).toBe(200);
    expect(rejRes.json().data.status).toBe("rejected");
  });

  it("enforces duplicate courier AWB checks, HMAC webhook verification when configured, Invoice dispatch sync, and single RTO restock", async () => {
    const f = await pharmacyRetailFixture(["MANAGE_ORGANIZATION", "PHARMACY_SELL", "PHARMACY_VIEW_STOCK"]);
    const invRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales",
      headers: { ...f.headers, "idempotency-key": `s_${uid()}` },
      payload: {
        locationId: f.locationId,
        expectedProfileRevision: 1,
        expectedTotalPaise: 2000,
        lines: f.input.lines,
      },
    });
    expect(invRes.statusCode, invRes.body).toBe(201);
    const invoiceId = invRes.json().data.invoiceId;

    const bookRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/courier/shipments",
      headers: f.headers,
      payload: {
        locationId: f.locationId,
        invoiceId,
        provider: "manual",
        awbNumber: `AWB-${uid()}`,
        recipientName: "Patient Dispatch",
        recipientPincode: "411001",
      },
    });
    expect(bookRes.statusCode, bookRes.body).toBe(201);
    const awb = bookRes.json().data.awbNumber;

    // Duplicate (provider, awbNumber) fails closed with 409
    const dupRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/courier/shipments",
      headers: f.headers,
      payload: {
        locationId: f.locationId,
        provider: "manual",
        awbNumber: awb,
        recipientName: "Patient Dispatch 2",
        recipientPincode: "411001",
      },
    });
    expect(dupRes.statusCode).toBe(409);

    vi.stubEnv("PHARMACY_COURIER_WEBHOOK_SECRET", "top-secret-courier-hmac");
    const hookPayload = { awbNumber: awb, provider: "manual", status: "delivered", remarks: "Delivered to doorstep" };
    const badHook = await app.inject({
      method: "POST",
      url: "/api/public/pharmacy-courier/webhook",
      headers: { "x-courier-signature": "0".repeat(64) },
      payload: hookPayload,
    });
    expect(badHook.statusCode).toBe(401);

    const goodSig = crypto.createHmac("sha256", "top-secret-courier-hmac").update(JSON.stringify(hookPayload)).digest("hex");
    const goodHook = await app.inject({
      method: "POST",
      url: "/api/public/pharmacy-courier/webhook",
      headers: { "x-courier-signature": goodSig },
      payload: hookPayload,
    });
    expect(goodHook.statusCode).toBe(200);
    const linkedInv = await Invoice.findById(invoiceId).lean();
    expect((linkedInv as any)?.dispatch?.status).toBe("delivered");
    expect((linkedInv as any)?.dispatch?.consignmentRef).toBe(awb);

    // Wave pick deducts FEFO (8 -> 5), and repeated RTO resolve-failure restocks ONCE back to 8
    const waveRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/courier/wave-pick",
      headers: f.headers,
      payload: {
        locationId: f.locationId,
        waveCode: "WV-P3",
        recipientName: "Darkstore Patient",
        recipientPincode: "411001",
        lines: [{ medicineId: f.medicine.id, quantity: 3 }],
      },
    });
    expect(waveRes.statusCode, waveRes.body).toBe(201);
    const shipId = waveRes.json().data._id;
    expect((await Medicine.findById(f.medicine.id).lean())?.stockQuantity).toBe(5);

    const rto1 = await app.inject({
      method: "POST",
      url: `/api/pharmacy/courier/shipments/${shipId}/resolve-failure`,
      headers: f.headers,
      payload: { locationId: f.locationId, status: "rto", returnRestocked: true },
    });
    expect(rto1.statusCode).toBe(200);
    expect((await Medicine.findById(f.medicine.id).lean())?.stockQuantity).toBe(8);

    // Calling resolve-failure a second time does not double-restock
    const rto2 = await app.inject({
      method: "POST",
      url: `/api/pharmacy/courier/shipments/${shipId}/resolve-failure`,
      headers: f.headers,
      payload: { locationId: f.locationId, status: "rto", returnRestocked: true },
    });
    expect(rto2.statusCode).toBe(200);
    expect((await Medicine.findById(f.medicine.id).lean())?.stockQuantity).toBe(8);
  });

  it("provisions multi-till LAN coordinator authority, serves concurrent HTTP LAN checkout, imports receipts with cashier attribution, and closes all drawers", async () => {
    const f = await pharmacyRetailFixture(["MANAGE_ORGANIZATION", "PHARMACY_SELL", "PHARMACY_COLLECT_PAYMENT", "PHARMACY_VIEW_SALES"]);
    const cashierB = await User.create({ name: "Second LAN Cashier", email: `lan_b_${uid()}@example.test`, role: f.role });
    await OrgMember.create({ organizationId: f.organizationId, userId: cashierB.id, role: f.role, locationAccess: { mode: "all", locationIds: [] } });
    const drawerA = (await CashierShift.findOne({ organizationId: f.organizationId, locationId: f.locationId, cashierId: f.user.id, status: "active" }).lean())!;
    const drawerB = await CashierShift.create({
      kind: "drawer",
      organizationId: f.organizationId,
      locationId: f.locationId,
      cashierId: cashierB.id,
      cashierName: cashierB.name,
      organizationName: "Synthetic retail",
      locationName: "Retail branch",
      drawerCode: "LAN-TILL-B",
      openingFloatPaise: 50000,
      collectionBasis: "drawer_v1",
      currency: "INR",
      timezone: "Asia/Kolkata",
      shiftDate: "2026-11-24",
      status: "active",
    });

    const coordKeys = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const counterAKeys = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const counterBKeys = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const deviceId = crypto.randomUUID();
    const coordPub = coordKeys.publicKey.export({ format: "jwk" });
    const pubA = counterAKeys.publicKey.export({ format: "jwk" }) as { kty: string; crv: string; x: string; y: string };
    const pubB = counterBKeys.publicKey.export({ format: "jwk" }) as { kty: string; crv: string; x: string; y: string };
    const signCoord = (msg: string) => crypto.sign("sha256", Buffer.from(msg), { key: coordKeys.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
    const scope = { organizationId: f.organizationId, locationId: f.locationId, actorId: f.user.id };

    const numRes = await app.inject({
      method: "PUT",
      url: `/api/pharmacy/locations/${f.locationId}/invoice-numbering`,
      headers: f.headers,
      payload: {
        prefixTemplate: "LAN{FY}/",
        digits: 6,
        resetPolicy: "financial_year",
        expectedRevision: 0,
        expectedFinancialYear: indiaFinancialYear().label,
        nextNumber: 1,
        reviewReference: "LAN offline branch series",
      },
    });
    expect(numRes.statusCode, numRes.body).toBe(200);

    const challenge = await createDeviceChallenge(scope, deviceId, { kty: "EC", crv: "P-256", x: coordPub.x!, y: coordPub.y! });
    const enroll = { expectedRevision: 0, expectedNumberingRevision: 1, expectedFinancialYear: indiaFinancialYear().label, count: 20, deviceName: "LAN Hub PC", reviewReference: "LAN Hub Setup Review", confirmed: true as const };
    await enrollOfflineDevice(scope, { ...enroll, challengeId: challenge.challengeId, proof: signCoord(enrollmentProofMessage(challenge.context, enroll)) });

    const authorityId = crypto.randomUUID();
    const lanOperators = [
      { operatorId: "operator_lan_1", counterId: "counter_lan_1", actorId: f.user.id, shiftId: String(drawerA._id), expectedDrawerRevision: drawerA.revision, publicKey: { kty: pubA.kty, crv: pubA.crv, x: pubA.x, y: pubA.y } },
      { operatorId: "operator_lan_2", counterId: "counter_lan_2", actorId: cashierB.id, shiftId: String(drawerB._id), expectedDrawerRevision: drawerB.revision, publicKey: { kty: pubB.kty, crv: pubB.crv, x: pubB.x, y: pubB.y } },
    ];
    const claim = {
      authorityId,
      deviceId,
      expectedDeviceRevision: 1,
      drawerId: String(drawerA._id),
      expectedDrawerRevision: drawerA.revision,
      requestedAt: new Date().toISOString(),
      reviewReference: "Multi-till LAN shift ownership",
      confirmed: true as const,
      lanOperators,
    };
    const baseUrl = `/api/pharmacy/locations/${f.locationId}/offline-authority`;
    const acqRes = await app.inject({ method: "POST", url: `${baseUrl}/acquire`, headers: f.headers, payload: { ...claim, proof: signCoord(offlineAuthorityProof(scope, claim)) } });
    expect(acqRes.statusCode, acqRes.body).toBe(200);
    expect(acqRes.json().data.mode).toBe("lan_coordinator");

    const prepRes = await app.inject({ method: "POST", url: `${baseUrl}/prepare`, headers: f.headers, payload: { authorityId } });
    expect(prepRes.statusCode, prepRes.body).toBe(200);
    const preparedDigest = prepRes.json().data.sha256;

    const activation = { authorityId, expectedRevision: 1, manifestDigest: preparedDigest, requestedAt: new Date().toISOString(), reviewReference: "Activate LAN hub", confirmed: true as const };
    const actRes = await app.inject({ method: "POST", url: `${baseUrl}/activate`, headers: f.headers, payload: { ...activation, proof: signCoord(offlineActivationMessage(scope, activation)) } });
    expect(actRes.statusCode, actRes.body).toBe(200);

    const seedRes = await app.inject({ method: "GET", url: `${baseUrl}/${authorityId}/lan-seed`, headers: f.headers });
    expect(seedRes.statusCode, seedRes.body).toBe(200);
    const seed = seedRes.json().data.seed;
    expect(seed.operators).toHaveLength(2);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ekavyu-lan-p3-"));
    let serverHandle: Awaited<ReturnType<typeof startPharmacyLanServer>> | undefined;
    try {
      let localNow = Date.now();
      const journal = new PharmacyLanJournal({
        path: path.join(tmpDir, "coord.sqlite"),
        authorityId,
        encryptionKey: crypto.randomBytes(32),
        signingKey: coordKeys.privateKey,
        seed,
        clock: () => localNow,
      });
      serverHandle = await startPharmacyLanServer({ journal, coordinatorToken: "lan-secret-1" });

      // Compete concurrently from Counter A (6 units) and Counter B (6 units) when only 10 units exist -> one 201, one 409!
      const intentA = { commandId: crypto.randomUUID(), operatorId: "operator_lan_1", counterId: "counter_lan_1", expectedTotalPaise: 6000, cashTenderedPaise: 6000, invoiceDiscountPaise: 0, roundOffPaise: 0, manualConfirmed: true as const, lines: [{ lineId: crypto.randomUUID(), medicineId: f.medicine.id, quantity: 6, expectedUnitVersion: 1, discountPaise: 0 }] };
      const intentBConflict = { commandId: crypto.randomUUID(), operatorId: "operator_lan_2", counterId: "counter_lan_2", expectedTotalPaise: 6000, cashTenderedPaise: 6000, invoiceDiscountPaise: 0, roundOffPaise: 0, manualConfirmed: true as const, lines: [{ lineId: crypto.randomUUID(), medicineId: f.medicine.id, quantity: 6, expectedUnitVersion: 1, discountPaise: 0 }] };
      const proofA = crypto.sign("sha256", Buffer.from(lanIntentMessage(authorityId, intentA)), { key: counterAKeys.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
      const proofBConflict = crypto.sign("sha256", Buffer.from(lanIntentMessage(authorityId, intentBConflict)), { key: counterBKeys.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");

      const [resA, resB] = await Promise.all([
        fetch(`${serverHandle.url}/lan/issue`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ intent: intentA, operatorProof: proofA }) }),
        fetch(`${serverHandle.url}/lan/issue`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ intent: intentBConflict, operatorProof: proofBConflict }) }),
      ]);
      expect([resA.status, resB.status].sort()).toEqual([201, 409]);

      localNow += 200;
      const intentBValid = { commandId: crypto.randomUUID(), operatorId: "operator_lan_2", counterId: "counter_lan_2", expectedTotalPaise: 4000, cashTenderedPaise: 4000, invoiceDiscountPaise: 0, roundOffPaise: 0, manualConfirmed: true as const, lines: [{ lineId: crypto.randomUUID(), medicineId: f.medicine.id, quantity: 4, expectedUnitVersion: 1, discountPaise: 0 }] };
      const proofBValid = crypto.sign("sha256", Buffer.from(lanIntentMessage(authorityId, intentBValid)), { key: counterBKeys.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
      const resB2 = await fetch(`${serverHandle.url}/lan/issue`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ intent: intentBValid, operatorProof: proofBValid }) });
      expect(resB2.status).toBe(201);

      const stopHttp = await fetch(`${serverHandle.url}/lan/stop`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer lan-secret-1" }, body: JSON.stringify({ commandId: crypto.randomUUID(), reviewReference: "Shift closed cleanly" }) });
      expect(stopHttp.status).toBe(200);
      const receiptsRes = await fetch(`${serverHandle.url}/lan/receipts?afterSequence=0&limit=50`, { headers: { authorization: "Bearer lan-secret-1" } });
      const { data: { items: receipts } } = await receiptsRes.json() as any;
      expect(receipts).toHaveLength(2);

      // Import all sequential LAN receipts into cloud backend
      for (const stored of receipts) {
        const imp = await app.inject({ method: "POST", url: `${baseUrl}/import`, headers: f.headers, payload: stored });
        expect(imp.statusCode, imp.body).toBe(200);
      }

      const colB = await InvoiceCollectionReceipt.findOne({ organizationId: f.organizationId, actorId: cashierB.id }).lean();
      expect(colB?.shiftId?.toString()).toBe(String(drawerB._id));

      // Reconcile/close LAN session and verify BOTH drawers released
      const stopCheckpoint = {
        authorityId,
        sequence: receipts[1].receipt.sequence,
        lastDigest: receipts[1].digest,
        stoppedAt: new Date(localNow).toISOString(),
        reviewReference: "LAN shift complete",
        confirmed: true as const,
      };
      const stopMsg = offlineStopMessage(
        { organizationId: f.organizationId, locationId: f.locationId, deviceId },
        stopCheckpoint,
      );
      const closeRes = await app.inject({
        method: "POST",
        url: `${baseUrl}/close`,
        headers: f.headers,
        payload: { ...stopCheckpoint, proof: signCoord(stopMsg) },
      });
      expect(closeRes.statusCode, closeRes.body).toBe(200);
      expect((await CashierShift.findById(drawerA._id).lean())?.pharmacyOfflineOwner).toBeUndefined();
      expect((await CashierShift.findById(drawerB._id).lean())?.pharmacyOfflineOwner).toBeUndefined();
    } finally {
      await serverHandle?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("allows wardSupply staff without retail sell permission, performs multi-batch IPD FEFO/return & MAR GST/Claim billing, and records immutable Claim ledger payments", async () => {
    const f = await pharmacyRetailFixture([
      "PHARMACY_VIEW_STOCK",
      "PHARMACY_RECEIVE_STOCK",
      "PHARMACY_DISPENSE_RESTRICTED",
      "PHARMACY_PROCESS_RETURN",
      "PHARMACY_COLLECT_PAYMENT",
      "PHARMACY_VIEW_SALES",
      "PHARMACY_SELL",
    ]);
    const wardOnlyRole = `ward_only_${uid()}`;
    await Role.create({
      organizationId: f.organizationId,
      name: wardOnlyRole,
      permissions: ["PHARMACY_DISPENSE_RESTRICTED", "PHARMACY_VIEW_STOCK"],
    });
    const wardUser = await User.create({ name: "IPD Ward Nurse", email: `ward_${uid()}@example.test`, role: wardOnlyRole });
    await OrgMember.create({ organizationId: f.organizationId, userId: wardUser.id, role: wardOnlyRole, locationAccess: { mode: "all", locationIds: [] } });
    const wardSession = await createAuthSession({ id: wardUser.id, role: wardOnlyRole, email: wardUser.email!, organization_id: f.organizationId });
    const wardHeaders = { authorization: `Bearer ${wardSession.accessToken}` };

    await PharmacyTaxProfile.updateOne(
      { organizationId: f.organizationId, locationId: f.locationId },
      { $set: { registration: "regular", gstin: "27AABCU9603R1ZM", stateCode: "27", drugLicences: [{ formType: "20", number: "MH-20-1", validUntil: "2099-12-31", stateCode: "27", status: "active" }, { formType: "21", number: "MH-21-1", validUntil: "2099-12-31", stateCode: "27", status: "active" }] } },
    );
    await PharmacyProfessionalReview.create({
      organizationId: f.organizationId,
      locationId: f.locationId,
      userId: f.user.id,
      profession: "prescriber",
      registrationNumber: "MMC-99210",
      council: "Maharashtra Medical Council",
      address: "Pune Hospital",
      reviewReference: "REV-IPD-DOC-1",
      validUntil: new Date("2099-12-31"),
      active: true,
      revision: 1,
      confirmedBy: f.user.id,
      confirmedAt: new Date(),
    });

    // Add a second batch so f.medicine has Batch 1 (earlier expiry, 10 units) + Batch 2 (later expiry, 10 units)
    const rk2 = uid();
    await receivePharmacyStock({ organizationId: f.organizationId, locationId: f.locationId, actorId: f.user.id }, rk2, {
      medicineId: f.medicine.id,
      locationId: f.locationId,
      kind: "receipt",
      receiptLineId: rk2,
      expectedUnitVersion: 1,
      packs: 1,
      looseUnits: 0,
      batchNumber: "IPD-LATER-BATCH",
      expiry: { precision: "month", value: "2098-12" },
      purchaseTotalPaise: 101,
      sellingPricePaise: 1000,
      mrpPaise: 1200,
      openingSourceReference: "IPD second batch",
    });

    const patient = await Patient.create({ organizationId: f.organizationId, name: "IPD Multi Batch Patient", phone: "9898989898" });

    // Ward-only nurse creates & issues 14 units across BOTH batches (10 from ACTUAL-BATCH + 4 from IPD-LATER-BATCH)
    const createReq = await app.inject({
      method: "POST",
      url: "/api/pharmacy/ipd/requisitions",
      headers: wardHeaders,
      payload: {
        locationId: f.locationId,
        patientId: patient.id,
        admissionRef: "IPD-MULTI-01",
        wardName: "SICU",
        lines: [{ medicineId: f.medicine.id, requestedQty: 14 }],
      },
    });
    expect(createReq.statusCode, createReq.body).toBe(201);
    const reqId = createReq.json().data._id;
    const lineId = createReq.json().data.lines[0].lineId;

    const issueReq = await app.inject({
      method: "POST",
      url: `/api/pharmacy/ipd/requisitions/${reqId}/issue`,
      headers: wardHeaders,
      payload: { locationId: f.locationId, doctorId: f.user.id },
    });
    expect(issueReq.statusCode, issueReq.body).toBe(200);
    expect(issueReq.json().data.lines[0].batchAllocations).toHaveLength(2);
    expect((await Medicine.findById(f.medicine.id).lean())?.stockQuantity).toBe(6);

    // Record MAR 1 dose and return remaining 13 doses across both batches cleanly!
    const marRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/ipd/requisitions/${reqId}/mar`,
      headers: wardHeaders,
      payload: { locationId: f.locationId, lineId, doseQty: 1, notes: "Stat dose" },
    });
    expect(marRes.statusCode).toBe(200);

    const retRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/ipd/requisitions/${reqId}/return`,
      headers: wardHeaders,
      payload: { locationId: f.locationId, lineId, returnQty: 13 },
    });
    expect(retRes.statusCode, retRes.body).toBe(200);
    expect((await Medicine.findById(f.medicine.id).lean())?.stockQuantity).toBe(19);
    const b1 = await MedicineBatch.findOne({ medicineId: f.medicine.id, batchNumber: "ACTUAL-BATCH" }).lean();
    const b2 = await MedicineBatch.findOne({ medicineId: f.medicine.id, batchNumber: "IPD-LATER-BATCH" }).lean();
    expect((b1?.quantity || 0) + (b2?.quantity || 0)).toBe(19);

    // Discharge reconcile creates numbered GST invoice, real doctorId, and linked Claim
    const disRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/ipd/discharge-reconcile",
      headers: wardHeaders,
      payload: {
        locationId: f.locationId,
        admissionRef: "IPD-MULTI-01",
        patientId: patient.id,
        payerName: "STAR HEALTH",
        policyNumber: "SH-8821",
        defaultCopayPercent: 20,
      },
    });
    expect(disRes.statusCode, disRes.body).toBe(201);
    const disData = disRes.json().data;
    expect(disData.invoiceNumber).not.toMatch(/^IPD-/);
    expect(disData.claim.claimNumber).toBeTruthy();

    // Post-discharge MAR and return must fail closed (409)
    expect((await app.inject({
      method: "POST",
      url: `/api/pharmacy/ipd/requisitions/${reqId}/mar`,
      headers: wardHeaders,
      payload: { locationId: f.locationId, lineId, doseQty: 1 },
    })).statusCode).toBe(409);
    expect((await app.inject({
      method: "POST",
      url: `/api/pharmacy/ipd/requisitions/${reqId}/return`,
      headers: wardHeaders,
      payload: { locationId: f.locationId, lineId, returnQty: 1 },
    })).statusCode).toBe(409);

    // Settle linked Claim and verify Invoice payments ledger + status updated properly
    const appRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/insurance/claims/${disData.claim.claimId}/adjudicate`,
      headers: f.headers,
      payload: { locationId: f.locationId, status: "approved", approvedAmount: disData.claim.payerSharePaise / 100 },
    });
    expect(appRes.statusCode).toBe(200);

    const setRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/insurance/claims/${disData.claim.claimId}/adjudicate`,
      headers: f.headers,
      payload: { locationId: f.locationId, status: "settled", approvedAmount: disData.claim.payerSharePaise / 100 },
    });
    expect(setRes.statusCode, setRes.body).toBe(200);
    const settledInv = await Invoice.findById(disData.invoiceId).lean();
    expect(settledInv?.payments).toHaveLength(1);
    expect(settledInv?.payments[0]?.paymentMethod).toBe("insurance");
    expect(settledInv?.status).toBe("partially_paid");
  });
});
