import { fixtureAccessToken } from "./helpers/sessionFixture.ts";
import { beforeAll, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import sharp from "sharp";
import { crc32 } from "node:zlib";
import { app } from "../index.ts";
import { Organization } from "../models/Organization.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { OrganizationBrandingAsset } from "../models/OrganizationBrandingAsset.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { User } from "../models/User.ts";
import { Role } from "../models/Role.ts";
import { Location } from "../models/Location.ts";
import { Doctor } from "../models/Doctor.ts";
import { OrgInvite } from "../models/OrgInvite.ts";
import { cleanupBrandingAssets } from "../services/OrganizationBranding.ts";
import { uploadOrganizationImage } from "../utilities/r2.ts";
import { emailProvider } from "../notifications/providers/emailProvider.ts";
import { encryptField } from "../utilities/cryptoEnvelope.ts";
import { prepareBrandingImage } from "../utilities/brandingImage.ts";
import { scanForActiveMaliciousContent } from "../utilities/fileSecurity.ts";

const storage = vi.hoisted(() => new Map<string, Buffer>());
vi.mock("../utilities/r2.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../utilities/r2.ts")>(),
  uploadOrganizationImage: vi.fn(async (buffer: Buffer, _type: string, owner: string) => { const key = `organization-branding/${owner}/${storage.size + 1}.png`; storage.set(key, buffer); return key; }),
  getObjectBuffer: vi.fn(async (key: string) => { if (!storage.has(key)) throw new Error("Object not found"); return storage.get(key)!; }),
  deleteObjectFromStorage: vi.fn(async (key: string) => { storage.delete(key); }),
}));
const png = (await sharp({ create: { width: 8, height: 8, channels: 4, background: { r: 31, g: 92, b: 82, alpha: 0.5 } } }).png().toBuffer()).toString("base64");
// Synthetic provenance chunk reproduces a PNG containing an SVG thumbnail in
// its metadata. Never embed a user's actual logo or filesystem path in tests.
function withProvenance(image: Buffer) {
  const payload = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><title>Illustrative provenance thumbnail</title></svg>');
  const chunk = Buffer.alloc(payload.length + 12);
  chunk.writeUInt32BE(payload.length); chunk.write("caBX", 4); payload.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return Buffer.concat([image.subarray(0, 33), chunk, image.subarray(33)]);
}
let root: any, admin: any, orgA: any, orgB: any;
const cookie = async (user: any, org?: string) => ({ access_token: (await fixtureAccessToken({ id: user.id, email: user.email, role: user.role, organization_id: org })) });
const base = (name: string) => ({ org_name: name, city: "Mumbai", admin_name: "Primary Admin", admin_email: `${name.replaceAll(" ", "-")}@org.test`, admin_password: "Password123!", sendWelcomeEmail: false });
const upload = async (user: any, organizationId?: string) => app.inject({ method: "POST", url: `/api/organizations/branding/uploads${organizationId ? `?organizationId=${organizationId}` : ""}`, cookies: (await cookie(user, user === admin ? orgA.id : undefined)), payload: { contentType: "image/png", base64Data: png, forCreation: !organizationId } });

beforeAll(async () => {
  await app.ready();
  root = await User.create({ name: "Root", email: "root@org-management.test", role: "root" });
  orgA = await Organization.create({ name: "Managed A", city: "Mumbai", image_url: "https://images.example/cover.png", maxStaff: 20 });
  orgB = await Organization.create({ name: "Managed B", city: "Delhi" });
  admin = await User.create({ name: "Admin A", email: "admin@org-management.test", role: "admin" });
  await OrgMember.create({ userId: admin._id, organizationId: orgA._id, role: "admin" });
});

describe("organization branding persistence", () => {
  it("keeps branch contacts independent and supports an explicit zero-doctor Root quota", async () => {
    const organization = await Organization.create({ name: "Contact Scope", city: "Mumbai", maxDoctors: 0 });
    const firstBranch = await Location.create({ organizationId: organization.id, name: "Branch A", city: "Pune", phone: "0100000001" });
    const secondBranch = await Location.create({ organizationId: organization.id, name: "Branch B", city: "Delhi", phone: "0100000002" });
    const saved = await app.inject({ method: "PUT", url: `/api/organizations/${organization.id}`, cookies: await cookie(root),
      payload: { phone: "0100000003", maxDoctors: 0 } });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(await Organization.findById(organization.id)).toMatchObject({ phone: "0100000003", maxDoctors: 0 });
    expect(await Location.findById(firstBranch.id)).toMatchObject({ phone: "0100000001" });
    expect(await Location.findById(secondBranch.id)).toMatchObject({ phone: "0100000002" });
  });

  it("requires an exact Root target for organization and SMTP settings", async () => {
    const cookies = await cookie(root);
    for (const suffix of ["", "/smtp"]) {
      const route = "/api/onboarding/organization/me" + suffix;
      expect((await app.inject({ method: "GET", url: route, cookies })).statusCode).toBe(403);
      expect((await app.inject({ method: "GET", url: route + "?organizationId=invalid", cookies })).statusCode).toBe(400);
      expect((await app.inject({ method: "GET", url: route + "?organizationId=" + orgB.id, cookies })).statusCode).toBe(200);
    }
    const response = await app.inject({ method: "PUT", url: "/api/onboarding/organization/me/smtp", cookies, payload: { fromName: "Unscoped sender" } });
    expect(response.statusCode).toBe(403);
    expect(await Organization.exists({ "smtp.fromName": "Unscoped sender" })).toBeNull();
    const path = "/api/onboarding/organization/me/smtp?organizationId=" + orgB.id;
    const update = (payload: object) => app.inject({ method: "PUT", url: path, cookies, payload });
    expect((await update({ host: "smtp.test.invalid", port: 2525 })).statusCode).toBe(200);
    const changed = await update({ fromName: "Scoped sender" });
    expect(changed.statusCode, changed.body).toBe(200);
    expect(changed.json().data).toMatchObject({ host: "smtp.test.invalid", port: 2525, fromName: "Scoped sender" });
  });

  it("archives organizations, keeps branch records and writes an attributed lifecycle event", async () => {
    const organization = await Organization.create({ name: "Archive Review", city: "Mumbai" });
    const branch = await Location.create({ organizationId: organization.id, name: "Retained Branch", city: "Mumbai" });
    const archived = await app.inject({ method: "DELETE", url: `/api/organizations/${organization.id}`, cookies: await cookie(root) });
    expect(archived.statusCode, archived.body).toBe(200);
    expect(archived.json().data).toMatchObject({ archived: true });
    expect(await Organization.findById(organization.id)).toMatchObject({ status: "inactive", isActive: false });
    expect(await Location.findById(branch.id)).toMatchObject({ name: "Retained Branch" });
    expect(await AuditLog.exists({ organizationId: organization.id, userId: root.id, action: "ORGANIZATION_ARCHIVED" })).toBeTruthy();
  });

  it("retires the public token-only setup draft endpoints", async () => {
    expect((await app.inject({ method: "GET", url: "/api/onboarding/draft?token=retired" })).statusCode).toBe(404);
    const result = await app.inject({ method: "POST", url: "/api/onboarding/draft",
      payload: { token: "retired", formData: { name: "Synthetic draft input" } } });
    expect(result.statusCode).toBe(404);
  });

  it("creates without an image and keeps the generated administrator and primary location", async () => {
    const res = await app.inject({ method: "POST", url: "/api/onboarding/organization", cookies: (await cookie(root)), payload: base("Without Image") });
    expect(res.statusCode).toBe(201);
    const id = res.json().data.organization.id;
    expect((await Organization.findById(id))!.logo_url).toBeNull();
    expect(await Location.exists({ organizationId: id })).toBeTruthy();
    expect(await OrgMember.exists({ organizationId: id, role: "admin" })).toBeTruthy();
    expect(res.cookies.some((c) => c.name === "access_token")).toBe(false);
  });

  it("creates with uploaded branding, serves bytes after a fresh fetch, replaces and removes it", async () => {
    const uploaded = await upload(root);
    expect(uploaded.statusCode).toBe(201);
    const ref = uploaded.json().data.reference;
    expect((await app.inject({ method: "GET", url: ref })).statusCode).toBe(404);
    const created = await app.inject({ method: "POST", url: "/api/onboarding/organization", cookies: (await cookie(root)), payload: { ...base("With Image"), logo_url: ref, image_url: ref, trialDays: 23 } });
    expect(created.statusCode).toBe(201);
    const id = created.json().data.organization.id;
    const fresh = await app.inject({ method: "GET", url: `/api/onboarding/organization/me?organizationId=${id}`, cookies: (await cookie(root)) });
    expect(fresh.json().data.logo_url).toBe(ref);
    const rendered = await app.inject({ method: "GET", url: fresh.json().data.logo_url });
    expect(rendered.statusCode).toBe(200);
    expect(rendered.headers["content-type"]).toBe("image/png");
    expect(rendered.rawPayload).toEqual(await prepareBrandingImage(Buffer.from(png, "base64"), "image/png"));
    const replacement = await upload(root, id);
    const newRef = replacement.json().data.reference;
    const edit = await app.inject({ method: "PUT", url: `/api/organizations/${id}`, cookies: (await cookie(root)), payload: { name: "Renamed Organization", logo_url: newRef } });
    expect(edit.statusCode).toBe(200);
    expect((await Organization.findById(id))!.image_url).toBe(ref); // omitted cover retained
    await cleanupBrandingAssets();
    expect((await app.inject({ method: "GET", url: ref })).statusCode).toBe(200); // cover still uses it
    const remove = await app.inject({ method: "PUT", url: `/api/onboarding/organization/me?organizationId=${id}`, cookies: (await cookie(root)), payload: { logo_url: null, image_url: null } });
    expect(remove.statusCode).toBe(200);
    await cleanupBrandingAssets();
    expect((await Organization.findById(id))!.logo_url).toBeNull();
    expect((await app.inject({ method: "GET", url: ref })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: newRef })).statusCode).toBe(404);
    expect(await OrganizationBrandingAsset.countDocuments({ organizationId: id })).toBe(0);
  });

  it("rejects unsafe files and does not save metadata when storage fails", async () => {
    const invalid = await app.inject({ method: "POST", url: "/api/organizations/branding/uploads", cookies: (await cookie(root)), payload: { contentType: "image/png", base64Data: Buffer.from("<script>alert(1)</script>").toString("base64") } });
    expect(invalid.statusCode).toBe(400);
    const count = await OrganizationBrandingAsset.countDocuments();
    vi.mocked(uploadOrganizationImage).mockRejectedValueOnce(new Error("Storage offline"));
    expect((await upload(root)).statusCode).toBe(503);
    expect(await OrganizationBrandingAsset.countDocuments()).toBe(count);
  });

  it("accepts a PNG with provenance SVG metadata, stores clean pixels and retains transparency", async () => {
    const source = withProvenance(Buffer.from(png, "base64"));
    expect(scanForActiveMaliciousContent(source).clean).toBe(false); // previous false positive
    const uploaded = await app.inject({ method: "POST", url: `/api/organizations/branding/uploads?organizationId=${orgA.id}`, cookies: await cookie(root), payload: { contentType: "image/png", base64Data: `data:image/png;base64,${source.toString("base64")}` } });
    expect(uploaded.statusCode, uploaded.body).toBe(201);
    const ref = uploaded.json().data.reference;
    const saved = await app.inject({ method: "PUT", url: `/api/organizations/${orgA.id}`, cookies: await cookie(root), payload: { logo_url: ref } });
    expect(saved.statusCode, saved.body).toBe(200);
    const rendered = await app.inject({ method: "GET", url: ref });
    expect(rendered.statusCode).toBe(200);
    expect(rendered.headers["x-content-type-options"]).toBe("nosniff");
    expect(rendered.rawPayload.includes(Buffer.from("caBX"))).toBe(false);
    expect(rendered.rawPayload.includes(Buffer.from("<svg"))).toBe(false);
    const before = await sharp(Buffer.from(png, "base64")).raw().toBuffer({ resolveWithObject: true });
    const after = await sharp(rendered.rawPayload).raw().toBuffer({ resolveWithObject: true });
    expect(after).toEqual(before);
  });

  it.each(["jpeg", "webp"] as const)("normalizes %s images without retaining active-looking XMP metadata", async format => {
    const source = await sharp(Buffer.from(png, "base64")).withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/"><svg>Illustrative thumbnail</svg></x:xmpmeta>').toFormat(format).toBuffer();
    const result = await prepareBrandingImage(source, `image/${format}`);
    const metadata = await sharp(result).metadata();
    expect(metadata.format).toBe(format);
    expect(metadata.width).toBe(8);
    expect(metadata.xmp).toBeUndefined();
  });

  it("rejects oversized pixel dimensions and animated branding while stripping appended content", async () => {
    const large = Buffer.from(png, "base64");
    large.writeUInt32BE(5001, 16); large.writeUInt32BE(5001, 20);
    large.writeUInt32BE(crc32(large.subarray(12, 29)), 29);
    await expect(prepareBrandingImage(large, "image/png")).rejects.toThrow(/25 megapixels/);
    const red = await sharp({ create: { width: 8, height: 8, channels: 4, background: "red" } }).png().toBuffer();
    const animated = await sharp([Buffer.from(png, "base64"), red], { join: { animated: true } }).webp().toBuffer();
    await expect(prepareBrandingImage(animated, "image/webp")).rejects.toThrow(/still image/);
    const appended = Buffer.concat([Buffer.from(png, "base64"), Buffer.from("<html><script>document.cookie</script></html>")]);
    const clean = await prepareBrandingImage(appended, "image/png");
    expect(clean.includes(Buffer.from("<html"))).toBe(false);
  });

  it("applies EXIF orientation before stripping metadata", async () => {
    const source = await sharp({ create: { width: 8, height: 4, channels: 3, background: "green" } }).withMetadata({ orientation: 6 }).jpeg().toBuffer();
    const metadata = await sharp(await prepareBrandingImage(source, "image/jpeg")).metadata();
    expect({ width: metadata.width, height: metadata.height, orientation: metadata.orientation }).toEqual({ width: 4, height: 8, orientation: undefined });
  });

  it.each([
    ["mismatched type", "image/jpeg", Buffer.from(png, "base64")],
    ["signature without image pixels", "image/png", Buffer.from(png, "base64").subarray(0, 33)],
    ["SVG disguised as PNG", "image/png", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')],
    ["HTML disguised as PNG", "image/png", Buffer.from('<html><script>alert(1)</script></html>')],
    ["oversized image", "image/png", Buffer.concat([Buffer.from(png, "base64"), Buffer.alloc(5 * 1024 * 1024)])],
  ])("rejects %s before storage", async (_label, contentType, buffer) => {
    vi.mocked(uploadOrganizationImage).mockClear();
    const response = await app.inject({ method: "POST", url: "/api/organizations/branding/uploads", cookies: await cookie(root), payload: { contentType, base64Data: buffer.toString("base64") } });
    expect(response.statusCode, response.body).toBe(400);
    expect(uploadOrganizationImage).not.toHaveBeenCalled();
  });

  it("reuses the branding lifecycle for locations, rejects foreign and private images, and retains archived images", async () => {
    const uploaded = await upload(root, orgA.id);
    expect(uploaded.statusCode, uploaded.body).toBe(201);
    const reference = uploaded.json().data.reference;
    const create = await app.inject({ method: "POST", url: `/api/onboarding/locations?organizationId=${orgA.id}`, cookies: await cookie(root), payload: { name: "Branded Branch", city: "Mumbai", image_url: reference } });
    expect(create.statusCode, create.body).toBe(201);
    const location = create.json().data;
    expect(location.logo).toBe(reference);
    expect((await app.inject({ method: "GET", url: reference })).statusCode).toBe(404);
    await Location.updateOne({ _id: location.id }, { isPublished: true });
    expect((await app.inject({ method: "GET", url: reference })).statusCode).toBe(200);
    const foreign = await upload(root, orgB.id);
    const denied = await app.inject({ method: "PUT", url: `/api/onboarding/locations/${location.id}?organizationId=${orgA.id}`, cookies: await cookie(root), payload: { name: location.name, city: "Mumbai", logo: foreign.json().data.reference } });
    expect(denied.statusCode, denied.body).toBe(400);
    const privateImage = await app.inject({ method: "PUT", url: `/api/onboarding/locations/${location.id}?organizationId=${orgA.id}`, cookies: await cookie(root), payload: { name: location.name, city: "Mumbai", logo: "tenants/private/patient-avatar.png" } });
    expect(privateImage.statusCode).toBe(400);
    await Location.updateOne({ _id: location.id }, { isPublished: false });
    expect((await app.inject({ method: "GET", url: reference })).statusCode).toBe(404);
    await cleanupBrandingAssets(new Date(Date.now() + 25 * 60 * 60_000));
    expect(await OrganizationBrandingAsset.findById(uploaded.json().data.id)).toBeTruthy();
    await Location.updateOne({ _id: location.id }, { isPublished: true });
    expect((await app.inject({ method: "GET", url: reference })).statusCode).toBe(200);
    const clear = await app.inject({ method: "PUT", url: `/api/onboarding/locations/${location.id}?organizationId=${orgA.id}`, cookies: await cookie(root), payload: { name: location.name, city: "Mumbai", logo: "" } });
    expect(clear.statusCode, clear.body).toBe(200);
    await cleanupBrandingAssets();
    expect(await OrganizationBrandingAsset.findById(uploaded.json().data.id)).toBeNull();
  });

  it("rejects another tenant's asset and private-vault references; sweeps abandoned uploads", async () => {
    expect((await upload(admin, orgB.id)).statusCode).toBe(403);
    const own = await upload(admin, orgA.id);
    expect(own.statusCode).toBe(201);
    const ref = own.json().data.reference;
    const attachOther = await app.inject({ method: "PUT", url: `/api/organizations/${orgB.id}`, cookies: (await cookie(root)), payload: { logo_url: ref } });
    expect(attachOther.statusCode).toBe(400);
    const privateRef = await app.inject({ method: "PUT", url: `/api/organizations/${orgA.id}`, cookies: (await cookie(admin, orgA.id)), payload: { logo_url: `tenants/${orgB.id}/private-patient-image.png` } });
    expect(privateRef.statusCode).toBe(400);
    await cleanupBrandingAssets(new Date(Date.now() + 25 * 60 * 60_000));
    expect(await OrganizationBrandingAsset.findById(own.json().data.id)).toBeNull();
  });
});

describe("organization ownership and members", () => {
  it("tests the selected organization's SMTP gateway and rejects tenant overrides", async () => {
    await Organization.updateOne({ _id: orgA.id }, { $set: { "smtp.host": "smtp.organization.test", "smtp.user": "mailer", "smtp.pass": encryptField("smtp-test-password") } });
    const dispatch = vi.spyOn(emailProvider, "sendEmail").mockResolvedValue(true);
    try {
      const response = await app.inject({ method: "POST", url: `/api/notifications/test-email?organizationId=${orgA.id}`, cookies: (await cookie(root)), payload: { targetEmail: admin.email } });
      expect(response.statusCode).toBe(200);
      expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ to: admin.email }), expect.objectContaining({ host: "smtp.organization.test", pass: "smtp-test-password" }));
      dispatch.mockClear();
      expect((await app.inject({ method: "POST", url: `/api/notifications/test-email?organizationId=${orgB.id}`, cookies: (await cookie(admin, orgA.id)), payload: { targetEmail: admin.email } })).statusCode).toBe(403);
      expect(dispatch).not.toHaveBeenCalled();
    } finally { dispatch.mockRestore(); }
  });

  it("accepts a clinical invitation once, creates one scoped profile and enforces quotas", async () => {
    const token = crypto.randomBytes(32).toString("hex");
    const organization = await Organization.create({ name: "Invited Clinical Team", city: "Mumbai", maxDoctors: 1 });
    const createInvite = async (value: string, email: string) => OrgInvite.create({ organizationId: organization.id, email, role: "doctor", invitedBy: root.id, tokenHash: crypto.createHash("sha256").update(value).digest("hex"), expiresAt: new Date(Date.now() + 60_000) });
    await createInvite(token, "invited-doctor@management.test");
    const payload = { token, name: "Invited Doctor", password: "Password123!" };
    const accepted = await app.inject({ method: "POST", url: "/api/auth/accept-invitation", payload });
    expect(accepted.statusCode).toBe(201);
    const userId = accepted.json().data.user.id;
    expect(await Doctor.countDocuments({ userId, organizationId: organization.id })).toBe(1);
    expect(await OrgMember.exists({ userId, organizationId: organization.id, role: "doctor" })).toBeTruthy();
    const edit = await app.inject({ method: "PUT", url: `/api/onboarding/doctor/${userId}?organizationId=${organization.id}`, cookies: (await cookie(root)), payload: { name: "Invited Doctor", email: "invited-doctor@management.test", specialization: "Cardiology" } });
    expect(edit.statusCode).toBe(200);
    expect((await Doctor.findOne({ userId }))!.specialization).toBe("Cardiology");
    expect((await app.inject({ method: "POST", url: "/api/auth/accept-invitation", payload })).statusCode).toBe(400);
    await createInvite("quota-token", "quota-doctor@management.test");
    expect((await app.inject({ method: "POST", url: "/api/auth/accept-invitation", payload: { ...payload, token: "quota-token" } })).statusCode).toBe(403);
    expect(await User.exists({ email: "quota-doctor@management.test" })).toBeNull();
  });

  it("Root disables a global identity across memberships without deleting them", async () => {
    const user = await User.create({ name: "Global Status", email: "global-status@management.test", role: "nurse" });
    await OrgMember.create([{ userId: user.id, organizationId: orgA.id, role: "nurse" }, { userId: user.id, organizationId: orgB.id, role: "nurse" }]);
    const before = (await User.findById(user.id))!.authVersion;
    const response = await app.inject({ method: "PUT", url: `/api/admin/users/${user.id}/status`, cookies: (await cookie(root)), payload: { isActive: false } });
    expect(response.statusCode).toBe(200);
    expect((await User.findById(user.id))!.isActive).toBe(false);
    expect((await User.findById(user.id))!.authVersion).toBeGreaterThan(before!);
    expect(await OrgMember.countDocuments({ userId: user.id })).toBe(2);
    expect((await app.inject({ method: "PUT", url: `/api/admin/users/${user.id}/status`, cookies: (await cookie(root)), payload: { isActive: true } })).statusCode).toBe(200);
    expect((await User.findById(user.id))!.isActive).toBe(true);
  });

  it("allows own details while retaining omitted images; forbids cross-tenant/status/quota/global operations", async () => {
    const own = await app.inject({ method: "PUT", url: `/api/organizations/${orgA.id}`, cookies: (await cookie(admin, orgA.id)), payload: { name: "Updated A", city: "Mumbai" } });
    expect(own.statusCode).toBe(200);
    expect((await Organization.findById(orgA.id))!.image_url).toBe("https://images.example/cover.png");
    for (const payload of [{ status: "inactive" }, { maxStaff: 500 }]) expect((await app.inject({ method: "PUT", url: `/api/organizations/${orgA.id}`, cookies: (await cookie(admin, orgA.id)), payload })).statusCode).toBe(403);
    expect((await app.inject({ method: "PUT", url: `/api/organizations/${orgB.id}`, cookies: (await cookie(admin, orgA.id)), payload: { name: "Attack" } })).statusCode).toBe(403);
    expect((await app.inject({ method: "DELETE", url: `/api/organizations/${orgA.id}`, cookies: (await cookie(admin, orgA.id)) })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/api/admin/users", cookies: (await cookie(admin, orgA.id)) })).statusCode).toBe(403);
    expect((await app.inject({ method: "PUT", url: `/api/admin/users/${root.id}/status`, cookies: (await cookie(admin, orgA.id)), payload: { isActive: false } })).statusCode).toBe(403);
    const list = await app.inject({ method: "GET", url: "/api/organizations", cookies: (await cookie(admin, orgA.id)) });
    expect(list.json().data.map((org: any) => org.id)).toEqual([orgA.id]);
  });

  it("Root configures selected organizations without switching the session; invites cannot cross tenants", async () => {
    expect((await app.inject({ method: "PUT", url: `/api/organizations/${orgA.id}`, cookies: (await cookie(root)), payload: { maxStaff: 25 } })).statusCode).toBe(200);
    expect((await Organization.findById(orgA.id))!.maxStaff).toBe(25);
    const created = await app.inject({ method: "POST", url: `/api/onboarding/staff?organizationId=${orgA.id}`, cookies: (await cookie(root)), payload: { name: "New Nurse", email: "new-nurse@management.test", password: "Password123!", role: "nurse" } });
    expect(created.statusCode).toBe(201);
    expect(await OrgMember.exists({ userId: created.json().data.id, organizationId: orgA.id })).toBeTruthy();
    const invited = await app.inject({ method: "POST", url: `/api/onboarding/invitations?organizationId=${orgA.id}`, cookies: (await cookie(root)), payload: { email: "invite@management.test", role: "nurse" } });
    expect(invited.statusCode).toBe(201);
    expect(await OrgInvite.exists({ email: "invite@management.test", organizationId: orgA.id })).toBeTruthy();
    expect((await app.inject({ method: "POST", url: `/api/onboarding/invitations?organizationId=${orgB.id}`, cookies: (await cookie(admin, orgA.id)), payload: { email: "cross@management.test", role: "nurse" } })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: `/api/onboarding/invitations?organizationId=${orgA.id}`, cookies: (await cookie(admin, orgA.id)), payload: { email: "root-invite@management.test", role: "root" } })).statusCode).toBeGreaterThanOrEqual(400);
    expect((await app.inject({ method: "GET", url: `/api/onboarding/locations?organizationId=${orgA.id}`, cookies: (await cookie(root)) })).json().data.every((c: any) => c.organizationId === orgA.id)).toBe(true);
    expect((await app.inject({ method: "POST", url: "/api/onboarding/locations", cookies: (await cookie(admin, orgA.id)), payload: { organizationId: orgB.id, name: "Wrong Tenant", city: "Delhi" } })).statusCode).toBe(403);
  });

  it("preserves membership roles and changes only the explicitly selected shared workspace", async () => {
    await Doctor.create({ userId: admin._id, organizationId: orgA._id, specialization: "General medicine" });
    const res = await app.inject({ method: "GET", url: `/api/onboarding/organizations/${orgA.id}/members`, cookies: (await cookie(root)) });
    expect(res.json().data.members.find((m: any) => m.id === admin.id).role).toBe("admin");
    const shared = await User.create({ name: "Shared Nurse", email: "shared@management.test", role: "nurse" });
    await OrgMember.create([{ userId: shared._id, organizationId: orgA._id, role: "nurse" }, { userId: shared._id, organizationId: orgB._id, role: "nurse" }]);
    expect((await app.inject({ method: "PUT", url: `/api/users/${shared.id}/role?organizationId=${orgA.id}`, cookies: (await cookie(root)), payload: { role: "cashier" } })).statusCode).toBe(200);
    expect((await OrgMember.findOne({ userId: shared.id, organizationId: orgA.id }))?.role).toBe("cashier");
    expect((await OrgMember.findOne({ userId: shared.id, organizationId: orgB.id }))?.role).toBe("nurse");
    expect((await User.findById(shared.id))?.role).toBe("nurse");
    const global = await app.inject({ method: "GET", url: `/api/admin/users?q=shared`, cookies: (await cookie(root)) });
    expect(global.json().data.users[0].memberships).toHaveLength(2);
    expect((await app.inject({ method: "DELETE", url: `/api/organizations/${orgA.id}/members/${shared.id}`, cookies: (await cookie(admin, orgA.id)) })).statusCode).toBe(200);
    expect((await User.findById(shared.id))!.isActive).toBe(true);
    expect(await OrgMember.exists({ userId: shared.id, organizationId: orgB.id })).toBeTruthy();
  });

  it("scopes Root role overrides to the selected tenant and protects the last administrator", async () => {
    const updated = await app.inject({ method: "PUT", url: `/api/roles/nurse?organizationId=${orgB.id}`, cookies: (await cookie(root)), payload: { permissions: ["VIEW_PATIENTS"] } });
    expect(updated.statusCode).toBe(200);
    expect(await Role.exists({ name: "nurse", organizationId: orgB.id })).toBeTruthy();
    const otherRoot = await User.create({ name: "Root two", email: "root-two@management.test", role: "root" });
    expect((await app.inject({ method: "DELETE", url: `/api/organizations/${orgA.id}/members/${admin.id}`, cookies: (await cookie(otherRoot)) })).statusCode).toBe(409);
    expect((await app.inject({ method: "PUT", url: `/api/users/${admin.id}/role?organizationId=${orgA.id}`, cookies: (await cookie(otherRoot)), payload: { role: "nurse" } })).statusCode).toBe(409);
    expect((await app.inject({ method: "DELETE", url: `/api/organizations/${orgA.id}/members/${admin.id}`, cookies: (await cookie(admin, orgA.id)) })).statusCode).toBe(400);
  });
});
