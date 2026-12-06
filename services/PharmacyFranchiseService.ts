import type { FastifyReply, FastifyRequest } from "fastify";
import { Location } from "../models/Location.ts";
import { Organization } from "../models/Organization.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { PharmacyFranchiseAgreement } from "../models/PharmacyFranchiseAgreement.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { Invoice } from "../models/Invoice.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { identifier, object, text, whole } from "../schemas/pharmacyPurchases.ts";

const normGeneric = (v: string) => v.trim().toLowerCase().replace(/[^a-z0-9]/g, "");

export async function assertFranchiseCatalogCompliance(params: {
  organizationId: unknown;
  locationId: unknown;
  genericName?: string;
  pricePaise?: number;
}) {
  const agreement = await PharmacyFranchiseAgreement.findOne({
    franchiseeOrganizationId: String(params.organizationId) as any,
    franchiseeLocationId: String(params.locationId) as any,
    status: "active",
    catalogLocked: true,
  }).lean();
  if (!agreement || !agreement.approvedCatalogItems?.length) return;

  const key = normGeneric(params.genericName || "");
  const matched = agreement.approvedCatalogItems.find(item => item.normalizedGenericName === key);
  if (!matched) {
    throw new CommandError(
      409,
      `Franchise catalog lock (${agreement.agreementCode}): "${params.genericName || "item"}" is not in the HQ-approved catalog`,
    );
  }
  if (
    typeof matched.maxPricePaise === "number" &&
    !matched.allowPriceOverride &&
    typeof params.pricePaise === "number" &&
    params.pricePaise > matched.maxPricePaise
  ) {
    throw new CommandError(
      409,
      `Franchise catalog lock (${agreement.agreementCode}): price exceeds HQ maximum (${(matched.maxPricePaise / 100).toFixed(2)} INR)`,
    );
  }
}

export async function listFranchiseAgreements(req: FastifyRequest, reply: FastifyReply) {
  const query = object(req.query, ["locationId", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, query.locationId);
  const items = await PharmacyFranchiseAgreement.find({
    $or: [{ hqOrganizationId: scope.organizationId }, { franchiseeOrganizationId: scope.organizationId }],
  })
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
  return reply.send({ success: true, data: { items } });
}

export async function saveFranchiseAgreement(req: FastifyRequest, reply: FastifyReply) {
  const input = object(req.body, [
    "locationId",
    "franchiseeOrganizationId",
    "franchiseeLocationId",
    "agreementCode",
    "royaltyBps",
    "pooledRebateBps",
    "catalogLocked",
    "approvedCatalogItems",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, input.locationId);
  const franchiseeOrganizationId = identifier(input.franchiseeOrganizationId);
  const franchiseeLocationId = identifier(input.franchiseeLocationId);
  const agreementCode = text(input.agreementCode, "agreement code", 2, 80);
  const [franchiseeOrg, franchiseeLoc] = await Promise.all([
    Organization.exists({ _id: franchiseeOrganizationId }),
    Location.exists({ _id: franchiseeLocationId, organizationId: franchiseeOrganizationId, isActive: { $ne: false } }),
  ]);
  if (!franchiseeOrg || !franchiseeLoc) {
    throw new CommandError(404, "Active franchisee organization and branch not found");
  }
  if (franchiseeOrganizationId !== scope.organizationId) {
    const [sameAdmin, bilateralConsent] = await Promise.all([
      OrgMember.exists({ organizationId: franchiseeOrganizationId, userId: scope.actorId }),
      PharmacyParty.exists({
        organizationId: franchiseeOrganizationId,
        locationIds: franchiseeLocationId,
        linkedOrganizationId: scope.organizationId,
        linkedLocationId: scope.locationId,
        archived: false,
      }),
    ]);
    if (!sameAdmin && !bilateralConsent) {
      throw new CommandError(
        403,
        "Franchise agreement requires franchisee organization consent (linked supplier party or shared org governance)",
      );
    }
  }
  const royaltyBps = whole(input.royaltyBps ?? 0, "royalty basis points", 5000);
  const pooledRebateBps = whole(input.pooledRebateBps ?? 0, "pooled rebate basis points", 5000);
  const approvedCatalogItems = Array.isArray(input.approvedCatalogItems)
    ? (input.approvedCatalogItems as Array<Record<string, unknown>>)
        .filter(i => typeof i?.genericName === "string" && i.genericName.trim())
        .map(i => ({
          genericName: String(i.genericName).trim(),
          normalizedGenericName: normGeneric(String(i.genericName)),
          ...(i.maxPricePaise !== undefined ? { maxPricePaise: whole(i.maxPricePaise, "max price") } : {}),
          allowPriceOverride: i.allowPriceOverride === true,
        }))
    : [];

  const doc = await PharmacyFranchiseAgreement.create({
    hqOrganizationId: scope.organizationId,
    hqLocationId: scope.locationId,
    franchiseeOrganizationId,
    franchiseeLocationId,
    agreementCode,
    royaltyBps,
    pooledRebateBps,
    catalogLocked: input.catalogLocked !== false,
    approvedCatalogItems,
    status: "active",
  });
  return reply.code(201).send({ success: true, data: doc.toJSON() });
}

export async function computeFranchiseRoyaltySummary(req: FastifyRequest, reply: FastifyReply) {
  const input = object(req.body, ["locationId", "agreementId", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, input.locationId);
  const agreementId = identifier(input.agreementId);
  const agreement = await PharmacyFranchiseAgreement.findOne({
    _id: agreementId,
    $or: [{ hqOrganizationId: scope.organizationId }, { franchiseeOrganizationId: scope.organizationId }],
  }).lean();
  if (!agreement) throw new CommandError(404, "Franchise agreement not found");

  const invoices = await Invoice.find({
    organizationId: agreement.franchiseeOrganizationId,
    locationId: agreement.franchiseeLocationId,
    kind: "pharmacy",
    status: { $ne: "cancelled" },
  })
    .select("totalAmount")
    .lean();

  const turnoverPaise = invoices.reduce((sum, inv) => sum + Math.round(Number((inv as any).totalAmount || 0) * 100), 0);
  const royaltyPaise = Math.round((turnoverPaise * agreement.royaltyBps) / 10000);
  const pooledRebatePaise = Math.round((turnoverPaise * agreement.pooledRebateBps) / 10000);

  return reply.send({
    success: true,
    data: {
      agreementCode: agreement.agreementCode,
      catalogLocked: agreement.catalogLocked,
      turnoverPaise,
      royaltyPaise,
      pooledRebatePaise,
    },
  });
}

export async function reconcileFranchiseRoyalty(req: FastifyRequest, reply: FastifyReply) {
  const input = object(req.body, ["locationId", "agreementId", "periodLabel", "reference", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, input.locationId);
  const agreementId = identifier(input.agreementId);
  const periodLabel = text(input.periodLabel, "period label", 2, 40);
  const reference = text(input.reference, "reconciliation reference", 2, 120);

  const entry = await withTransaction(async session => {
    if (!session) throw new CommandError(503, "Franchise reconciliation requires transaction support");
    const agreement = await PharmacyFranchiseAgreement.findOne({
      _id: agreementId,
      $or: [{ hqOrganizationId: scope.organizationId }, { franchiseeOrganizationId: scope.organizationId }],
    }).session(session);
    if (!agreement) throw new CommandError(404, "Franchise agreement not found");

    const invoices = await Invoice.find({
      organizationId: agreement.franchiseeOrganizationId,
      locationId: agreement.franchiseeLocationId,
      kind: "pharmacy",
      status: { $ne: "cancelled" },
    })
      .select("totalAmount")
      .session(session)
      .lean();
    const turnoverPaise = invoices.reduce((sum, inv) => sum + Math.round(Number((inv as any).totalAmount || 0) * 100), 0);
    const royaltyPaise = Math.round((turnoverPaise * agreement.royaltyBps) / 10000);
    const pooledRebatePaise = Math.round((turnoverPaise * agreement.pooledRebateBps) / 10000);

    const record = {
      periodLabel,
      turnoverPaise,
      royaltyPaise,
      pooledRebatePaise,
      reference,
      reconciledAt: new Date(),
    };
    agreement.reconciliationHistory.push(record);
    await agreement.save({ session });
    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_FRANCHISE_ROYALTY_RECONCILED",
        category: "BILLING",
        targetModel: "PharmacyFranchiseAgreement",
        targetId: agreement._id,
        details: record,
      },
      session,
    );
    return record;
  });

  return reply.code(201).send({ success: true, data: entry });
}
