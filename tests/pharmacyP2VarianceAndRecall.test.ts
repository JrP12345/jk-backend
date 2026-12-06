import crypto from "node:crypto";
import mongoose from "mongoose";
import { beforeAll, describe, expect, it } from "vitest";
import { app } from "../index.ts";
import { Location } from "../models/Location.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { Notification } from "../models/Notification.ts";
import { OutboundMessage } from "../models/OutboundMessage.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { Patient } from "../models/Patient.ts";
import { PharmacyGlobalProduct } from "../models/PharmacyGlobalProduct.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyPurchase } from "../models/PharmacyPurchase.ts";
import { PharmacyRecall } from "../models/PharmacyRecall.ts";
import { Role } from "../models/Role.ts";
import { User } from "../models/User.ts";
import { createAuthSession } from "../utilities/helpers.ts";
import { lotExpiry } from "../utilities/pharmacyLot.ts";
import { pharmacyRetailFixture } from "./helpers/pharmacyRetailFixture.ts";
import { pharmacyTaxFixture } from "./helpers/pharmacyTaxFixture.ts";

const uid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);

beforeAll(async () => {
  await app.ready();
  await Promise.all(Object.values(mongoose.models).map(m => m.init()));
});

async function createStaffWithPerms(organizationId: string, locationIds: string[], permissions: string[]) {
  const roleName = `role_${uid()}`;
  await Role.create({ organizationId, name: roleName, permissions });
  const user = await User.create({ name: "Pharmacy Staff", email: `${uid()}@example.test`, role: roleName });
  await OrgMember.create({ organizationId, userId: user.id, role: roleName, locationAccess: { mode: "selected", locationIds } });
  const session = await createAuthSession({ id: user.id, role: roleName, email: user.email!, organization_id: organizationId });
  return { user, headers: { authorization: `Bearer ${session.accessToken}` } };
}

describe("P2 supplier rate variance approval and closed-loop lot recall workflows", () => {
  it("enforces supplier contract tolerances, blocks self-approval, and allows supervisor approval before posting", async () => {
    const f = await pharmacyRetailFixture();
    const buyer = await createStaffWithPerms(f.organizationId, [f.locationId], [
      "VIEW_LOCATIONS",
      "PHARMACY_VIEW_STOCK",
      "PHARMACY_VIEW_COST",
      "PHARMACY_VIEW_PURCHASES",
      "PHARMACY_PURCHASE",
    ]);
    const supervisor = await createStaffWithPerms(f.organizationId, [f.locationId], [
      "VIEW_LOCATIONS",
      "PHARMACY_VIEW_STOCK",
      "PHARMACY_VIEW_COST",
      "PHARMACY_VIEW_PURCHASES",
      "PHARMACY_APPROVE_RATE_VARIANCE",
    ]);

    const supplier = await PharmacyParty.create({
      organizationId: f.organizationId,
      locationIds: [f.locationId],
      name: "Cipla Distributor",
      normalizedName: "cipla distributor",
      kinds: ["supplier"],
      address: "123 Pharma Market",
      stateCode: "27",
      gstRegistration: "registered",
      gstin: "27AAACC1234D1Z5",
      licence: { number: "20B-MH-1001", validUntil: "2030-12-31" },
      revision: 0,
      createdBy: f.user.id,
      updatedBy: f.user.id,
    });

    const medicine = await Medicine.create({
      locationId: f.locationId,
      name: "Azithro 500",
      genericName: "Azithromycin",
      category: "tablet",
      price: 25,
      stockQuantity: 0,
      unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
      hsnCode: "30049099",
      gstRate: 5,
    });
    await pharmacyTaxFixture(f.locationId, [medicine.id], f.user.id);

    // 1. Save supplier contract: Rs 10/unit (1000 paise) + 2% tolerance (200 bps = 20 paise max)
    const contractRes = await app.inject({
      method: "PUT",
      url: "/api/pharmacy/supplier-contracts",
      headers: buyer.headers,
      payload: {
        locationId: f.locationId,
        supplierId: supplier.id,
        medicineId: medicine.id,
        contractReference: "RATE-LOCK-2026",
        priceBasis: "contract_rate",
        unitRatePaise: 1000,
        toleranceBps: 200,
        tolerancePaise: 0,
        blockOverTolerance: true,
        validFrom: "2026-01-01",
      },
    });
    expect(contractRes.statusCode, contractRes.body).toBe(200);
    expect(contractRes.json().data.unitRatePaise).toBe(1000);

    // 2. CSV preview emits variance warning when billed at 1200 paise/unit
    const csvRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/purchase-csv/preview",
      headers: buyer.headers,
      payload: {
        locationId: f.locationId,
        supplierId: supplier.id,
        priceBasis: "base_unit",
        csv: "item,packs,amount,gst,hsn,sell\nAzithro,1,120.00,5,3004,25.00",
        mapping: { source: "item", packs: "packs", baseAmount: "amount", gst: "gst", hsn: "hsn", sellingPrice: "sell" },
        matches: [{ sourceValue: "Azithro", medicineId: medicine.id, expectedUnitVersion: 1 }],
      },
    });
    expect(csvRes.statusCode, csvRes.body).toBe(200);
    expect(csvRes.json().data.rows[0].warnings.some((w: string) => /exceeds supplier contract rate/i.test(w))).toBe(true);

    // 3. Create purchase draft at 1200 paise/unit (+20% variance > 2% tolerance) -> base 12000 + 5% GST (600) = 12600
    const draftRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/purchases",
      headers: { ...buyer.headers, "idempotency-key": crypto.randomUUID() },
      payload: {
        locationId: f.locationId,
        supplierId: supplier.id,
        expectedSupplierRevision: supplier.revision,
        supplierInvoiceNumber: `SUP-${uid()}`,
        invoiceDate: "2026-12-01",
        statedTotalPaise: 12600,
        lines: [
          {
            lineId: `line-${uid()}`,
            medicineId: medicine.id,
            expectedUnitVersion: 1,
            packs: 1,
            looseUnits: 0,
            freePacks: 0,
            freeLooseUnits: 0,
            baseAmountPaise: 12000,
            discountPaise: 0,
            gstRateBps: 500,
            hsnCode: "30049099",
            sellingPricePaise: 2500,
          },
        ],
      },
    });
    expect(draftRes.statusCode, draftRes.body).toBe(201);
    const draft = draftRes.json().data;
    expect(draft.varianceApproval.status).toBe("pending_approval");
    expect(draft.varianceApproval.totalOverchargePaise).toBe(2000);
    expect(draft.lines[0].varianceSnapshot.exceeded).toBe(true);

    // 4. Posting fails while awaiting supervisor variance approval
    const blockedPost = await app.inject({
      method: "POST",
      url: `/api/pharmacy/purchases/${draft.id}/post`,
      headers: { ...buyer.headers, "idempotency-key": crypto.randomUUID() },
      payload: {
        locationId: f.locationId,
        expectedRevision: draft.revision,
        expectedSupplierRevision: supplier.revision,
        supplierStateCode: "27",
        taxMode: "sgst",
        costTreatment: "exclude_tax",
        roundOffPaise: 0,
        reviewReference: "CHECKED-BILL",
      },
    });
    expect(blockedPost.statusCode).toBe(409);
    expect(blockedPost.json().message).toMatch(/variance approval/i);

    // 5. Buyer without approve permission (or same editor) cannot approve variance
    const selfDeny = await app.inject({
      method: "POST",
      url: `/api/pharmacy/purchases/${draft.id}/variance-decision`,
      headers: buyer.headers,
      payload: {
        locationId: f.locationId,
        expectedRevision: draft.revision,
        decision: "approved",
        reviewReference: "SELF-TRY",
      },
    });
    expect(selfDeny.statusCode).toBe(403);

    // 6. Second supervisor approves variance
    const supApprove = await app.inject({
      method: "POST",
      url: `/api/pharmacy/purchases/${draft.id}/variance-decision`,
      headers: supervisor.headers,
      payload: {
        locationId: f.locationId,
        expectedRevision: draft.revision,
        decision: "approved",
        reviewReference: "SUPERVISOR-MKT-SPIKE",
        reviewNote: "Approved temporary market price increase",
      },
    });
    expect(supApprove.statusCode, supApprove.body).toBe(200);
    expect(supApprove.json().data.varianceApproval.status).toBe("approved");

    // 7. Re-post now succeeds and freezes varianceSummary into posting
    const postedRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/purchases/${draft.id}/post`,
      headers: { ...buyer.headers, "idempotency-key": crypto.randomUUID() },
      payload: {
        locationId: f.locationId,
        expectedRevision: supApprove.json().data.revision,
        expectedSupplierRevision: supplier.revision,
        supplierStateCode: "27",
        taxMode: "sgst",
        costTreatment: "exclude_tax",
        roundOffPaise: 0,
        reviewReference: "CHECKED-BILL",
      },
    });
    expect(postedRes.statusCode, postedRes.body).toBe(200);
    expect(postedRes.json().data.status).toBe("posted");
    const saved = await PharmacyPurchase.findById(draft.id).lean();
    expect(saved?.posting?.varianceSummary?.status).toBe("approved");
  });

  it("orchestrates closed-loop cross-branch lot recall, notifications, quarantine disposal, supplier return, and closure", async () => {
    const f = await pharmacyRetailFixture([
      "PHARMACY_SELL",
      "PHARMACY_COLLECT_PAYMENT",
      "PHARMACY_RETURN",
      "PHARMACY_ADJUST_STOCK",
      "MANAGE_ORGANIZATION",
    ]);
    const branch2 = await Location.create({
      organizationId: f.organizationId,
      name: "Branch Two",
      address: "200 Oak Rd, Mumbai 400001",
      city: "Mumbai",
      phone: "9888811111",
      timezone: "Asia/Kolkata",
      pharmacyCapability: {
        enabled: true,
        retailEnabled: true,
        wholesaleEnabled: false,
        inventoryMode: "tracked",
        revision: 1,
        reviewReference: "REV-B2",
        confirmedBy: f.user.id,
        confirmedAt: new Date(),
      },
    });
    await OrgMember.updateOne(
      { organizationId: f.organizationId, userId: f.user.id },
      { $set: { "locationAccess.locationIds": [f.locationId, branch2.id] } },
    );
    await pharmacyTaxFixture(branch2.id, [], f.user.id);

    const gProd = await PharmacyGlobalProduct.create({
      provider: "cdci",
      sourceId: `src-${uid()}`,
      name: "RecallTab",
      genericName: "Paracetamol",
      strength: "500mg",
      dosageForm: "tablet",
      manufacturer: "Acme Pharma",
      revision: 1,
      active: true,
      source: { release: "2026-12", reference: "CDCI", licenceSha256: "a".repeat(64), reviewReference: "REF", fileSha256: "b".repeat(64), rowSha256: "c".repeat(64), importedAt: new Date() },
    });

    const med1 = await Medicine.create({
      locationId: f.locationId,
      globalProductId: gProd._id,
      name: "RecallTab 500",
      genericName: "Paracetamol",
      category: "tablet",
      price: 10,
      hsnCode: "3004",
      gstRate: 5,
      stockQuantity: 10,
      unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
      scheduleType: "general",
      dispensingRevision: 1,
      dispensingReview: { scheduleType: "general", confirmedAt: new Date(), confirmedBy: f.user.id, reviewReference: "GEN-1" },
    });
    const med2 = await Medicine.create({
      locationId: branch2.id,
      globalProductId: gProd._id,
      name: "RecallTab 500",
      genericName: "Paracetamol",
      category: "tablet",
      price: 10,
      hsnCode: "3004",
      gstRate: 5,
      stockQuantity: 5,
      unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
      scheduleType: "general",
      dispensingRevision: 1,
      dispensingReview: { scheduleType: "general", confirmedAt: new Date(), confirmedBy: f.user.id, reviewReference: "GEN-2" },
    });
    await pharmacyTaxFixture(f.locationId, [med1.id], f.user.id);
    await pharmacyTaxFixture(branch2.id, [med2.id], f.user.id);

    const supplier = await PharmacyParty.create({
      organizationId: f.organizationId,
      locationIds: [f.locationId, branch2.id],
      name: "Acme Supplier",
      normalizedName: "acme supplier",
      kinds: ["supplier"],
      address: "Depot 1",
      stateCode: "27",
      gstRegistration: "registered",
      gstin: "27AAAAC1111C1Z9",
      licence: { number: "20B-MH-2002", validUntil: "2030-12-31" },
      revision: 0,
      createdBy: f.user.id,
      updatedBy: f.user.id,
    });

    const loc1 = await Location.findById(f.locationId).lean();
    const exp1 = lotExpiry({ precision: "day", value: "2028-12-31" }, loc1?.timezone || "Asia/Kolkata");
    const exp2 = lotExpiry({ precision: "day", value: "2028-12-31" }, branch2.timezone || "Asia/Kolkata");
    const batch1 = await MedicineBatch.create({
      organizationId: f.organizationId,
      locationId: f.locationId,
      medicineId: med1._id,
      batchNumber: "BAD-LOT-99",
      expiryDate: exp1.cutoff,
      expirySnapshot: exp1,
      quantity: 10,
      receivedQuantity: 10,
      lotVersion: 1,
      receiptLineId: `open-${uid()}`,
      receiptKind: "opening",
      openingSourceReference: "OPEN-RECALL-B1",
      receivedAt: new Date(),
      costBasis: { totalPaise: 5000, receivedBaseUnits: 10, currency: "INR" },
      purchaseCost: 5,
      sellingPricePaise: 1000,
      sellingPrice: 10,
      mrpPaise: 1200,
      mrp: 12,
      hsnCode: "3004",
      gstRate: 5,
      unitSnapshot: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
      status: "active",
    });
    const batch2 = await MedicineBatch.create({
      organizationId: f.organizationId,
      locationId: branch2.id,
      medicineId: med2._id,
      batchNumber: "BAD-LOT-99",
      expiryDate: exp2.cutoff,
      expirySnapshot: exp2,
      quantity: 5,
      receivedQuantity: 5,
      lotVersion: 1,
      receiptLineId: `open-${uid()}`,
      receiptKind: "opening",
      openingSourceReference: "OPEN-RECALL-B2",
      receivedAt: new Date(),
      costBasis: { totalPaise: 2500, receivedBaseUnits: 5, currency: "INR" },
      purchaseCost: 5,
      sellingPricePaise: 1000,
      sellingPrice: 10,
      mrpPaise: 1200,
      mrp: 12,
      hsnCode: "3004",
      gstRate: 5,
      unitSnapshot: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
      status: "active",
    });

    // Record one retail customer with email so trace + recall notify queues OutboundMessage
    const cust = await PharmacyParty.create({
      organizationId: f.organizationId,
      locationIds: [f.locationId],
      name: "Rahul Patient",
      normalizedName: "rahul patient",
      kinds: ["customer"],
      customerType: "retail",
      address: "10 Link Rd",
      phone: "9988776655",
      email: "rahul.recall@example.test",
      gstRegistration: "unregistered",
      revision: 0,
      createdBy: f.user.id,
      updatedBy: f.user.id,
    });
    // Record a retail sale of 2 units before recall
    const sellRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales",
      headers: { ...f.headers, "idempotency-key": crypto.randomUUID() },
      payload: {
        locationId: f.locationId,
        expectedProfileRevision: 1,
        expectedTotalPaise: 2000,
        invoiceDiscountPaise: 0,
        roundOffPaise: 0,
        customerId: cust.id,
        expectedCustomerRevision: cust.revision,
        lines: [{ lineId: `s-${uid()}`, medicineId: med1.id, expectedUnitVersion: 1, expectedStockRevision: med1.stockRevision ?? 0, quantity: 2, discountPaise: 0 }],
        payment: {
          locationId: f.locationId,
          expectedPaymentRevision: 0,
          expectedBalancePaise: 2000,
          cashTenderedPaise: 2000,
          manualConfirmed: true,
          entries: [{ componentId: `pay-${uid()}`, amountPaise: 2000, paymentMethod: "cash" }],
        },
      },
    });
    expect(sellRes.statusCode, sellRes.body).toBe(201);

    // 1. Initiate closed-loop recall
    const initRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/recalls",
      headers: f.headers,
      payload: {
        locationId: f.locationId,
        medicineId: med1.id,
        batchId: batch1.id,
        severity: "class_i",
        reason: "Manufacturer Class I contamination notice",
        noticeReference: "CDSCO-2026-88",
        confirmed: true,
      },
    });
    expect(initRes.statusCode, initRes.body).toBe(201);
    const recall = initRes.json().data;
    expect(recall.status).toBe("holds_applied");
    expect(recall.branchScopes).toHaveLength(2);
    expect(recall.summary.quarantinedUnits).toBe(13); // 8 remaining at branch1 + 5 at branch2
    expect(recall.affectedSupplies.length).toBe(1);
    expect(recall.affectedSupplies[0].recipientPhoneMasked).toMatch(/\*\*\*.*6655/);

    const updatedBatch2 = await MedicineBatch.findById(batch2.id).lean();
    expect(updatedBatch2?.status).toBe("quarantined");
    expect(updatedBatch2?.saleControl?.blocked).toBe(true);
    const staffNotifs = await Notification.find({ organizationId: f.organizationId, entityId: recall.id }).lean();
    expect(staffNotifs.length).toBeGreaterThan(0);

    // 2. Dispatch notifications
    const notifyRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/recalls/${recall.id}/notify`,
      headers: f.headers,
      payload: { locationId: f.locationId, expectedRevision: recall.revision, messageNote: "Return strips immediately" },
    });
    expect(notifyRes.statusCode, notifyRes.body).toBe(200);
    expect(notifyRes.json().data.status).toBe("notified");
    expect(notifyRes.json().data.summary.notifiedCount).toBe(1);
    const outbox = await OutboundMessage.find({ kind: "transactional_email" }).lean();
    expect(outbox.length).toBeGreaterThan(0);

    // 3. Premature close fails while quarantined units remain > 0
    const earlyClose = await app.inject({
      method: "POST",
      url: `/api/pharmacy/recalls/${recall.id}/close`,
      headers: f.headers,
      payload: {
        locationId: f.locationId,
        expectedRevision: notifyRes.json().data.revision,
        closureReference: "EARLY-TRY",
        dispositionSummary: "Attempt premature close",
        confirmedZeroRemaining: true,
      },
    });
    expect(earlyClose.statusCode).toBe(409);

    // 4. Branch 1 disposes 8 quarantined units via recall_disposal
    const dispRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/recalls/${recall.id}/dispose`,
      headers: f.headers,
      payload: {
        locationId: f.locationId,
        expectedRevision: notifyRes.json().data.revision,
        action: "quarantine_disposal",
        batchId: batch1.id,
        quantity: 8,
        referenceNote: "DESTRUCTION-CERT-01",
      },
    });
    expect(dispRes.statusCode, dispRes.body).toBe(200);
    expect(dispRes.json().data.summary.disposedUnits).toBe(8);

    // 5. Branch 2 returns its 5 quarantined units to supplier referencing active recallId
    const med2Reloaded = await Medicine.findById(med2.id).lean();
    const retRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/purchases/unlinked-returns",
      headers: { ...f.headers, "idempotency-key": crypto.randomUUID() },
      payload: {
        locationId: branch2.id,
        supplierId: supplier.id,
        recallId: recall.id,
        circularMode: "circular_72_option_b_challan",
        reason: "Closed-loop recall return of quarantined batch",
        reviewReference: "CDSCO-2026-88",
        lots: [
          {
            batchId: batch2.id,
            quantity: 5,
            expectedStockRevision: med2Reloaded?.stockRevision ?? 0,
            expectedCreditPaise: 2500,
          },
        ],
        expectedCreditPaise: 2500,
      },
    });
    expect(retRes.statusCode, retRes.body).toBe(201);
    const finalRecallState = await PharmacyRecall.findById(recall.id).lean();
    expect(finalRecallState?.summary?.supplierReturnedUnits).toBe(5);

    // 6. Now zero units remain -> recall closes cleanly
    const closeRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/recalls/${recall.id}/close`,
      headers: f.headers,
      payload: {
        locationId: f.locationId,
        expectedRevision: finalRecallState!.revision,
        closureReference: "FINAL-QA-SIGN-OFF",
        dispositionSummary: "8 disposed under cert, 5 returned to supplier",
        confirmedZeroRemaining: true,
      },
    });
    expect(closeRes.statusCode, closeRes.body).toBe(200);
    expect(closeRes.json().data.status).toBe("closed");
    expect(closeRes.json().data.closure.closureReference).toBe("FINAL-QA-SIGN-OFF");
  });
});
