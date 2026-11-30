import type { FastifyReply, FastifyRequest } from "fastify";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyPurchaseOrder } from "../models/PharmacyPurchaseOrder.ts";
import { PharmacyPartnerOrder } from "../models/PharmacyPartnerOrder.ts";
import { Location } from "../models/Location.ts";
import { Organization } from "../models/Organization.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { identifier, object } from "../schemas/pharmacyPurchases.ts";
import { isModuleEnabledForOrganization } from "../utilities/moduleAccess.ts";

export async function managePartnerLink(req: FastifyRequest, reply: FastifyReply) {
  const input = object(req.body, [
    "locationId",
    "partyId",
    "targetOrganizationId",
    "targetLocationId",
    "action",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, input.locationId);
  const partyId = identifier(input.partyId);
  const action = String(input.action || "request");
  if (!["request", "accept", "revoke"].includes(action)) {
    throw new CommandError(400, "Partner link action must be request, accept, or revoke");
  }

  const party = await PharmacyParty.findOne({
    _id: partyId,
    organizationId: scope.organizationId,
    locationIds: scope.locationId,
    archived: false,
  });
  if (!party) throw new CommandError(404, "Party not found at this branch");

  if (action === "revoke") {
    party.partnerLinkStatus = "revoked";
    await party.save();
    return reply.send({
      success: true,
      data: { partyId: String(party._id), partnerLinkStatus: party.partnerLinkStatus },
    });
  }

  const targetOrganizationId = identifier(input.targetOrganizationId);
  const targetLocationId = identifier(input.targetLocationId);
  if (String(targetOrganizationId) === String(scope.organizationId)) {
    throw new CommandError(400, "Use intra-org transfers for branches inside the same organization");
  }

  const targetBranch = await Location.findOne({
    _id: targetLocationId,
    organizationId: targetOrganizationId,
    isActive: { $ne: false },
  })
    .select("_id organizationId")
    .lean();
  if (!targetBranch) {
    throw new CommandError(404, "Target Ekavyu partner branch not found or inactive");
  }

  const nextStatus = action === "accept" ? "active" : "pending";
  await withTransaction(async session => {
    if (!session) throw new CommandError(503, "Partner linking requires transaction support");
    await PharmacyParty.updateOne(
      { _id: party._id, organizationId: scope.organizationId },
      {
        $set: {
          linkedOrganizationId: targetOrganizationId,
          linkedLocationId: targetLocationId,
          partnerLinkStatus: nextStatus,
          updatedBy: scope.actorId,
        },
        $inc: { revision: 1 },
      },
      { session },
    );
    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_PARTNER_LINK_UPDATED",
        category: "ADMIN",
        targetModel: "PharmacyParty",
        targetId: party._id,
        details: { targetOrganizationId: String(targetOrganizationId), targetLocationId: String(targetLocationId), partnerLinkStatus: nextStatus },
      },
      session,
    );
  });

  return reply.send({
    success: true,
    data: {
      partyId: String(party._id),
      linkedOrganizationId: String(targetOrganizationId),
      linkedLocationId: String(targetLocationId),
      partnerLinkStatus: nextStatus,
    },
  });
}

export async function pushOrderToPartner(req: FastifyRequest, reply: FastifyReply) {
  const { id } = req.params as { id: string };
  const input = object(req.body, ["locationId", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, input.locationId);
  const orderId = identifier(id);

  const order = await PharmacyPurchaseOrder.findOne({
    _id: orderId,
    organizationId: scope.organizationId,
    locationId: scope.locationId,
  }).lean();
  if (!order) throw new CommandError(404, "Purchase order not found at this branch");
  if (["draft", "cancelled", "rejected"].includes(order.state)) {
    throw new CommandError(409, "Only approved/sent purchase orders can be pushed to a partner");
  }

  const supplier = await PharmacyParty.findOne({
    _id: order.supplierId,
    organizationId: scope.organizationId,
    locationIds: scope.locationId,
    archived: false,
  }).lean();
  if (!supplier || supplier.partnerLinkStatus !== "active" || !supplier.linkedOrganizationId || !supplier.linkedLocationId) {
    throw new CommandError(409, "Supplier does not have an active Ekavyu B2B partner link");
  }

  const buyerOrg = await Organization.findById(scope.organizationId).select("name gstin").lean();

  const partnerOrder = await withTransaction(async session => {
    if (!session) throw new CommandError(503, "Partner order push requires transaction support");
    const existing = await PharmacyPartnerOrder.findOne({
      buyerOrganizationId: scope.organizationId,
      buyerOrderId: order._id,
    }).session(session);
    if (existing) return existing;

    const destination = await Location.findOneAndUpdate({
      _id: supplier.linkedLocationId,
      organizationId: supplier.linkedOrganizationId,
      isActive: { $ne: false },
      "pharmacyCapability.enabled": { $ne: false },
      "pharmacyCapability.wholesaleEnabled": true,
    }, { $inc: { __v: 1 } }, { session, timestamps: false });
    if (!destination || !await isModuleEnabledForOrganization(String(supplier.linkedOrganizationId), "pharmacy")) {
      throw new CommandError(409, "The partner branch is not accepting wholesale orders");
    }

    const created = await createWithSession(
      PharmacyPartnerOrder,
      {
        buyerOrganizationId: scope.organizationId,
        buyerLocationId: scope.locationId,
        buyerPartyName: buyerOrg?.name || "Ekavyu Partner Pharmacy",
        buyerGstin: (buyerOrg as { gstin?: string } | null)?.gstin,
        buyerOrderId: order._id,
        buyerOrderNumber: order.reference,
        supplierOrganizationId: supplier.linkedOrganizationId,
        supplierLocationId: supplier.linkedLocationId,
        supplierPartyId: supplier._id,
        status: "received",
        lines: order.lines.map((l: any) => ({
          lineId: l.lineId,
          medicineName: l.medicineSnapshot?.name || "Medicine",
          genericName: l.medicineSnapshot?.genericName,
          strength: l.medicineSnapshot?.strength,
          quantity: l.quantity,
          unitLabel: l.unitSnapshot?.baseUnit || "unit",
        })),
        notes: order.notes,
      },
      session,
    );
    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_PARTNER_ORDER_PUSHED",
        category: "ADMIN",
        targetModel: "PharmacyPartnerOrder",
        targetId: created._id,
        details: {
          orderNumber: order.reference,
          supplierOrganizationId: String(supplier.linkedOrganizationId),
        },
      },
      session,
    );
    return created;
  });

  return reply.code(201).send({
    success: true,
    data: {
      id: String(partnerOrder._id),
      buyerOrderNumber: partnerOrder.buyerOrderNumber,
      status: partnerOrder.status,
      linesCount: partnerOrder.lines.length,
    },
  });
}

export async function listPartnerOrders(req: FastifyRequest, reply: FastifyReply) {
  const query = object(req.query, ["locationId", "status", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, query.locationId);
  const filter: Record<string, unknown> = {
    supplierOrganizationId: scope.organizationId,
    supplierLocationId: scope.locationId,
  };
  if (typeof query.status === "string" && ["received", "accepted", "rejected", "converted"].includes(query.status)) {
    filter.status = query.status;
  }
  const rows = await PharmacyPartnerOrder.find(filter).sort({ createdAt: -1 }).limit(100).lean();
  return reply.send({
    success: true,
    data: {
      items: rows.map(row => ({
        id: String(row._id),
        buyerPartyName: row.buyerPartyName,
        buyerGstin: row.buyerGstin,
        buyerOrderNumber: row.buyerOrderNumber,
        status: row.status,
        lines: row.lines,
        notes: row.notes,
        createdAt: row.createdAt.toISOString(),
      })),
    },
  });
}
