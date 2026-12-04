import { describe, it, expect, vi } from "vitest";
import { eventBus } from "../events/eventBus.ts";
import { app } from "../index.ts";
import { User } from "../models/User.ts";
import { Patient } from "../models/Patient.ts";
import { RefreshToken } from "../models/RefreshToken.ts";

describe("Auth API Integration Tests", () => {
  const patientEmail = "testpatient@ekavyu.com";
  const password = "Password123!";

  it("should fail self-registration with missing fields", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: {
        email: "partial@test.com",
      },
    });

    expect(response.statusCode).toBe(400);
    const body = JSON.parse(response.body);
    expect(body.success).toBe(false);
  });

  it("should successfully register a patient", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: {
        name: "John Doe",
        email: patientEmail,
        password: password,
        phone: "1234567890",
      },
    });

    expect(response.statusCode).toBe(201);
    const body = JSON.parse(response.body);
    expect(body.success).toBe(true);
    expect(body.data.user.email).toBe(patientEmail);
    expect(body.data.user.role).toBe("patient");

    // Check cookies
    const cookies = response.cookies;
    const accessToken = cookies.find((c) => c.name === "access_token");
    const refreshToken = cookies.find((c) => c.name === "refresh_token");
    expect(accessToken).toBeDefined();
    expect(refreshToken).toBeDefined();

    // Verify DB entry has no per-user keys
    const user = await User.findOne({ email: patientEmail });
    expect(user).not.toBeNull();
    expect(user!.role).toBe("patient");
    expect((user as any).publicKey).toBeUndefined();
    expect((user as any).privateKey).toBeUndefined();

    const patient = await Patient.findOne({ userId: user!._id });
    expect(patient).not.toBeNull();
  });

  it("should fail registration with duplicate email", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: {
        name: "Another Doe",
        email: patientEmail,
        password: password,
      },
    });

    expect(response.statusCode).toBe(409);
    const body = JSON.parse(response.body);
    expect(body.success).toBe(false);
  });

  it("should login registered user successfully", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: {
        email: patientEmail,
        password: password,
      },
    });

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body);
    expect(body.success).toBe(true);
    expect(body.data.user.role).toBe("patient");

    const accessToken = response.cookies.find((c) => c.name === "access_token");
    expect(accessToken).toBeDefined();
  });

  it("leaves no new active session or auth cookies when the login notification cannot be recorded", async () => {
    const user = await User.findOne({ email: patientEmail }).orFail();
    const before = await RefreshToken.countDocuments({ userId: user.id, revoked: false });
    const publish = vi.spyOn(eventBus, "publishDurable").mockRejectedValueOnce(new Error("outbox unavailable"));
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email: patientEmail, password },
      });
      expect(response.statusCode).toBe(500);
      expect(response.cookies.filter(cookie => ["access_token", "refresh_token"].includes(cookie.name))).toEqual([]);
      expect(await RefreshToken.countDocuments({ userId: user.id, revoked: false })).toBe(before);
    } finally {
      publish.mockRestore();
    }
  });

  it("should fail login with wrong credentials", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: {
        email: patientEmail,
        password: "WrongPassword",
      },
    });

    expect(response.statusCode).toBe(401);
  });

  it("should fetch current user profile via /api/auth/me", async () => {
    const loginRes = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: {
        email: patientEmail,
        password: password,
      },
    });

    const accessTokenCookie = loginRes.headers["set-cookie"];

    const response = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: {
        cookie: Array.isArray(accessTokenCookie) ? accessTokenCookie.join("; ") : accessTokenCookie,
      },
    });

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body);
    expect(body.success).toBe(true);
    expect(body.data.user.email).toBe(patientEmail);
    expect(body.data.user.password).toBeUndefined();
    expect(body.data.user.privateKey).toBeUndefined();
    expect(body.data.user.publicKey).toBeUndefined();
  });

  it("should return public JWKS on GET /.well-known/jwks.json", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/.well-known/jwks.json",
    });

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body);
    expect(body.keys).toBeDefined();
    expect(body.keys[0].kid).toBe("ekavyu-service-key-1");
  });

  it("should refresh the access token", async () => {
    const loginRes = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: {
        email: patientEmail,
        password: password,
      },
    });

    const setCookies = loginRes.headers["set-cookie"];

    const response = await app.inject({
      method: "POST",
      url: "/api/auth/refresh",
      headers: {
        cookie: Array.isArray(setCookies) ? setCookies.map((cookie) => cookie.split(";")[0]).join("; ") : setCookies?.split(";")[0],
      },
    });

    expect(response.statusCode).toBe(200);
    const cookies = response.cookies;
    const accessToken = cookies.find((c) => c.name === "access_token");
    expect(accessToken).toBeDefined();
  });

  it("should logout successfully", async () => {
    const loginRes = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: {
        email: patientEmail,
        password: password,
      },
    });

    const setCookies = loginRes.headers["set-cookie"];

    const response = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      headers: {
        cookie: Array.isArray(setCookies) ? setCookies.map((cookie) => cookie.split(";")[0]).join("; ") : setCookies?.split(";")[0],
      },
    });

    expect(response.statusCode).toBe(200);

    const user = await User.findOne({ email: patientEmail });
    const refreshCookie = loginRes.cookies.find((cookie) => cookie.name === "refresh_token")!;
    const tokenHash = (await import("node:crypto")).createHash("sha256").update(refreshCookie.value).digest("hex");
    const session = await RefreshToken.findOne({ userId: user!._id, tokenHash });
    expect(session?.revoked).toBe(true);
    expect(session?.revocationReason).toBe("logout");
  });
});
