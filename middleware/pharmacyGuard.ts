import type { FastifyReply, FastifyRequest } from "fastify";
import { denyRoles } from "./auth.ts";
import { errorResponse } from "../utilities/helpers.ts";
import { resolveAuthorizedOrganizationScope, checkLocationAccess } from "../utilities/tenant.ts";
import { Medicine } from "../models/Medicine.ts";
import { Location } from "../models/Location.ts";
import { Organization } from "../models/Organization.ts";
import { getPharmacyRequestPermissions } from "../services/PharmacyCapabilityService.ts";
import { pharmacyAllows, PHARMACY_NEW_ACTIVITY, PHARMACY_RETAIL_ACTIONS, PHARMACY_TRACKED_ACTIONS, type PharmacyAction } from "../utilities/pharmacyPermissions.ts";
import { getOrganizationProductEntitlements } from "../services/billing/ProductEntitlementService.ts";

const denyConsumers = denyRoles("patient", "family_member", "guest");

/** Operational pharmacy grants must never inherit consumer EHR/location access. */
export async function requirePharmacyStaff(req: FastifyRequest, reply: FastifyReply) {
  await denyConsumers(req, reply);
  if (reply.sent) return;

  const scope = resolveAuthorizedOrganizationScope(req);
  if (!scope.allowed) return reply.code(scope.statusCode).send(errorResponse(scope.message));
}

export function requirePharmacyAction(action: PharmacyAction) {
  return requireAnyPharmacyAction([action]);
}

export async function requireWholesaleChannel(req: FastifyRequest, reply: FastifyReply) {
  const locationId = req.method === "GET"
    ? (req.query as { locationId?: string } | undefined)?.locationId
    : (req.body as { locationId?: string } | undefined)?.locationId;
  if (typeof locationId !== "string" || !/^[a-f0-9]{24}$/i.test(locationId)) return reply.code(400).send(errorResponse("A valid pharmacy location is required"));
  const access = await checkLocationAccess(req, locationId);
  if (!access.allowed) return reply.code(access.statusCode).send(errorResponse(access.message));
  const location = await Location.findOne({ _id: locationId, organizationId: access.organizationId }).select("pharmacyCapability").lean();
  if (!location?.pharmacyCapability?.wholesaleEnabled || location.pharmacyCapability.enabled === false) {
    return reply.code(409).send(errorResponse("Wholesale service is disabled at this location"));
  }
}

export function requireAnyPharmacyAction(actions: PharmacyAction[]) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.user || ["patient", "family_member", "guest"].includes(req.user.role)) {
      return reply.code(403).send(errorResponse("Pharmacy action permission is required"));
    }
    const permissions = await getPharmacyRequestPermissions(req);
    const root = req.user.role === "root";
    const matched = actions.find(action => pharmacyAllows(permissions, action, root));
    if (!matched) return reply.code(403).send(errorResponse("Pharmacy action permission is required"));
    const requiresActiveLocation = actions.every(action => PHARMACY_NEW_ACTIVITY.has(action));
    if (!requiresActiveLocation || matched === "adjustStock") return;
    const params = req.params as { id?: string; locationId?: string };
    const body = req.body as { locationId?: string; medicineId?: string } | undefined;
    const query = req.query as { locationId?: string };
    let locationId = params.locationId || body?.locationId || query.locationId;
    if (!locationId && (params.id || body?.medicineId)) {
      const id = params.id || body?.medicineId;
      if (!id || !/^[a-f0-9]{24}$/i.test(id)) return;
      locationId = String((await Medicine.findById(id).select("locationId").lean())?.locationId || "");
    }
    if (!locationId) return;
    const access = await checkLocationAccess(req, locationId);
    if (!access.allowed) return reply.code(access.statusCode).send(errorResponse(access.message));
    const location = await Location.findById(locationId).select("pharmacyCapability").lean();
    if (PHARMACY_RETAIL_ACTIONS.has(matched) && location?.pharmacyCapability?.retailEnabled === false) {
      return reply.code(409).send(errorResponse("Retail service is disabled at this location"));
    }
    if (PHARMACY_TRACKED_ACTIONS.has(matched) && location?.pharmacyCapability?.inventoryMode === "billing_only") {
      return reply.code(409).send(errorResponse("Tracked pharmacy inventory is required at this location"));
    }
    if ((matched === "viewRxQueue" || matched === "dispense") &&
      await Organization.exists({ _id: access.organizationId, workspaceProfile: "pharmacy" })) {
      return reply.code(409).send(errorResponse("The clinical prescription queue is unavailable in this workspace"));
    }
    if (matched !== "dispense" && location?.pharmacyCapability?.enabled === false) return reply.code(409).send(errorResponse("Pharmacy is disabled at this location"));
    // Mutation checks belong inside recorded transactions, after replay lookup.
    if (matched === "viewRxQueue") {
      if (!access.organizationId) return reply.code(404).send(errorResponse("Organization not found"));
      const entitlement = await getOrganizationProductEntitlements(access.organizationId);
      if (entitlement.enforcement && (!entitlement.active || !entitlement.pharmacyLocationIds.includes(locationId))) return reply.code(402).send(errorResponse("An active pharmacy product is required for new dispensing work"));
    }
  };
}
