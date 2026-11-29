import type { FastifyReply, FastifyRequest } from "fastify";
import { PharmacyDpcoCeiling } from "../models/PharmacyDpcoCeiling.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { object, text, whole } from "../schemas/pharmacyPurchases.ts";

const normGeneric = (value: string) => value.trim().toLowerCase().replace(/[^a-z0-9]/g, "");

export async function checkDpcoCeiling(params: {
  organizationId?: unknown;
  genericName?: string;
  unitSellingPaiseExclTax: number;
  gstRatePercent?: number;
}) {
  const rawGeneric = (params.genericName || "").trim();
  if (!rawGeneric) return { violated: false as const };
  const key = normGeneric(rawGeneric);
  if (!key) return { violated: false as const };

  const ceiling = await PharmacyDpcoCeiling.findOne({
    normalizedGenericName: key,
    active: true,
    $or: [
      ...(params.organizationId ? [{ organizationId: params.organizationId }] : []),
      { organizationId: null },
    ],
  })
    .sort({ organizationId: -1, effectiveFrom: -1 })
    .lean();

  if (!ceiling) return { violated: false as const };

  const gstWarning =
    typeof params.gstRatePercent === "number" && params.gstRatePercent !== ceiling.gstRatePercent
      ? `NPPA DPCO (${ceiling.notificationRef}) expects ${ceiling.gstRatePercent}% GST (found ${params.gstRatePercent}%)`
      : undefined;

  const maxWithGstPaise = Math.round(ceiling.ceilingPricePaise * (1 + ceiling.gstRatePercent / 100));
  const violated = params.unitSellingPaiseExclTax > ceiling.ceilingPricePaise;
  return {
    violated,
    ceilingPricePaise: ceiling.ceilingPricePaise,
    maxWithGstPaise,
    notificationRef: ceiling.notificationRef,
    gstRatePercent: ceiling.gstRatePercent,
    gstWarning,
  };
}

export async function assertDpcoCeilingCompliance(params: {
  organizationId?: unknown;
  genericName?: string;
  unitSellingPaiseExclTax: number;
  gstRatePercent?: number;
}) {
  const result = await checkDpcoCeiling(params);
  if (result.violated) {
    throw new CommandError(
      409,
      `NPPA DPCO 2013 ceiling price exceeded (${result.notificationRef}): max ${(result.ceilingPricePaise! / 100).toFixed(2)} INR/unit excl. GST`,
    );
  }
  return result;
}

export async function listDpcoCeilings(req: FastifyRequest, reply: FastifyReply) {
  const query = object(req.query, ["locationId", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, query.locationId);
  const items = await PharmacyDpcoCeiling.find({
    active: true,
    $or: [{ organizationId: scope.organizationId }, { organizationId: null }],
  })
    .sort({ genericName: 1 })
    .limit(200)
    .lean();
  return reply.send({
    success: true,
    data: {
      items: items.map(row => ({
        id: String(row._id),
        genericName: row.genericName,
        strength: row.strength,
        dosageForm: row.dosageForm,
        ceilingPricePaise: row.ceilingPricePaise,
        gstRatePercent: row.gstRatePercent,
        notificationRef: row.notificationRef,
        effectiveFrom: row.effectiveFrom,
      })),
    },
  });
}

export async function upsertDpcoCeiling(req: FastifyRequest, reply: FastifyReply) {
  const input = object(req.body, [
    "locationId",
    "genericName",
    "strength",
    "dosageForm",
    "ceilingPricePaise",
    "gstRatePercent",
    "notificationRef",
    "effectiveFrom",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, input.locationId);
  const genericName = text(input.genericName, "generic name", 2, 200);
  const ceilingPricePaise = whole(input.ceilingPricePaise, "DPCO ceiling price (paise)");
  if (ceilingPricePaise < 1) throw new CommandError(400, "DPCO ceiling price must be positive");
  const gstRatePercent = Number(input.gstRatePercent ?? 12);
  const notificationRef = text(input.notificationRef, "NPPA notification reference", 3, 120);
  const effectiveFrom = text(input.effectiveFrom, "effective date", 8, 20);

  const saved = await withTransaction(async session => {
    if (!session) throw new CommandError(503, "DPCO registry requires transaction support");
    const row = await createWithSession(
      PharmacyDpcoCeiling,
      {
        organizationId: scope.organizationId,
        genericName,
        normalizedGenericName: normGeneric(genericName),
        ...(typeof input.strength === "string" && input.strength.trim() ? { strength: input.strength.trim() } : {}),
        ...(typeof input.dosageForm === "string" && input.dosageForm.trim() ? { dosageForm: input.dosageForm.trim() } : {}),
        ceilingPricePaise,
        gstRatePercent,
        notificationRef,
        effectiveFrom,
        active: true,
      },
      session,
    );
    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_DPCO_CEILING_SAVED",
        category: "ADMIN",
        targetModel: "PharmacyDpcoCeiling",
        targetId: row._id,
        details: { genericName, ceilingPricePaise, gstRatePercent, notificationRef },
      },
      session,
    );
    return row;
  });

  return reply.code(201).send({
    success: true,
    data: {
      id: String(saved._id),
      genericName: saved.genericName,
      ceilingPricePaise: saved.ceilingPricePaise,
      gstRatePercent: saved.gstRatePercent,
      notificationRef: saved.notificationRef,
    },
  });
}
