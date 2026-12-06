import type { FastifyRequest } from "fastify";
import { AuditLog } from "../models/AuditLog.ts";
import { Invoice } from "../models/Invoice.ts";
import { PharmacyDeliveryChallan } from "../models/PharmacyDeliveryChallan.ts";
import { PharmacyDispense } from "../models/PharmacyDispense.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyPurchaseReturnCompliance } from "../models/PharmacyPurchaseReturnCompliance.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { calendarDate, identifier, object, text, whole } from "../schemas/pharmacyPurchases.ts";
import { buildDispatchPackingPdf } from "../utilities/b2bInvoicePdf.ts";
import { normalizeStateCode } from "../utilities/pharmacyLicences.ts";
import {
  DISPATCH_STATUSES,
  normalizePinCode,
  normalizeTransporterId,
  normalizeVehicleNumber,
  parseEwbTimestampMs,
  STATE_CODE_REGEX,
  TRANSPORT_MODES,
  validateDispatchPartBCompleteness,
  type DispatchStatus,
  type TransportMode,
} from "../utilities/pharmacyCompliance.ts";
import { counterInvoiceDocument } from "../utilities/pharmacyInvoiceDocument.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";

export interface DispatchFieldsInput {
  mode?: "counter_pickup" | "delivery";
  status?: DispatchStatus;
  shippingAddress?: string;
  shippingCity?: string;
  shippingStateCode?: string;
  shippingPinCode?: string;
  transporterName?: string;
  transporterId?: string;
  transportMode?: TransportMode;
  vehicleNo?: string;
  vehicleType?: "regular" | "over_dimensional";
  consignmentRef?: string;
  consignmentDate?: string;
  distanceKm?: number;
  packageCount?: number;
  grossWeightKg?: number;
  packingNotes?: string;
}

export function parseDispatchFields(raw: unknown, allowStatus = true): DispatchFieldsInput {
  const body = object(raw ?? {}, [
    "locationId",
    "expectedDispatchRevision",
    "expectedRevision",
    "mode",
    ...(allowStatus ? ["status"] : []),
    "shippingAddress",
    "shippingCity",
    "shippingStateCode",
    "shippingPinCode",
    "transporterName",
    "transporterId",
    "transportMode",
    "vehicleNo",
    "vehicleType",
    "consignmentRef",
    "consignmentDate",
    "distanceKm",
    "packageCount",
    "grossWeightKg",
    "packingNotes",
    "organizationId",
    "organization_id",
  ]);

  let mode: "counter_pickup" | "delivery" | undefined;
  if (body.mode !== undefined) {
    if (!["counter_pickup", "delivery"].includes(String(body.mode))) throw new CommandError(400, "Invalid dispatch mode");
    mode = body.mode as "counter_pickup" | "delivery";
  }

  let status: DispatchStatus | undefined;
  if (allowStatus && body.status !== undefined) {
    if (!(DISPATCH_STATUSES as readonly string[]).includes(String(body.status))) {
      throw new CommandError(400, "Invalid dispatch status");
    }
    status = body.status as DispatchStatus;
  }

  let transportMode: TransportMode | undefined;
  if (body.transportMode !== undefined && String(body.transportMode).trim() !== "") {
    if (!(TRANSPORT_MODES as readonly string[]).includes(String(body.transportMode))) {
      throw new CommandError(400, "Transport mode must be road, rail, air, or ship");
    }
    transportMode = body.transportMode as TransportMode;
  }

  let vehicleType: "regular" | "over_dimensional" | undefined;
  if (body.vehicleType !== undefined && String(body.vehicleType).trim() !== "") {
    if (!["regular", "over_dimensional"].includes(String(body.vehicleType))) {
      throw new CommandError(400, "Vehicle type must be regular or over_dimensional");
    }
    vehicleType = body.vehicleType as "regular" | "over_dimensional";
  }

  const shippingStateCode =
    typeof body.shippingStateCode === "string" && body.shippingStateCode.trim()
      ? text(body.shippingStateCode, "shipping state code", 2, 2)
      : undefined;
  if (shippingStateCode && !STATE_CODE_REGEX.test(shippingStateCode)) {
    throw new CommandError(400, "Invalid dispatch shipping state code");
  }

  const shippingPinCode =
    typeof body.shippingPinCode === "string" && body.shippingPinCode.trim()
      ? normalizePinCode(body.shippingPinCode)
      : undefined;
  const transporterId =
    typeof body.transporterId === "string" && body.transporterId.trim()
      ? normalizeTransporterId(body.transporterId)
      : undefined;
  const vehicleNo =
    typeof body.vehicleNo === "string" && body.vehicleNo.trim()
      ? normalizeVehicleNumber(body.vehicleNo)
      : undefined;

  const shippingAddress =
    typeof body.shippingAddress === "string" && body.shippingAddress.trim()
      ? text(body.shippingAddress, "shipping address", 3, 500)
      : undefined;
  const shippingCity =
    typeof body.shippingCity === "string" && body.shippingCity.trim()
      ? text(body.shippingCity, "shipping city", 2, 100)
      : undefined;
  const transporterName =
    typeof body.transporterName === "string" && body.transporterName.trim()
      ? text(body.transporterName, "transporter name", 2, 120)
      : undefined;
  const consignmentRef =
    typeof body.consignmentRef === "string" && body.consignmentRef.trim()
      ? text(body.consignmentRef, "consignment / LR reference", 2, 60)
      : undefined;
  const consignmentDate =
    typeof body.consignmentDate === "string" && body.consignmentDate.trim()
      ? calendarDate(body.consignmentDate)
      : undefined;
  const distanceKm = body.distanceKm !== undefined ? whole(body.distanceKm, "distance (km)", 10000) : undefined;
  const packageCount = body.packageCount !== undefined ? whole(body.packageCount, "package count", 100000) : undefined;
  if (packageCount !== undefined && packageCount < 1) throw new CommandError(400, "Package count must be at least 1");

  let grossWeightKg: number | undefined;
  if (body.grossWeightKg !== undefined && body.grossWeightKg !== null) {
    const wt = Number(body.grossWeightKg);
    if (!Number.isFinite(wt) || wt < 0 || wt > 1000000) {
      throw new CommandError(400, "Gross weight must be a valid non-negative number in kg");
    }
    grossWeightKg = Math.round(wt * 1000) / 1000;
  }

  const packingNotes =
    typeof body.packingNotes === "string" && body.packingNotes.trim()
      ? text(body.packingNotes, "packing notes", 1, 500)
      : undefined;

  return {
    ...(mode ? { mode } : {}),
    ...(status ? { status } : {}),
    ...(shippingAddress ? { shippingAddress } : {}),
    ...(shippingCity ? { shippingCity } : {}),
    ...(shippingStateCode ? { shippingStateCode } : {}),
    ...(shippingPinCode ? { shippingPinCode } : {}),
    ...(transporterName ? { transporterName } : {}),
    ...(transporterId ? { transporterId } : {}),
    ...(transportMode ? { transportMode } : {}),
    ...(vehicleNo ? { vehicleNo } : {}),
    ...(vehicleType ? { vehicleType } : {}),
    ...(consignmentRef ? { consignmentRef } : {}),
    ...(consignmentDate ? { consignmentDate } : {}),
    ...(distanceKm !== undefined ? { distanceKm } : {}),
    ...(packageCount !== undefined ? { packageCount } : {}),
    ...(grossWeightKg !== undefined ? { grossWeightKg } : {}),
    ...(packingNotes ? { packingNotes } : {}),
  };
}

export async function updateDocumentDispatch(
  req: FastifyRequest,
  targetKind: "invoice" | "challan" | "purchase_return",
  rawId: string,
) {
  const scope = await purchaseScope(req, (req.body as any)?.locationId || (req.query as any)?.locationId);
  const id = identifier(rawId);
  const raw = req.body as Record<string, any>;
  const expectedRevision = whole(raw?.expectedDispatchRevision ?? raw?.expectedRevision ?? 0, "dispatch revision", Number.MAX_SAFE_INTEGER - 1);
  const fields = parseDispatchFields(raw, true);

  return withTransaction(async session => {
    const Model =
      targetKind === "invoice"
        ? Invoice
        : targetKind === "challan"
          ? PharmacyDeliveryChallan
          : PharmacyPurchaseReturnCompliance;
    const filter =
      targetKind === "purchase_return"
        ? {
            organizationId: scope.organizationId,
            locationId: scope.locationId,
            $or: [{ purchaseReturnId: id }, { _id: id }],
          }
        : {
            _id: id,
            organizationId: scope.organizationId,
            locationId: scope.locationId,
            ...(targetKind === "invoice" ? { kind: "pharmacy", documentVersion: 4, deletedAt: null } : {}),
          };
    const record: any = await (Model as any).findOne(filter).session(session);

    if (!record) {
      throw new CommandError(
        404,
        targetKind === "invoice"
          ? "Wholesale B2B invoice not found"
          : targetKind === "challan"
            ? "Delivery challan not found"
            : "Supplier return compliance record not found",
      );
    }
    if (["cancelled", "refunded", "returned"].includes(record.status)) {
      throw new CommandError(409, "Cancelled, refunded, or returned documents cannot be dispatched");
    }

    const currentDisp = record.dispatch || {};
    if ((currentDisp.revision ?? 0) !== expectedRevision) {
      throw new CommandError(409, "Dispatch details changed concurrently; reload before saving");
    }

    const nextStatus = (fields.status || currentDisp.status || "not_dispatched") as DispatchStatus;
    if (record.transferId && ["dispatched", "in_transit", "delivered"].includes(nextStatus)) throw new CommandError(409, "Use the transfer custody stage to dispatch transfer stock");
    if (fields.shippingStateCode && targetKind !== "purchase_return") {
      const partyId = targetKind === "invoice" ? record.customerSnapshot?.partyId : record.buyerSnapshot?.partyId;
      if (partyId) {
        const buyer = await PharmacyParty.findOne({ _id: partyId, organizationId: scope.organizationId })
          .select("licence.stateCode")
          .session(session)
          .lean();
        const dispatchState = normalizeStateCode(fields.shippingStateCode);
        const licenceState = normalizeStateCode(buyer?.licence?.stateCode);
        if (!licenceState || dispatchState !== licenceState) {
          throw new CommandError(
            409,
            `Dispatch delivery state (${dispatchState}) must match the buyer drug licence premises state (${licenceState || "unconfigured"})`,
          );
        }
      }
    }
    const merged = {
      mode: fields.mode || currentDisp.mode || "delivery",
      status: nextStatus,
      revision: expectedRevision + 1,
      shippingAddress: fields.shippingAddress ?? currentDisp.shippingAddress,
      shippingCity: fields.shippingCity ?? currentDisp.shippingCity,
      shippingStateCode: fields.shippingStateCode ?? currentDisp.shippingStateCode,
      shippingPinCode: fields.shippingPinCode ?? currentDisp.shippingPinCode,
      transporterName: fields.transporterName ?? currentDisp.transporterName,
      transporterId: fields.transporterId ?? currentDisp.transporterId,
      transportMode: fields.transportMode ?? currentDisp.transportMode,
      vehicleNo: fields.vehicleNo ?? currentDisp.vehicleNo,
      vehicleType: fields.vehicleType ?? currentDisp.vehicleType,
      consignmentRef: fields.consignmentRef ?? currentDisp.consignmentRef,
      consignmentDate: fields.consignmentDate ?? currentDisp.consignmentDate,
      distanceKm: fields.distanceKm ?? currentDisp.distanceKm,
      packageCount: fields.packageCount ?? currentDisp.packageCount,
      grossWeightKg: fields.grossWeightKg ?? currentDisp.grossWeightKg,
      packingNotes: fields.packingNotes ?? currentDisp.packingNotes,
      packedAt: currentDisp.packedAt || (nextStatus === "packed" || ["dispatched", "in_transit", "delivered"].includes(nextStatus) ? new Date() : undefined),
      dispatchedAt: currentDisp.dispatchedAt || (["dispatched", "in_transit", "delivered"].includes(nextStatus) ? new Date() : undefined),
      deliveredAt: nextStatus === "delivered" ? (currentDisp.deliveredAt || new Date()) : currentDisp.deliveredAt,
      updatedBy: scope.actorId,
    };

    if (["dispatched", "in_transit", "delivered"].includes(nextStatus)) {
      const profile = await PharmacyTaxProfile.findOne({ organizationId: scope.organizationId, locationId: scope.locationId }).session(session).lean();
      if (targetKind === "invoice" && record.eInvoice?.applicable) {
        const enforceIrn = profile?.complianceConfig?.enforceIrnBeforeDispatch ?? true;
        if (enforceIrn && (record.eInvoice.status !== "irn_generated" || !record.eInvoice.irn || record.eInvoice.verificationStatus !== "verified")) {
          if (record.eInvoice.status === "reconciliation_required") {
            throw new CommandError(
              409,
              "Dispatch blocked: IRP e-Invoice submission outcome is uncertain; reconcile with IRP before dispatching.",
            );
          }
          if (record.eInvoice.status === "irn_generated") {
            throw new CommandError(
              409,
              "Dispatch blocked: GST e-Invoice IRN must be cryptographically verified or IRP-reconciled before dispatching.",
            );
          }
          throw new CommandError(
            409,
            "Dispatch blocked: mandatory GST e-Invoice IRN has not been generated or recorded for this B2B invoice.",
          );
        }
      }
      if (record.eWayBill?.applicable && !record.eWayBill?.coveredByChallanEwbNo) {
        const enforceEwb = profile?.complianceConfig?.enforceEwbBeforeDispatch ?? true;
        if (enforceEwb) {
          if (record.eWayBill.status === "reconciliation_required") {
            throw new CommandError(
              409,
              "Dispatch blocked: E-Way Bill generation outcome is uncertain; reconcile with GST portal before moving goods.",
            );
          }
          if (!record.eWayBill.ewbNo || !["generated", "part_b_pending"].includes(record.eWayBill.status)) {
            throw new CommandError(
              409,
              "Dispatch blocked: mandatory GST E-Way Bill (Part A) must be generated before moving goods.",
            );
          }
          const validUntilMs = parseEwbTimestampMs(record.eWayBill.validUntil);
          const alreadyDispatched = ["dispatched", "in_transit"].includes(currentDisp.status || "");
          if (validUntilMs !== null && validUntilMs < Date.now() && !(alreadyDispatched && nextStatus === "delivered")) {
            throw new CommandError(
              409,
              `Dispatch blocked: E-Way Bill validity expired (${record.eWayBill.validUntil}). Extend E-Way Bill validity before dispatching or continuing transit.`,
            );
          }
          const partBErrs = validateDispatchPartBCompleteness(merged);
          if (partBErrs.length) {
            throw new CommandError(409, `Dispatch blocked: ${partBErrs[0]}`);
          }
          if (["gsp_api", "irp_integrated"].includes(record.eWayBill.providerMode) && record.eWayBill.status === "part_b_pending") {
            throw new CommandError(
              409,
              "Dispatch blocked: sync E-Way Bill Part B vehicle/conveyance update with GST / IRP portal before dispatching.",
            );
          }
          if (record.eWayBill.status === "generated") {
            if (record.eWayBill.transMode && merged.transportMode && record.eWayBill.transMode !== merged.transportMode) {
              throw new CommandError(
                409,
                "Dispatch blocked: active E-Way Bill Part B transport mode does not match dispatch transport mode; update Part B first.",
              );
            }
            if (
              merged.transportMode === "road" &&
              record.eWayBill.vehicleNo &&
              merged.vehicleNo &&
              record.eWayBill.vehicleNo !== merged.vehicleNo
            ) {
              throw new CommandError(
                409,
                `Dispatch blocked: active E-Way Bill Part B vehicle (${record.eWayBill.vehicleNo}) does not match dispatch vehicle (${merged.vehicleNo}); update Part B first.`,
              );
            }
            if (
              merged.transportMode &&
              merged.transportMode !== "road" &&
              record.eWayBill.transDocNo &&
              merged.consignmentRef &&
              record.eWayBill.transDocNo !== merged.consignmentRef
            ) {
              throw new CommandError(
                409,
                "Dispatch blocked: active E-Way Bill Part B transport document number does not match dispatch consignment reference; update Part B first.",
              );
            }
          }
        }
      }
      if (!merged.shippingAddress?.trim()) {
        let fallbackAddr =
          targetKind === "invoice" ? record.taxDocument?.recipient?.address : targetKind === "challan" ? record.buyerSnapshot?.address : "";
        if (targetKind === "purchase_return" && record.supplierId) {
          const sup = await PharmacyParty.findOne({ _id: record.supplierId, organizationId: scope.organizationId })
            .select("address")
            .session(session)
            .lean();
          fallbackAddr = sup?.address || "";
        }
        if (!String(fallbackAddr || "").trim()) {
          throw new CommandError(409, "Dispatch blocked: recipient delivery address is missing");
        }
      }
    }

    const updated = await (Model as any).findOneAndUpdate(
      { _id: record._id, organizationId: scope.organizationId, locationId: scope.locationId },
      {
        $set: {
          dispatch: merged,
          ...(targetKind === "challan" && ["dispatched", "in_transit", "delivered"].includes(nextStatus) && record.status === "open"
            ? { status: "dispatched" }
            : {}),
          ...(record.eWayBill?.providerMode === "manual_portal" &&
          record.eWayBill?.ewbNo &&
          record.eWayBill?.status === "part_b_pending" &&
          validateDispatchPartBCompleteness(merged).length === 0
            ? {
                "eWayBill.status": "generated",
                ...(merged.transportMode ? { "eWayBill.transMode": merged.transportMode } : {}),
                ...(merged.vehicleNo ? { "eWayBill.vehicleNo": merged.vehicleNo } : {}),
              }
            : {}),
        },
      },
      { session, returnDocument: "after" },
    );

    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_DISPATCH_UPDATED",
        category: "BILLING",
        targetModel:
          targetKind === "invoice"
            ? "Invoice"
            : targetKind === "challan"
              ? "PharmacyDeliveryChallan"
              : "PharmacyPurchaseReturnCompliance",
        targetId: updated._id,
        details: {
          targetKind,
          status: merged.status,
          vehicleNo: merged.vehicleNo || null,
          consignmentRef: merged.consignmentRef || null,
          packageCount: merged.packageCount ?? null,
          revision: merged.revision,
        },
      },
      session,
    );

    return {
      id: String(updated._id),
      targetKind,
      dispatch: updated.dispatch,
      eWayBill: updated.eWayBill,
    };
  });
}

export async function getWholesaleDispatchPdfData(
  req: FastifyRequest,
  rawId: string,
  docType: "packing" | "dispatch" = "dispatch",
) {
  const scope = await purchaseScope(req, (req.query as { locationId?: string }).locationId);
  const id = identifier(rawId);
  const invoice = await Invoice.findOne({
    _id: id,
    kind: "pharmacy",
    documentVersion: 4,
    organizationId: scope.organizationId,
    locationId: scope.locationId,
    deletedAt: null,
  }).lean();
  if (!invoice) throw new CommandError(404, "Wholesale invoice not found");

  const source = await PharmacyDispense.findOne({
    invoiceId: id,
    kind: "pharmacy",
    organizationId: scope.organizationId,
    locationId: scope.locationId,
  }).lean();
  if (!source || source.lines.length !== invoice.items.length) {
    throw new CommandError(409, "Wholesale invoice source lines missing");
  }

  const document = counterInvoiceDocument(invoice, source);
  const safeName = String(invoice.invoiceNumber || "B2B").replace(/[^A-Za-z0-9._-]+/g, "_");
  const mode = docType === "packing" ? "packing_slip" : "dispatch_note";
  return {
    filename: `${safeName}_${mode}.pdf`,
    buffer: buildDispatchPackingPdf(document, mode),
  };
}
