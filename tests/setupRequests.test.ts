import { fixtureAccessToken } from "./helpers/sessionFixture.ts";
import { beforeEach, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import app from "../index.ts";
import { User } from "../models/User.ts";
import { SetupRequest } from "../models/SetupRequest.ts";
import { SaaSPlan } from "../models/SaaSPlan.ts";
import { Organization } from "../models/Organization.ts";
import { AuditLog } from "../models/AuditLog.ts";

const request = () => ({ requestKey: crypto.randomUUID(), organization: "Care Clinic", city: "Surat", name: "Asha", email: "asha@example.test", planSlug: "" });
async function headers(role: string, impersonatedBy?: { id: string; name: string; email: string; originalRole: string }) {
  const user = await User.create({ name: role, email: `${crypto.randomUUID()}@example.test`, role });
  return { authorization: `Bearer ${(await fixtureAccessToken({ id: user.id, email: user.email!, role, ...(impersonatedBy ? { impersonatedBy } : {}) }))}` };
}
beforeEach(async () => { await SetupRequest.deleteMany({}); });
describe("Saved setup requests", () => {
  it("accepts an anonymous request once across retries and returns no contact details", async () => {
    const payload = request();
    const results = await Promise.all([1, 2].map(() => app.inject({ method: "POST", url: "/api/public/setup-requests", payload })));
    expect(results.every(result => result.statusCode === 201)).toBe(true);
    expect(results[0].json().data).toBeNull();
    expect(await SetupRequest.countDocuments()).toBe(1);
    expect(await SetupRequest.findOne()).toMatchObject({ organization: payload.organization, email: payload.email, status: "new", createdAt: expect.any(Date) });
  });
  it("validates practice details, rejects unavailable plans and keeps the configured plan name", async () => {
    for (const payload of [{ ...request(), email: "invalid" }, { ...request(), name: "   " }, { ...request(), planSlug: "unknown" }]) {
      expect((await app.inject({ method: "POST", url: "/api/public/setup-requests", payload })).statusCode).toBe(400);
    }
    const plan = await SaaSPlan.create({ name: "Configured Practice", slug: `setup-${crypto.randomUUID()}`, description: "Practice", status: "active" });
    const result = await app.inject({ method: "POST", url: "/api/public/setup-requests", payload: { ...request(), planSlug: plan.slug } });
    expect(result.statusCode, result.body).toBe(201);
    expect(await SetupRequest.findOne()).toMatchObject({ planSlug: plan.slug, planName: plan.name });
    const privatePlan = await SaaSPlan.create({ name: "Private Practice", slug: `private-${crypto.randomUUID()}`, description: "Private", status: "active", rootOnlyPharmacy: true });
    expect((await app.inject({ method: "POST", url: "/api/public/setup-requests", payload: { ...request(), planSlug: privatePlan.slug } })).statusCode).toBe(400);
  });
  it("restricts reading and updating contact details to the platform root account", async () => {
    await app.inject({ method: "POST", url: "/api/public/setup-requests", payload: request() });
    const root = await headers("root");
    for (const session of [undefined, await headers("patient"), await headers("admin"), await headers("admin", { id: "111111111111111111111111", name: "Root", email: "root@example.test", originalRole: "root" })]) {
      const response = await app.inject({ method: "GET", url: "/api/admin/setup-requests", headers: session });
      expect([401, 403]).toContain(response.statusCode);
    }
    const inbox = await app.inject({ method: "GET", url: "/api/admin/setup-requests?status=new", headers: root });
    expect(inbox.statusCode, inbox.body).toBe(200);
    const entry = inbox.json().data.items[0];
    expect(entry.email).toBe("asha@example.test");
    expect(entry.requestKey).toBeUndefined();
    expect((await app.inject({ method: "PATCH", url: `/api/admin/setup-requests/${entry.id}`, headers: await headers("admin"), payload: { status: "contacted" } })).statusCode).toBe(403);
    expect((await app.inject({ method: "PATCH", url: `/api/admin/setup-requests/${entry.id}`, headers: root, payload: { status: "contacted" } })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/admin/setup-requests?status=new", headers: root })).json().data.items).toEqual([]);
    expect((await app.inject({ method: "PATCH", url: `/api/admin/setup-requests/${entry.id}`, headers: root, payload: { status: "activated" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "PATCH", url: `/api/admin/setup-requests/${crypto.randomBytes(12).toString("hex")}`, headers: root, payload: { status: "closed" } })).statusCode).toBe(404);
  });

  it("converts a request into one linked organization under concurrent retries", async () => {
    const requestEntry = await SetupRequest.create({ ...request(), organization: "Converted Care Clinic" });
    const root = await headers("root");
    const detailUrl = `/api/admin/setup-requests/${requestEntry.id}`;
    expect((await app.inject({ method: "GET", url: detailUrl, headers: await headers("admin") })).statusCode).toBe(403);
    const detail = await app.inject({ method: "GET", url: detailUrl, headers: root });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.headers["cache-control"]).toBe("no-store");
    expect(detail.json().data).toMatchObject({ organization: "Converted Care Clinic", status: "new" });
    expect(detail.json().data).not.toHaveProperty("requestKey");

    const convert = () => app.inject({ method: "POST", url: "/api/onboarding/organization", headers: root, payload: {
      setupRequestId: requestEntry.id, org_name: "Converted Care Clinic", city: "Surat", facilityType: "clinic",
      admin_name: "Clinic Owner", admin_email: "converted-owner@example.test", admin_password: "SyntheticPassword123!",
      sendWelcomeEmail: false,
    } });
    const results = await Promise.all([convert(), convert()]);
    for (const result of results) expect(result.statusCode, result.body).toBe(201);
    const ids = new Set(results.map(result => result.json().data.organization.id));
    expect(ids.size).toBe(1);
    const organizationId = [...ids][0];
    expect(await Organization.countDocuments({ name: "Converted Care Clinic" })).toBe(1);
    expect(await SetupRequest.findById(requestEntry.id).then(row => ({ status: row?.status, organizationId: String(row?.organizationId) }))).toEqual({ status: "closed", organizationId });
    expect(await AuditLog.countDocuments({ organizationId, action: "SETUP_REQUEST_PROVISIONED" })).toBe(1);
    expect((await app.inject({ method: "PATCH", url: detailUrl, headers: root, payload: { status: "new" } })).statusCode).toBe(409);
    expect((await app.inject({ method: "GET", url: detailUrl, headers: root })).json().data.organizationId).toBe(organizationId);
  });
});
