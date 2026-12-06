import { isGoogleMapsEmbedUrl } from "../utilities/googleMapsEmbed.ts";
import { safeError } from "../utilities/safeError.ts";
import type { FastifyRequest, FastifyReply } from "fastify";
import mongoose from "mongoose";
import { publicSlug } from "../utilities/publicLinks.ts";
import { Location } from "../models/Location.ts";
import { Organization } from "../models/Organization.ts";
import { Subscription } from "../models/Subscription.ts";
import { SaaSPlan } from "../models/SaaSPlan.ts";
import { successResponse, errorResponse } from "../utilities/helpers.ts";
import { isIanaTimezone } from "../utilities/countrySettings.ts";
import { resolveAuthorizedOrganizationScope } from "../utilities/tenant.ts";
import { resolveStaffLocationGrant } from "../services/LocationAccessService.ts";
import { isFacilityType } from "../utilities/facility.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { attachBranding, locationBranding, validateBrandingReferences, BrandingValidationError, retireUnusedBranding, organizationImageReference } from "../services/OrganizationBranding.ts";

async function checkBranchChange(
  organizationId: string, change: "add" | "archive" | "reactivate", locationId: string | undefined,
  platformRoot: boolean, session: mongoose.ClientSession | null,
) {
  // Write the same organization as subscription activation before reading its footprint.
  // This also serializes competing writes for the final location on a flat plan.
  const organization = session
    ? await Organization.findByIdAndUpdate(organizationId, { $inc: { __v: 1 } }, { session, timestamps: false })
    : await Organization.findById(organizationId);
  if (!organization) throw new CommandError(404, "Target organization not found");

  const subscriptions = await Subscription.find({ organizationId }).select("planId status trialEndsAt currentPeriodEnd commercialQuote")
    .limit(2).session(session).lean();
  if (subscriptions.length > 1) throw new CommandError(409, "Review the organization’s subscription before changing its active branches");
  const subscription = subscriptions[0];
  if (subscription) {
    const periodEnd = subscription.status === "trialing" ? subscription.trialEndsAt : subscription.currentPeriodEnd;
    const currentPeriod = ["trialing", "active", "cancelled"].includes(subscription.status) && periodEnd && +periodEnd > Date.now();
    if (currentPeriod) {
      const footprint = subscription.commercialQuote?.entitlements?.locations;
      if (subscription.commercialQuote) {
        if (!footprint?.length) throw new CommandError(409, "Review the subscription branch selection before changing its active branches");
        const included = Boolean(locationId && footprint.some(branch => branch.locationId === locationId));
        if (change === "add" || change === "archive" && included || change === "reactivate" && !included) {
          throw new CommandError(409, "This change would alter the current subscription’s branch selection. Review branch access when the current period ends.");
        }
      } else if (await SaaSPlan.exists({ _id: subscription.planId, commercialFamily: "location_products" }).session(session)) {
        throw new CommandError(409, "Review the subscription branch selection before changing its active branches");
      }
    }
  }
  if (change === "archive" || platformRoot) return;
  const allowedLocations = organization.maxLocations ?? 1;
  const activeCount = await Location.countDocuments({ organizationId, isActive: { $ne: false } }).session(session);
  if (activeCount >= allowedLocations) {
    throw new CommandError(403, `Location quota limit of ${allowedLocations} reached. Review your subscription before adding or reactivating a branch.`);
  }
}

export async function createLocation(req: FastifyRequest, reply: FastifyReply) {
  try {
    const {
      name, facilityType, logo, image_url, description, brandColor, phone, email, address, city, timezone, latitude, longitude, googleMapsEmbedUrl, timings, amenities, upiVpa, merchantName, isPublished
    } = (req.body || {}) as {
      organizationId?: string; name: string; city: string; logo?: string; image_url?: string; description?: string;
      facilityType?: string;
      isPublished?: boolean;
      brandColor?: "#0F6F66" | "#1D4ED8" | "#6D28D9" | "#9A3412";
      phone?: string; email?: string; address?: string; timezone?: string; latitude?: number;
      longitude?: number; googleMapsEmbedUrl?: string; timings?: string; amenities?: string[]; upiVpa?: string; merchantName?: string;
    };

    const scope = resolveAuthorizedOrganizationScope(req);
    if (!scope.allowed) return reply.code(scope.statusCode).send(errorResponse(scope.message));
    const orgId = scope.organizationId;

    if (!orgId) return reply.code(400).send(errorResponse("Select an organization before creating a location"));
    if (facilityType !== undefined && !isFacilityType(facilityType)) return reply.code(400).send(errorResponse("Invalid facility type"));

    if (!name || !city) {
      return reply.code(400).send(errorResponse("Location name and city are required"));
    }
    if (googleMapsEmbedUrl !== undefined && googleMapsEmbedUrl !== "" && !isGoogleMapsEmbedUrl(googleMapsEmbedUrl)) return reply.code(400).send(errorResponse("Use the Google Maps embed link from Share > Embed a map"));
    if (timezone && !isIanaTimezone(timezone)) return reply.code(400).send(errorResponse("A valid IANA timezone is required"));

    const branding = { _id: orgId, logo_url: logo || image_url || null };
    await validateBrandingReferences(req, branding, { _id: orgId });
    const location = await withTransaction(async session => {
      await checkBranchChange(orgId, "add", undefined, req.user?.role === "root", session);
      await attachBranding(branding, session);
      return createWithSession(Location, {
        organizationId: orgId,
        isPublished: isPublished === true,
        name,
        facilityType: facilityType || null,
        ...(facilityType === "pharmacy" ? { pharmacyCapability: { enabled: false, revision: 0 } } : {}),
        logo: branding.logo_url,
        description: description || null,
        brandColor: brandColor || "#0F6F66",
        phone: phone || null,
        email: email || null,
        address: address || null,
        city,
        timezone: timezone || null,
        latitude: latitude !== undefined ? latitude : null,
        longitude: longitude !== undefined ? longitude : null,
        googleMapsEmbedUrl: googleMapsEmbedUrl || null,
        timings: timings || null,
        amenities: amenities || [],
        upiVpa: upiVpa?.trim() || "",
        merchantName: merchantName?.trim() || "",
      }, session);
    });

    return reply.code(201).send(successResponse(location, "Location created successfully"));
  } catch (err) {
    if (err instanceof BrandingValidationError) return reply.code(400).send(errorResponse(err.message));
    if (err instanceof CommandError) return reply.code(err.statusCode).send(errorResponse(err.message));
    console.error("createLocation error:", safeError(err));
    return reply.code(500).send(errorResponse("Internal server error"));
  }
}

export async function getLocations(req: FastifyRequest, reply: FastifyReply) {
  try {
    const withTimezone = async (locations: any[]) => {
      const orgIds = [...new Set(locations.map(location => location.organizationId?.toString()).filter(Boolean))];
      const organizations = await Organization.find({ _id: { $in: orgIds } }).select("_id timezone").lean();
      const timezones = new Map(organizations.map(org => [org._id.toString(), org.timezone]));
      return Promise.all(locations.map(async location => ({
        ...location.toJSON(),
        image_url: organizationImageReference(locationBranding(location), "logo_url"),
        slug: await publicSlug("location", location.id, location.name),
        effectiveTimezone: location.timezone || timezones.get(location.organizationId?.toString()) || "Asia/Kolkata",
      })));
    };
    const { includeInactive, status } = (req.query || {}) as { includeInactive?: string; status?: string };
    const scope = resolveAuthorizedOrganizationScope(req);
    if (!scope.allowed) return reply.code(scope.statusCode).send(errorResponse(scope.message));
    const orgId = scope.organizationId;

    const filter: any = {};
    if (status === "inactive") {
      filter.isActive = false;
    } else if (status === "all" || includeInactive === "true") {
      // Do not filter by isActive, return both active and inactive
    } else {
      filter.isActive = { $ne: false };
    }

    if (!orgId) {
      if (req.user?.role === "root") {
        const activeOrgs = await Organization.find().select("_id").lean();
        const activeOrgIds = activeOrgs.map((o) => o._id);
        filter.organizationId = { $in: activeOrgIds };
        const locations = await Location.find(filter).limit(50).sort({ name: 1 });
        return reply.code(200).send(successResponse(await withTimezone(locations)));
      }
      return reply.code(200).send(successResponse([]));
    }

    filter.organizationId = orgId;
    if (req.user?.role !== "root") {
      const grant = await resolveStaffLocationGrant(req.user!.id, orgId, req.user!.role);
      if (grant) filter._id = { $in: grant };
    }
    const locations = await Location.find(filter).sort({ name: 1 });
    return reply.code(200).send(successResponse(await withTimezone(locations)));
  } catch (err) {
    console.error("getLocations error:", safeError(err));
    return reply.code(500).send(errorResponse("Internal server error"));
  }
}

/** Owners must be able to remove public information even after a plan expires. */
export async function setLocationPublication(req: FastifyRequest, reply: FastifyReply) {
  const { id } = req.params as { id: string };
  const { isPublished } = req.body as { isPublished: boolean };
  const scope = resolveAuthorizedOrganizationScope(req);
  if (!scope.allowed) return reply.code(scope.statusCode).send(errorResponse(scope.message));
  if (!scope.organizationId) return reply.code(400).send(errorResponse("Select an organization before changing publication"));
  const location = await Location.findOneAndUpdate({ _id: id, isActive: true, organizationId: scope.organizationId }, { $set: { isPublished } }, { returnDocument: "after", runValidators: true });
  if (!location) return reply.code(404).send(errorResponse("Location not found in your organization"));
  return reply.send(successResponse({ id: location.id, isPublished: location.isPublished }));
}

export async function updateLocation(req: FastifyRequest, reply: FastifyReply) {
  try {
    const { id } = req.params as { id: string };

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return reply.code(400).send(errorResponse("Invalid location ID"));
    }

    const {
      name, facilityType, logo, image_url, description, brandColor, phone, email, address, city, timezone, latitude, longitude, googleMapsEmbedUrl, timings, amenities, upiVpa, merchantName, isPublished
    } = req.body as {
      name: string; city: string; logo?: string; image_url?: string; description?: string; brandColor?: string;
      facilityType?: string;
      isPublished?: boolean;
      phone?: string; email?: string; address?: string; timezone?: string; latitude?: number; longitude?: number; googleMapsEmbedUrl?: string;
      timings?: string; amenities?: string[]; upiVpa?: string; merchantName?: string;
    };

    if (!name || !city) {
      return reply.code(400).send(errorResponse("Location name and city are required"));
    }
    if (googleMapsEmbedUrl !== undefined && googleMapsEmbedUrl !== "" && !isGoogleMapsEmbedUrl(googleMapsEmbedUrl)) return reply.code(400).send(errorResponse("Use the Google Maps embed link from Share > Embed a map"));
    if (timezone && !isIanaTimezone(timezone)) return reply.code(400).send(errorResponse("A valid IANA timezone is required"));

    const filter: any = { _id: id, isActive: true };
    const scope = resolveAuthorizedOrganizationScope(req);
    if (!scope.allowed) return reply.code(scope.statusCode).send(errorResponse(scope.message));
    if (scope.organizationId) filter.organizationId = scope.organizationId;
    if (facilityType !== undefined && !isFacilityType(facilityType)) return reply.code(400).send(errorResponse("Invalid facility type"));

    const location = await Location.findOne(filter);
    if (!location) {
      return reply.code(404).send(errorResponse("Location not found in your organization"));
    }

    const branding = locationBranding({ organizationId: location.organizationId, logo: logo || image_url || null });
    await validateBrandingReferences(req, branding, locationBranding(location));
    await attachBranding(branding);
    const updated = await Location.findOneAndUpdate(
      filter,
      {
        name,
        ...(isPublished !== undefined && { isPublished }),
        ...(facilityType !== undefined && { facilityType }),
        logo: logo || image_url || null,
        description: description || null,
        ...(brandColor !== undefined && { brandColor }),
        phone: phone || null,
        email: email || null,
        address: address || null,
        city,
        ...(timezone !== undefined && { timezone: timezone || null }),
        ...(latitude !== undefined && { latitude }),
        ...(longitude !== undefined && { longitude }),
        ...(googleMapsEmbedUrl !== undefined && { googleMapsEmbedUrl: googleMapsEmbedUrl || null }),
        timings: timings || null,
        amenities: amenities || [],
        ...(upiVpa !== undefined && { upiVpa: upiVpa.trim() }),
        ...(merchantName !== undefined && { merchantName: merchantName.trim() }),
      },
      { returnDocument: "after", runValidators: true }
    );

    await retireUnusedBranding(locationBranding(location), locationBranding(updated));
    return reply.code(200).send(successResponse(updated, "Location updated successfully"));
  } catch (err) {
    if (err instanceof BrandingValidationError) return reply.code(400).send(errorResponse(err.message));
    console.error("updateLocation error:", safeError(err));
    return reply.code(500).send(errorResponse("Internal server error"));
  }
}

export async function deleteLocation(req: FastifyRequest, reply: FastifyReply) {
  try {
    const { id } = req.params as { id: string };

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return reply.code(400).send(errorResponse("Invalid location ID"));
    }

    const filter: any = { _id: id, isActive: true };
    const scope = resolveAuthorizedOrganizationScope(req);
    if (!scope.allowed) return reply.code(scope.statusCode).send(errorResponse(scope.message));
    if (scope.organizationId) filter.organizationId = scope.organizationId;

    const location = await Location.findOne(filter);
    if (!location) {
      return reply.code(404).send(errorResponse("Location not found in your organization"));
    }

    const { Appointment } = await import("../models/Appointment.ts");
    const { DoctorAssignment } = await import("../models/DoctorAssignment.ts");
    await withTransaction(async session => {
      await checkBranchChange(String(location.organizationId), "archive", String(location._id), req.user?.role === "root", session);
      const activeApptsCount = await Appointment.countDocuments({
        locationId: id,
        status: { $in: ["pending", "confirmed", "checked-in", "in-consultation"] },
      }).session(session);
      if (activeApptsCount > 0) throw new CommandError(400, `Cannot deactivate location with ${activeApptsCount} active appointment(s). Please reassign or cancel them first.`);

      const deactivated = await Location.updateOne({ ...filter, pharmacyOfflineOwner: { $exists: false } }, { isActive: false }, { ...(session ? { session } : {}) });
      if (deactivated.matchedCount !== 1) throw new CommandError(409, "Location changed or has unresolved offline billing ownership. Reconcile the PC before deactivating this branch.");
      await DoctorAssignment.updateMany({ locationId: id, organizationId: location.organizationId }, { isActive: false }, { ...(session ? { session } : {}) });
    });

    return reply.code(200).send(successResponse(null, "Location deactivated successfully"));
  } catch (err) {
    if (err instanceof CommandError) return reply.code(err.statusCode).send(errorResponse(err.message));
    console.error("deleteLocation error:", safeError(err));
    return reply.code(500).send(errorResponse("Internal server error"));
  }
}

export async function reactivateLocation(req: FastifyRequest, reply: FastifyReply) {
  try {
    const { id } = req.params as { id: string };

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return reply.code(400).send(errorResponse("Invalid location ID"));
    }

    const filter: any = { _id: id };
    const scope = resolveAuthorizedOrganizationScope(req);
    if (!scope.allowed) return reply.code(scope.statusCode).send(errorResponse(scope.message));
    if (scope.organizationId) filter.organizationId = scope.organizationId;

    const location = await Location.findOne(filter);
    if (!location) {
      return reply.code(404).send(errorResponse("Location not found in your organization"));
    }

    if (location.isActive) {
      return reply.code(200).send(successResponse(location, "Location is already active"));
    }

    const { DoctorAssignment } = await import("../models/DoctorAssignment.ts");
    const { User } = await import("../models/User.ts");
    const { OrgMember } = await import("../models/OrgMember.ts");
    const { Doctor } = await import("../models/Doctor.ts");
    const activeLocation = await withTransaction(async session => {
      await checkBranchChange(String(location.organizationId), "reactivate", String(location._id), req.user?.role === "root", session);
      const updated = await Location.findOneAndUpdate({ ...filter, organizationId: location.organizationId, isActive: false },
        { isActive: true }, { session, returnDocument: "after" });
      if (!updated) throw new CommandError(409, "This branch changed while being reactivated. Refresh the location list.");

      // A missing legacy profile is allowed; removed memberships and explicitly disabled profiles are not.
      const memberIds = await OrgMember.find({ organizationId: location.organizationId }).distinct("userId").session(session);
      const inactiveProfileIds = await Doctor.find({ organizationId: location.organizationId, userId: { $in: memberIds }, isActive: false }).distinct("userId").session(session);
      const activeDoctorIds = await User.find({ _id: { $in: memberIds, $nin: inactiveProfileIds }, isActive: true }).distinct("_id").session(session);
      if (activeDoctorIds.length > 0) {
        await DoctorAssignment.updateMany(
          { locationId: location._id, organizationId: location.organizationId, doctorId: { $in: activeDoctorIds } },
          { isActive: true }, { ...(session ? { session } : {}) },
        );
      }
      return updated;
    });
    return reply.code(200).send(successResponse(activeLocation, "Location reactivated successfully"));
  } catch (err) {
    if (err instanceof CommandError) return reply.code(err.statusCode).send(errorResponse(err.message));
    console.error("reactivateLocation error:", safeError(err));
    return reply.code(500).send(errorResponse("Internal server error"));
  }
}
