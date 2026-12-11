import type { FastifyReply, FastifyRequest } from "fastify";
import { PharmacyDpcoCeiling } from "../models/PharmacyDpcoCeiling.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { identifier, object, text, whole } from "../schemas/pharmacyPurchases.ts";
import { pinActivePharmacyLocation } from "../utilities/pharmacyCapability.ts";
import { hasAllOrganizationBranchAccess } from "./LocationAccessService.ts";

const normGeneric = (value: string) => value.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
const normOpt = (value?: string | null) => (typeof value === "string" ? value.trim().toLowerCase().replace(/[^a-z0-9]/g, "") : "");
const istTodayKey = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());

export type DpcoCeilingCheckResult = {
  violated: boolean;
  ceilingPricePaise?: number;
  maxWithGstPaise?: number;
  notificationRef?: string;
  gstRatePercent?: number;
  effectiveFrom?: string;
  gstWarning?: string;
};

export async function checkDpcoCeiling(params: {
  organizationId?: unknown;
  genericName?: string;
  strength?: string;
  dosageForm?: string;
  effectiveDateKey?: string;
  unitSellingPaiseExclTax?: number;
  unitSellingPaiseInclTax?: number;
  gstRatePercent?: number;
}): Promise<DpcoCeilingCheckResult> {
  const rawGeneric = (params.genericName || "").trim();
  if (!rawGeneric) return { violated: false };
  const key = normGeneric(rawGeneric);
  if (!key) return { violated: false };

  const targetDateKey = params.effectiveDateKey && /^\d{4}-\d{2}-\d{2}$/.test(params.effectiveDateKey)
    ? params.effectiveDateKey
    : istTodayKey();
  const candidates = await PharmacyDpcoCeiling.find({
    normalizedGenericName: key,
    active: true,
    effectiveFrom: { $lte: targetDateKey },
    $or: [
      ...(params.organizationId ? [{ organizationId: params.organizationId }] : []),
      { organizationId: null },
    ],
  })
    .sort({ effectiveFrom: -1, createdAt: -1 })
    .limit(50)
    .lean();

  const targetStrength = normOpt(params.strength);
  const targetForm = normOpt(params.dosageForm);
  const scored = candidates
    .map(c => {
      const cStrength = normOpt(c.normalizedStrength ?? c.strength);
      const cForm = normOpt(c.normalizedDosageForm ?? c.dosageForm);
      if (targetStrength && cStrength && cStrength !== targetStrength) return null;
      if (targetForm && cForm && cForm !== targetForm) return null;
      let score = c.organizationId ? 10 : 0;
      if (targetStrength && cStrength === targetStrength) score += 4;
      else if (!cStrength) score += 1;
      if (targetForm && cForm === targetForm) score += 2;
      else if (!cForm) score += 1;
      return { c, score };
    })
    .filter((item): item is { c: any; score: number } => Boolean(item))
    .sort((a, b) => (b.score - a.score) || String(b.c.effectiveFrom).localeCompare(String(a.c.effectiveFrom)));

  const ceiling = scored[0]?.c;
  if (!ceiling) return { violated: false };

  const gstWarning =
    typeof params.gstRatePercent === "number" && params.gstRatePercent !== ceiling.gstRatePercent
      ? `NPPA DPCO (${ceiling.notificationRef}) expects ${ceiling.gstRatePercent}% GST (found ${params.gstRatePercent}%)`
      : undefined;

  const effectiveGst = typeof params.gstRatePercent === "number" ? params.gstRatePercent : ceiling.gstRatePercent;
  const maxWithGstPaise = Math.round(ceiling.ceilingPricePaise * (1 + effectiveGst / 100));
  const exclUnitPaise = typeof params.unitSellingPaiseExclTax === "number"
    ? params.unitSellingPaiseExclTax
    : typeof params.unitSellingPaiseInclTax === "number"
      ? Math.round((params.unitSellingPaiseInclTax * 100) / (100 + effectiveGst))
      : 0;
  const violated = typeof params.unitSellingPaiseInclTax === "number"
    ? params.unitSellingPaiseInclTax > maxWithGstPaise
    : exclUnitPaise > ceiling.ceilingPricePaise;
  return {
    violated,
    ceilingPricePaise: ceiling.ceilingPricePaise,
    maxWithGstPaise,
    notificationRef: ceiling.notificationRef,
    gstRatePercent: ceiling.gstRatePercent,
    effectiveFrom: ceiling.effectiveFrom,
    ...(gstWarning ? { gstWarning } : {}),
  };
}

export async function assertDpcoCeilingCompliance(params: {
  organizationId?: unknown;
  genericName?: string;
  strength?: string;
  dosageForm?: string;
  effectiveDateKey?: string;
  unitSellingPaiseExclTax?: number;
  unitSellingPaiseInclTax?: number;
  gstRatePercent?: number;
}) {
  const result = await checkDpcoCeiling(params);
  if (result.violated) {
    throw new CommandError(
      409,
      `NPPA DPCO 2013 ceiling price exceeded (${result.notificationRef}): max ${(result.ceilingPricePaise! / 100).toFixed(2)} INR/unit excl. GST (${(result.maxWithGstPaise! / 100).toFixed(2)} INR incl. ${result.gstRatePercent}% GST)`,
    );
  }
  return result;
}

export async function listDpcoCeilings(req: FastifyRequest, reply: FastifyReply) {
  const query = object(req.query, ["locationId", "search", "cursor", "limit", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, query.locationId);
  if (!(await hasAllOrganizationBranchAccess(scope.actorId, scope.organizationId, req.user!.role))) {
    throw new CommandError(403, "Organization-wide branch access is required to manage organization DPCO ceilings");
  }
  const limit = query.limit === undefined ? 50 : Math.min(200, Math.max(1, Number(query.limit) || 50));
  const search = typeof query.search === "string" ? query.search.trim().toLowerCase().replace(/[^a-z0-9]/g, "") : "";
  const rows = await PharmacyDpcoCeiling.find({
    active: true,
    $or: [{ organizationId: scope.organizationId }, { organizationId: null }],
    ...(search ? { normalizedGenericName: { $regex: search } } : {}),
    ...(query.cursor ? { _id: { $gt: identifier(query.cursor) } } : {}),
  })
    .sort({ _id: 1 })
    .limit(limit + 1)
    .lean();
  const page = rows.slice(0, limit);
  return reply.send({
    success: true,
    data: {
      items: page.map(row => ({
        id: String(row._id),
        organizationScoped: Boolean(row.organizationId),
        genericName: row.genericName,
        strength: row.strength,
        dosageForm: row.dosageForm,
        ceilingPricePaise: row.ceilingPricePaise,
        maxWithGstPaise: Math.round(row.ceilingPricePaise * (1 + row.gstRatePercent / 100)),
        gstRatePercent: row.gstRatePercent,
        notificationRef: row.notificationRef,
        effectiveFrom: row.effectiveFrom,
      })),
      nextCursor: rows.length > limit ? String(page.at(-1)!._id) : null,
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
  if (!(await hasAllOrganizationBranchAccess(scope.actorId, scope.organizationId, req.user!.role))) {
    throw new CommandError(403, "Organization-wide branch access is required to manage organization DPCO ceilings");
  }
  const genericName = text(input.genericName, "generic name", 2, 200);
  const ceilingPricePaise = whole(input.ceilingPricePaise, "DPCO ceiling price (paise)");
  if (ceilingPricePaise < 1) throw new CommandError(400, "DPCO ceiling price must be positive");
  const gstRatePercent = Number(input.gstRatePercent ?? 5);
  if (!Number.isFinite(gstRatePercent) || gstRatePercent < 0 || gstRatePercent > 28) {
    throw new CommandError(400, "DPCO GST rate must be between 0 and 28");
  }
  const notificationRef = text(input.notificationRef, "NPPA notification reference", 3, 120);
  const effectiveFrom = text(input.effectiveFrom, "effective date", 10, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom)) throw new CommandError(400, "Effective date must use YYYY-MM-DD format");
  const strength = typeof input.strength === "string" && input.strength.trim() ? input.strength.trim() : undefined;
  const dosageForm = typeof input.dosageForm === "string" && input.dosageForm.trim() ? input.dosageForm.trim() : undefined;
  const normGen = normGeneric(genericName);
  const normStr = strength ? normOpt(strength) : "";
  const normFrm = dosageForm ? normOpt(dosageForm) : "";

  const saved = await withTransaction(async session => {
    if (!session) throw new CommandError(503, "DPCO registry requires transaction support");
    await pinActivePharmacyLocation(scope.locationId, session);
    await PharmacyDpcoCeiling.updateMany(
      {
        organizationId: scope.organizationId,
        normalizedGenericName: normGen,
        ...(normStr ? { normalizedStrength: normStr } : { $or: [{ normalizedStrength: { $exists: false } }, { normalizedStrength: "" }] }),
        ...(normFrm ? { normalizedDosageForm: normFrm } : { $or: [{ normalizedDosageForm: { $exists: false } }, { normalizedDosageForm: "" }] }),
        active: true,
        effectiveFrom: { $lte: effectiveFrom },
      },
      { $set: { active: false, deactivatedAt: new Date() } },
      { session },
    );
    const row = await createWithSession(
      PharmacyDpcoCeiling,
      {
        organizationId: scope.organizationId,
        genericName,
        normalizedGenericName: normGen,
        ...(strength ? { strength, normalizedStrength: normStr } : {}),
        ...(dosageForm ? { dosageForm, normalizedDosageForm: normFrm } : {}),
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
        details: { genericName, ...(strength ? { strength } : {}), ...(dosageForm ? { dosageForm } : {}), ceilingPricePaise, gstRatePercent, notificationRef, effectiveFrom },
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
      strength: saved.strength,
      dosageForm: saved.dosageForm,
      ceilingPricePaise: saved.ceilingPricePaise,
      maxWithGstPaise: Math.round(saved.ceilingPricePaise * (1 + saved.gstRatePercent / 100)),
      gstRatePercent: saved.gstRatePercent,
      notificationRef: saved.notificationRef,
      effectiveFrom: saved.effectiveFrom,
    },
  });
}

export async function deactivateDpcoCeiling(req: FastifyRequest, reply: FastifyReply) {
  const { id } = req.params as { id: string };
  const query = object(req.query, ["locationId", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, query.locationId);
  if (!(await hasAllOrganizationBranchAccess(scope.actorId, scope.organizationId, req.user!.role))) {
    throw new CommandError(403, "Organization-wide branch access is required to manage organization DPCO ceilings");
  }
  const ceilingId = identifier(id);

  const deactivated = await withTransaction(async session => {
    if (!session) throw new CommandError(503, "DPCO registry requires transaction support");
    await pinActivePharmacyLocation(scope.locationId, session);
    const updated = await PharmacyDpcoCeiling.findOneAndUpdate(
      { _id: ceilingId, organizationId: scope.organizationId, active: true },
      { $set: { active: false, deactivatedAt: new Date() } },
      { session, returnDocument: "after" },
    );
    if (!updated) throw new CommandError(404, "Active organization DPCO ceiling entry not found");
    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_DPCO_CEILING_DEACTIVATED",
        category: "ADMIN",
        targetModel: "PharmacyDpcoCeiling",
        targetId: updated._id,
        details: { genericName: updated.genericName, notificationRef: updated.notificationRef },
      },
      session,
    );
    return updated;
  });

  return reply.send({ success: true, data: { id: String(deactivated._id), active: false } });
}
