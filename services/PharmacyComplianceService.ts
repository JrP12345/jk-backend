import crypto from "node:crypto";
import type { FastifyRequest } from "fastify";
import mongoose from "mongoose";
import { eventBus } from "../events/eventBus.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { Invoice } from "../models/Invoice.ts";
import { InvoiceCreditNote } from "../models/InvoiceCreditNote.ts";
import { PharmacyComplianceGateway } from "../models/PharmacyComplianceGateway.ts";
import { PharmacyCreditNoteCompliance } from "../models/PharmacyCreditNoteCompliance.ts";
import { PharmacyDeliveryChallan } from "../models/PharmacyDeliveryChallan.ts";
import { PharmacyDispense } from "../models/PharmacyDispense.ts";
import { PharmacyFinancialNote } from "../models/PharmacyFinancialNote.ts";
import { PharmacyFinancialNoteCompliance } from "../models/PharmacyFinancialNoteCompliance.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyReturn } from "../models/PharmacyReturn.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { identifier, object, text, whole } from "../schemas/pharmacyPurchases.ts";
import { decryptField, encryptField } from "../utilities/cryptoEnvelope.ts";
import { getLocationTimezone } from "../utilities/locationTime.ts";
import {
  assertMandatoryRegistrationForCompliance,
  buildNicEinvoiceJson,
  buildNicEwbJson,
  documentAgeCalendarDays,
  EINVOICE_30_DAY_LIMIT_DAYS,
  EWB_DEFAULT_THRESHOLD_PAISE,
  formatSlashDate,
  GSTIN_REGEX,
  IRN_CANCEL_REASON_CODES,
  normalizePinCode,
  normalizeTransporterId,
  normalizeVehicleNumber,
  TRANSPORT_MODES,
  validateDispatchPartBCompleteness,
  validateGenuineEwbBundle,
  verifyAndBindIrnEvidence,
  type VerifyIrnEvidenceResult,
  type TransportMode,
} from "../utilities/pharmacyCompliance.ts";
import { scrubGatewaySecrets, validateApprovedGatewayUrl } from "../utilities/pharmacyGatewaySecurity.ts";
import { getEffectivePermissions } from "../utilities/permissions.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { CommandError, executeRecordedCommand } from "./CommandReceiptService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { getIrpGspAdapter, IrpUpstreamError, type IrpGatewayCredentials } from "./providers/IrpGspProvider.ts";

export const GATEWAY_SECRET_FIELDS = "+clientSecretCiphertext +passwordCiphertext";
export type IrnTargetKind = "invoice" | "credit_note" | "financial_note";
const LEASE_DURATION_MS = 45_000;

function parseAckDtMs(ackDt?: string | null, fallback?: Date | null): number | undefined {
  if (typeof ackDt === "string" && ackDt.trim()) {
    const clean = ackDt.trim().replace(" ", "T");
    const withTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(clean) ? clean : `${clean}+05:30`;
    const parsed = Date.parse(withTz);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback?.getTime();
}

async function requireOwner(req: FastifyRequest) {
  if (
    !req.user ||
    (req.user.role !== "root" &&
      !(await getEffectivePermissions(req.user.role, req.user.organization_id, req.user.authVersion, true)).has("MANAGE_ORGANIZATION"))
  ) {
    throw new CommandError(403, "Only an organization administrator can configure GSP / IRP compliance credentials");
  }
}

export async function complianceGatewaySettings(req: FastifyRequest, write = false) {
  await requireOwner(req);
  const input = object(
    write ? req.body : req.query,
    write
      ? [
          "locationId",
          "expectedRevision",
          "providerType",
          "environment",
          "baseUrl",
          "gstin",
          "clientId",
          "username",
          "clientSecret",
          "password",
          "enabled",
          "confirmed",
          "organizationId",
          "organization_id",
        ]
      : ["locationId", "organizationId", "organization_id"],
  );
  const scope = await purchaseScope(req, input.locationId);

  if (!write) {
    const row = await PharmacyComplianceGateway.findOne({ organizationId: scope.organizationId, locationId: scope.locationId }).lean();
    return {
      locationId: scope.locationId,
      configured: Boolean(row),
      providerType: row?.providerType || "generic_gsp_rest",
      environment: row?.environment || "sandbox",
      baseUrl: row?.baseUrl || "",
      gstin: row?.gstin || "",
      clientId: row?.clientId || "",
      username: row?.username || "",
      enabled: row?.enabled || false,
      revision: row?.revision || 0,
      lastVerifiedAt: row?.lastVerifiedAt || null,
      lastAuthError: row?.lastAuthError || null,
      lastAuthFailedAt: row?.lastAuthFailedAt || null,
      authFailureCount: row?.authFailureCount || 0,
    };
  }

  if (input.confirmed !== true || typeof input.enabled !== "boolean") {
    throw new CommandError(400, "Confirm compliance gateway ownership, mode, and active status");
  }
  if (!["generic_gsp_rest", "nic_irp_v1", "cleartax_compatible"].includes(String(input.providerType))) {
    throw new CommandError(400, "Unsupported IRP / GSP provider adapter");
  }
  if (!["sandbox", "production"].includes(String(input.environment))) {
    throw new CommandError(400, "Select sandbox or production gateway environment");
  }
  const providerType = String(input.providerType) as IrpGatewayCredentials["providerType"];
  const environment = String(input.environment) as IrpGatewayCredentials["environment"];
  const normalizedBaseUrl = validateApprovedGatewayUrl(String(input.baseUrl || ""), providerType, environment);
  const gstin = text(input.gstin, "branch GSTIN", 15, 15).toUpperCase();
  if (!GSTIN_REGEX.test(gstin)) {
    throw new CommandError(400, "Gateway GSTIN must be a valid 15-character GSTIN");
  }
  const profile = await PharmacyTaxProfile.findOne({ organizationId: scope.organizationId, locationId: scope.locationId }).lean();
  if (!profile || profile.registration !== "regular") {
    throw new CommandError(409, "GSP / IRP compliance gateway requires a Regular GST Pharmacy Tax Profile at this branch");
  }
  if (!profile.gstin || profile.gstin.trim().toUpperCase() !== gstin) {
    throw new CommandError(
      409,
      `Gateway GSTIN (${gstin}) must match the branch Pharmacy Tax Profile GSTIN (${profile.gstin || "unconfigured"})`,
    );
  }
  const clientId = text(input.clientId, "GSP client ID", 2, 120);
  const username = text(input.username, "IRP/GSP API username", 2, 120);
  const expectedRevision = whole(input.expectedRevision, "compliance gateway revision", Number.MAX_SAFE_INTEGER - 1);

  return withTransaction(async session => {
    if (!session) throw new CommandError(503, "Compliance configuration requires transaction support");
    const existing = await PharmacyComplianceGateway.findOne({
      organizationId: scope.organizationId,
      locationId: scope.locationId,
    })
      .select(GATEWAY_SECRET_FIELDS)
      .session(session);
    if ((existing?.revision || 0) !== expectedRevision) {
      throw new CommandError(409, "Compliance gateway settings changed; reload before saving");
    }
    const rawSecret = typeof input.clientSecret === "string" && input.clientSecret.trim() ? input.clientSecret.trim() : undefined;
    const rawPassword = typeof input.password === "string" && input.password.trim() ? input.password.trim() : undefined;
    if (!existing && (!rawSecret || !rawPassword)) {
      throw new CommandError(400, "Enter initial GSP client secret and IRP API password");
    }
    const fields = {
      organizationId: scope.organizationId,
      locationId: scope.locationId,
      providerType,
      environment,
      baseUrl: normalizedBaseUrl,
      gstin,
      clientId,
      username,
      clientSecretCiphertext: rawSecret ? encryptField(rawSecret) : existing!.clientSecretCiphertext,
      passwordCiphertext: rawPassword ? encryptField(rawPassword) : existing!.passwordCiphertext,
      enabled: input.enabled,
      revision: expectedRevision + 1,
      confirmedBy: scope.actorId,
      authFailureCount: 0,
    };
    const saved = existing
      ? await PharmacyComplianceGateway.findOneAndUpdate(
          { _id: existing._id, revision: expectedRevision },
          { $set: fields, $unset: { lastAuthError: 1, lastAuthFailedAt: 1 } },
          { session, returnDocument: "after", runValidators: true },
        )
      : await createWithSession(PharmacyComplianceGateway, fields, session);
    if (!saved) throw new CommandError(409, "Compliance gateway changed; reload before saving");

    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_COMPLIANCE_GATEWAY_CONFIGURED",
        category: "ADMIN",
        targetModel: "PharmacyComplianceGateway",
        targetId: saved._id,
        details: {
          locationId: scope.locationId,
          providerType: saved.providerType,
          environment: saved.environment,
          enabled: saved.enabled,
          revision: saved.revision,
        },
      },
      session,
    );

    return {
      locationId: scope.locationId,
      configured: true,
      providerType: saved.providerType,
      environment: saved.environment,
      baseUrl: saved.baseUrl,
      gstin: saved.gstin,
      clientId: saved.clientId,
      username: saved.username,
      enabled: saved.enabled,
      revision: saved.revision,
      lastVerifiedAt: saved.lastVerifiedAt || null,
      lastAuthError: null,
      lastAuthFailedAt: null,
      authFailureCount: 0,
    };
  });
}

export async function loadGatewayCredentials(organizationId: string, locationId: string): Promise<IrpGatewayCredentials> {
  const [row, profile] = await Promise.all([
    PharmacyComplianceGateway.findOne({ organizationId, locationId }).select(GATEWAY_SECRET_FIELDS).lean(),
    PharmacyTaxProfile.findOne({ organizationId, locationId }).lean(),
  ]);
  if (!row || !row.enabled) {
    throw new CommandError(
      409,
      "GSP / IRP API credentials are not configured or enabled for this branch. Configure credentials in Tax Settings or use the permitted manual GST portal JSON workflow.",
    );
  }
  if (!profile || profile.registration !== "regular" || !profile.gstin || profile.gstin.trim().toUpperCase() !== row.gstin.trim().toUpperCase()) {
    throw new CommandError(
      409,
      "Branch tax profile registration or GSTIN does not match the configured compliance gateway. Update Compliance Gateway Settings first.",
    );
  }
  const verifiedUrl = validateApprovedGatewayUrl(row.baseUrl, row.providerType, row.environment);
  let clientSecret: string;
  let password: string;
  try {
    clientSecret = decryptField(row.clientSecretCiphertext);
    password = decryptField(row.passwordCiphertext);
  } catch {
    throw new CommandError(409, "Stored IRP/GSP credentials could not be decrypted; re-enter credentials in Tax Settings.");
  }
  return {
    providerType: row.providerType,
    environment: row.environment,
    baseUrl: verifiedUrl,
    gstin: row.gstin.trim().toUpperCase(),
    clientId: row.clientId,
    username: row.username,
    clientSecret,
    password,
  };
}

async function recordGatewayAuthOutcome(organizationId: string, locationId: string, ok: boolean, errorMessage?: string) {
  if (ok) {
    await PharmacyComplianceGateway.updateOne(
      { organizationId, locationId },
      { $set: { lastVerifiedAt: new Date(), authFailureCount: 0 }, $unset: { lastAuthError: 1, lastAuthFailedAt: 1 } },
    ).catch(() => {});
  } else {
    await PharmacyComplianceGateway.updateOne(
      { organizationId, locationId },
      {
        $set: {
          lastAuthFailedAt: new Date(),
          lastAuthError: String(errorMessage || "IRP/GSP authentication failed").slice(0, 500),
        },
        $inc: { authFailureCount: 1 },
      },
    ).catch(() => {});
  }
}

function buildSellerDtls(profile: any, docIssuer?: any) {
  const src = docIssuer || profile;
  return {
    gstin: String(src.gstin || profile?.gstin || "").trim().toUpperCase(),
    legalName: String(src.legalName || profile?.legalName || ""),
    address: String(src.address || profile?.address || ""),
    city: src.city || profile?.city,
    pincode: String(src.pincode || profile?.pincode || ""),
    stateCode: String(src.stateCode || profile?.stateCode || ""),
  };
}

function buildInvoicePayloadData(invoice: any, dispense: any | null, profile: any, timezone: string) {
  const doc = invoice.taxDocument || {};
  const rec = doc.recipient || {};
  const disp = invoice.dispatch;
  const tpShip = doc.thirdPartyShipTo;
  const seller = buildSellerDtls(profile, doc.issuer);
  const buyerPin = rec.pincode || disp?.shippingPinCode || "";
  const sellerPin = seller.pincode;
  const buyerAddress = rec.address || invoice.customerSnapshot?.address || "";
  const buyerState = String(rec.stateCode || "");
  const shipLegalName = String(tpShip?.legalName || rec.name || invoice.customerSnapshot?.name || "");
  const shipAddress = String(disp?.shippingAddress || rec.deliveryAddress || tpShip?.address || "");
  const shipPin = disp?.shippingPinCode || rec.shippingPincode || tpShip?.pincode || buyerPin;
  const shipCity = disp?.shippingCity || rec.shippingCity || tpShip?.city;
  const shipState = String(disp?.shippingStateCode || rec.shippingStateCode || tpShip?.stateCode || buyerState);
  const isShipSame =
    doc.supplyNature !== "third_party_bill_to_ship_to" &&
    !tpShip &&
    ((!shipAddress && shipPin === buyerPin && shipState === buyerState) ||
      (shipAddress === buyerAddress && shipPin === buyerPin && shipState === buyerState));

  assertMandatoryRegistrationForCompliance({
    sellerProfile: seller,
    buyerSnapshot: {
      name: rec.name || invoice.customerSnapshot?.name,
      address: buyerAddress,
      pincode: buyerPin,
      stateCode: rec.stateCode,
      gstin: invoice.customerGstin || rec.gstin,
      shippingPinCode: shipPin,
    },
    documentNumber: invoice.invoiceNumber,
    invoiceType: invoice.invoiceType || "B2B",
    requireEinvoiceFields: true,
    requireEwbPinFields: false,
  });

  if (profile?.complianceConfig?.turnoverTier === "10cr_and_above") {
    const age = documentAgeCalendarDays(invoice.issuedAt, new Date(), timezone);
    if (age > EINVOICE_30_DAY_LIMIT_DAYS) {
      throw new CommandError(
        409,
        `GST IRP 30-day reporting deadline exceeded (${age} days old for Rs. 10 Cr+ AATO taxpayer); NIC IRP rejects backdated e-Invoices older than 30 days.`,
      );
    }
  }

  const dispenseById = new Map<string, any>((dispense?.lines || []).map((l: any) => [String(l._id), l]));
  const calc = invoice.calculation || {};
  const calcLines: any[] = Array.isArray(calc.lines) ? calc.lines : [];
  const totals = calc.totals || {};

  const ewb = invoice.eWayBill;
  const includeEwb = Boolean(
    ewb?.applicable &&
      disp?.transportMode &&
      (disp.vehicleNo || disp.transporterId),
  );

  return buildNicEinvoiceJson({
    docType: "INV",
    docNo: invoice.invoiceNumber,
    issuedAt: invoice.issuedAt,
    timezone,
    invoiceType: invoice.invoiceType || "B2B",
    reverseCharge: Boolean(doc.reverseCharge),
    seller: {
      gstin: seller.gstin,
      legalName: seller.legalName,
      address: seller.address,
      city: seller.city,
      pincode: sellerPin,
      stateCode: seller.stateCode,
    },
    buyer: {
      gstin: String(invoice.customerGstin || rec.gstin || "").toUpperCase(),
      legalName: String(rec.name || invoice.customerSnapshot?.name || ""),
      pos: String(invoice.placeOfSupply || doc.placeOfSupply || rec.stateCode || ""),
      address: buyerAddress,
      city: rec.city,
      pincode: buyerPin,
      stateCode: String(rec.stateCode || ""),
    },
    ...(!isShipSame
      ? {
          shipTo: {
            ...(tpShip?.gstin ? { gstin: String(tpShip.gstin).toUpperCase() } : {}),
            legalName: shipLegalName,
            address: shipAddress || buyerAddress,
            city: shipCity,
            pincode: shipPin,
            stateCode: shipState,
          },
        }
      : {}),
    lines: (invoice.items || []).map((item: any, index: number) => {
      const dispLine = dispenseById.get(String(item.pharmacyDispenseLineId));
      const calcLine = calcLines.find(c => c.lineId === item.calculationLineId) || calcLines[index];
      const firstBatch = dispLine?.pricingAllocations?.[0];
      const billedQty = Number(item.billedQuantity ?? item.quantity ?? 1);
      const lineDiscPaise = Number(item.lineDiscountPaise ?? calcLine?.lineDiscountPaise ?? 0);
      const invDiscSharePaise = Number(calcLine?.invoiceDiscountPaise ?? 0);
      const discPaise = lineDiscPaise + invDiscSharePaise;
      const basePaise = Number(item.baseAmountPaise ?? calcLine?.baseAmountPaise ?? Math.round((item.amount || 0) * billedQty * 100));
      const grossBeforeDisc = basePaise + discPaise;
      const unitRatePaise =
        item.billedRateNumeratorPaise !== undefined && item.billedRateDenominatorUnits
          ? Math.round(item.billedRateNumeratorPaise / item.billedRateDenominatorUnits)
          : billedQty > 0
            ? Math.round(grossBeforeDisc / billedQty)
            : 0;
      const sgstCombined = (item.sgstPaise || 0) + (item.utgstPaise || 0);
      return {
        slNo: index + 1,
        description: String(item.description || "Pharmaceutical goods"),
        hsnCode: String(item.hsnSacCode || "3004"),
        quantity: billedQty,
        freeQuantity: item.freeQuantity ?? 0,
        unitCode: String(item.unitCode || "OTH"),
        unitRatePaise,
        totAmtPaise: grossBeforeDisc,
        discountPaise: discPaise,
        assAmtPaise: basePaise,
        gstRate: Number(item.gstRate ?? 0),
        igstPaise: Number(item.igstPaise ?? 0),
        cgstPaise: Number(item.cgstPaise ?? 0),
        sgstPaise: sgstCombined,
        totItemValPaise: Number(item.grossAmountPaise ?? basePaise),
        ...(firstBatch?.batchNumber
          ? { batchName: firstBatch.batchNumber, expiryDate: firstBatch.expiryDate }
          : {}),
      };
    }),
    totals: {
      assValPaise: Number(totals.baseAmountPaise ?? Math.round((invoice.subtotal || 0) * 100)),
      cgstValPaise: Number(totals.cgstPaise ?? Math.round((invoice.cgstTotal || 0) * 100)),
      sgstValPaise: Number((totals.sgstPaise ?? 0) + (totals.utgstPaise ?? 0)) || Math.round(((invoice.sgstTotal || 0) + (invoice.utgstTotal || 0)) * 100),
      igstValPaise: Number(totals.igstPaise ?? Math.round((invoice.igstTotal || 0) * 100)),
      // Document invoiceDiscountPaise is already prorated into each ItemList AssAmt / Discount above.
      discountPaise: 0,
      roundOffPaise: Number(totals.roundOffPaise ?? 0),
      totInvValPaise: Number(totals.payablePaise ?? Math.round((invoice.totalAmount || 0) * 100)),
    },
    ...(includeEwb
      ? {
          ewbDetails: {
            transporterId: disp.transporterId,
            transporterName: disp.transporterName,
            transMode: disp.transportMode,
            distanceKm: disp.distanceKm ?? 0,
            transDocNo: disp.consignmentRef,
            transDocDate: disp.consignmentDate
              ? `${disp.consignmentDate.slice(8, 10)}/${disp.consignmentDate.slice(5, 7)}/${disp.consignmentDate.slice(0, 4)}`
              : undefined,
            vehicleNo: disp.vehicleNo,
            vehicleType: disp.vehicleType,
          },
        }
      : {}),
  });
}

function buildCreditNotePayloadData(note: any, sourceInvoice: any, profile: any, timezone: string, returnDoc?: any) {
  if (note.noteKind === "commercial_credit_note") {
    throw new CommandError(409, "Commercial credit notes do not carry GST output adjustments and do not require an IRN");
  }
  const doc = note.issuerSnapshot || sourceInvoice.taxDocument || {};
  const rec = doc.recipient || {};
  const seller = buildSellerDtls(profile, doc.issuer);
  const buyerPin = rec.pincode || sourceInvoice.dispatch?.shippingPinCode || "";

  assertMandatoryRegistrationForCompliance({
    sellerProfile: seller,
    buyerSnapshot: {
      name: rec.name || sourceInvoice.customerSnapshot?.name,
      address: rec.address || sourceInvoice.customerSnapshot?.address,
      pincode: buyerPin,
      stateCode: rec.stateCode,
      gstin: sourceInvoice.customerGstin || rec.gstin,
    },
    documentNumber: note.creditNoteNumber,
    invoiceType: sourceInvoice.invoiceType || "B2B",
    requireEinvoiceFields: true,
    requireEwbPinFields: false,
  });

  if (profile?.complianceConfig?.turnoverTier === "10cr_and_above") {
    const age = documentAgeCalendarDays(note.issuedAt, new Date(), timezone);
    if (age > EINVOICE_30_DAY_LIMIT_DAYS) {
      throw new CommandError(
        409,
        `GST IRP 30-day reporting deadline exceeded (${age} days old for Credit Note ${note.creditNoteNumber}).`,
      );
    }
  }

  const srcItems: any[] = Array.isArray(sourceInvoice.items) ? sourceInvoice.items : [];
  const returnLines: any[] = Array.isArray(returnDoc?.lines) ? returnDoc.lines : [];
  const crnLines = returnLines.length
    ? returnLines.map((rl: any, index: number) => {
        const matchedItem =
          srcItems.find(it => String(it.pharmacyDispenseLineId || "") === String(rl.sourceLineId)) ||
          srcItems.find(it => String(it.description || "") === String(rl.description || ""));
        const billedQty = Number(rl.billedQuantity ?? rl.quantity ?? 0);
        const freeQty = Number(rl.freeQuantity ?? 0);
        const basePaise = Number(rl.baseAmountPaise ?? 0);
        const unitRatePaise = billedQty > 0 ? Math.round(basePaise / billedQty) : 0;
        const hsnCode = String(matchedItem?.hsnSacCode || "3004");
        const unitCode = String(matchedItem?.unitCode || "OTH");
        const gstRate = Number(matchedItem?.gstRate ?? 0);
        return {
          slNo: index + 1,
          description: String(rl.description || matchedItem?.description || "Pharmaceutical return credit").slice(0, 300),
          hsnCode,
          quantity: billedQty,
          ...(freeQty > 0 ? { freeQuantity: freeQty } : {}),
          unitCode,
          unitRatePaise,
          totAmtPaise: basePaise,
          discountPaise: 0,
          assAmtPaise: basePaise,
          gstRate,
          igstPaise: Number(rl.igstPaise ?? 0),
          cgstPaise: Number(rl.cgstPaise ?? 0),
          sgstPaise: Number((rl.sgstPaise ?? 0) + (rl.utgstPaise ?? 0)),
          totItemValPaise: Number(rl.grossAmountPaise ?? basePaise),
          ...(rl.batchNumber ? { batchName: String(rl.batchNumber) } : {}),
        };
      })
    : [
        {
          slNo: 1,
          description: `Sales Return Credit (${note.sourceInvoiceNumber}): ${note.reason}`.slice(0, 300),
          hsnCode: String(srcItems[0]?.hsnSacCode || "3004"),
          quantity: 1,
          unitCode: String(srcItems[0]?.unitCode || "OTH"),
          unitRatePaise: note.baseAmountPaise,
          totAmtPaise: note.baseAmountPaise,
          discountPaise: 0,
          assAmtPaise: note.baseAmountPaise,
          gstRate:
            note.baseAmountPaise > 0
              ? Number((((note.cgstPaise + note.sgstPaise + note.utgstPaise + note.igstPaise) * 100) / note.baseAmountPaise).toFixed(2))
              : Number(srcItems[0]?.gstRate ?? 0),
          igstPaise: note.igstPaise,
          cgstPaise: note.cgstPaise,
          sgstPaise: note.sgstPaise + (note.utgstPaise ?? 0),
          totItemValPaise: note.grossAmountPaise,
        },
      ];

  return buildNicEinvoiceJson({
    docType: "CRN",
    docNo: note.creditNoteNumber,
    issuedAt: note.issuedAt,
    timezone,
    invoiceType: sourceInvoice.invoiceType || "B2B",
    reverseCharge: false,
    seller: {
      gstin: seller.gstin,
      legalName: seller.legalName,
      address: seller.address,
      city: seller.city,
      pincode: seller.pincode,
      stateCode: seller.stateCode,
    },
    buyer: {
      gstin: String(sourceInvoice.customerGstin || rec.gstin || "").toUpperCase(),
      legalName: String(rec.name || sourceInvoice.customerSnapshot?.name || ""),
      pos: String(sourceInvoice.placeOfSupply || doc.placeOfSupply || rec.stateCode || ""),
      address: String(rec.address || sourceInvoice.customerSnapshot?.address || ""),
      city: rec.city,
      pincode: buyerPin,
      stateCode: String(rec.stateCode || ""),
    },
    lines: crnLines,
    totals: {
      assValPaise: note.baseAmountPaise,
      cgstValPaise: note.cgstPaise,
      sgstValPaise: note.sgstPaise + (note.utgstPaise ?? 0),
      igstValPaise: note.igstPaise,
      discountPaise: 0,
      roundOffPaise: note.roundOffPaise,
      totInvValPaise: note.payablePaise,
    },
    ...(note.sourceInvoiceNumber && (sourceInvoice.issuedAt || note.sourceIssuedAt)
      ? { precedingDocs: [{ invNo: note.sourceInvoiceNumber, invDt: sourceInvoice.issuedAt || note.sourceIssuedAt }] }
      : {}),
  });
}

function resolveFinancialNoteBuyer(note: any, sourceInvoice: any | null, party: any | null, profile: any) {
  const rec = sourceInvoice?.taxDocument?.recipient || {};
  const buyerGstin = String(sourceInvoice?.customerGstin || rec.gstin || party?.gstin || note.partySnapshot?.gstin || "")
    .trim()
    .toUpperCase();
  const buyerPin = String(rec.pincode || party?.pincode || sourceInvoice?.dispatch?.shippingPinCode || "");
  const buyerStateCode = String(rec.stateCode || party?.stateCode || note.partySnapshot?.stateCode || "");
  const buyerAddress = String(rec.address || party?.address || sourceInvoice?.customerSnapshot?.address || "");
  const buyerName = String(rec.name || party?.name || note.partySnapshot?.name || sourceInvoice?.customerSnapshot?.name || "");
  const buyerCity = rec.city || party?.city;
  const pos = String(sourceInvoice?.placeOfSupply || sourceInvoice?.taxDocument?.placeOfSupply || buyerStateCode || profile?.stateCode || "");
  return { buyerGstin, buyerPin, buyerStateCode, buyerAddress, buyerName, buyerCity, pos };
}

function buildFinancialNotePayloadData(note: any, sourceInvoice: any | null, party: any | null, profile: any, timezone: string) {
  if (note.partyRole !== "customer" || note.taxTreatment !== "gst_adjusted") {
    throw new CommandError(409, "Only customer GST-adjusted financial credit and debit notes require a GST e-Invoice IRN");
  }
  const seller = buildSellerDtls(profile, sourceInvoice?.taxDocument?.issuer);
  const buyer = resolveFinancialNoteBuyer(note, sourceInvoice, party, profile);
  const invoiceType = sourceInvoice?.invoiceType || "B2B";

  assertMandatoryRegistrationForCompliance({
    sellerProfile: seller,
    buyerSnapshot: {
      name: buyer.buyerName,
      address: buyer.buyerAddress,
      pincode: buyer.buyerPin,
      stateCode: buyer.buyerStateCode,
      gstin: buyer.buyerGstin,
    },
    documentNumber: note.noteNumber,
    invoiceType,
    requireEinvoiceFields: true,
    requireEwbPinFields: false,
  });

  if (profile?.complianceConfig?.turnoverTier === "10cr_and_above") {
    const age = documentAgeCalendarDays(note.issuedAt, new Date(), timezone);
    if (age > EINVOICE_30_DAY_LIMIT_DAYS) {
      throw new CommandError(
        409,
        `GST IRP 30-day reporting deadline exceeded (${age} days old for ${note.noteKind === "debit_note" ? "Debit Note" : "Credit Note"} ${note.noteNumber}).`,
      );
    }
  }

  const firstItem = Array.isArray(sourceInvoice?.items) ? sourceInvoice.items[0] : undefined;
  const docType: "CRN" | "DBN" = note.noteKind === "debit_note" ? "DBN" : "CRN";
  return buildNicEinvoiceJson({
    docType,
    docNo: note.noteNumber,
    issuedAt: note.issuedAt,
    timezone,
    invoiceType,
    reverseCharge: Boolean(sourceInvoice?.taxDocument?.reverseCharge),
    seller: {
      gstin: seller.gstin,
      legalName: seller.legalName,
      address: seller.address,
      city: seller.city,
      pincode: seller.pincode,
      stateCode: seller.stateCode,
    },
    buyer: {
      gstin: buyer.buyerGstin,
      legalName: buyer.buyerName,
      pos: buyer.pos,
      address: buyer.buyerAddress,
      city: buyer.buyerCity,
      pincode: buyer.buyerPin,
      stateCode: buyer.buyerStateCode,
    },
    lines: [
      {
        slNo: 1,
        description: `${docType === "DBN" ? "GST Debit Note" : "GST Credit Note"} (${note.reasonCategory}): ${note.reason}`.slice(0, 300),
        hsnCode: String(firstItem?.hsnSacCode || "3004"),
        quantity: 1,
        unitCode: String(firstItem?.unitCode || "OTH"),
        unitRatePaise: note.baseAmountPaise,
        totAmtPaise: note.baseAmountPaise,
        discountPaise: 0,
        assAmtPaise: note.baseAmountPaise,
        gstRate: Number(note.gstRate ?? 0),
        igstPaise: Number(note.igstPaise ?? 0),
        cgstPaise: Number(note.cgstPaise ?? 0),
        sgstPaise: Number((note.sgstPaise ?? 0) + (note.utgstPaise ?? 0)),
        totItemValPaise: note.totalPaise,
      },
    ],
    totals: {
      assValPaise: note.baseAmountPaise,
      cgstValPaise: note.cgstPaise ?? 0,
      sgstValPaise: (note.sgstPaise ?? 0) + (note.utgstPaise ?? 0),
      igstValPaise: note.igstPaise ?? 0,
      discountPaise: 0,
      roundOffPaise: 0,
      totInvValPaise: note.totalPaise,
    },
    ...(note.sourceInvoiceNumber && sourceInvoice?.issuedAt
      ? { precedingDocs: [{ invNo: note.sourceInvoiceNumber, invDt: sourceInvoice.issuedAt }] }
      : {}),
  });
}

interface TargetContext {
  targetKind: IrnTargetKind;
  targetId: string;
  docType: "INV" | "CRN" | "DBN";
  docNo: string;
  issuedAt: Date;
  timezone: string;
  profile: any;
  compliance: any;
  expected: {
    sellerGstin: string;
    buyerGstin: string;
    docType: "INV" | "CRN" | "DBN";
    docNo: string;
    issuedAt: Date;
    timezone: string;
    totalValuePaise: number;
    invoiceType: string;
  };
  buildPayload: () => Record<string, unknown>;
  invoice?: any;
  note?: any;
  sourceInvoice?: any;
}

async function loadIrnTargetContext(
  organizationId: string,
  locationId: string,
  targetKind: IrnTargetKind,
  targetId: string,
): Promise<TargetContext> {
  const [profile, timezone] = await Promise.all([
    PharmacyTaxProfile.findOne({ organizationId, locationId }).lean(),
    getLocationTimezone(locationId),
  ]);
  if (!profile) throw new CommandError(409, "Branch tax profile missing for GST e-Invoice workflow");

  if (targetKind === "invoice") {
    const invoice = await Invoice.findOne({
      _id: targetId,
      organizationId,
      locationId,
      kind: "pharmacy",
      deletedAt: null,
    }).lean();
    if (!invoice) throw new CommandError(404, "Wholesale invoice not found for IRP workflow");
    if (invoice.documentVersion !== 4) {
      throw new CommandError(409, "Only B2B wholesale invoices participate in e-Invoice IRP submission");
    }
    const dispense = await PharmacyDispense.findOne({
      invoiceId: invoice._id,
      organizationId,
      locationId,
    }).lean();
    const doc = invoice.taxDocument || {};
    const seller = buildSellerDtls(profile, doc.issuer);
    const buyerGstin = String(invoice.customerGstin || doc.recipient?.gstin || "").trim().toUpperCase();
    const totalValuePaise = Number(invoice.calculation?.totals?.payablePaise ?? Math.round((invoice.totalAmount || 0) * 100));
    const issuedAt = new Date(invoice.issuedAt || invoice.createdAt || Date.now());
    return {
      targetKind,
      targetId: String(invoice._id),
      docType: "INV",
      docNo: invoice.invoiceNumber,
      issuedAt,
      timezone,
      profile,
      compliance: invoice.eInvoice || {},
      invoice,
      expected: {
        sellerGstin: seller.gstin,
        buyerGstin,
        docType: "INV",
        docNo: invoice.invoiceNumber,
        issuedAt,
        timezone,
        totalValuePaise,
        invoiceType: invoice.invoiceType || "B2B",
      },
      buildPayload: () => buildInvoicePayloadData(invoice, dispense, profile, timezone),
    };
  }

  if (targetKind === "credit_note") {
    const note = await InvoiceCreditNote.findOne({ _id: targetId, organizationId, locationId }).lean();
    if (!note) throw new CommandError(404, "Credit note not found for IRP workflow");
    if (note.noteKind === "commercial_credit_note") {
      throw new CommandError(409, "Commercial credit notes do not carry GST output adjustments and do not require an IRN");
    }
    const [sourceInv, returnDoc, existingComp] = await Promise.all([
      Invoice.findOne({ _id: note.invoiceId, organizationId, locationId }).lean(),
      PharmacyReturn.findOne({ _id: note.returnId, organizationId, locationId }).lean(),
      PharmacyCreditNoteCompliance.findOne({ creditNoteId: note._id, organizationId, locationId }).lean(),
    ]);
    if (!sourceInv) throw new CommandError(404, "Source invoice missing for credit note IRP workflow");
    const doc = note.issuerSnapshot || sourceInv.taxDocument || {};
    const seller = buildSellerDtls(profile, doc.issuer);
    const buyerGstin = String(sourceInv.customerGstin || doc.recipient?.gstin || "").trim().toUpperCase();
    const issuedAt = new Date(note.issuedAt);
    return {
      targetKind,
      targetId: String(note._id),
      docType: "CRN",
      docNo: note.creditNoteNumber,
      issuedAt,
      timezone,
      profile,
      compliance: existingComp || {},
      note,
      sourceInvoice: sourceInv,
      expected: {
        sellerGstin: seller.gstin,
        buyerGstin,
        docType: "CRN",
        docNo: note.creditNoteNumber,
        issuedAt,
        timezone,
        totalValuePaise: note.payablePaise,
        invoiceType: sourceInv.invoiceType || "B2B",
      },
      buildPayload: () => buildCreditNotePayloadData(note, sourceInv, profile, timezone, returnDoc),
    };
  }

  const fnote = await PharmacyFinancialNote.findOne({ _id: targetId, organizationId, locationId }).lean();
  if (!fnote) throw new CommandError(404, "Financial note not found for IRP workflow");
  if (fnote.partyRole !== "customer" || fnote.taxTreatment !== "gst_adjusted") {
    throw new CommandError(409, "Only customer GST-adjusted credit/debit notes participate in e-Invoice IRP reporting");
  }
  const [sourceInv, party, existingComp] = await Promise.all([
    fnote.sourceInvoiceId
      ? Invoice.findOne({ _id: fnote.sourceInvoiceId, organizationId, locationId }).lean()
      : Promise.resolve(null),
    PharmacyParty.findOne({ _id: fnote.partyId, organizationId, locationIds: locationId }).lean(),
    PharmacyFinancialNoteCompliance.findOne({ financialNoteId: fnote._id, organizationId, locationId }).lean(),
  ]);
  const seller = buildSellerDtls(profile, sourceInv?.taxDocument?.issuer);
  const buyer = resolveFinancialNoteBuyer(fnote, sourceInv, party, profile);
  const docType: "CRN" | "DBN" = fnote.noteKind === "debit_note" ? "DBN" : "CRN";
  const issuedAt = new Date(fnote.issuedAt);
  return {
    targetKind,
    targetId: String(fnote._id),
    docType,
    docNo: fnote.noteNumber,
    issuedAt,
    timezone,
    profile,
    compliance: existingComp || {},
    note: fnote,
    sourceInvoice: sourceInv,
    expected: {
      sellerGstin: seller.gstin,
      buyerGstin: buyer.buyerGstin,
      docType,
      docNo: fnote.noteNumber,
      issuedAt,
      timezone,
      totalValuePaise: fnote.totalPaise,
      invoiceType: sourceInv?.invoiceType || "B2B",
    },
    buildPayload: () => buildFinancialNotePayloadData(fnote, sourceInv, party, profile, timezone),
  };
}

async function claimProcessingLease(ctx: TargetContext, organizationId: string, locationId: string, leaseKey: string): Promise<boolean> {
  const now = new Date();
  const until = new Date(now.getTime() + LEASE_DURATION_MS);
  if (ctx.targetKind === "invoice") {
    const claimed = await Invoice.findOneAndUpdate(
      {
        _id: ctx.targetId,
        organizationId,
        locationId,
        kind: "pharmacy",
        deletedAt: null,
        "eInvoice.status": { $nin: ["irn_generated", "cancelled"] },
        $or: [
          { "eInvoice.processingUntil": { $exists: false } },
          { "eInvoice.processingUntil": null },
          { "eInvoice.processingUntil": { $lt: now } },
        ],
      },
      { $set: { "eInvoice.processingUntil": until, "eInvoice.processingKey": leaseKey } },
      { returnDocument: "after" },
    );
    return Boolean(claimed);
  }
  if (ctx.targetKind === "credit_note") {
    await PharmacyCreditNoteCompliance.updateOne(
      { creditNoteId: ctx.targetId },
      {
        $setOnInsert: {
          organizationId,
          locationId,
          creditNoteId: ctx.targetId,
          invoiceId: ctx.note.invoiceId,
          creditNoteNumber: ctx.docNo,
          applicable: true,
          status: "pending_irp",
          providerMode: "gsp_api",
        },
      },
      { upsert: true },
    );
    const claimed = await PharmacyCreditNoteCompliance.findOneAndUpdate(
      {
        creditNoteId: ctx.targetId,
        organizationId,
        locationId,
        status: { $nin: ["irn_generated", "cancelled"] },
        $or: [{ processingUntil: { $exists: false } }, { processingUntil: null }, { processingUntil: { $lt: now } }],
      },
      { $set: { processingUntil: until, processingKey: leaseKey } },
      { returnDocument: "after" },
    );
    return Boolean(claimed);
  }
  await PharmacyFinancialNoteCompliance.updateOne(
    { financialNoteId: ctx.targetId },
    {
      $setOnInsert: {
        organizationId,
        locationId,
        financialNoteId: ctx.targetId,
        ...(ctx.note.sourceInvoiceId ? { sourceInvoiceId: ctx.note.sourceInvoiceId } : {}),
        noteNumber: ctx.docNo,
        docType: ctx.docType,
        applicable: true,
        status: "pending_irp",
        providerMode: "gsp_api",
      },
    },
    { upsert: true },
  );
  const claimed = await PharmacyFinancialNoteCompliance.findOneAndUpdate(
    {
      financialNoteId: ctx.targetId,
      organizationId,
      locationId,
      status: { $nin: ["irn_generated", "cancelled"] },
      $or: [{ processingUntil: { $exists: false } }, { processingUntil: null }, { processingUntil: { $lt: now } }],
    },
    { $set: { processingUntil: until, processingKey: leaseKey } },
    { returnDocument: "after" },
  );
  return Boolean(claimed);
}

async function releaseProcessingLease(ctx: TargetContext, organizationId: string, locationId: string, leaseKey: string) {
  if (ctx.targetKind === "invoice") {
    await Invoice.updateOne(
      { _id: ctx.targetId, organizationId, locationId, "eInvoice.processingKey": leaseKey },
      { $unset: { "eInvoice.processingUntil": 1, "eInvoice.processingKey": 1 } },
    ).catch(() => {});
  } else if (ctx.targetKind === "credit_note") {
    await PharmacyCreditNoteCompliance.updateOne(
      { creditNoteId: ctx.targetId, organizationId, locationId, processingKey: leaseKey },
      { $unset: { processingUntil: 1, processingKey: 1 } },
    ).catch(() => {});
  } else {
    await PharmacyFinancialNoteCompliance.updateOne(
      { financialNoteId: ctx.targetId, organizationId, locationId, processingKey: leaseKey },
      { $unset: { processingUntil: 1, processingKey: 1 } },
    ).catch(() => {});
  }
}

async function recordTargetIrnFailure(
  ctx: TargetContext,
  organizationId: string,
  locationId: string,
  err: any,
  uncertain: boolean,
  secretHints: Array<string | undefined> = [],
) {
  const safeError = scrubGatewaySecrets(err?.message || "IRP API failure", secretHints).slice(0, 500);
  const nextStatus = uncertain ? "reconciliation_required" : "failed";
  const nextRetryAt = uncertain ? new Date(Date.now() + 60_000) : undefined;
  if (ctx.targetKind === "invoice") {
    await Invoice.updateOne(
      { _id: ctx.targetId, organizationId, locationId },
      {
        $set: {
          "eInvoice.status": nextStatus,
          "eInvoice.providerMode": "gsp_api",
          "eInvoice.outcomeUncertain": uncertain,
          "eInvoice.lastAttemptAt": new Date(),
          ...(nextRetryAt ? { "eInvoice.nextRetryAt": nextRetryAt } : {}),
          "eInvoice.errorMessage": safeError,
        },
        $inc: { "eInvoice.retryCount": 1 },
      },
    );
  } else if (ctx.targetKind === "credit_note") {
    await PharmacyCreditNoteCompliance.updateOne(
      { creditNoteId: ctx.targetId },
      {
        $setOnInsert: {
          organizationId,
          locationId,
          creditNoteId: ctx.targetId,
          invoiceId: ctx.note.invoiceId,
          creditNoteNumber: ctx.docNo,
          applicable: true,
        },
        $set: {
          status: nextStatus,
          providerMode: "gsp_api",
          outcomeUncertain: uncertain,
          lastAttemptAt: new Date(),
          ...(nextRetryAt ? { nextRetryAt } : {}),
          errorMessage: safeError,
        },
        $inc: { retryCount: 1 },
      },
      { upsert: true },
    );
  } else {
    await PharmacyFinancialNoteCompliance.updateOne(
      { financialNoteId: ctx.targetId },
      {
        $setOnInsert: {
          organizationId,
          locationId,
          financialNoteId: ctx.targetId,
          ...(ctx.note.sourceInvoiceId ? { sourceInvoiceId: ctx.note.sourceInvoiceId } : {}),
          noteNumber: ctx.docNo,
          docType: ctx.docType,
          applicable: true,
        },
        $set: {
          status: nextStatus,
          providerMode: "gsp_api",
          outcomeUncertain: uncertain,
          lastAttemptAt: new Date(),
          ...(nextRetryAt ? { nextRetryAt } : {}),
          errorMessage: safeError,
        },
        $inc: { retryCount: 1 },
      },
      { upsert: true },
    );
  }
}

export async function processQueuedEinvoiceJob(params: {
  organizationId: string;
  locationId: string;
  targetKind: IrnTargetKind;
  targetId: string;
  actorId?: string;
  requestKey: string;
}) {
  const ctx = await loadIrnTargetContext(params.organizationId, params.locationId, params.targetKind, params.targetId);
  if (ctx.compliance?.status === "cancelled") {
    throw new CommandError(409, "Cannot generate IRN for an already cancelled e-Invoice document");
  }
  if (ctx.compliance?.status === "irn_generated" && ctx.compliance?.irn && ctx.compliance?.verificationStatus === "verified") {
    return ctx.targetKind === "invoice"
      ? { invoiceId: ctx.targetId, invoiceNumber: ctx.docNo, eInvoice: ctx.invoice.eInvoice, eWayBill: ctx.invoice.eWayBill, reconciled: false }
      : { ...ctx.compliance, reconciled: false };
  }

  const leaseKey = `${params.requestKey}:${crypto.randomUUID()}`;
  const claimed = await claimProcessingLease(ctx, params.organizationId, params.locationId, leaseKey);
  if (!claimed) {
    const refreshed = await loadIrnTargetContext(params.organizationId, params.locationId, params.targetKind, params.targetId);
    if (refreshed.compliance?.status === "irn_generated" && refreshed.compliance?.irn && refreshed.compliance?.verificationStatus === "verified") {
      return ctx.targetKind === "invoice"
        ? { invoiceId: ctx.targetId, invoiceNumber: ctx.docNo, eInvoice: refreshed.invoice.eInvoice, eWayBill: refreshed.invoice.eWayBill, reconciled: false }
        : { ...refreshed.compliance, reconciled: false };
    }
    throw new CommandError(409, "IRP submission is already in progress for this document; retry shortly");
  }

  let creds: IrpGatewayCredentials | null = null;
  try {
    const payload = ctx.buildPayload();
    creds = await loadGatewayCredentials(params.organizationId, params.locationId);
    const adapter = getIrpGspAdapter(creds.providerType);
    const actor = params.actorId || String(ctx.invoice?.createdBy || ctx.note?.actorId || "");

    const mustReconcileFirst =
      Number(ctx.compliance?.retryCount || 0) > 0 ||
      Boolean(ctx.compliance?.outcomeUncertain) ||
      ctx.compliance?.status === "reconciliation_required";

    if (mustReconcileFirst) {
      const existingOnIrp = await adapter.getIrnByDoc(creds, {
        docType: ctx.docType,
        docNo: ctx.docNo,
        docDateSlash: formatSlashDate(ctx.issuedAt, ctx.timezone),
      });
      if (existingOnIrp) {
        const verified = verifyAndBindIrnEvidence({
          ...existingOnIrp,
          expected: ctx.expected,
          verificationMode: "provider_api",
        });
        await recordGatewayAuthOutcome(params.organizationId, params.locationId, true);
        return await persistVerifiedTargetIrn(
          ctx,
          params.organizationId,
          params.locationId,
          actor,
          verified,
          existingOnIrp,
          "gsp_api",
          params.requestKey,
          true,
        );
      }
    }

    try {
      const irpRes = await adapter.generateIrn(creds, payload, params.requestKey);
      const verified = verifyAndBindIrnEvidence({
        ...irpRes,
        expected: ctx.expected,
        verificationMode: "provider_api",
      });
      await recordGatewayAuthOutcome(params.organizationId, params.locationId, true);
      return await persistVerifiedTargetIrn(
        ctx,
        params.organizationId,
        params.locationId,
        actor,
        verified,
        irpRes,
        "gsp_api",
        params.requestKey,
        false,
      );
    } catch (err: any) {
      if (err instanceof IrpUpstreamError) {
        if (err.authFailure) {
          await recordGatewayAuthOutcome(params.organizationId, params.locationId, false, err.message);
          await recordTargetIrnFailure(ctx, params.organizationId, params.locationId, err, false, [creds.clientSecret, creds.password]);
          throw err;
        }
        if (err.duplicateIrnConflict || err.ambiguityDetected || err.retryable) {
          try {
            const reconciled = await adapter.getIrnByDoc(creds, {
              docType: ctx.docType,
              docNo: ctx.docNo,
              docDateSlash: formatSlashDate(ctx.issuedAt, ctx.timezone),
            });
            if (reconciled) {
              const verified = verifyAndBindIrnEvidence({
                ...reconciled,
                expected: ctx.expected,
                verificationMode: "provider_api",
              });
              await recordGatewayAuthOutcome(params.organizationId, params.locationId, true);
              return await persistVerifiedTargetIrn(
                ctx,
                params.organizationId,
                params.locationId,
                actor,
                verified,
                reconciled,
                "gsp_api",
                params.requestKey,
                true,
              );
            }
          } catch (reconcileErr: any) {
            if (reconcileErr instanceof IrpUpstreamError && reconcileErr.authFailure) {
              await recordGatewayAuthOutcome(params.organizationId, params.locationId, false, reconcileErr.message);
            }
          }
          if (err.ambiguityDetected) {
            await recordTargetIrnFailure(ctx, params.organizationId, params.locationId, err, true, [creds.clientSecret, creds.password]);
            throw err;
          }
        }
      }
      await recordTargetIrnFailure(ctx, params.organizationId, params.locationId, err, false, creds ? [creds.clientSecret, creds.password] : []);
      throw err;
    }
  } finally {
    await releaseProcessingLease(ctx, params.organizationId, params.locationId, leaseKey);
  }
}

async function persistVerifiedTargetIrn(
  ctx: TargetContext,
  organizationId: string,
  locationId: string,
  actorId: string,
  verified: VerifyIrnEvidenceResult,
  rawExtra: { ewbNo?: string; ewbDate?: string; validUntil?: string },
  providerMode: "gsp_api" | "manual_portal",
  requestKey: string,
  reconciled = false,
) {
  return withTransaction(async session => {
    const now = new Date();
    if (ctx.targetKind === "invoice") {
      const update: Record<string, any> = {
        eInvoiceIrn: verified.irn,
        eInvoiceQrCode: verified.signedQrCode,
        "eInvoice.applicable": true,
        "eInvoice.status": "irn_generated",
        "eInvoice.providerMode": providerMode,
        "eInvoice.irn": verified.irn,
        "eInvoice.ackNo": verified.ackNo,
        "eInvoice.ackDt": verified.ackDt,
        "eInvoice.signedQrCode": verified.signedQrCode,
        ...(verified.signedInvoice ? { "eInvoice.signedInvoice": verified.signedInvoice } : {}),
        "eInvoice.verificationStatus": "verified",
        "eInvoice.verificationMethod": verified.verificationMethod,
        "eInvoice.verifiedAt": now,
        "eInvoice.outcomeUncertain": false,
        "eInvoice.requestKey": requestKey,
        "eInvoice.lastAttemptAt": now,
        ...(mongoose.isValidObjectId(actorId) ? { "eInvoice.verifiedBy": actorId, "eInvoice.updatedBy": actorId } : {}),
      };
      if (rawExtra.ewbNo) {
        update["eWayBill.applicable"] = true;
        update["eWayBill.status"] = "generated";
        update["eWayBill.providerMode"] = "irp_integrated";
        update["eWayBill.ewbNo"] = rawExtra.ewbNo;
        update["eWayBill.ewbDate"] = rawExtra.ewbDate;
        if (rawExtra.validUntil) update["eWayBill.validUntil"] = rawExtra.validUntil;
      }
      const updated = await Invoice.findOneAndUpdate(
        { _id: ctx.targetId, organizationId, locationId, kind: "pharmacy", deletedAt: null },
        {
          $set: update,
          $unset: { "eInvoice.errorMessage": 1, "eInvoice.processingUntil": 1, "eInvoice.processingKey": 1 },
        },
        { session, returnDocument: "after" },
      );
      if (!updated) throw new CommandError(404, "Wholesale invoice not found");

      await createWithSession(
        AuditLog,
        {
          organizationId,
          ...(mongoose.isValidObjectId(actorId) ? { userId: actorId } : {}),
          action: providerMode === "manual_portal" ? "PHARMACY_EINVOICE_MANUAL_RECORDED" : "PHARMACY_EINVOICE_GENERATED",
          category: "BILLING",
          targetModel: "Invoice",
          targetId: updated._id,
          details: {
            invoiceNumber: updated.invoiceNumber,
            irn: verified.irn,
            ackNo: verified.ackNo,
            ackDt: verified.ackDt,
            verificationMethod: verified.verificationMethod,
            ewbNo: rawExtra.ewbNo || null,
            providerMode,
            reconciled,
          },
        },
        session,
      );
      return {
        invoiceId: String(updated._id),
        invoiceNumber: updated.invoiceNumber,
        eInvoice: updated.eInvoice,
        eWayBill: updated.eWayBill,
        reconciled,
      };
    }

    if (ctx.targetKind === "credit_note") {
      const saved = await PharmacyCreditNoteCompliance.findOneAndUpdate(
        { creditNoteId: ctx.targetId },
        {
          $setOnInsert: {
            organizationId,
            locationId,
            creditNoteId: ctx.targetId,
            invoiceId: ctx.note.invoiceId,
            creditNoteNumber: ctx.docNo,
          },
          $set: {
            applicable: true,
            status: "irn_generated",
            providerMode,
            irn: verified.irn,
            ackNo: verified.ackNo,
            ackDt: verified.ackDt,
            signedQrCode: verified.signedQrCode,
            ...(verified.signedInvoice ? { signedInvoice: verified.signedInvoice } : {}),
            verificationStatus: "verified",
            verificationMethod: verified.verificationMethod,
            verifiedAt: now,
            outcomeUncertain: false,
            requestKey,
            lastAttemptAt: now,
            ...(mongoose.isValidObjectId(actorId) ? { verifiedBy: actorId, updatedBy: actorId } : {}),
          },
          $unset: { errorMessage: 1, processingUntil: 1, processingKey: 1 },
        },
        { upsert: true, session, returnDocument: "after" },
      );

      await createWithSession(
        AuditLog,
        {
          organizationId,
          ...(mongoose.isValidObjectId(actorId) ? { userId: actorId } : {}),
          action: providerMode === "manual_portal" ? "PHARMACY_CREDIT_NOTE_IRN_MANUAL_RECORDED" : "PHARMACY_CREDIT_NOTE_IRN_GENERATED",
          category: "BILLING",
          targetModel: "InvoiceCreditNote",
          targetId: ctx.targetId,
          details: {
            creditNoteNumber: ctx.docNo,
            irn: verified.irn,
            ackNo: verified.ackNo,
            verificationMethod: verified.verificationMethod,
            providerMode,
            reconciled,
          },
        },
        session,
      );

      return { ...saved.toObject(), reconciled };
    }

    const savedFin = await PharmacyFinancialNoteCompliance.findOneAndUpdate(
      { financialNoteId: ctx.targetId },
      {
        $setOnInsert: {
          organizationId,
          locationId,
          financialNoteId: ctx.targetId,
          ...(ctx.note.sourceInvoiceId ? { sourceInvoiceId: ctx.note.sourceInvoiceId } : {}),
          noteNumber: ctx.docNo,
          docType: ctx.docType,
        },
        $set: {
          applicable: true,
          status: "irn_generated",
          providerMode,
          irn: verified.irn,
          ackNo: verified.ackNo,
          ackDt: verified.ackDt,
          signedQrCode: verified.signedQrCode,
          ...(verified.signedInvoice ? { signedInvoice: verified.signedInvoice } : {}),
          verificationStatus: "verified",
          verificationMethod: verified.verificationMethod,
          verifiedAt: now,
          outcomeUncertain: false,
          requestKey,
          lastAttemptAt: now,
          ...(mongoose.isValidObjectId(actorId) ? { verifiedBy: actorId, updatedBy: actorId } : {}),
        },
        $unset: { errorMessage: 1, processingUntil: 1, processingKey: 1 },
      },
      { upsert: true, session, returnDocument: "after" },
    );

    await createWithSession(
      AuditLog,
      {
        organizationId,
        ...(mongoose.isValidObjectId(actorId) ? { userId: actorId } : {}),
        action: providerMode === "manual_portal" ? "PHARMACY_FINANCIAL_NOTE_IRN_MANUAL_RECORDED" : "PHARMACY_FINANCIAL_NOTE_IRN_GENERATED",
        category: "BILLING",
        targetModel: "PharmacyFinancialNote",
        targetId: ctx.targetId,
        details: {
          noteNumber: ctx.docNo,
          docType: ctx.docType,
          irn: verified.irn,
          ackNo: verified.ackNo,
          verificationMethod: verified.verificationMethod,
          providerMode,
          reconciled,
        },
      },
      session,
    );

    return { ...savedFin.toObject(), reconciled };
  });
}

export async function enqueueEinvoiceOutboxJob(params: {
  organizationId: string;
  locationId: string;
  targetKind: IrnTargetKind;
  targetId: string;
  actorId: string;
  requestKey: string;
  session: mongoose.ClientSession;
}) {
  await eventBus.publishDurable(
    {
      eventId: `einvoice:${params.organizationId}:${params.targetKind}:${params.targetId}:${params.requestKey}`,
      eventType: "pharmacy.einvoice.generate",
      category: "billing",
      organizationId: params.organizationId,
      createdBy: params.actorId,
      metadata: {
        organizationId: params.organizationId,
        locationId: params.locationId,
        targetKind: params.targetKind,
        targetId: params.targetId,
        actorId: params.actorId,
        requestKey: params.requestKey,
      },
    },
    params.session,
  );
}

export async function getWholesaleInvoiceNicEinvoiceJson(req: FastifyRequest, rawId: string) {
  const scope = await purchaseScope(req, (req.query as { locationId?: string }).locationId);
  const id = identifier(rawId);
  const ctx = await loadIrnTargetContext(scope.organizationId, scope.locationId, "invoice", id);
  return {
    filename: `NIC_EINV_${String(ctx.docNo).replace(/[^A-Za-z0-9_-]+/g, "_")}.json`,
    payload: ctx.buildPayload(),
  };
}

export async function getCreditNoteNicEinvoiceJson(req: FastifyRequest, rawId: string) {
  const scope = await purchaseScope(req, (req.query as { locationId?: string }).locationId);
  const id = identifier(rawId);
  const ctx = await loadIrnTargetContext(scope.organizationId, scope.locationId, "credit_note", id);
  return {
    filename: `NIC_CRN_${String(ctx.docNo).replace(/[^A-Za-z0-9_-]+/g, "_")}.json`,
    payload: ctx.buildPayload(),
  };
}

export async function getFinancialNoteNicEinvoiceJson(req: FastifyRequest, rawId: string) {
  const scope = await purchaseScope(req, (req.query as { locationId?: string }).locationId);
  const id = identifier(rawId);
  const ctx = await loadIrnTargetContext(scope.organizationId, scope.locationId, "financial_note", id);
  return {
    filename: `NIC_${ctx.docType}_${String(ctx.docNo).replace(/[^A-Za-z0-9_-]+/g, "_")}.json`,
    payload: ctx.buildPayload(),
  };
}

async function reconcileTargetIrn(organizationId: string, locationId: string, actorId: string, targetKind: IrnTargetKind, targetId: string) {
  const ctx = await loadIrnTargetContext(organizationId, locationId, targetKind, targetId);
  if (ctx.compliance?.status === "irn_generated" && ctx.compliance?.irn && ctx.compliance?.verificationStatus === "verified") {
    return ctx.targetKind === "invoice"
      ? { invoiceId: ctx.targetId, invoiceNumber: ctx.docNo, eInvoice: ctx.invoice.eInvoice, reconciled: false }
      : { ...ctx.compliance, reconciled: false };
  }
  const creds = await loadGatewayCredentials(organizationId, locationId);
  let irp;
  try {
    irp = await getIrpGspAdapter(creds.providerType).getIrnByDoc(creds, {
      docType: ctx.docType,
      docNo: ctx.docNo,
      docDateSlash: formatSlashDate(ctx.issuedAt, ctx.timezone),
    });
  } catch (err: any) {
    if (err instanceof IrpUpstreamError && err.authFailure) {
      await recordGatewayAuthOutcome(organizationId, locationId, false, err.message);
    }
    throw err;
  }
  await recordGatewayAuthOutcome(organizationId, locationId, true);
  if (!irp) {
    return ctx.targetKind === "invoice"
      ? { invoiceId: ctx.targetId, invoiceNumber: ctx.docNo, eInvoice: ctx.invoice.eInvoice, reconciled: false }
      : { ...ctx.compliance, reconciled: false };
  }
  const verified = verifyAndBindIrnEvidence({
    ...irp,
    expected: ctx.expected,
    verificationMode: "provider_api",
  });
  return persistVerifiedTargetIrn(
    ctx,
    organizationId,
    locationId,
    actorId,
    verified,
    irp,
    "gsp_api",
    `reconcile-${crypto.randomUUID()}`,
    true,
  );
}

async function recordManualTargetIrn(
  organizationId: string,
  locationId: string,
  actorId: string,
  targetKind: IrnTargetKind,
  targetId: string,
  key: string,
  rawBody: unknown,
) {
  const body = object(rawBody, [
    "locationId",
    "irn",
    "ackNo",
    "ackDt",
    "signedQrCode",
    "signedInvoice",
    "reconcileWithProvider",
    "organizationId",
    "organization_id",
  ]);
  const ctx = await loadIrnTargetContext(organizationId, locationId, targetKind, targetId);
  if (ctx.compliance?.status === "cancelled") {
    throw new CommandError(409, "Cannot record IRN details on an already cancelled document");
  }

  let verified: VerifyIrnEvidenceResult;
  let extraMeta: { ewbNo?: string; ewbDate?: string; validUntil?: string } = {};
  let mode: "gsp_api" | "manual_portal" = "manual_portal";

  if (body.reconcileWithProvider === true) {
    const creds = await loadGatewayCredentials(organizationId, locationId);
    let irp;
    try {
      irp = await getIrpGspAdapter(creds.providerType).getIrnByDoc(creds, {
        docType: ctx.docType,
        docNo: ctx.docNo,
        docDateSlash: formatSlashDate(ctx.issuedAt, ctx.timezone),
      });
    } catch (err: any) {
      if (err instanceof IrpUpstreamError && err.authFailure) {
        await recordGatewayAuthOutcome(organizationId, locationId, false, err.message);
      }
      throw err;
    }
    if (!irp) {
      throw new CommandError(422, "Authorized IRP/GSP gateway did not find an active IRN for this document number, type, and date");
    }
    await recordGatewayAuthOutcome(organizationId, locationId, true);
    if (typeof body.irn === "string" && body.irn.trim() && body.irn.trim().toLowerCase() !== irp.irn.toLowerCase()) {
      throw new CommandError(422, "Submitted manual IRN does not match the authoritative IRN returned by the IRP/GSP gateway");
    }
    verified = verifyAndBindIrnEvidence({
      ...irp,
      expected: ctx.expected,
      verificationMode: "provider_api",
    });
    extraMeta = irp;
    mode = "gsp_api";
  } else {
    verified = verifyAndBindIrnEvidence({
      irn: body.irn,
      ackNo: body.ackNo,
      ackDt: body.ackDt,
      signedQrCode: body.signedQrCode,
      signedInvoice: body.signedInvoice,
      expected: ctx.expected,
      verificationMode: "qr_signature",
    });
  }

  const cmd = await executeRecordedCommand(
    `pharmacy-manual-irn:${targetKind}:${organizationId}:${locationId}`,
    key,
    { actorId, targetKind, targetId, irn: verified.irn, ackNo: verified.ackNo, ackDt: verified.ackDt },
    async () => {
      const latest = await loadIrnTargetContext(organizationId, locationId, targetKind, targetId);
      if (
        latest.compliance?.status === "irn_generated" &&
        latest.compliance?.verificationStatus === "verified" &&
        latest.compliance?.irn &&
        latest.compliance.irn !== verified.irn
      ) {
        throw new CommandError(409, "An active verified IRN is already recorded on this document");
      }
      await persistVerifiedTargetIrn(latest, organizationId, locationId, actorId, verified, extraMeta, mode, key, mode === "gsp_api");
      return targetId;
    },
  );

  const after = await loadIrnTargetContext(organizationId, locationId, targetKind, targetId);
  if (targetKind === "invoice") {
    return {
      invoiceId: cmd.resultId,
      invoiceNumber: after.docNo,
      eInvoice: after.invoice?.eInvoice,
      eWayBill: after.invoice?.eWayBill,
      replayed: cmd.replayed,
    };
  }
  return { ...after.compliance, replayed: cmd.replayed };
}

async function cancelTargetIrn(
  req: FastifyRequest,
  targetKind: IrnTargetKind,
  rawId: string,
) {
  const body = object(req.body, ["locationId", "cancelReasonCode", "cancelRemarks", "manualPortalConfirmed", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, body.locationId);
  const id = identifier(rawId);
  const reasonCode = String(body.cancelReasonCode || "");
  if (!Object.hasOwn(IRN_CANCEL_REASON_CODES, reasonCode)) {
    throw new CommandError(400, "Cancel reason code must be NIC official code 1 (Duplicate), 2 (Data entry), 3 (Order cancelled), or 4 (Others)");
  }
  const cancelRemarks = text(body.cancelRemarks, "IRN cancellation remarks", 3, 100);

  const ctx = await loadIrnTargetContext(scope.organizationId, scope.locationId, targetKind, id);
  if (!ctx.compliance?.irn || ctx.compliance?.status !== "irn_generated") {
    throw new CommandError(409, "Only an active generated IRN can be cancelled");
  }
  if (targetKind === "invoice" && ctx.invoice?.eWayBill?.ewbNo && ["generated", "part_b_pending"].includes(ctx.invoice.eWayBill.status)) {
    throw new CommandError(409, "Cancel the active E-Way Bill linked to this invoice before cancelling the IRN");
  }
  const ackMs = parseAckDtMs(ctx.compliance.ackDt, ctx.compliance.lastAttemptAt);
  if (ackMs && Number.isFinite(ackMs) && Date.now() - ackMs > 24 * 3600 * 1000) {
    throw new CommandError(409, "NIC IRP statutory 24-hour IRN cancellation window has elapsed; issue a GST Section 34 Credit/Debit Note instead");
  }

  const mode = ctx.compliance.providerMode || ctx.profile?.complianceConfig?.eInvoiceMode || "manual_portal";
  if (mode === "gsp_api") {
    const creds = await loadGatewayCredentials(scope.organizationId, scope.locationId);
    try {
      await getIrpGspAdapter(creds.providerType).cancelIrn(creds, {
        irn: ctx.compliance.irn,
        cancelReasonCode: reasonCode as "1" | "2" | "3" | "4",
        cancelRemarks,
      });
      await recordGatewayAuthOutcome(scope.organizationId, scope.locationId, true);
    } catch (err: any) {
      if (err instanceof IrpUpstreamError && err.authFailure) {
        await recordGatewayAuthOutcome(scope.organizationId, scope.locationId, false, err.message);
      }
      throw err;
    }
  } else if (body.manualPortalConfirmed !== true) {
    throw new CommandError(400, "Confirm IRN cancellation was completed on the NIC GST portal before recording locally");
  }

  return withTransaction(async session => {
    const now = new Date();
    if (targetKind === "invoice") {
      const updated = await Invoice.findOneAndUpdate(
        { _id: id, organizationId: scope.organizationId, locationId: scope.locationId },
        {
          $set: {
            "eInvoice.status": "cancelled",
            "eInvoice.cancelReasonCode": reasonCode,
            "eInvoice.cancelRemarks": cancelRemarks,
            "eInvoice.cancelledAt": now,
            "eInvoice.updatedBy": scope.actorId,
          },
        },
        { session, returnDocument: "after" },
      );
      await createWithSession(
        AuditLog,
        {
          organizationId: scope.organizationId,
          userId: scope.actorId,
          action: "PHARMACY_EINVOICE_CANCELLED",
          category: "BILLING",
          targetModel: "Invoice",
          targetId: updated!._id,
          details: { invoiceNumber: updated!.invoiceNumber, irn: ctx.compliance.irn, reasonCode, cancelRemarks, mode },
        },
        session,
      );
      return { invoiceId: String(updated!._id), eInvoice: updated!.eInvoice };
    }

    if (targetKind === "credit_note") {
      const updated = await PharmacyCreditNoteCompliance.findOneAndUpdate(
        { creditNoteId: id, organizationId: scope.organizationId, locationId: scope.locationId },
        {
          $set: {
            status: "cancelled",
            cancelReasonCode: reasonCode,
            cancelRemarks,
            cancelledAt: now,
            updatedBy: scope.actorId,
          },
        },
        { session, returnDocument: "after" },
      );
      await createWithSession(
        AuditLog,
        {
          organizationId: scope.organizationId,
          userId: scope.actorId,
          action: "PHARMACY_CREDIT_NOTE_IRN_CANCELLED",
          category: "BILLING",
          targetModel: "InvoiceCreditNote",
          targetId: id,
          details: { creditNoteNumber: ctx.docNo, irn: ctx.compliance.irn, reasonCode, cancelRemarks, mode },
        },
        session,
      );
      return updated!.toObject();
    }

    const updatedFin = await PharmacyFinancialNoteCompliance.findOneAndUpdate(
      { financialNoteId: id, organizationId: scope.organizationId, locationId: scope.locationId },
      {
        $set: {
          status: "cancelled",
          cancelReasonCode: reasonCode,
          cancelRemarks,
          cancelledAt: now,
          updatedBy: scope.actorId,
        },
      },
      { session, returnDocument: "after" },
    );
    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_FINANCIAL_NOTE_IRN_CANCELLED",
        category: "BILLING",
        targetModel: "PharmacyFinancialNote",
        targetId: id,
        details: { noteNumber: ctx.docNo, docType: ctx.docType, irn: ctx.compliance.irn, reasonCode, cancelRemarks, mode },
      },
      session,
    );
    return updatedFin!.toObject();
  });
}

export async function generateOrRetryWholesaleIrn(req: FastifyRequest, rawId: string) {
  const scope = await purchaseScope(req, (req.query as { locationId?: string }).locationId || (req.body as any)?.locationId);
  const id = identifier(rawId);
  const body = object(req.body ?? {}, ["locationId", "async", "organizationId", "organization_id"]);
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) {
    throw new CommandError(428, "A stable Idempotency-Key is required for IRP submission");
  }
  if (body.async === true) {
    return withTransaction(async session => {
      const existingInv = await Invoice.findOne({
        _id: id,
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        kind: "pharmacy",
        deletedAt: null,
      }).session(session);
      if (!existingInv) throw new CommandError(404, "Wholesale invoice not found");
      if (existingInv.eInvoice?.irn && existingInv.eInvoice?.status === "irn_generated" && existingInv.eInvoice?.verificationStatus === "verified") {
        return { queued: false, invoiceId: String(existingInv._id), eInvoice: existingInv.eInvoice };
      }
      const nextStatus = existingInv.eInvoice?.outcomeUncertain ? "reconciliation_required" : "pending_irp";
      const inv = await Invoice.findOneAndUpdate(
        { _id: id, organizationId: scope.organizationId, locationId: scope.locationId, kind: "pharmacy", deletedAt: null },
        { $set: { "eInvoice.status": nextStatus, "eInvoice.providerMode": "gsp_api" } },
        { session, returnDocument: "after" },
      );
      await enqueueEinvoiceOutboxJob({
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        targetKind: "invoice",
        targetId: String(inv!._id),
        actorId: scope.actorId,
        requestKey: key,
        session: session!,
      });
      return { queued: true, invoiceId: String(inv!._id), eInvoice: inv!.eInvoice };
    });
  }
  return processQueuedEinvoiceJob({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
    targetKind: "invoice",
    targetId: id,
    actorId: scope.actorId,
    requestKey: key,
  });
}

export async function reconcileWholesaleInvoiceIrn(req: FastifyRequest, rawId: string) {
  const scope = await purchaseScope(req, (req.query as { locationId?: string }).locationId || (req.body as any)?.locationId);
  return reconcileTargetIrn(scope.organizationId, scope.locationId, scope.actorId, "invoice", identifier(rawId));
}

export async function recordManualWholesaleInvoiceIrn(req: FastifyRequest, rawId: string) {
  const body = object(req.body, ["locationId", "irn", "ackNo", "ackDt", "signedQrCode", "signedInvoice", "reconcileWithProvider", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, body.locationId);
  const id = identifier(rawId);
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) {
    throw new CommandError(428, "A stable Idempotency-Key is required to record portal IRN details");
  }
  return recordManualTargetIrn(scope.organizationId, scope.locationId, scope.actorId, "invoice", id, key, body);
}

export async function cancelWholesaleInvoiceIrn(req: FastifyRequest, rawId: string) {
  return cancelTargetIrn(req, "invoice", rawId);
}

export async function generateOrRecordCreditNoteIrn(req: FastifyRequest, rawId: string, manual = false) {
  const scope = await purchaseScope(req, (req.body as any)?.locationId || (req.query as any)?.locationId);
  const id = identifier(rawId);
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) {
    throw new CommandError(428, "A stable Idempotency-Key is required for Credit Note IRN operation");
  }
  if (manual) {
    return recordManualTargetIrn(scope.organizationId, scope.locationId, scope.actorId, "credit_note", id, key, req.body);
  }
  return processQueuedEinvoiceJob({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
    targetKind: "credit_note",
    targetId: id,
    actorId: scope.actorId,
    requestKey: key,
  });
}

export async function reconcileCreditNoteIrn(req: FastifyRequest, rawId: string) {
  const scope = await purchaseScope(req, (req.query as { locationId?: string }).locationId || (req.body as any)?.locationId);
  return reconcileTargetIrn(scope.organizationId, scope.locationId, scope.actorId, "credit_note", identifier(rawId));
}

export async function cancelCreditNoteIrn(req: FastifyRequest, rawId: string) {
  return cancelTargetIrn(req, "credit_note", rawId);
}

export async function generateOrRecordFinancialNoteIrn(req: FastifyRequest, rawId: string, manual = false) {
  const scope = await purchaseScope(req, (req.body as any)?.locationId || (req.query as any)?.locationId);
  const id = identifier(rawId);
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) {
    throw new CommandError(428, "A stable Idempotency-Key is required for Financial Note IRN operation");
  }
  if (manual) {
    return recordManualTargetIrn(scope.organizationId, scope.locationId, scope.actorId, "financial_note", id, key, req.body);
  }
  return processQueuedEinvoiceJob({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
    targetKind: "financial_note",
    targetId: id,
    actorId: scope.actorId,
    requestKey: key,
  });
}

export async function reconcileFinancialNoteIrn(req: FastifyRequest, rawId: string) {
  const scope = await purchaseScope(req, (req.query as { locationId?: string }).locationId || (req.body as any)?.locationId);
  return reconcileTargetIrn(scope.organizationId, scope.locationId, scope.actorId, "financial_note", identifier(rawId));
}

export async function cancelFinancialNoteIrn(req: FastifyRequest, rawId: string) {
  return cancelTargetIrn(req, "financial_note", rawId);
}

async function buildEwbJsonForTarget(
  targetKind: "invoice" | "challan",
  targetId: string,
  organizationId: string,
  locationId: string,
) {
  const [profile, timezone] = await Promise.all([
    PharmacyTaxProfile.findOne({ organizationId, locationId }).lean(),
    getLocationTimezone(locationId),
  ]);
  if (!profile) throw new CommandError(409, "Branch tax profile required for E-Way Bill generation");

  if (targetKind === "invoice") {
    const inv = await Invoice.findOne({ _id: targetId, organizationId, locationId, kind: "pharmacy", deletedAt: null }).lean();
    if (!inv) throw new CommandError(404, "Wholesale invoice not found");
    const doc = inv.taxDocument || {};
    const rec = doc.recipient || {};
    const disp = inv.dispatch || {};
    const tpShip = doc.thirdPartyShipTo;
    const seller = buildSellerDtls(profile, doc.issuer);
    const buyerPin = String(disp.shippingPinCode || tpShip?.pincode || rec.shippingPincode || rec.pincode || "");
    const shipStateCode = String(disp.shippingStateCode || tpShip?.stateCode || rec.shippingStateCode || rec.stateCode || profile.stateCode);
    const buyerStateCode = String(rec.stateCode || profile.stateCode);
    const isThirdPartyBillToShipTo = doc.supplyNature === "third_party_bill_to_ship_to" || Boolean(tpShip);

    assertMandatoryRegistrationForCompliance({
      sellerProfile: seller,
      buyerSnapshot: {
        name: rec.name || inv.customerSnapshot?.name,
        address: rec.address,
        pincode: rec.pincode || buyerPin,
        shippingPinCode: buyerPin,
        stateCode: rec.stateCode,
        gstin: inv.customerGstin || rec.gstin,
      },
      documentNumber: inv.invoiceNumber,
      requireEinvoiceFields: false,
      requireEwbPinFields: true,
    });

    const calcTotals = inv.calculation?.totals || {};
    return buildNicEwbJson({
      userGstin: seller.gstin,
      docType: doc.kind === "bill_of_supply" ? "BIL" : "INV",
      subSupplyType: "1",
      docNo: inv.invoiceNumber,
      docDate: inv.issuedAt || new Date(),
      timezone,
      ...(isThirdPartyBillToShipTo ? { transactionType: 2 as const } : {}),
      seller: { ...seller },
      buyer: {
        gstin: inv.customerGstin || rec.gstin,
        legalName: String(rec.name || inv.customerSnapshot?.name || "Buyer"),
        address: String(disp.shippingAddress || tpShip?.address || rec.deliveryAddress || rec.address || ""),
        city: disp.shippingCity || tpShip?.city || rec.shippingCity || rec.city,
        pincode: buyerPin,
        stateCode: buyerStateCode,
        pos: String(inv.placeOfSupply || shipStateCode),
        ...(isThirdPartyBillToShipTo || shipStateCode !== buyerStateCode
          ? {
              shipTo: {
                ...(tpShip?.gstin ? { gstin: tpShip.gstin } : inv.customerGstin ? { gstin: inv.customerGstin } : {}),
                legalName: String(tpShip?.legalName || rec.name || inv.customerSnapshot?.name || "Consignee"),
                address: String(disp.shippingAddress || tpShip?.address || rec.deliveryAddress || rec.address || ""),
                city: disp.shippingCity || tpShip?.city || rec.shippingCity || rec.city,
                pincode: buyerPin,
                stateCode: shipStateCode,
              },
            }
          : {}),
      },
      totals: {
        totalValuePaise: Number(calcTotals.baseAmountPaise ?? Math.round((inv.subtotal || 0) * 100)),
        cgstPaise: Number(calcTotals.cgstPaise ?? Math.round((inv.cgstTotal || 0) * 100)),
        sgstPaise: Number((calcTotals.sgstPaise ?? 0) + (calcTotals.utgstPaise ?? 0)) || Math.round(((inv.sgstTotal || 0) + (inv.utgstTotal || 0)) * 100),
        igstPaise: Number(calcTotals.igstPaise ?? Math.round((inv.igstTotal || 0) * 100)),
        totInvValuePaise: Number(calcTotals.payablePaise ?? Math.round((inv.totalAmount || 0) * 100)),
      },
      dispatch: {
        transporterId: disp.transporterId,
        transporterName: disp.transporterName,
        transportMode: disp.transportMode,
        distanceKm: disp.distanceKm ?? 0,
        consignmentRef: disp.consignmentRef,
        consignmentDate: disp.consignmentDate,
        vehicleNo: disp.vehicleNo,
        vehicleType: disp.vehicleType,
      },
      items: (inv.items || []).map((item: any) => {
        const billedQty = Number(item.billedQuantity ?? item.quantity ?? 1);
        const isIgst = inv.isInterstate;
        const rate = Number(item.gstRate ?? 0);
        return {
          description: String(item.description || "Product"),
          hsnCode: String(item.hsnSacCode || "3004"),
          quantity: billedQty,
          unitCode: String(item.unitCode || "OTH"),
          taxablePaise: Number(item.baseAmountPaise ?? 0),
          cgstRate: isIgst ? 0 : rate / 2,
          sgstRate: isIgst ? 0 : rate / 2,
          igstRate: isIgst ? rate : 0,
        };
      }),
    });
  } else {
    const ch: any = await PharmacyDeliveryChallan.findOne({ _id: targetId, organizationId, locationId }).lean();
    if (!ch) throw new CommandError(404, "Delivery challan not found");
    const disp: any = ch.dispatch || {};
    const seller: any = ch.sellerSnapshot || {};
    const buyer: any = ch.buyerSnapshot || {};
    const tpShip: any = ch.thirdPartyShipTo;
    const totals: any = ch.totals || {};
    const buyerPin = String(disp.shippingPinCode || tpShip?.pincode || buyer.shippingPincode || buyer.pincode || "");
    const shipStateCode = String(disp.shippingStateCode || tpShip?.stateCode || buyer.shippingStateCode || ch.placeOfSupply || seller.stateCode);
    const buyerStateCode = String(buyer.stateCode || seller.stateCode);
    const isThirdPartyBillToShipTo = ch.supplyNature === "third_party_bill_to_ship_to" || Boolean(tpShip);

    assertMandatoryRegistrationForCompliance({
      sellerProfile: seller,
      buyerSnapshot: {
        name: buyer.name,
        address: buyer.address,
        pincode: buyer.pincode || buyerPin,
        shippingPinCode: buyerPin,
        stateCode: buyer.stateCode || undefined,
        gstin: buyer.gstin || undefined,
      },
      documentNumber: ch.challanNumber,
      requireEinvoiceFields: false,
      requireEwbPinFields: true,
    });

    const subSupplyType =
      ch.movementReason === "job_work"
        ? "4"
        : ch.movementReason === "stock_transfer_same_state"
          ? "5"
          : ch.movementReason === "sale_on_approval"
            ? "10"
            : "8";

    return buildNicEwbJson({
      userGstin: seller.gstin,
      docType: "CHL",
      subSupplyType,
      docNo: ch.challanNumber,
      docDate: ch.issuedAt,
      timezone,
      ...(isThirdPartyBillToShipTo ? { transactionType: 2 as const } : {}),
      seller: {
        gstin: seller.gstin,
        legalName: seller.legalName,
        address: seller.address,
        city: seller.city || undefined,
        pincode: seller.pincode || "",
        stateCode: seller.stateCode,
      },
      buyer: {
        gstin: buyer.gstin || undefined,
        legalName: buyer.name,
        address: String(disp.shippingAddress || tpShip?.address || buyer.shippingAddress || buyer.address || ""),
        city: disp.shippingCity || tpShip?.city || buyer.shippingCity || buyer.city || undefined,
        pincode: buyerPin,
        stateCode: buyerStateCode,
        pos: String(ch.placeOfSupply || seller.stateCode),
        ...(isThirdPartyBillToShipTo || shipStateCode !== buyerStateCode
          ? {
              shipTo: {
                ...(tpShip?.gstin ? { gstin: tpShip.gstin } : buyer.gstin ? { gstin: buyer.gstin } : {}),
                legalName: String(tpShip?.legalName || buyer.name),
                address: String(disp.shippingAddress || tpShip?.address || buyer.shippingAddress || buyer.address || ""),
                city: disp.shippingCity || tpShip?.city || buyer.shippingCity || buyer.city || undefined,
                pincode: buyerPin,
                stateCode: shipStateCode,
              },
            }
          : {}),
      },
      totals: {
        totalValuePaise: totals.taxablePaise ?? 0,
        cgstPaise: totals.cgstPaise ?? 0,
        sgstPaise: (totals.sgstPaise ?? 0) + (totals.utgstPaise ?? 0),
        igstPaise: totals.igstPaise ?? 0,
        totInvValuePaise: totals.payablePaise ?? 0,
      },
      dispatch: {
        transporterId: disp.transporterId || undefined,
        transporterName: disp.transporterName || undefined,
        transportMode: disp.transportMode as TransportMode | undefined,
        distanceKm: disp.distanceKm ?? 0,
        consignmentRef: disp.consignmentRef || undefined,
        consignmentDate: disp.consignmentDate || undefined,
        vehicleNo: disp.vehicleNo || undefined,
        vehicleType: disp.vehicleType as "regular" | "over_dimensional" | undefined,
      },
      items: ch.lines.map((line: any) => {
        const rate = Number(line.gstRate ?? 0);
        return {
          description: line.description,
          hsnCode: line.hsnCode,
          quantity: line.quantity,
          unitCode: line.unitCode,
          taxablePaise: line.taxableAmountPaise,
          cgstRate: ch.isInterstate ? 0 : rate / 2,
          sgstRate: ch.isInterstate ? 0 : rate / 2,
          igstRate: ch.isInterstate ? rate : 0,
        };
      }),
    });
  }
}

export async function getDocumentNicEwbJson(req: FastifyRequest, targetKind: "invoice" | "challan", rawId: string) {
  const scope = await purchaseScope(req, (req.query as { locationId?: string }).locationId);
  const id = identifier(rawId);
  const payload = await buildEwbJsonForTarget(targetKind, id, scope.organizationId, scope.locationId);
  return {
    filename: `NIC_EWB_${payload.docNo.replace(/[^A-Za-z0-9_-]+/g, "_")}.json`,
    payload,
  };
}

export async function generateDocumentEwayBill(req: FastifyRequest, targetKind: "invoice" | "challan", rawId: string) {
  const body = object(req.body || {}, ["locationId", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, body.locationId || (req.query as any)?.locationId);
  const id = identifier(rawId);
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) {
    throw new CommandError(428, "A stable Idempotency-Key is required for E-Way Bill generation");
  }

  const Model = targetKind === "invoice" ? Invoice : PharmacyDeliveryChallan;
  const record: any = await (Model as any).findOne({ _id: id, organizationId: scope.organizationId, locationId: scope.locationId }).lean();
  if (!record) throw new CommandError(404, `${targetKind === "invoice" ? "Invoice" : "Delivery challan"} not found`);
  if (record.eWayBill?.ewbNo && record.eWayBill?.status === "generated") {
    return { targetKind, targetId: id, eWayBill: record.eWayBill };
  }

  const disp = record.dispatch || {};
  const partBErrs = validateDispatchPartBCompleteness(disp);
  if (partBErrs.length && !disp.transporterId) {
    throw new CommandError(409, partBErrs[0]);
  }

  const payload = await buildEwbJsonForTarget(targetKind, id, scope.organizationId, scope.locationId);
  const creds = await loadGatewayCredentials(scope.organizationId, scope.locationId);

  let ewbRes;
  try {
    ewbRes = await getIrpGspAdapter(creds.providerType).generateEwayBill(creds, payload, key);
    await recordGatewayAuthOutcome(scope.organizationId, scope.locationId, true);
  } catch (err: any) {
    if (err instanceof IrpUpstreamError && err.authFailure) {
      await recordGatewayAuthOutcome(scope.organizationId, scope.locationId, false, err.message);
    }
    const safeMsg = scrubGatewaySecrets(err?.message || "EWB generation failed", [creds.clientSecret, creds.password]).slice(0, 500);
    await (Model as any).updateOne(
      { _id: id },
      { $set: { "eWayBill.status": "failed", "eWayBill.errorMessage": safeMsg } },
    );
    throw err instanceof CommandError ? err : new CommandError(err?.statusCode || 503, safeMsg || "E-Way Bill gateway unavailable");
  }

  const partBReady = validateDispatchPartBCompleteness(disp).length === 0;
  return withTransaction(async session => {
    const updated = await (Model as any).findOneAndUpdate(
      { _id: id, organizationId: scope.organizationId, locationId: scope.locationId },
      {
        $set: {
          "eWayBill.applicable": true,
          "eWayBill.status": partBReady ? "generated" : "part_b_pending",
          "eWayBill.providerMode": "gsp_api",
          "eWayBill.ewbNo": ewbRes.ewbNo,
          "eWayBill.ewbDate": ewbRes.ewbDate,
          ...(ewbRes.validUntil ? { "eWayBill.validUntil": ewbRes.validUntil } : {}),
          "eWayBill.transMode": disp.transportMode,
          "eWayBill.transporterId": disp.transporterId,
          "eWayBill.transporterName": disp.transporterName,
          "eWayBill.transDocNo": disp.consignmentRef,
          "eWayBill.transDocDate": disp.consignmentDate,
          "eWayBill.vehicleNo": disp.vehicleNo,
          "eWayBill.vehicleType": disp.vehicleType,
          "eWayBill.distanceKm": disp.distanceKm,
          "eWayBill.updatedBy": scope.actorId,
        },
        $unset: { "eWayBill.errorMessage": 1 },
      },
      { session, returnDocument: "after" },
    );
    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_EWB_GENERATED",
        category: "BILLING",
        targetModel: targetKind === "invoice" ? "Invoice" : "PharmacyDeliveryChallan",
        targetId: updated._id,
        details: { ewbNo: ewbRes.ewbNo, validUntil: ewbRes.validUntil, status: updated.eWayBill.status },
      },
      session,
    );
    return { targetKind, targetId: id, eWayBill: updated.eWayBill };
  });
}

export async function recordManualDocumentEwayBill(req: FastifyRequest, targetKind: "invoice" | "challan", rawId: string) {
  const body = object(req.body, ["locationId", "ewbNo", "ewbDate", "validUntil", "transportMode", "vehicleNo", "transporterId", "consignmentRef", "consignmentDate", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, body.locationId);
  const id = identifier(rawId);
  const valid = validateGenuineEwbBundle(body);

  const transMode = body.transportMode ? String(body.transportMode) as TransportMode : undefined;
  if (transMode && !(TRANSPORT_MODES as readonly string[]).includes(transMode)) {
    throw new CommandError(400, "Invalid transport mode");
  }
  const vehicleNo = body.vehicleNo ? normalizeVehicleNumber(String(body.vehicleNo)) : undefined;
  const transporterId = body.transporterId ? normalizeTransporterId(String(body.transporterId)) : undefined;

  const Model = targetKind === "invoice" ? Invoice : PharmacyDeliveryChallan;
  const existing: any = await (Model as any).findOne({ _id: id, organizationId: scope.organizationId, locationId: scope.locationId }).lean();
  if (!existing) throw new CommandError(404, "Target document not found");

  const mergedDisp = {
    transportMode: transMode || existing.dispatch?.transportMode,
    vehicleNo: vehicleNo || existing.dispatch?.vehicleNo,
    transporterId: transporterId || existing.dispatch?.transporterId,
    consignmentRef: body.consignmentRef ? String(body.consignmentRef) : existing.dispatch?.consignmentRef,
    consignmentDate: body.consignmentDate ? String(body.consignmentDate) : existing.dispatch?.consignmentDate,
  };
  const partBReady = validateDispatchPartBCompleteness(mergedDisp).length === 0;

  return withTransaction(async session => {
    const updated = await (Model as any).findOneAndUpdate(
      { _id: id, organizationId: scope.organizationId, locationId: scope.locationId },
      {
        $set: {
          "eWayBill.applicable": true,
          "eWayBill.thresholdPaise": existing.eWayBill?.thresholdPaise ?? EWB_DEFAULT_THRESHOLD_PAISE,
          "eWayBill.status": partBReady ? "generated" : "part_b_pending",
          "eWayBill.providerMode": "manual_portal",
          "eWayBill.ewbNo": valid.ewbNo,
          "eWayBill.ewbDate": valid.ewbDate,
          ...(valid.validUntil ? { "eWayBill.validUntil": valid.validUntil } : {}),
          ...(mergedDisp.transportMode ? { "eWayBill.transMode": mergedDisp.transportMode } : {}),
          ...(mergedDisp.vehicleNo ? { "eWayBill.vehicleNo": mergedDisp.vehicleNo } : {}),
          ...(mergedDisp.transporterId ? { "eWayBill.transporterId": mergedDisp.transporterId } : {}),
          "eWayBill.updatedBy": scope.actorId,
        },
        $unset: { "eWayBill.errorMessage": 1 },
      },
      { session, returnDocument: "after" },
    );
    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_EWB_MANUAL_RECORDED",
        category: "BILLING",
        targetModel: targetKind === "invoice" ? "Invoice" : "PharmacyDeliveryChallan",
        targetId: updated._id,
        details: { ewbNo: valid.ewbNo, status: updated.eWayBill.status },
      },
      session,
    );
    return { targetKind, targetId: id, eWayBill: updated.eWayBill };
  });
}

export async function updateDocumentEwayBillPartB(req: FastifyRequest, targetKind: "invoice" | "challan", rawId: string) {
  const body = object(req.body, ["locationId", "transportMode", "vehicleNo", "transporterId", "consignmentRef", "consignmentDate", "reasonRem", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, body.locationId);
  const id = identifier(rawId);
  const transMode = String(body.transportMode || "") as TransportMode;
  const vehicleNo = body.vehicleNo ? normalizeVehicleNumber(String(body.vehicleNo)) : undefined;
  const consignmentRef = typeof body.consignmentRef === "string" ? body.consignmentRef.trim() : undefined;
  const consignmentDate = typeof body.consignmentDate === "string" ? body.consignmentDate.trim() : undefined;

  const errs = validateDispatchPartBCompleteness({ transportMode: transMode, vehicleNo, consignmentRef, consignmentDate });
  if (errs.length) throw new CommandError(400, errs[0]);

  const Model = targetKind === "invoice" ? Invoice : PharmacyDeliveryChallan;
  const record: any = await (Model as any).findOne({ _id: id, organizationId: scope.organizationId, locationId: scope.locationId }).lean();
  if (!record || !record.eWayBill?.ewbNo || !["generated", "part_b_pending"].includes(record.eWayBill.status)) {
    throw new CommandError(409, "An active E-Way Bill Part A number is required before updating Part B");
  }

  let validUntil = record.eWayBill.validUntil;
  if (record.eWayBill.providerMode === "gsp_api" || record.eWayBill.providerMode === "irp_integrated") {
    const creds = await loadGatewayCredentials(scope.organizationId, scope.locationId);
    const updatedRemote = await getIrpGspAdapter(creds.providerType).updateEwbPartB(creds, {
      ewbNo: record.eWayBill.ewbNo,
      vehicleNo,
      transMode,
      transDocNo: consignmentRef,
      transDocDate: consignmentDate
        ? `${consignmentDate.slice(8, 10)}/${consignmentDate.slice(5, 7)}/${consignmentDate.slice(0, 4)}`
        : undefined,
      reasonRem: typeof body.reasonRem === "string" ? body.reasonRem : undefined,
    });
    if (updatedRemote.validUntil) validUntil = updatedRemote.validUntil;
  }

  return withTransaction(async session => {
    const updated = await (Model as any).findOneAndUpdate(
      { _id: id, organizationId: scope.organizationId, locationId: scope.locationId },
      {
        $set: {
          "eWayBill.status": "generated",
          "eWayBill.transMode": transMode,
          ...(vehicleNo ? { "eWayBill.vehicleNo": vehicleNo, "dispatch.vehicleNo": vehicleNo } : {}),
          ...(consignmentRef ? { "eWayBill.transDocNo": consignmentRef, "dispatch.consignmentRef": consignmentRef } : {}),
          ...(consignmentDate ? { "eWayBill.transDocDate": consignmentDate, "dispatch.consignmentDate": consignmentDate } : {}),
          ...(validUntil ? { "eWayBill.validUntil": validUntil } : {}),
          "dispatch.transportMode": transMode,
          "eWayBill.updatedBy": scope.actorId,
        },
      },
      { session, returnDocument: "after" },
    );
    return { targetKind, targetId: id, eWayBill: updated.eWayBill };
  });
}

export async function cancelDocumentEwayBill(req: FastifyRequest, targetKind: "invoice" | "challan", rawId: string) {
  const body = object(req.body, ["locationId", "cancelReasonCode", "cancelRemarks", "manualPortalConfirmed", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, body.locationId);
  const id = identifier(rawId);
  const reasonCode = String(body.cancelReasonCode || "");
  if (!["1", "2", "3", "4"].includes(reasonCode)) {
    throw new CommandError(400, "E-Way Bill cancel reason code must be 1, 2, 3, or 4");
  }
  const cancelRemarks = text(body.cancelRemarks, "EWB cancel remarks", 3, 100);

  const Model = targetKind === "invoice" ? Invoice : PharmacyDeliveryChallan;
  const record: any = await (Model as any).findOne({ _id: id, organizationId: scope.organizationId, locationId: scope.locationId }).lean();
  if (!record || !record.eWayBill?.ewbNo || !["generated", "part_b_pending"].includes(record.eWayBill.status)) {
    throw new CommandError(409, "No active E-Way Bill found to cancel");
  }
  if (record.dispatch?.status && ["dispatched", "in_transit", "delivered"].includes(record.dispatch.status)) {
    throw new CommandError(409, "Goods are already dispatched/in transit; cannot cancel active E-Way Bill");
  }

  if (["gsp_api", "irp_integrated"].includes(record.eWayBill.providerMode)) {
    const creds = await loadGatewayCredentials(scope.organizationId, scope.locationId);
    await getIrpGspAdapter(creds.providerType).cancelEwayBill(creds, {
      ewbNo: record.eWayBill.ewbNo,
      cancelReasonCode: reasonCode as "1" | "2" | "3" | "4",
      cancelRemarks,
    });
  } else if (body.manualPortalConfirmed !== true) {
    throw new CommandError(400, "Confirm E-Way Bill cancellation on NIC EWB portal before recording locally");
  }

  return withTransaction(async session => {
    const updated = await (Model as any).findOneAndUpdate(
      { _id: id, organizationId: scope.organizationId, locationId: scope.locationId },
      {
        $set: {
          "eWayBill.status": "cancelled",
          "eWayBill.cancelReason": `${reasonCode}: ${cancelRemarks}`,
          "eWayBill.cancelledAt": new Date(),
          "eWayBill.updatedBy": scope.actorId,
        },
      },
      { session, returnDocument: "after" },
    );
    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_EWB_CANCELLED",
        category: "BILLING",
        targetModel: targetKind === "invoice" ? "Invoice" : "PharmacyDeliveryChallan",
        targetId: updated._id,
        details: { ewbNo: record.eWayBill.ewbNo, reasonCode, cancelRemarks },
      },
      session,
    );
    return { targetKind, targetId: id, eWayBill: updated.eWayBill };
  });
}

export async function getCreditNoteComplianceStatus(req: FastifyRequest, rawId: string) {
  const scope = await purchaseScope(req, (req.query as { locationId?: string }).locationId);
  const id = identifier(rawId);
  const row = await PharmacyCreditNoteCompliance.findOne({ creditNoteId: id, organizationId: scope.organizationId, locationId: scope.locationId }).lean();
  return row || { creditNoteId: id, status: "not_applicable", applicable: false };
}

export async function getFinancialNoteComplianceStatus(req: FastifyRequest, rawId: string) {
  const scope = await purchaseScope(req, (req.query as { locationId?: string }).locationId);
  const id = identifier(rawId);
  const row = await PharmacyFinancialNoteCompliance.findOne({ financialNoteId: id, organizationId: scope.organizationId, locationId: scope.locationId }).lean();
  return row || { financialNoteId: id, status: "not_applicable", applicable: false };
}
