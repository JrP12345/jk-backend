import crypto from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { app } from "../index.ts";
import { Organization } from "../models/Organization.ts";
import { OrgInvite } from "../models/OrgInvite.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { User } from "../models/User.ts";
import { OutboundMessage } from "../models/OutboundMessage.ts";
import { fixtureAccessToken } from "./helpers/sessionFixture.ts";

beforeAll(async () => { await app.ready(); });

describe("Staff invitation acceptance", () => {
  it("does not retain an invitation when durable email enqueue fails", async () => {
    const organization = await Organization.create({ name: "Invitation delivery fixture", city: "Pune" });
    const senderEmail = "delivery.root@example.test";
    const sender = await User.create({ name: "Synthetic Root", email: senderEmail, role: "root" });
    const accessToken = await fixtureAccessToken({ id: sender.id, email: senderEmail, role: "root" });
    const email = "invite.rollback@example.test";
    const failure = vi.spyOn(OutboundMessage, "findOneAndUpdate").mockImplementationOnce(() => {
      throw new Error("Synthetic outbox write failure");
    });
    try {
      const response = await app.inject({
        method: "POST", url: `/api/onboarding/invitations?organizationId=${organization.id}`,
        cookies: { access_token: accessToken }, payload: { email, role: "nurse" },
      });
      expect(failure).toHaveBeenCalled();
      expect(response.statusCode).toBe(500);
      expect(await OrgInvite.exists({ organizationId: organization.id, email })).toBeNull();
    } finally {
      failure.mockRestore();
    }
  });

  it("accepts only one of two invitations competing for the last staff seat", async () => {
    const organization = await Organization.create({ name: "Single-seat fixture", city: "Pune", maxStaff: 1 });
    const sender = await User.create({ name: "Synthetic Root", email: "invite.test.root@example.test", role: "root" });
    const invitations = await Promise.all(["nurse", "cashier"].map(async role => {
      const token = crypto.randomUUID();
      const invite = await OrgInvite.create({
        organizationId: organization.id, invitedBy: sender.id, email: `${role}.last-seat@example.test`, role,
        tokenHash: crypto.createHash("sha256").update(token).digest("hex"), expiresAt: new Date(Date.now() + 60_000),
      });
      return { invite, token };
    }));

    const responses = await Promise.all(invitations.map(({ token }) => app.inject({
      method: "POST", url: "/api/auth/accept-invitation",
      payload: { token, name: "Synthetic staff", password: "Test-only invitation 42!" },
    })));
    expect(responses.map(response => response.statusCode).sort()).toEqual([201, 403]);
    expect(await OrgMember.countDocuments({ organizationId: organization.id })).toBe(1);
    const rejected = invitations[responses.findIndex(response => response.statusCode === 403)].invite;
    expect((await OrgInvite.findById(rejected.id))?.status).toBe("pending");
    expect(await User.exists({ email: rejected.email })).toBeNull();
  });
});
