import crypto from "node:crypto";
import mongoose from "mongoose";
import { beforeAll, describe, expect, it } from "vitest";
import { app } from "../index.ts";
import { Claim } from "../models/Claim.ts";
import { InsuranceTariff } from "../models/InsuranceTariff.ts";
import { Invoice } from "../models/Invoice.ts";
import { Location } from "../models/Location.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { Organization } from "../models/Organization.ts";
import { Patient } from "../models/Patient.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { Role } from "../models/Role.ts";
import { User } from "../models/User.ts";
import { createAuthSession } from "../utilities/helpers.ts";

const uid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);

beforeAll(async () => {
  await app.ready();
  await Promise.all(Object.values(mongoose.models).map(m => m.init()));
});

async function setupOrg() {
  const organizationId = (
    await Organization.create({ name: `Phase 6 Org ${uid()}`, city: "Ahmedabad", countryCode: "IN", currency: "INR" })
  ).id;
  const locationId = (
    await Location.create({
      organizationId,
      name: "Hospital Pharmacy",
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
    "PHARMACY_MANAGE_CATALOG",
    "PHARMACY_VIEW_SALES",
    "PHARMACY_SELL",
    "PHARMACY_PROCESS_RETURN",
    "PHARMACY_VIEW_STOCK",
    "MANAGE_BILLING",
  ];
  const roleName = `p6_role_${uid()}`;
  await Role.create({ organizationId, name: roleName, permissions });
  const user = await User.create({
    name: "Phase6 Tester",
    email: `p6_${uid()}@example.com`,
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
    revision: 1,
    registration: "regular",
    legalName: "Phase 6 Hospital Pharmacy",
    address: "Hospital Road",
    city: "Ahmedabad",
    pincode: "380015",
    stateCode: "24",
    gstin: "24AAACE1234F1Z5",
    drugLicenceNumbers: ["GJ-20-600", "GJ-21-601"],
    drugLicences: [
      { formType: "20", number: "GJ-20-600", validUntil: "2099-12-31", stateCode: "24", status: "active" },
      { formType: "21", number: "GJ-21-601", validUntil: "2099-12-31", stateCode: "24", status: "active" },
    ],
    authorisedSignatory: "Phase 6 Pharmacist",
    reviewReference: "REV-P6-1",
    minimumHsnDigits: 4,
    electronicReportingRequired: false,
    pricesIncludeTax: true,
    confirmedAt: new Date(),
    confirmedBy: user._id,
  });

  const medicine = await Medicine.create({
    locationId,
    name: `Ceftriaxone 1g ${uid()}`,
    genericName: "Ceftriaxone",
    category: "injection",
    price: 150,
    stockQuantity: 20,
    unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
  });
  const batch = await MedicineBatch.create({
    organizationId,
    locationId,
    medicineId: medicine._id,
    batchNumber: "IPD-B1",
    expiryDate: new Date("2028-12-31"),
    quantity: 20,
    sellingPrice: 150,
    purchaseCost: 90,
    receiptKind: "receipt",
    status: "active",
  });

  const patient = await Patient.create({
    organizationId,
    name: "IPD Patient One",
    phone: "9876543210",
  });

  return { organizationId, locationId, userId: user.id, token: session.accessToken, medicineId: medicine.id, batchId: batch.id, patientId: patient.id };
}

describe("Phase 6 Hospital IPD & Insurance Split-Billing", () => {
  it("6A: processes IPD ward requisition, FIFO issue, Nursing MAR, partial ward return, and OT crash cart par levels", async () => {
    const ctx = await setupOrg();
    const auth = { authorization: `Bearer ${ctx.token}` };

    const reqRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/ipd/requisitions",
      headers: auth,
      payload: {
        locationId: ctx.locationId,
        patientId: ctx.patientId,
        admissionRef: "IPD-2026-44",
        wardName: "ICU-1",
        bedNumber: "B-04",
        lines: [{ medicineId: ctx.medicineId, requestedQty: 6 }],
      },
    });
    expect(reqRes.statusCode).toBe(201);
    const reqId = reqRes.json().data._id;
    const lineId = reqRes.json().data.lines[0].lineId;

    const issueRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/ipd/requisitions/${reqId}/issue`,
      headers: auth,
      payload: { locationId: ctx.locationId },
    });
    expect(issueRes.statusCode).toBe(200);
    expect(issueRes.json().data.status).toBe("issued");
    expect((await Medicine.findById(ctx.medicineId).lean())?.stockQuantity).toBe(14);

    const marRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/ipd/requisitions/${reqId}/mar`,
      headers: auth,
      payload: { locationId: ctx.locationId, lineId, doseQty: 4, notes: "Morning + evening doses" },
    });
    expect(marRes.statusCode).toBe(200);

    const overReturnRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/ipd/requisitions/${reqId}/return`,
      headers: auth,
      payload: { locationId: ctx.locationId, lineId, returnQty: 3 },
    });
    expect(overReturnRes.statusCode).toBe(409);

    const returnRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/ipd/requisitions/${reqId}/return`,
      headers: auth,
      payload: { locationId: ctx.locationId, lineId, returnQty: 2 },
    });
    expect(returnRes.statusCode).toBe(200);
    expect((await Medicine.findById(ctx.medicineId).lean())?.stockQuantity).toBe(16);

    const cartRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/ipd/crash-carts",
      headers: auth,
      payload: {
        locationId: ctx.locationId,
        cartCode: "OT-CART-1",
        wardOrOtName: "OT-1",
        sealNumber: "SEAL-901",
        items: [{ medicineId: ctx.medicineId, parLevelQty: 5, currentQty: 3 }],
      },
    });
    expect(cartRes.statusCode).toBe(201);
    expect(cartRes.json().data.status).toBe("replenishment_due");
    const cartId = cartRes.json().data._id;

    const consumeRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/ipd/crash-carts/${cartId}/consume`,
      headers: auth,
      payload: { locationId: ctx.locationId, medicineId: ctx.medicineId, usedQty: 1 },
    });
    expect(consumeRes.statusCode).toBe(200);
    expect(consumeRes.json().data.items[0].currentQty).toBe(2);

    const replenishRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/ipd/crash-carts/${cartId}/replenish`,
      headers: auth,
      payload: { locationId: ctx.locationId, sealNumber: "SEAL-902" },
    });
    expect(replenishRes.statusCode).toBe(200);
    expect(replenishRes.json().data.status).toBe("sealed");
    expect(replenishRes.json().data.items[0].currentQty).toBe(5);
    // Initial crash cart fill transferred 3 (16 -> 13) and replenishment topped up 3 (13 -> 10)
    expect((await Medicine.findById(ctx.medicineId).lean())?.stockQuantity).toBe(10);

    const disRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/ipd/discharge-reconcile",
      headers: auth,
      payload: { locationId: ctx.locationId, admissionRef: "IPD-2026-44", patientId: ctx.patientId },
    });
    expect(disRes.statusCode).toBe(201);
    expect(disRes.json().data.totalAmount).toBe(600);

    const dupDisRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/ipd/discharge-reconcile",
      headers: auth,
      payload: { locationId: ctx.locationId, admissionRef: "IPD-2026-44", patientId: ctx.patientId },
    });
    expect(dupDisRes.statusCode).toBe(409);
  });

  it("6B: computes TPA split-billing quote and submits insurance claims linked to pharmacy invoices", async () => {
    const ctx = await setupOrg();
    const auth = { authorization: `Bearer ${ctx.token}` };

    await InsuranceTariff.create({
      organizationId: ctx.organizationId,
      tpaName: "CGHS",
      serviceCode: "MED-CEF",
      serviceName: "Ceftriaxone 1g",
      agreedRate: 150,
      isDisallowed: false,
      coPayPercentage: 20,
      isActive: true,
    });

    const quoteRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/insurance/split-quote",
      headers: auth,
      payload: {
        locationId: ctx.locationId,
        tpaName: "CGHS",
        preAuthCeilingPaise: 50000,
        lines: [
          { serviceCode: "MED-CEF", totalPaise: 100000 },
        ],
      },
    });
    expect(quoteRes.statusCode).toBe(200);
    expect(quoteRes.json().data.payerSharePaise).toBe(50000);
    expect(quoteRes.json().data.patientCopayPaise).toBe(50000);
    expect(quoteRes.json().data.preAuthExceededPaise).toBe(30000);

    const invoiceId = new mongoose.Types.ObjectId();
    await Invoice.collection.insertOne({
      _id: invoiceId,
      organizationId: new mongoose.Types.ObjectId(ctx.organizationId),
      locationId: new mongoose.Types.ObjectId(ctx.locationId),
      patientId: new mongoose.Types.ObjectId(ctx.patientId),
      doctorId: new mongoose.Types.ObjectId(ctx.userId),
      kind: "clinical",
      invoiceNumber: `PHM-${uid()}`,
      subtotal: 1000,
      taxAmount: 0,
      totalAmount: 1000,
      amountPaid: 0,
      balanceDue: 1000,
      paymentRevision: 0,
      status: "unpaid",
      items: [{ description: "Ceftriaxone 1g", quantity: 10, amount: 100, totalItemAmount: 1000 }],
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const claimRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/insurance/claims",
      headers: auth,
      payload: {
        locationId: ctx.locationId,
        invoiceId: String(invoiceId),
        patientId: ctx.patientId,
        payerName: "CGHS",
        policyNumber: "CGHS-POL-77",
        preAuthCode: "PA-2026",
        defaultCopayPercent: 10,
      },
    });
    expect(claimRes.statusCode).toBe(201);
    expect(claimRes.json().data.split.payerSharePaise).toBe(90000);
    expect(claimRes.json().data.split.patientCopayPaise).toBe(10000);
    const claimId = claimRes.json().data.claimId;
    expect(await Claim.countDocuments({ organizationId: ctx.organizationId, invoiceId })).toBe(1);

    const approveRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/insurance/claims/${claimId}/adjudicate`,
      headers: auth,
      payload: { locationId: ctx.locationId, status: "approved", approvedAmount: 900 },
    });
    expect(approveRes.statusCode).toBe(200);

    const settleRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/insurance/claims/${claimId}/adjudicate`,
      headers: auth,
      payload: { locationId: ctx.locationId, status: "settled", approvedAmount: 900 },
    });
    expect(settleRes.statusCode).toBe(200);
    expect(settleRes.json().data.status).toBe("settled");
    const invAfter = await Invoice.findById(invoiceId).lean();
    expect((invAfter as any)?.amountPaid).toBe(900);
  });
});
