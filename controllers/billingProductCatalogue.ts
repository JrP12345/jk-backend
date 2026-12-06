import type { FastifyReply, FastifyRequest } from "fastify";
import { Organization } from "../models/Organization.ts";
import { SaaSPlan } from "../models/SaaSPlan.ts";
import { Subscription } from "../models/Subscription.ts";
import { errorResponse, successResponse } from "../utilities/helpers.ts";
import { safeError } from "../utilities/safeError.ts";
import { resolveAuthorizedOrganizationScope } from "../utilities/tenant.ts";

export async function getOrganizationProductCatalogue(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  const scope = resolveAuthorizedOrganizationScope(req);
  if (!scope.allowed) return reply.code(scope.statusCode).send(errorResponse(scope.message));
  if (!scope.organizationId) return reply.code(400).send(errorResponse("Select an organization before viewing its product catalogue"));
  const organizationId = scope.organizationId;

  try {
    const organization = await Organization.findById(organizationId).select("isActive status countryCode currency").lean();
    if (!organization || organization.isActive === false || organization.status === "inactive") {
      return reply.code(403).send(errorResponse("Organization is unavailable"));
    }
    if (organization.countryCode !== "IN" || organization.currency !== "INR") return reply.send(successResponse([]));

    const subscriptions = await Subscription.find({ organizationId }).select("planId").limit(2).lean();
    const assignedPlan = subscriptions.length === 1 ? subscriptions[0].planId : undefined;
    const plans = await SaaSPlan.find({
      status: "active",
      commercialFamily: "location_products",
      ...(assignedPlan ? { $or: [{ rootOnlyPharmacy: { $ne: true } }, { _id: assignedPlan }] } : { rootOnlyPharmacy: { $ne: true } }),
    }).sort({ displayOrder: 1, _id: 1 }).select("-__v").lean();
    return reply.send(successResponse(plans.map(({ _id, ...plan }) => ({ ...plan, id: String(_id) }))));
  } catch (error) {
    req.log.error({ error: safeError(error) }, "Unable to read organization product catalogue");
    return reply.code(500).send(errorResponse("Unable to load product catalogue"));
  }
}
