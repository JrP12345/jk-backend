import type { FastifyRequest } from "fastify";
import { Organization } from "../models/Organization.ts";
import { DoctorAssignment } from "../models/DoctorAssignment.ts";
import { Encounter } from "../models/Encounter.ts";
import { Invoice } from "../models/Invoice.ts";
import { Location } from "../models/Location.ts";
import { Medicine } from "../models/Medicine.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { pharmacyCapabilities } from "./PharmacyCapabilityService.ts";
import { loadPharmacyIssuer } from "./PharmacyDocumentService.ts";
import { pharmacyCounterAvailability } from "./PharmacyCounterAvailabilityService.ts";
import { prepareCounterSale } from "./PharmacySaleQuoteService.ts";
import { canCreateOrganizationBooking } from "./billing/SubscriptionAccess.ts";
import { checkLocationAccess, resolveAuthorizedOrganizationScope } from "../utilities/tenant.ts";
import { isModuleEnabledForOrganization } from "../utilities/moduleAccess.ts";
import { isActiveBookingDoctor } from "../utilities/doctorBookingEligibility.ts";
import { getLocationTimezone, locationDateKey } from "../utilities/locationTime.ts";
import { evaluateSellerLicences } from "../utilities/pharmacyLicences.ts";
import { PharmacyInventoryError } from "../utilities/pharmacyInventory.ts";
import { pharmacyQuoteInput } from "../schemas/pharmacySales.ts";

export async function readOrganizationReadiness(req: FastifyRequest, locationId: string) {
  const target = resolveAuthorizedOrganizationScope(req);
  if (!target.allowed) throw new CommandError(target.statusCode, target.message);
  if (!target.organizationId) throw new CommandError(400, "Select an organization before checking readiness");
  const access = await checkLocationAccess(req, locationId, { requireExplicitScope: true });
  if (!access.allowed) throw new CommandError(access.statusCode, access.message);
  if (access.organizationId !== target.organizationId) throw new CommandError(404, "Location not found in this organization");
  const scope = { organizationId: target.organizationId, locationId, actorId: req.user!.id };
  const organization = await Organization.findById(scope.organizationId).select("workspaceProfile isActive status").lean();
  if (!organization) throw new CommandError(404, "Organization not found");
  const profile = organization.workspaceProfile === "pharmacy" ? "pharmacy" : "clinic";
  const base = { organizationId: scope.organizationId, locationId, profile };
  if (organization.isActive === false || organization.status === "inactive") return { ...base, step: "inactive" };

  const branch = await Location.findOne({ _id: locationId, organizationId: scope.organizationId }).select("facilityType").lean();
  if (!branch) throw new CommandError(404, "Location not found");
  if (profile === "clinic" && branch.facilityType !== "pharmacy") {
    if (branch?.facilityType === "diagnostic_center") return { ...base, step: "diagnostics" };
    if (branch?.facilityType === "other") return { ...base, step: "service_setup" };
    const [commercial, appointments, consultations] = await Promise.all([
      canCreateOrganizationBooking(scope.organizationId, locationId, { readOnly: true }),
      isModuleEnabledForOrganization(scope.organizationId, "appointments"),
      isModuleEnabledForOrganization(scope.organizationId, "consultations"),
    ]);
    if (!commercial) return { ...base, step: "subscription" };
    if (!appointments || !consultations) return { ...base, step: "modules" };
    const assignments = await DoctorAssignment.find({ organizationId: scope.organizationId, locationId, isActive: true })
      .select("doctorId").limit(100).lean();
    const eligible = await Promise.all(assignments.map(assignment => isActiveBookingDoctor(String(assignment.doctorId))));
    if (!eligible.some(Boolean)) return { ...base, step: "clinical_team" };
    const firstVisit = await Encounter.exists({ organizationId: scope.organizationId, locationId, encounterType: "opd",
      status: { $in: ["completed", "closed"] } });
    return { ...base, step: firstVisit ? "complete" : "first_visit" };
  }

  const capability = await pharmacyCapabilities(req, locationId);
  if (capability.commercialEntitlement === "unavailable") return { ...base, step: "subscription" };
  if (!capability.moduleEnabled) return { ...base, step: "modules" };
  if (capability.enabled && !capability.retailEnabled) return { ...base, step: "optional_retail" };
  let issuer;
  try {
    issuer = await loadPharmacyIssuer(scope.organizationId, locationId, true);
  } catch (error) {
    if (error instanceof CommandError && error.statusCode === 409) return { ...base, step: "issuer" };
    throw error;
  }
  const timezone = await getLocationTimezone(locationId);
  const today = locationDateKey(new Date(), timezone);
  const licenceScope = { channel: "retail" as const, workspaceProfile: profile, locationId, stateCode: issuer.stateCode };
  if (!evaluateSellerLicences(issuer, today, licenceScope).eligible &&
      !evaluateSellerLicences(issuer, today, { ...licenceScope, requiresScheduleC: true }).eligible) return { ...base, step: "issuer" };
  if (!capability.enabled || !capability.retailEnabled) return { ...base, step: "enable_retail" };
  if (!capability.actions.sell) return { ...base, step: "counter_access" };

  const firstBill = await Invoice.exists({ organizationId: scope.organizationId, locationId, kind: "pharmacy",
    documentVersion: 2, issuedAt: { $ne: null }, deletedAt: null });
  if (firstBill) return { ...base, step: "complete" };
  const availability = await pharmacyCounterAvailability(req, locationId);
  if (availability.mode !== "cloud") return { ...base, step: "counter_offline" };
  const products = await Medicine.find({ locationId, deletedAt: null, scheduleType: { $in: ["general", "otc", "schedule_g"] },
    "saleControl.blocked": { $ne: true }, "unitDefinition.version": { $gte: 1 }, "dispensingRevision": { $gte: 1 }, "taxRevision": { $gte: 1 },
    ...(capability.inventoryMode === "tracked" ? { stockQuantity: { $gt: 0 } } : {
      $or: [{ "billingSupply.batchNumber": { $exists: true } }, { retailNonLot: true }],
    }),
  }).select("unitDefinition").limit(50).lean();
  for (const product of products) {
    try {
      const intent = pharmacyQuoteInput({ locationId, expectedInventoryMode: capability.inventoryMode,
        lines: [{ lineId: "setup-product", medicineId: String(product._id), expectedUnitVersion: product.unitDefinition!.version,
          quantity: 1, discountPaise: 0 }] });
      const quote = await prepareCounterSale(intent, scope, issuer, null, false);
      if (quote.calculation.totals.payablePaise < 5_000_000) return { ...base, step: "first_bill" };
    } catch (error) {
      if (!(error instanceof PharmacyInventoryError) && !(error instanceof CommandError && [400, 409].includes(error.statusCode))) throw error;
    }
  }
  return { ...base, step: "product" };
}
