import crypto from "node:crypto";
import mongoose from "mongoose";
import { beforeAll, describe, expect, it } from "vitest";
import { app } from "../index.ts";
import { Location } from "../models/Location.ts";
import { Medicine } from "../models/Medicine.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { Organization } from "../models/Organization.ts";
import { PharmacyGlobalProduct } from "../models/PharmacyGlobalProduct.ts";
import { PharmacyScheduleXRecord } from "../models/PharmacyScheduleXRecord.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { Role } from "../models/Role.ts";
import { User } from "../models/User.ts";
import { createAuthSession } from "../utilities/helpers.ts";
import { validateSellerLicences } from "../utilities/pharmacyLicences.ts";
import { withTransaction } from "../utilities/transaction.ts";
import { prepareRestrictedSupply } from "../services/PharmacyRestrictedSupply.ts";
import { checkDpcoCeiling } from "../services/PharmacyDpcoService.ts";
import {
  decryptNicPayloadWithSek,
  decryptNicSekWithAppKey,
  encryptNicAppKeyWithPublicKey,
  encryptNicPayloadWithSek,
  getIrpGspAdapter,
} from "../services/providers/IrpGspProvider.ts";

const uid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);

beforeAll(async () => {
  await app.ready();
  await Promise.all(Object.values(mongoose.models).map(m => m.init()));
});

async function setupOrg(drugLicences?: Array<{ formType: "20" | "21" | "20B" | "21B" | "20A" | "21A" | "20F" | "20G" | "other"; number: string; validUntil?: string }>) {
  const organizationId = (
    await Organization.create({ name: `Phase 5 Org ${uid()}`, city: "Ahmedabad", countryCode: "IN", currency: "INR" })
  ).id;
  const locationId = (
    await Location.create({
      organizationId,
      name: "Phase 5 Branch",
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
    "PHARMACY_VIEW_REPORTS",
    "PHARMACY_SELL",
  ];
  const roleName = `p5_role_${uid()}`;
  await Role.create({ organizationId, name: roleName, permissions });
  const user = await User.create({
    name: "Phase5 Tester",
    email: `p5_${uid()}@example.com`,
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
    legalName: "Phase 5 Pharmacy",
    gstin: "24AABCU9603R1ZM",
    stateCode: "24",
    address: "100 MG Road",
    city: "Ahmedabad",
    pincode: "380001",
    drugLicenceNumbers: ["GJ-AMD-20F-001"],
    drugLicences,
    authorisedSignatory: "Phase 5 Signatory",
    reviewReference: "REV-P5-1",
    minimumHsnDigits: 6,
    electronicReportingRequired: false,
    pricesIncludeTax: true,
    confirmedAt: new Date(),
    confirmedBy: user._id,
    revision: 1,
  });

  return { organizationId, locationId, userId: user.id, token: session.accessToken };
}

describe("Phase 5 Pharmacy Workflows", () => {
  it("5A: enforces granular Form 20A/21A Rule 62A, Form 20F/20G, and expiry checks", () => {
    expect(() =>
      validateSellerLicences(
        { drugLicences: [{ formType: "20", number: "L-1", validUntil: "2020-01-01" }] },
        "2026-11-29",
      ),
    ).toThrow(/expired/i);

    expect(() =>
      validateSellerLicences(
        { drugLicences: [{ formType: "20A", number: "RURAL-1", validUntil: "2030-01-01" }] },
        "2026-11-29",
        { scheduleType: "schedule_h" },
      ),
    ).toThrow(/Rule 62A/i);

    expect(() =>
      validateSellerLicences(
        { drugLicences: [{ formType: "20", number: "RET-1", validUntil: "2030-01-01" }] },
        "2026-11-29",
        { isWholesale: false, scheduleType: "schedule_x" },
      ),
    ).toThrow(/20F/i);

    expect(() =>
      validateSellerLicences(
        { drugLicences: [{ formType: "20F", number: "SX-1", validUntil: "2030-01-01" }] },
        "2026-11-29",
        { isWholesale: false, scheduleType: "schedule_x" },
      ),
    ).not.toThrow();
  });

  it("5B: enforces Schedule X vault custody & Rule 65(9) 2-year retention register", async () => {
    const ctx = await setupOrg([
      { formType: "20F", number: "GJ-20F-001", validUntil: "2030-12-31" },
      { formType: "20G", number: "GJ-20G-001", validUntil: "2030-12-31" },
    ]);
    const med = await Medicine.create({
      locationId: ctx.locationId,
      name: `Morphine 10mg ${uid()}`,
      genericName: "Morphine",
      category: "tablet",
      scheduleType: "schedule_x",
      price: 50,
      stockQuantity: 20,
      unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
    });

    await expect(
      withTransaction(() =>
        prepareRestrictedSupply(med.id, ctx.locationId, 2, {
          organizationId: ctx.organizationId,
          invoiceId: new mongoose.Types.ObjectId(),
          dispensedBy: ctx.userId,
          vaultCustodyVerified: false,
        }),
      ),
    ).rejects.toThrow(/vault custody/i);

    const invoiceId = new mongoose.Types.ObjectId();
    await expect(
      withTransaction(() =>
        prepareRestrictedSupply(med.id, ctx.locationId, 2, {
          organizationId: ctx.organizationId,
          invoiceId,
          dispensedBy: ctx.userId,
          wholesaleSale: true,
          vaultCustodyVerified: true,
          signedIndentRef: "IND-2026-88",
          buyerLicenceNumber: "MH-20F-999",
        }),
      ),
    ).rejects.toThrow(/wholesale supply is disabled/i);
    await PharmacyTaxProfile.updateOne({ locationId: ctx.locationId }, { $set: { drugLicences: [] } });
    const retailContext = {
      organizationId: ctx.organizationId,
      invoiceId,
      dispensedBy: ctx.userId,
      vaultCustodyVerified: true,
      prescriptionCopyRef: "RX-DUP-2026-88",
    };
    await expect(withTransaction(() =>
      prepareRestrictedSupply(med.id, ctx.locationId, 2, retailContext),
    )).rejects.toThrow(/active form 20F licence/i);
    await PharmacyTaxProfile.updateOne({ locationId: ctx.locationId }, { $set: {
      drugLicences: [{ formType: "20F", number: "GJ-20F-001", validUntil: "2030-12-31" }],
    } });
    await withTransaction(() =>
      prepareRestrictedSupply(med.id, ctx.locationId, 2, retailContext),
    );

    const regRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/schedule-x-register?locationId=${ctx.locationId}`,
      headers: { authorization: `Bearer ${ctx.token}` },
    });
    expect(regRes.statusCode).toBe(200);
    const items = regRes.json().data.items;
    expect(items.length).toBe(1);
    expect(items[0].channel).toBe("retail");
    expect(items[0].prescriptionCopyRef).toBe("RX-DUP-2026-88");
    const createdAt = new Date(items[0].createdAt).getTime();
    const retentionUntil = new Date(items[0].retentionUntil).getTime();
    expect(retentionUntil - createdAt).toBeGreaterThanOrEqual(730 * 24 * 60 * 60 * 1000);
    expect(await PharmacyScheduleXRecord.countDocuments({ organizationId: ctx.organizationId })).toBe(1);
  });

  it("5C: enforces NPPA DPCO 2013 ceiling prices and emits GST rate mismatch warnings", async () => {
    const ctx = await setupOrg();
    const auth = { authorization: `Bearer ${ctx.token}` };

    const saveRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/dpco-ceilings",
      headers: auth,
      payload: {
        locationId: ctx.locationId,
        genericName: "Metformin 500mg",
        ceilingPricePaise: 150,
        gstRatePercent: 5,
        notificationRef: "S.O. 2026-DPCO-1",
        effectiveFrom: "2026-04-01",
      },
    });
    expect(saveRes.statusCode).toBe(201);

    const warnCheck = await checkDpcoCeiling({
      organizationId: ctx.organizationId,
      genericName: "Metformin 500mg",
      unitSellingPaiseExclTax: 140,
      gstRatePercent: 12,
    });
    expect(warnCheck.violated).toBe(false);
    expect(warnCheck.gstWarning).toContain("5% GST");

    const globalProd = await PharmacyGlobalProduct.create({
      provider: "reviewed",
      sourceId: `REV-DPCO-${uid()}`,
      name: `Glycomet 500 ${uid()}`,
      genericName: "Metformin 500mg",
      hsnCode: "30049099",
      gstRate: 5,
      source: {
        release: "2026-11",
        reference: "NPPA",
        licenceSha256: "abc",
        reviewReference: "REV-DPCO",
        fileSha256: "def",
        rowSha256: "ghi",
        importedAt: new Date(),
      },
    });

    const overCapRes = await app.inject({
      method: "POST",
      url: `/api/pharmacy/catalogue/global/${globalProd.id}/adopt`,
      headers: auth,
      payload: {
        locationId: ctx.locationId,
        expectedRevision: 1,
        sellingPricePaise: 250,
        category: "tablet",
        unitDefinition: { version: 1, baseUnit: "tablet", packUnit: "strip", unitsPerPack: 10 },
        confirmedIdentity: true,
      },
    });
    expect(overCapRes.statusCode).toBe(409);
    expect(overCapRes.json().message).toContain("DPCO 2013 ceiling price exceeded");
  });

  it("5D: resolves nic_irp_v1 and cleartax_compatible adapters and completes RSA-2048/AES-256 SEK round-trip", () => {
    expect(getIrpGspAdapter("nic_irp_v1")).not.toBe(getIrpGspAdapter("generic_gsp_rest"));
    expect(getIrpGspAdapter("cleartax_compatible")).not.toBe(getIrpGspAdapter("generic_gsp_rest"));

    const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pubPem = publicKey.export({ type: "pkcs1", format: "pem" }).toString();
    const appKey = crypto.randomBytes(32);

    const encAppKey = encryptNicAppKeyWithPublicKey(appKey, pubPem);
    const recoveredAppKey = crypto.privateDecrypt(
      { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING },
      Buffer.from(encAppKey, "base64"),
    );
    expect(recoveredAppKey.equals(appKey)).toBe(true);

    const sek = crypto.randomBytes(32);
    const cipherSek = crypto.createCipheriv("aes-256-ecb", appKey, null);
    const encSek = Buffer.concat([cipherSek.update(sek), cipherSek.final()]).toString("base64");
    const decryptedSek = decryptNicSekWithAppKey(encSek, appKey);
    expect(decryptedSek.equals(sek)).toBe(true);

    const samplePayload = { Version: "1.1", DocDtls: { No: "INV-001" } };
    const encPayload = encryptNicPayloadWithSek(samplePayload, decryptedSek);
    const decPayload = decryptNicPayloadWithSek<typeof samplePayload>(encPayload, decryptedSek);
    expect(decPayload).toEqual(samplePayload);
  });
});
