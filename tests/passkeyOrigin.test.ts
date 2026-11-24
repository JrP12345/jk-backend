import { afterEach, expect, it, vi } from "vitest";
import app from "../index.ts";
import { passkeyRelyingParty } from "../utilities/passkeyOrigin.ts";
import { PasskeyChallenge } from "../models/PasskeyChallenge.ts";

afterEach(() => vi.unstubAllEnvs());
function configure() {
  vi.stubEnv("WEBAUTHN_ORIGIN", "https://old-app.vercel.app");
  vi.stubEnv("WEBAUTHN_RP_ID", "old-app.vercel.app");
  vi.stubEnv("CORS_ALLOWED_ORIGINS", "https://ekavyu.com,https://www.ekavyu.com");
}
it("uses the actual approved production domain instead of the previous hosting domain", () => {
  configure();
  expect(passkeyRelyingParty("https://ekavyu.com")).toEqual({ origin: "https://ekavyu.com", rpID: "ekavyu.com" });
  expect(passkeyRelyingParty()).toEqual({ origin: "https://old-app.vercel.app", rpID: "old-app.vercel.app" });
});
it("keeps an explicitly configured parent RP ID for approved subdomains", () => {
  configure(); vi.stubEnv("WEBAUTHN_RP_ID", "ekavyu.com");
  expect(passkeyRelyingParty("https://www.ekavyu.com").rpID).toBe("ekavyu.com");
});
it.each(["https://evil.example", "https://ekavyu.com.evil.example", "null", "https://ekavyu.com/path"])("rejects an unapproved or malformed browser origin: %s", origin => {
  configure(); expect(() => passkeyRelyingParty(origin)).toThrow();
});
it("issues production options and binds the challenge to the approved origin and RP ID", async () => {
  configure();
  const response = await app.inject({ method: "POST", url: "/api/auth/passkeys/login/options", headers: { origin: "https://ekavyu.com" } });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json().data.rpId).toBe("ekavyu.com");
  expect(await PasskeyChallenge.findOne({ challenge: response.json().data.challenge }).lean()).toMatchObject({ origin: "https://ekavyu.com", rpID: "ekavyu.com" });
  const changedOrigin = await app.inject({ method: "POST", url: "/api/auth/passkeys/login/verify", headers: {
    origin: "https://www.ekavyu.com", cookie: response.cookies.map(cookie => `${cookie.name}=${cookie.value}`).join("; "),
  }, payload: { response: {} } });
  expect(changedOrigin.statusCode).toBe(401);
  expect(await PasskeyChallenge.exists({ challenge: response.json().data.challenge })).toBeTruthy();
});
