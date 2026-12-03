import { randomUUID } from "node:crypto";
import { CommandError } from "./CommandReceiptService.ts";

const registry = "https://drugregistrysbx.abdm.gov.in/drug-registry/v1";
const sessions = "https://live.abdm.gov.in/api/hiecm/gateway/v3/sessions";
type Credentials = { clientId: string; clientSecret: string };

/** ABDM Drug Registry API v1.0, sandbox only. No persistence or patient data. */
export class AbdmDrugRegistryClient {
  private session?: Promise<{ token: string; expiry: number }>;
  private credentials: Credentials;
  private request: typeof fetch;

  constructor(credentials: Credentials, request = fetch) {
    this.credentials = credentials;
    this.request = request;
  }

  private async json(url: string, init: RequestInit) {
    try {
      const response = await this.request(url, { ...init, redirect: "error", signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error("External request failed");
      return await response.json();
    } catch {
      throw new CommandError(502, "ABDM Drug Registry sandbox is temporarily unavailable");
    }
  }

  private async openSession() {
    const result = await this.json(sessions, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json", "REQUEST-ID": randomUUID(), TIMESTAMP: new Date().toISOString(), "X-CM-ID": "SBX" },
      body: JSON.stringify({ ...this.credentials, grantType: "client_credentials" }),
    });
    if (typeof result?.accessToken !== "string" || !result.accessToken || !Number.isFinite(result.expiresIn) || result.expiresIn <= 0) {
      throw new CommandError(502, "ABDM sandbox returned an invalid session");
    }
    return { token: result.accessToken, expiry: Date.now() + Math.max(0, Math.min(result.expiresIn, 3600) - 15) * 1000 };
  }

  private async read(path: string) {
    if (this.session && (await this.session).expiry <= Date.now()) this.session = undefined;
    this.session ??= this.openSession().catch(error => { this.session = undefined; throw error; });
    const session = await this.session;
    return this.json(registry + path, { headers: { Accept: "application/json", Authorization: `Bearer ${session.token}` } });
  }

  async search(query: string, page = 0) {
    const q = query.trim();
    if (q.length < 2 || q.length > 100 || !Number.isSafeInteger(page) || page < 0 || page > 100) throw new CommandError(400, "Invalid drug search or page");
    const result = await this.read(`/search?${new URLSearchParams({ q, page: String(page), limit: "10" })}`);
    if (!Array.isArray(result?.drugDetails) || result.drugDetails.length > 10 || !Number.isSafeInteger(result.count) || result.count < 0) {
      throw new CommandError(502, "ABDM sandbox returned an invalid search page");
    }
    return result;
  }

  async brand(identifier: string) {
    if (!/^\d{1,30}$/.test(identifier)) throw new CommandError(400, "Invalid drug identifier");
    const result = await this.read(`/brand/${identifier}`);
    if (result?.brand?.identifier !== identifier || typeof result.brand.name !== "string" || !result.brand.name.trim()) {
      throw new CommandError(502, "ABDM sandbox returned a different or invalid brand");
    }
    return result;
  }
}
