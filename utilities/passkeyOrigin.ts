import { getFrontendBaseUrl } from "./config.ts";

/** Only explicitly configured application origins may initiate a ceremony. */
export function passkeyRelyingParty(requestOrigin?: string) {
  const configured = process.env.WEBAUTHN_ORIGIN || getFrontendBaseUrl();
  const trusted = [configured, process.env.APP_URL, process.env.FRONTEND_URL, ...(process.env.CORS_ALLOWED_ORIGINS || "").split(",")]
    .filter((value): value is string => Boolean(value?.trim())).map(value => new URL(value.trim()).origin);
  const origin = new URL(requestOrigin || configured);
  if (requestOrigin && requestOrigin !== origin.origin || !trusted.includes(origin.origin)) throw new Error("Unapproved passkey origin");
  if (origin.protocol !== "https:" && !(origin.protocol === "http:" && ["localhost", "127.0.0.1"].includes(origin.hostname))) throw new Error("Passkeys require HTTPS");
  const configuredId = process.env.WEBAUTHN_RP_ID?.trim().toLowerCase();
  // Preserve a configured parent RP ID on its own subdomains. An approved separate
  // app domain needs its own credentials rather than the old deployment's RP ID.
  const rpID = configuredId && (origin.hostname === configuredId || origin.hostname.endsWith(`.${configuredId}`)) ? configuredId : origin.hostname;
  return { origin: origin.origin, rpID };
}
