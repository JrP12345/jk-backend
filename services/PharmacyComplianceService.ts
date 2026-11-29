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
  validateGenuineIrnBundle,
  type TransportMode,
} from "../utilities/pharmacyCompliance.ts";
import { getEffectivePermissions } from "../utilities/permissions.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { CommandError, executeRecordedCommand } from "./CommandReceiptService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { getIrpGspAdapter, IrpUpstreamError, type IrpGatewayCredentials } from "./providers/IrpGspProvider.ts";

export const GATEWAY_SECRET_FIELDS = "+clientSecretCiphertext +passwordCiphertext";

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
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(String(input.baseUrl || "").trim());
  } catch {
    throw new CommandError(400, "Enter a valid HTTPS GSP/IRP API base URL");
  }
  if (parsedUrl.protocol !== "https:") {
    throw new CommandError(400, "IRP / GSP endpoint must use HTTPS");
  }
  const gstin = text(input.gstin, "branch GSTIN", 15, 15).toUpperCase();
  if (!GSTIN_REGEX.test(gstin)) {
    throw new CommandError(400, "Gateway GSTIN must be a valid 15-character GSTIN");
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
      providerType: input.providerType,
      environment: input.environment,
      baseUrl: parsedUrl.toString().replace(/\/+$/, ""),
      gstin,
      clientId,
      username,
      clientSecretCiphertext: rawSecret ? encryptField(rawSecret) : existing!.clientSecretCiphertext,
      passwordCiphertext: rawPassword ? encryptField(rawPassword) : existing!.passwordCiphertext,
      enabled: input.enabled,
      revision: expectedRevision + 1,
      confirmedBy: scope.actorId,
    };
    const saved = existing
      ? await PharmacyComplianceGateway.findOneAndUpdate(
          { _id: existing._id, revision: expectedRevision },
          { $set: fields },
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
    };
  });
}

export async function loadGatewayCredentials(organizationId: string, locationId: string): Promise<IrpGatewayCredentials> {
  const row = await PharmacyComplianceGateway.findOne({ organizationId, locationId })
    .select(GATEWAY_SECRET_FIELDS)
    .lean();
  if (!row || !row.enabled) {
    throw new CommandError(
      409,
      "GSP / IRP API credentials are not configured or enabled for this branch. Configure credentials in Tax Settings or use the permitted manual GST portal JSON workflow.",
    );
  }
  return {
    providerType: row.providerType,
    environment: row.environment,
    baseUrl: row.baseUrl,
    gstin: row.gstin,
    clientId: row.clientId,
    username: row.username,
    clientSecret: decryptField(row.clientSecretCiphertext),
    password: decryptField(row.passwordCiphertext),
  };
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
  const seller = buildSellerDtls(profile, doc.issuer);
  const buyerPin = rec.pincode || disp?.shippingPinCode || "";
  const sellerPin = seller.pincode;
  const buyerAddress = rec.address || invoice.customerSnapshot?.address || "";
  const buyerState = String(rec.stateCode || "");
  const shipAddress = String(disp?.shippingAddress || rec.deliveryAddress || "");
  const shipPin = disp?.shippingPinCode || rec.shippingPincode || buyerPin;
  const shipCity = disp?.shippingCity || rec.shippingCity;
  const shipState = String(disp?.shippingStateCode || rec.shippingStateCode || buyerState);
  const isShipSame =
    (!shipAddress && shipPin === buyerPin && shipState === buyerState) ||
    (shipAddress === buyerAddress && shipPin === buyerPin && shipState === buyerState);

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
            legalName: String(rec.name || invoice.customerSnapshot?.name || ""),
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
  });
}

export async function processQueuedEinvoiceJob(params: {
  organizationId: string;
  locationId: string;
  targetKind: "invoice" | "credit_note";
  targetId: string;
  actorId?: string;
  requestKey: string;
}) {
  const timezone = await getLocationTimezone(params.locationId);
  const profile = await PharmacyTaxProfile.findOne({ organizationId: params.organizationId, locationId: params.locationId }).lean();
  if (!profile) throw new CommandError(409, "Branch tax profile missing for IRP job");

  if (params.targetKind === "invoice") {
    const invoice = await Invoice.findOne({
      _id: params.targetId,
      organizationId: params.organizationId,
      locationId: params.locationId,
      kind: "pharmacy",
      deletedAt: null,
    });
    if (!invoice) throw new CommandError(404, "Wholesale invoice not found for IRP generation");
    if (invoice.eInvoice?.status === "irn_generated" && invoice.eInvoice?.irn) {
      return { status: "irn_generated", irn: invoice.eInvoice.irn, ackNo: invoice.eInvoice.ackNo };
    }
    const dispense = await PharmacyDispense.findOne({
      invoiceId: invoice._id,
      organizationId: params.organizationId,
      locationId: params.locationId,
    }).lean();

    const payload = buildInvoicePayloadData(invoice.toObject(), dispense, profile, timezone);
    const creds = await loadGatewayCredentials(params.organizationId, params.locationId);
    const adapter = getIrpGspAdapter(creds.providerType);

    try {
      const irpRes = await adapter.generateIrn(creds, payload, params.requestKey);
      return await persistInvoiceIrn(params.organizationId, params.locationId, invoice.id, params.actorId || String(invoice.createdBy || ""), irpRes, "gsp_api", params.requestKey);
    } catch (err: any) {
      if (err instanceof IrpUpstreamError && (err.duplicateIrnConflict || err.retryable)) {
        try {
          const reconciled = await adapter.getIrnByDoc(creds, {
            docType: "INV",
            docNo: invoice.invoiceNumber,
            docDateSlash: formatSlashDate(invoice.issuedAt || new Date(), timezone),
          });
          if (reconciled) {
            return await persistInvoiceIrn(params.organizationId, params.locationId, invoice.id, params.actorId || String(invoice.createdBy || ""), reconciled, "gsp_api", params.requestKey, true);
          }
        } catch {
          /* fall through to failure recording / retry */
        }
      }
      await Invoice.updateOne(
        { _id: invoice._id, organizationId: params.organizationId, locationId: params.locationId },
        {
          $set: {
            "eInvoice.status": "failed",
            "eInvoice.providerMode": "gsp_api",
            "eInvoice.lastAttemptAt": new Date(),
            "eInvoice.errorMessage": String(err?.message || "IRP API failure").slice(0, 500),
          },
          $inc: { "eInvoice.retryCount": 1 },
        },
      );
      throw err;
    }
  } else {
    const note = await InvoiceCreditNote.findOne({
      _id: params.targetId,
      organizationId: params.organizationId,
      locationId: params.locationId,
    }).lean();
    if (!note) throw new CommandError(404, "Credit note not found for IRP generation");
    const existing = await PharmacyCreditNoteCompliance.findOne({ creditNoteId: note._id }).lean();
    if (existing?.status === "irn_generated" && existing.irn) {
      return { status: "irn_generated", irn: existing.irn, ackNo: existing.ackNo };
    }
    const [sourceInv, returnDoc] = await Promise.all([
      Invoice.findOne({ _id: note.invoiceId, organizationId: params.organizationId, locationId: params.locationId }).lean(),
      PharmacyReturn.findOne({ _id: note.returnId, organizationId: params.organizationId, locationId: params.locationId }).lean(),
    ]);
    if (!sourceInv) throw new CommandError(404, "Source invoice missing for credit note IRP generation");

    const payload = buildCreditNotePayloadData(note, sourceInv, profile, timezone, returnDoc);
    const creds = await loadGatewayCredentials(params.organizationId, params.locationId);
    const adapter = getIrpGspAdapter(creds.providerType);
    try {
      const irpRes = await adapter.generateIrn(creds, payload, params.requestKey);
      return await persistCreditNoteIrn(params.organizationId, params.locationId, note, params.actorId || String(note.actorId), irpRes, "gsp_api", params.requestKey);
    } catch (err: any) {
      if (err instanceof IrpUpstreamError && (err.duplicateIrnConflict || err.retryable)) {
        try {
          const reconciled = await adapter.getIrnByDoc(creds, {
            docType: "CRN",
            docNo: note.creditNoteNumber,
            docDateSlash: formatSlashDate(note.issuedAt, timezone),
          });
          if (reconciled) {
            return await persistCreditNoteIrn(params.organizationId, params.locationId, note, params.actorId || String(note.actorId), reconciled, "gsp_api", params.requestKey);
          }
        } catch {
          /* ignore */
        }
      }
      await PharmacyCreditNoteCompliance.updateOne(
        { creditNoteId: note._id },
        {
          $setOnInsert: {
            organizationId: params.organizationId,
            locationId: params.locationId,
            creditNoteId: note._id,
            invoiceId: note.invoiceId,
            creditNoteNumber: note.creditNoteNumber,
            applicable: true,
          },
          $set: {
            status: "failed",
            providerMode: "gsp_api",
            lastAttemptAt: new Date(),
            errorMessage: String(err?.message || "Credit note IRP failure").slice(0, 500),
          },
          $inc: { retryCount: 1 },
        },
        { upsert: true },
      );
      throw err;
    }
  }
}

async function persistInvoiceIrn(
  organizationId: string,
  locationId: string,
  invoiceId: string,
  actorId: string,
  irp: { irn: string; ackNo: string; ackDt: string; signedQrCode: string; signedInvoice?: string; ewbNo?: string; ewbDate?: string; validUntil?: string },
  providerMode: "gsp_api" | "manual_portal",
  requestKey: string,
  reconciled = false,
) {
  return withTransaction(async session => {
    const update: Record<string, any> = {
      eInvoiceIrn: irp.irn,
      eInvoiceQrCode: irp.signedQrCode,
      "eInvoice.applicable": true,
      "eInvoice.status": "irn_generated",
      "eInvoice.providerMode": providerMode,
      "eInvoice.irn": irp.irn,
      "eInvoice.ackNo": irp.ackNo,
      "eInvoice.ackDt": irp.ackDt,
      "eInvoice.signedQrCode": irp.signedQrCode,
      ...(irp.signedInvoice ? { "eInvoice.signedInvoice": irp.signedInvoice } : {}),
      "eInvoice.requestKey": requestKey,
      "eInvoice.lastAttemptAt": new Date(),
      ...(mongoose.isValidObjectId(actorId) ? { "eInvoice.updatedBy": actorId } : {}),
    };
    if (irp.ewbNo) {
      update["eWayBill.applicable"] = true;
      update["eWayBill.status"] = "generated";
      update["eWayBill.providerMode"] = "irp_integrated";
      update["eWayBill.ewbNo"] = irp.ewbNo;
      update["eWayBill.ewbDate"] = irp.ewbDate;
      if (irp.validUntil) update["eWayBill.validUntil"] = irp.validUntil;
    }
    const updated = await Invoice.findOneAndUpdate(
      { _id: invoiceId, organizationId, locationId, kind: "pharmacy", deletedAt: null },
      { $set: update, $unset: { "eInvoice.errorMessage": 1 } },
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
          irn: irp.irn,
          ackNo: irp.ackNo,
          ackDt: irp.ackDt,
          ewbNo: irp.ewbNo || null,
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
  });
}

async function persistCreditNoteIrn(
  organizationId: string,
  locationId: string,
  note: any,
  actorId: string,
  irp: { irn: string; ackNo: string; ackDt: string; signedQrCode: string },
  providerMode: "gsp_api" | "manual_portal",
  requestKey: string,
) {
  return withTransaction(async session => {
    const saved = await PharmacyCreditNoteCompliance.findOneAndUpdate(
      { creditNoteId: note._id },
      {
        $setOnInsert: {
          organizationId,
          locationId,
          creditNoteId: note._id,
          invoiceId: note.invoiceId,
          creditNoteNumber: note.creditNoteNumber,
        },
        $set: {
          applicable: true,
          status: "irn_generated",
          providerMode,
          irn: irp.irn,
          ackNo: irp.ackNo,
          ackDt: irp.ackDt,
          signedQrCode: irp.signedQrCode,
          requestKey,
          lastAttemptAt: new Date(),
          ...(mongoose.isValidObjectId(actorId) ? { updatedBy: actorId } : {}),
        },
        $unset: { errorMessage: 1 },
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
        targetId: note._id,
        details: { creditNoteNumber: note.creditNoteNumber, irn: irp.irn, ackNo: irp.ackNo, providerMode },
      },
      session,
    );

    return saved.toObject();
  });
}

export async function enqueueEinvoiceOutboxJob(params: {
  organizationId: string;
  locationId: string;
  targetKind: "invoice" | "credit_note";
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
  const invoice = await Invoice.findOne({ _id: id, kind: "pharmacy", documentVersion: 4, organizationId: scope.organizationId, locationId: scope.locationId, deletedAt: null }).lean();
  if (!invoice) throw new CommandError(404, "Wholesale invoice not found");
  const [profile, dispense, timezone] = await Promise.all([
    PharmacyTaxProfile.findOne({ organizationId: scope.organizationId, locationId: scope.locationId }).lean(),
    PharmacyDispense.findOne({ invoiceId: id, organizationId: scope.organizationId, locationId: scope.locationId }).lean(),
    getLocationTimezone(scope.locationId),
  ]);
  if (!profile) throw new CommandError(409, "Configure branch tax profile before generating NIC e-Invoice JSON");
  return {
    filename: `NIC_EINV_${String(invoice.invoiceNumber).replace(/[^A-Za-z0-9_-]+/g, "_")}.json`,
    payload: buildInvoicePayloadData(invoice, dispense, profile, timezone),
  };
}

export async function getCreditNoteNicEinvoiceJson(req: FastifyRequest, rawId: string) {
  const scope = await purchaseScope(req, (req.query as { locationId?: string }).locationId);
  const id = identifier(rawId);
  const note = await InvoiceCreditNote.findOne({ _id: id, organizationId: scope.organizationId, locationId: scope.locationId }).lean();
  if (!note) throw new CommandError(404, "Credit note not found");
  if (note.noteKind === "commercial_credit_note") {
    throw new CommandError(409, "Commercial credit notes do not carry GST output adjustments and do not require an IRN");
  }
  const [sourceInv, returnDoc, profile, timezone] = await Promise.all([
    Invoice.findOne({ _id: note.invoiceId, organizationId: scope.organizationId, locationId: scope.locationId }).lean(),
    PharmacyReturn.findOne({ _id: note.returnId, organizationId: scope.organizationId, locationId: scope.locationId }).lean(),
    PharmacyTaxProfile.findOne({ organizationId: scope.organizationId, locationId: scope.locationId }).lean(),
    getLocationTimezone(scope.locationId),
  ]);
  if (!sourceInv || !profile) throw new CommandError(409, "Source invoice or branch profile missing");
  return {
    filename: `NIC_CRN_${String(note.creditNoteNumber).replace(/[^A-Za-z0-9_-]+/g, "_")}.json`,
    payload: buildCreditNotePayloadData(note, sourceInv, profile, timezone, returnDoc),
  };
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
      const inv = await Invoice.findOneAndUpdate(
        { _id: id, organizationId: scope.organizationId, locationId: scope.locationId, kind: "pharmacy", deletedAt: null },
        { $set: { "eInvoice.status": "pending_irp", "eInvoice.providerMode": "gsp_api" } },
        { session, returnDocument: "after" },
      );
      if (!inv) throw new CommandError(404, "Wholesale invoice not found");
      if (inv.eInvoice?.irn && inv.eInvoice?.status === "irn_generated") {
        return { queued: false, invoiceId: String(inv._id), eInvoice: inv.eInvoice };
      }
      await enqueueEinvoiceOutboxJob({
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        targetKind: "invoice",
        targetId: String(inv._id),
        actorId: scope.actorId,
        requestKey: key,
        session: session!,
      });
      return { queued: true, invoiceId: String(inv._id), eInvoice: inv.eInvoice };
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
  const id = identifier(rawId);
  const invoice = await Invoice.findOne({ _id: id, organizationId: scope.organizationId, locationId: scope.locationId, kind: "pharmacy", deletedAt: null }).lean();
  if (!invoice) throw new CommandError(404, "Wholesale invoice not found");
  if (invoice.eInvoice?.status === "irn_generated" && invoice.eInvoice.irn) {
    return { invoiceId: String(invoice._id), invoiceNumber: invoice.invoiceNumber, eInvoice: invoice.eInvoice, reconciled: false };
  }
  const [creds, timezone] = await Promise.all([
    loadGatewayCredentials(scope.organizationId, scope.locationId),
    getLocationTimezone(scope.locationId),
  ]);
  const irp = await getIrpGspAdapter(creds.providerType).getIrnByDoc(creds, {
    docType: "INV",
    docNo: invoice.invoiceNumber,
    docDateSlash: formatSlashDate(invoice.issuedAt || new Date(), timezone),
  });
  if (!irp) {
    return { invoiceId: String(invoice._id), invoiceNumber: invoice.invoiceNumber, eInvoice: invoice.eInvoice, reconciled: false };
  }
  return persistInvoiceIrn(scope.organizationId, scope.locationId, id, scope.actorId, irp, "gsp_api", `reconcile-${crypto.randomUUID()}`, true);
}

export async function recordManualWholesaleInvoiceIrn(req: FastifyRequest, rawId: string) {
  const body = object(req.body, ["locationId", "irn", "ackNo", "ackDt", "signedQrCode", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, body.locationId);
  const id = identifier(rawId);
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) {
    throw new CommandError(428, "A stable Idempotency-Key is required to record portal IRN details");
  }
  const valid = validateGenuineIrnBundle(body);

  const cmd = await executeRecordedCommand(`pharmacy-manual-irn:${scope.organizationId}:${scope.locationId}`, key, { actorId: scope.actorId, id, ...valid }, async () => {
    const existing = await Invoice.findOne({ _id: id, organizationId: scope.organizationId, locationId: scope.locationId, kind: "pharmacy", deletedAt: null }).lean();
    if (!existing) throw new CommandError(404, "Wholesale invoice not found");
    if (existing.documentVersion !== 4) throw new CommandError(409, "Only B2B wholesale invoices accept manual IRP recording here");
    if (existing.eInvoice?.status === "irn_generated" && existing.eInvoice.irn && existing.eInvoice.irn !== valid.irn) {
      throw new CommandError(409, "An active IRN is already recorded on this invoice");
    }
    const res = await persistInvoiceIrn(scope.organizationId, scope.locationId, id, scope.actorId, valid, "manual_portal", key);
    return res.invoiceId;
  });
  const saved = await Invoice.findOne({ _id: cmd.resultId, organizationId: scope.organizationId, locationId: scope.locationId }).lean();
  return {
    invoiceId: cmd.resultId,
    invoiceNumber: saved?.invoiceNumber,
    eInvoice: saved?.eInvoice,
    eWayBill: saved?.eWayBill,
    replayed: cmd.replayed,
  };
}

export async function cancelWholesaleInvoiceIrn(req: FastifyRequest, rawId: string) {
  const body = object(req.body, ["locationId", "cancelReasonCode", "cancelRemarks", "manualPortalConfirmed", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, body.locationId);
  const id = identifier(rawId);
  const reasonCode = String(body.cancelReasonCode || "");
  if (!Object.hasOwn(IRN_CANCEL_REASON_CODES, reasonCode)) {
    throw new CommandError(400, "Cancel reason code must be NIC official code 1 (Duplicate), 2 (Data entry), 3 (Order cancelled), or 4 (Others)");
  }
  const cancelRemarks = text(body.cancelRemarks, "IRN cancellation remarks", 3, 100);

  const invoice = await Invoice.findOne({ _id: id, organizationId: scope.organizationId, locationId: scope.locationId, kind: "pharmacy", deletedAt: null });
  if (!invoice) throw new CommandError(404, "Wholesale invoice not found");
  if (!invoice.eInvoice?.irn || invoice.eInvoice.status !== "irn_generated") {
    throw new CommandError(409, "Only an active generated IRN can be cancelled");
  }
  if (invoice.eWayBill?.ewbNo && invoice.eWayBill.status === "generated") {
    throw new CommandError(409, "Cancel the active E-Way Bill linked to this invoice before cancelling the IRN");
  }
  const ackTime = invoice.eInvoice.ackDt ? Date.parse(invoice.eInvoice.ackDt) : invoice.eInvoice.lastAttemptAt?.getTime();
  if (ackTime && Number.isFinite(ackTime) && Date.now() - ackTime > 24 * 3600 * 1000) {
    throw new CommandError(409, "NIC IRP statutory 24-hour IRN cancellation window has elapsed; issue a GST Section 34 Credit Note instead");
  }

  const profile = await PharmacyTaxProfile.findOne({ organizationId: scope.organizationId, locationId: scope.locationId }).lean();
  const mode = invoice.eInvoice.providerMode || profile?.complianceConfig?.eInvoiceMode || "manual_portal";

  if (mode === "gsp_api") {
    const creds = await loadGatewayCredentials(scope.organizationId, scope.locationId);
    await getIrpGspAdapter(creds.providerType).cancelIrn(creds, {
      irn: invoice.eInvoice.irn,
      cancelReasonCode: reasonCode as "1" | "2" | "3" | "4",
      cancelRemarks,
    });
  } else if (body.manualPortalConfirmed !== true) {
    throw new CommandError(400, "Confirm IRN cancellation was completed on the NIC GST portal before recording locally");
  }

  return withTransaction(async session => {
    const updated = await Invoice.findOneAndUpdate(
      { _id: id, organizationId: scope.organizationId, locationId: scope.locationId },
      {
        $set: {
          "eInvoice.status": "cancelled",
          "eInvoice.cancelReasonCode": reasonCode,
          "eInvoice.cancelRemarks": cancelRemarks,
          "eInvoice.cancelledAt": new Date(),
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
        details: { invoiceNumber: updated!.invoiceNumber, irn: invoice.eInvoice!.irn, reasonCode, cancelRemarks, mode },
      },
      session,
    );
    return { invoiceId: String(updated!._id), eInvoice: updated!.eInvoice };
  });
}

export async function generateOrRecordCreditNoteIrn(req: FastifyRequest, rawId: string, manual = false) {
  const scope = await purchaseScope(req, (req.body as any)?.locationId || (req.query as any)?.locationId);
  const id = identifier(rawId);
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) {
    throw new CommandError(428, "A stable Idempotency-Key is required for Credit Note IRN operation");
  }
  const note = await InvoiceCreditNote.findOne({ _id: id, organizationId: scope.organizationId, locationId: scope.locationId }).lean();
  if (!note) throw new CommandError(404, "Credit note not found");
  if (note.noteKind === "commercial_credit_note") {
    throw new CommandError(409, "Commercial credit notes do not carry GST output adjustments and do not require an IRN");
  }
  if (manual) {
    const body = object(req.body, ["locationId", "irn", "ackNo", "ackDt", "signedQrCode", "organizationId", "organization_id"]);
    const valid = validateGenuineIrnBundle(body);
    return persistCreditNoteIrn(scope.organizationId, scope.locationId, note, scope.actorId, valid, "manual_portal", key);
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
    const seller = buildSellerDtls(profile, doc.issuer);
    const buyerPin = String(disp.shippingPinCode || rec.shippingPincode || rec.pincode || "");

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
      seller: { ...seller },
      buyer: {
        gstin: inv.customerGstin || rec.gstin,
        legalName: String(rec.name || inv.customerSnapshot?.name || "Buyer"),
        address: String(disp.shippingAddress || rec.deliveryAddress || rec.address || ""),
        city: disp.shippingCity || rec.shippingCity || rec.city,
        pincode: buyerPin,
        stateCode: String(rec.stateCode || profile.stateCode),
        pos: String(inv.placeOfSupply || rec.shippingStateCode || rec.stateCode || profile.stateCode),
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
    const totals: any = ch.totals || {};
    const buyerPin = String(disp.shippingPinCode || buyer.shippingPincode || buyer.pincode || "");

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
        address: String(disp.shippingAddress || buyer.shippingAddress || buyer.address || ""),
        city: disp.shippingCity || buyer.shippingCity || buyer.city || undefined,
        pincode: buyerPin,
        stateCode: String(buyer.stateCode || seller.stateCode),
        pos: String(ch.placeOfSupply || seller.stateCode),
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
  } catch (err: any) {
    await (Model as any).updateOne(
      { _id: id },
      { $set: { "eWayBill.status": "failed", "eWayBill.errorMessage": String(err?.message || "EWB generation failed").slice(0, 500) } },
    );
    throw err instanceof CommandError ? err : new CommandError(err?.statusCode || 503, err?.message || "E-Way Bill gateway unavailable");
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
