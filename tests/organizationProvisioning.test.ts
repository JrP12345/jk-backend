import { provisioningFixtureHeaders } from "./helpers/provisioningFixture.ts";
import { describe, expect, it, vi } from "vitest";
import { app } from "../index.ts";
import { Organization } from "../models/Organization.ts";
import { Location } from "../models/Location.ts";
import { SaaSPlan } from "../models/SaaSPlan.ts";
import { Subscription } from "../models/Subscription.ts";
import { subscriptionService } from "../services/billing/SubscriptionService.ts";

const payload = (name: string) => ({
  org_name: name,
  city: "Mumbai",
  admin_name: "Admin User",
  admin_email: `${name.toLowerCase().replaceAll(" ", "-")}@example.com`,
  admin_password: "Password123!",
  sendWelcomeEmail: false,
});

describe("root organization provisioning", () => {
  it("reports readiness for an unpublished clinical branch without creating a missing subscription", async () => {
    const headers = await provisioningFixtureHeaders();
    const created = await app.inject({ method: "POST", url: "/api/onboarding/organization", headers,
      payload: { ...payload("Private Clinic Readiness"), facilityType: "clinic" } });
    expect(created.statusCode, created.body).toBe(201);
    const { organization, location } = created.json().data;
    const url = `/api/onboarding/locations/${location.id}/readiness?organizationId=${organization.id}`;
    const before = await app.inject({ method: "GET", url, headers });
    expect(before.statusCode, before.body).toBe(200);
    expect(before.json().data.step).toBe("clinical_team");
    await Subscription.deleteOne({ organizationId: organization.id });
    const after = await app.inject({ method: "GET", url, headers });
    expect(after.statusCode, after.body).toBe(200);
    expect(after.json().data.step).toBe("subscription");
    expect(await Subscription.exists({ organizationId: organization.id })).toBeNull();
  });

  it("starts the primary location unpublished unless publication is explicitly selected", async () => {
    const headers = await provisioningFixtureHeaders();
    const create = (body: object) => app.inject({ method: "POST", url: "/api/onboarding/organization", headers, payload: body });
    const draft = await create(payload("Provisioned Private Branch"));
    const published = await create({ ...payload("Provisioned Published Branch"), isPublished: true, location_email: "branch@provisioning.test" });
    expect(draft.statusCode, draft.body).toBe(201);
    expect(published.statusCode, published.body).toBe(201);
    expect(await Location.findOne({ organizationId: draft.json().data.organization.id })).toMatchObject({ isPublished: false, email: null });
    expect(await Location.findOne({ organizationId: published.json().data.organization.id })).toMatchObject({ isPublished: true, email: "branch@provisioning.test" });
  });

  it("provisions from the selected flat catalogue plan and rejects an archived selection", async () => {
    const headers = await provisioningFixtureHeaders();
    const selected = await SaaSPlan.create({ name: "Private Clinic Flat Plan", slug: "private-clinic-flat", description: "Test plan",
      trialDays: 21, limits: { maxLocations: 3, maxDoctors: 7, maxStaff: 9 } });
    const provision = (name: string) => app.inject({ method: "POST", url: "/api/onboarding/organization", headers,
      payload: { ...payload(name), flatPlanId: selected.id } });
    const response = await provision("Custom Catalogue Clinic");
    expect(response.statusCode, response.body).toBe(201);
    const organizationId = response.json().data.organization.id;
    const subscription = await Subscription.findOne({ organizationId });
    expect(String(subscription?.planId)).toBe(selected.id);
    expect(subscription!.trialEndsAt.getTime() - subscription!.trialStartedAt.getTime()).toBe(21 * 86_400_000);
    expect(await Organization.findById(organizationId)).toMatchObject({ plan: "starter", maxLocations: 3, maxDoctors: 7, maxStaff: 9 });
    await SaaSPlan.updateOne({ _id: selected.id }, { status: "archived" });
    const denied = await provision("Archived Catalogue Clinic");
    expect(denied.statusCode, denied.body).toBe(409);
    expect(await Organization.exists({ name: "Archived Catalogue Clinic" })).toBeNull();
  });
  it("persists branding and a custom trial while creating the subscription without lazy initialization", async () => {
    const lazyInitializer = vi.spyOn(subscriptionService, "getOrInitializeSubscription")
      .mockRejectedValue(new Error("lazy initializer must not be used while creating an organization"));
    try {
      const response = await app.inject({ headers: await provisioningFixtureHeaders(),
        method: "POST",
        url: "/api/onboarding/organization",
        payload: {
          ...payload("Custom Trial Clinic"),
          plan: "starter",
          trialDays: 23,
          logo_url: "https://branding.example/logo.png",
          image_url: "https://branding.example/cover.png",
        },
      });

      expect(response.statusCode).toBe(201);
      expect(lazyInitializer).not.toHaveBeenCalled();
      const orgId = response.json().data.organization.id;
      const [org, subscription] = await Promise.all([
        Organization.findById(orgId),
        Subscription.findOne({ organizationId: orgId }),
      ]);
      expect(org).toMatchObject({ logo_url: "https://branding.example/logo.png", image_url: "https://branding.example/cover.png" });
      expect(subscription).toMatchObject({ status: "trialing", entitlementSource: "trial" });
      expect(subscription!.trialEndsAt.getTime() - subscription!.trialStartedAt.getTime()).toBe(23 * 24 * 60 * 60 * 1000);
    } finally {
      lazyInitializer.mockRestore();
    }
  });

  it("keeps Enterprise manual by default and starts a trial when days are selected", async () => {
    const defaultResponse = await app.inject({ headers: await provisioningFixtureHeaders(), method: "POST", url: "/api/onboarding/organization", payload: { ...payload("Manual Enterprise Clinic"), plan: "enterprise" } });
    const trialResponse = await app.inject({ headers: await provisioningFixtureHeaders(), method: "POST", url: "/api/onboarding/organization", payload: { ...payload("Trial Enterprise Clinic"), plan: "enterprise", trialDays: 7 } });

    expect(defaultResponse.statusCode).toBe(201);
    expect(trialResponse.statusCode).toBe(201);
    const [manual, trial] = await Promise.all([
      Subscription.findOne({ organizationId: defaultResponse.json().data.organization.id }),
      Subscription.findOne({ organizationId: trialResponse.json().data.organization.id }),
    ]);
    expect(manual).toMatchObject({ status: "active", entitlementSource: "manual" });
    expect(trial).toMatchObject({ status: "trialing", entitlementSource: "trial" });
    expect(trial!.trialEndsAt.getTime() - trial!.trialStartedAt.getTime()).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it.each([0, 366, 1.5])("rejects invalid custom trial duration %s", async (trialDays) => {
    const response = await app.inject({ headers: await provisioningFixtureHeaders(), method: "POST", url: "/api/onboarding/organization", payload: { ...payload(`Invalid ${trialDays}`), trialDays } });
    expect(response.statusCode).toBe(400);
    expect(await Organization.countDocuments({ name: `Invalid ${trialDays}` })).toBe(0);
  });

  it("does not leave an organization behind when the administrator email is already registered", async () => {
    const reusedEmail = payload("Custom Trial Clinic").admin_email;
    const duplicate = await app.inject({ headers: await provisioningFixtureHeaders(),
      method: "POST", url: "/api/onboarding/organization",
      payload: { ...payload("Duplicate Admin Clinic"), admin_email: reusedEmail },
    });
    expect(duplicate.statusCode).toBe(409);
    expect(await Organization.countDocuments({ name: "Duplicate Admin Clinic" })).toBe(0);
  });
});
