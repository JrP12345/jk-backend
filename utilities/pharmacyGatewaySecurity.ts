import dns from "node:dns/promises";
import { isIP } from "node:net";
import { CommandError } from "../services/CommandReceiptService.ts";

export type ComplianceProviderType =
  | "generic_gsp_rest"
  | "nic_irp_v1"
  | "taxpro_gsp"
  | "cleartax_compatible"
  | "sandbox_co_in";
export type ComplianceEnvironment = "sandbox" | "production";

export const OFFICIAL_PROVIDER_HOSTS: Record<ComplianceProviderType, Record<ComplianceEnvironment, readonly string[]>> = {
  nic_irp_v1: {
    sandbox: [
      "einv-apisandbox.nic.in",
      "einv-sandbox.nic.in",
      "einvoice1-trial.nic.in",
      "ewaybill2.nic.in",
    ],
    production: [
      "einvoice1.gst.gov.in",
      "einvoice2.gst.gov.in",
      "einvoice3.gst.gov.in",
      "einvoice4.gst.gov.in",
      "einvoice5.gst.gov.in",
      "einvoice6.gst.gov.in",
      "ewaybillgst.gov.in",
      "ewaybillapi.nic.in",
    ],
  },
  taxpro_gsp: {
    sandbox: [
      "gstsandbox.charteredinfo.com",
    ],
    production: [
      "einvapi.charteredinfo.com",
      "einvapimum1.charteredinfo.com",
      "einvapidel2.charteredinfo.com",
    ],
  },
  sandbox_co_in: {
    sandbox: [
      "test-api.sandbox.co.in",
    ],
    production: [
      "api.sandbox.co.in",
    ],
  },
  cleartax_compatible: {
    sandbox: [
      "api-sandbox.clear.in",
    ],
    production: [
      "api.clear.in",
      "einvoicing.cleartax.in",
      "einvoice4.gst.gov.in",
    ],
  },
  generic_gsp_rest: {
    sandbox: [
      "einv-apisandbox.nic.in",
      "einv-sandbox.nic.in",
      "gstsandbox.charteredinfo.com",
      "api-sandbox.clear.in",
      "test-api.sandbox.co.in",
      "sandbox.api.irisgst.com",
      "gsp-sandbox.mastersindia.co",
    ],
    production: [
      "einvoice1.gst.gov.in",
      "einvoice2.gst.gov.in",
      "einvoice3.gst.gov.in",
      "einvoice4.gst.gov.in",
      "einvoice5.gst.gov.in",
      "einvoice6.gst.gov.in",
      "einvapi.charteredinfo.com",
      "einvapimum1.charteredinfo.com",
      "einvapidel2.charteredinfo.com",
      "api.clear.in",
      "einvoicing.cleartax.in",
      "api.sandbox.co.in",
      "api.irisgst.com",
      "api.mastersindia.co",
    ],
  },
};

export function getApprovedProviderHosts(providerType: ComplianceProviderType, environment: ComplianceEnvironment): string[] {
  const officialForPair = OFFICIAL_PROVIDER_HOSTS[providerType]?.[environment] || [];
  const extraHosts = providerType === "generic_gsp_rest" ? envConfiguredHosts(environment) : [];
  return Array.from(new Set<string>([...officialForPair, ...extraHosts]));
}

const DISALLOWED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".arpa", ".home", ".lan", ".localdomain"];

function envConfiguredHosts(environment: ComplianceEnvironment): string[] {
  const raw =
    environment === "sandbox"
      ? process.env.PHARMACY_IRP_ALLOWED_SANDBOX_HOSTS
      : process.env.PHARMACY_IRP_ALLOWED_PRODUCTION_HOSTS;
  if (!raw) return [];
  return raw
    .split(",")
    .map(h => h.trim().toLowerCase())
    .filter(h => h && !isIP(h) && h.includes(".") && !DISALLOWED_HOST_SUFFIXES.some(s => h.endsWith(s)));
}

function ipv4ToInt(ip: string): number {
  const parts = ip.split(".").map(Number);
  return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0);
}

function inCidr4(ipInt: number, base: string, bits: number): boolean {
  const mask = bits === 0 ? 0 : (~((1 << (32 - bits)) - 1) >>> 0);
  return (ipInt & mask) === (ipv4ToInt(base) & mask);
}

/** Reject loopback, RFC1918 private, link-local (169.254.169.254 cloud metadata), CGNAT, and reserved ranges. */
export function isPrivateOrReservedIp(rawAddress: string): boolean {
  const clean = rawAddress.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  const family = isIP(clean);
  if (family === 4) {
    const ipInt = ipv4ToInt(clean);
    return (
      inCidr4(ipInt, "0.0.0.0", 8) ||
      inCidr4(ipInt, "10.0.0.0", 8) ||
      inCidr4(ipInt, "100.64.0.0", 10) ||
      inCidr4(ipInt, "127.0.0.0", 8) ||
      inCidr4(ipInt, "169.254.0.0", 16) ||
      inCidr4(ipInt, "172.16.0.0", 12) ||
      inCidr4(ipInt, "192.0.0.0", 24) ||
      inCidr4(ipInt, "192.0.2.0", 24) ||
      inCidr4(ipInt, "192.168.0.0", 16) ||
      inCidr4(ipInt, "198.18.0.0", 15) ||
      inCidr4(ipInt, "198.51.100.0", 24) ||
      inCidr4(ipInt, "203.0.113.0", 24) ||
      inCidr4(ipInt, "224.0.0.0", 4) ||
      inCidr4(ipInt, "240.0.0.0", 4)
    );
  }
  if (family === 6) {
    if (clean === "::" || clean === "::1") return true;
    const mapped4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(clean);
    if (mapped4) return isPrivateOrReservedIp(mapped4[1]);
    // RFC 4193 ULA fc00::/7, link-local fe80::/10, multicast ff00::/8
    if (/^(fc|fd)[0-9a-f]{2}:/i.test(clean) || /^fe[89ab][0-9a-f]:/i.test(clean) || /^ff[0-9a-f]{2}:/i.test(clean)) {
      return true;
    }
    return false;
  }
  return true;
}

export function validateApprovedGatewayUrl(
  rawUrl: string,
  providerType: ComplianceProviderType,
  environment: ComplianceEnvironment,
): string {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    throw new CommandError(400, "Enter a valid HTTPS GSP / IRP API base URL");
  }
  if (parsed.protocol !== "https:") {
    throw new CommandError(400, "IRP / GSP endpoint must use HTTPS");
  }
  if (parsed.username || parsed.password) {
    throw new CommandError(400, "IRP / GSP endpoint URL must not embed credentials");
  }
  if (parsed.search || parsed.hash) {
    throw new CommandError(400, "IRP / GSP endpoint base URL must not contain query parameters or fragments");
  }
  if (parsed.port && parsed.port !== "443") {
    throw new CommandError(400, "IRP / GSP endpoint must use default HTTPS port 443");
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (
    !hostname ||
    hostname === "localhost" ||
    !hostname.includes(".") ||
    isIP(hostname) !== 0 ||
    DISALLOWED_HOST_SUFFIXES.some(suffix => hostname.endsWith(suffix))
  ) {
    throw new CommandError(400, "IRP / GSP endpoint cannot target loopback, IP-literal, or private/local hostnames");
  }
  if (parsed.pathname.includes("..")) {
    throw new CommandError(400, "IRP / GSP endpoint path is invalid");
  }

  const officialForPair = OFFICIAL_PROVIDER_HOSTS[providerType]?.[environment] || [];
  const extraHosts = providerType === "generic_gsp_rest" ? envConfiguredHosts(environment) : [];
  const allowedHosts = new Set<string>([...officialForPair, ...extraHosts]);

  if (!allowedHosts.has(hostname)) {
    const oppositeEnv: ComplianceEnvironment = environment === "sandbox" ? "production" : "sandbox";
    const oppositeHosts = new Set<string>([
      ...(OFFICIAL_PROVIDER_HOSTS[providerType]?.[oppositeEnv] || []),
      ...(providerType === "generic_gsp_rest" ? envConfiguredHosts(oppositeEnv) : []),
    ]);
    if (oppositeHosts.has(hostname)) {
      throw new CommandError(
        400,
        `Gateway host '${hostname}' belongs to the ${oppositeEnv} environment, not ${environment}`,
      );
    }
    throw new CommandError(
      400,
      `Gateway host '${hostname}' is not in the approved ${environment} endpoint allowlist for '${providerType}'`,
    );
  }

  return parsed.toString().replace(/\/+$/, "");
}

export type DnsResolver = (hostname: string) => Promise<Array<{ address: string; family: number }>>;
let dnsResolverOverride: DnsResolver | null = null;

/** Test hook to deterministically verify private-IP DNS SSRF blocking without real network traffic. */
export function setGatewayDnsResolverForTesting(resolver: DnsResolver | null) {
  dnsResolverOverride = resolver;
}

export async function assertPublicEgressHost(hostname: string): Promise<void> {
  const cleanHost = hostname.trim().toLowerCase();
  if (!cleanHost || isIP(cleanHost) !== 0) {
    throw new CommandError(400, "Direct IP egress is blocked for compliance gateways");
  }
  const resolver: DnsResolver =
    dnsResolverOverride || (async host => dns.lookup(host, { all: true }));

  let records: Array<{ address: string; family: number }>;
  try {
    records = await resolver(cleanHost);
  } catch {
    // Allow offline unit/integration suites (with stubbed HTTP) to proceed when default OS DNS is unavailable,
    // while failing closed in live environments or when a test explicitly injects a DNS resolver.
    if (process.env.NODE_ENV === "test" && !dnsResolverOverride) {
      return;
    }
    throw new CommandError(502, `Compliance gateway hostname '${cleanHost}' failed DNS resolution`);
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new CommandError(502, `Compliance gateway hostname '${cleanHost}' resolved to no addresses`);
  }
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new CommandError(403, `Blocked SSRF egress to non-public IP resolved for compliance host '${cleanHost}'`);
    }
  }
}

export function scrubGatewaySecrets(raw: unknown, secretValues: Array<string | undefined | null> = []): string {
  let msg = String(raw || "Gateway request failed");
  for (const secret of secretValues) {
    const clean = typeof secret === "string" ? secret.trim() : "";
    if (clean.length >= 4) {
      msg = msg.split(clean).join("[REDACTED]");
    }
  }
  msg = msg
    .replace(/(bearer\s+)[a-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(/([?&](?:aspid|password|clientSecret|client_secret|eInvPwd|ewbpwd|AuthToken|authtoken)=)[^&\s]+/gi, "$1[REDACTED]")
    .replace(/("?(?:clientSecret|client_secret|password|eInvPwd|ewbpwd|asp-?secret|AuthToken|authToken|authtoken|Sek|sek|X-Client-Secret|X-Password|X-Cleartax-Auth-Token|x-api-secret|x-api-key|x-access-token|authorization)"?\s*[:=]\s*"?)[^",}\s]+/gi, "$1[REDACTED]");
  return msg.slice(0, 500);
}
