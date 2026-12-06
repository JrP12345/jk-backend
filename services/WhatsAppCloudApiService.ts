import crypto from "node:crypto";
import { withConcurrencyBudget } from "../utilities/concurrencyBudget.ts";
import { MAX_WHATSAPP_CONCURRENCY } from "../utilities/scalability.ts";
import { getPlatformAccount, type WhatsAppCredentials } from "./WhatsAppAccountService.ts";

export interface MetaWhatsAppMessagePayload {
  to: string;
  templateName: string;
  languageCode?: string;
  parameters: string[];
  buttonUrlParam?: string;
  headerDocument?: { id?: string; link?: string; filename: string };
  credentials?: WhatsAppCredentials;
}
export interface MetaWhatsAppDocumentPayload {
  to: string;
  documentUrl: string;
  filename: string;
  caption?: string;
  credentials?: WhatsAppCredentials;
}
export interface MetaWhatsAppResponse {
  success: boolean;
  providerMessageId?: string;
  status: "accepted" | "failed";
  errorReason?: string;
  errorCode?: number;
  rawResponse?: any;
}

class WhatsAppProviderBusyError extends Error {
  constructor(cause: unknown) {
    super("WHATSAPP_PROVIDER_BUSY", { cause });
  }
}

export class WhatsAppCloudApiService {
  public formatPhoneNumber(phone: string): string {
    let digits = String(phone || "").replace(/\D/g, "");
    if (digits.length === 10 && !String(phone || "").trim().startsWith("+")) digits = `91${digits}`;
    return digits;
  }

  public async request(path: string, credentials: WhatsAppCredentials, method = "GET", body?: unknown): Promise<any> {
    let admitted = false;
    try {
      return await withConcurrencyBudget("whatsapp-provider", MAX_WHATSAPP_CONCURRENCY, () => {
        admitted = true;
        return this.requestBounded(path, credentials, method, body);
      });
    } catch (error) {
      if (!admitted) throw new WhatsAppProviderBusyError(error);
      throw error;
    }
  }
  private async requestBounded(path: string, credentials: WhatsAppCredentials, method = "GET", body?: unknown): Promise<any> {
    if (!/^[A-Za-z0-9_/?=&%,.-]+$/.test(path) || path.includes("..")) throw new Error("INVALID_GRAPH_PATH");
    const version = process.env.WHATSAPP_API_VERSION || "v25.0";
    if (!/^v\d+\.\d+$/.test(version)) throw new Error("INVALID_GRAPH_VERSION");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      const response = await fetch(`https://graph.facebook.com/${version}/${path}`, {
        method, headers: { Authorization: `Bearer ${credentials.accessToken}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body), signal: controller.signal,
      });
      const data = await response.json() as any;
      if (!response.ok) {
        const code = data?.error?.code || response.status;
        throw Object.assign(new Error(`META_ERROR_${code}`), { code, httpStatus: response.status });
      }
      return data;
    } finally { clearTimeout(timeout); }
  }

  private async send(to: string, content: Record<string, unknown>, credentials?: WhatsAppCredentials): Promise<MetaWhatsAppResponse> {
    const phone = this.formatPhoneNumber(to);
    if (!/^[1-9]\d{7,14}$/.test(phone)) return { success: false, status: "failed", errorReason: "INVALID_PHONE" };
    const account: any = credentials || await getPlatformAccount();
    if (process.env.NODE_ENV === "test" || (process.env.WHATSAPP_SANDBOX_MODE === "true" && process.env.NODE_ENV !== "production")) {
      return { success: true, status: "accepted", providerMessageId: `wamid.sandbox.${crypto.randomUUID()}`, rawResponse: { mode: "sandbox" } };
    }
    if (account.enabled === false || !account.wabaId || !account.phoneNumberId || !account.accessToken || !account.appSecret || account.accessToken === "[DECRYPTION_FAILED]" || account.appSecret === "[DECRYPTION_FAILED]") {
      return { success: false, status: "failed", errorReason: "WHATSAPP_NOT_CONFIGURED" };
    }
    try {
      // Never repeat a POST after an uncertain network outcome.
      const data = await this.request(`${account.phoneNumberId}/messages`, account, "POST", {
        messaging_product: "whatsapp", recipient_type: "individual", to: phone, ...content,
      });
      if (!data?.messages?.[0]?.id) return { success: false, status: "failed", errorReason: "AMBIGUOUS_NETWORK" };
      return { success: true, status: "accepted", providerMessageId: data.messages[0].id };
    } catch (error: any) {
      if (error instanceof WhatsAppProviderBusyError) return { success: false, status: "failed", errorReason: error.message };
      if (error.httpStatus >= 500) return { success: false, status: "failed", errorReason: "AMBIGUOUS_NETWORK" };
      return { success: false, status: "failed", errorCode: error.code,
        errorReason: error.code === 131026 ? "RECIPIENT_NOT_ON_WHATSAPP" : error.code ? `META_ERROR_${error.code}` : "AMBIGUOUS_NETWORK" };
    }
  }

  public sendTemplateMessage(payload: MetaWhatsAppMessagePayload) {
    const components: any[] = [];
    if (payload.headerDocument) {
      components.push({ type: "header", parameters: [{ type: "document", document: payload.headerDocument }] });
    }
    if (payload.parameters.length) components.push({ type: "body", parameters: payload.parameters.map(text => ({ type: "text", text: String(text ?? "").slice(0, 1024) })) });
    if (payload.buttonUrlParam) components.push({ type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: payload.buttonUrlParam }] });
    return this.send(payload.to, { type: "template", template: { name: payload.templateName, language: { code: payload.languageCode || process.env.META_WHATSAPP_LANG || "en" }, components } }, payload.credentials);
  }
  public sendFreeformTextMessage(params: { to: string; text: string; credentials?: WhatsAppCredentials }) {
    return this.send(params.to, { type: "text", text: { preview_url: true, body: params.text.slice(0, 4096) } }, params.credentials);
  }
  public async uploadMediaBuffer(params: { account: WhatsAppCredentials; buffer: Buffer; mimeType: string; filename: string }): Promise<string> {
    if (process.env.NODE_ENV === "test" || (process.env.WHATSAPP_SANDBOX_MODE === "true" && process.env.NODE_ENV !== "production")) {
      return `wamid.media.sandbox.${crypto.randomUUID()}`;
    }
    if (!params.buffer.length || params.buffer.length > 10 * 1024 * 1024) throw new Error("PDF_TOO_LARGE");
    if (params.mimeType === "application/pdf" && !params.buffer.subarray(0, 5).equals(Buffer.from("%PDF-"))) throw new Error("INVALID_PDF");
    const form = new FormData();
    form.append("messaging_product", "whatsapp");
    form.append("file", new Blob([new Uint8Array(params.buffer)], { type: params.mimeType }), params.filename);
    const version = process.env.WHATSAPP_API_VERSION || "v25.0";
    if (!/^v\d+\.\d+$/.test(version)) throw new Error("INVALID_GRAPH_VERSION");
    const uploaded = await withConcurrencyBudget("whatsapp-provider", MAX_WHATSAPP_CONCURRENCY, () =>
      fetch(`https://graph.facebook.com/${version}/${params.account.phoneNumberId}/media`, {
        method: "POST",
        headers: { Authorization: `Bearer ${params.account.accessToken}` },
        body: form,
        signal: AbortSignal.timeout(15_000),
      }),
    );
    const media = await uploaded.json() as any;
    if (!uploaded.ok || !media.id) throw new Error("MEDIA_UPLOAD_FAILED");
    return String(media.id);
  }
  public async sendDocumentMessage(payload: MetaWhatsAppDocumentPayload & { buffer?: Buffer }): Promise<MetaWhatsAppResponse> {
    if (!payload.buffer && !/^https:\/\//i.test(payload.documentUrl) && process.env.NODE_ENV !== "test") {
      return { success: false, status: "failed", errorReason: "DOCUMENT_REQUIRES_PUBLIC_HTTPS" };
    }
    if (process.env.NODE_ENV === "test" || (process.env.WHATSAPP_SANDBOX_MODE === "true" && process.env.NODE_ENV !== "production")) {
      return this.send(payload.to, { type: "document", document: { link: payload.documentUrl || `https://sandbox.local/${payload.filename}`, filename: payload.filename, caption: payload.caption } }, payload.credentials);
    }
    const account = payload.credentials || await getPlatformAccount();
    if (!account.wabaId || !account.phoneNumberId || !account.accessToken || !account.appSecret) return { success: false, status: "failed", errorReason: "WHATSAPP_NOT_CONFIGURED" };
    try {
      let buffer = payload.buffer;
      if (!buffer) {
        const documentUrl = new URL(payload.documentUrl);
        const allowedOrigins = [process.env.PUBLIC_API_BASE_URL, process.env.API_BASE_URL, process.env.R2_CUSTOM_DOMAIN].filter(Boolean).map(value => new URL(value!).origin);
        if (!allowedOrigins.includes(documentUrl.origin)) throw new Error("UNTRUSTED_DOCUMENT_ORIGIN");
        const file = await fetch(documentUrl, { redirect: "error", signal: AbortSignal.timeout(15_000) });
        if (!file.ok || !file.headers.get("content-type")?.includes("application/pdf") || !file.body) throw new Error("INVALID_PDF_RESPONSE");
        const reader = file.body.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > 10 * 1024 * 1024) { await reader.cancel(); throw new Error("PDF_TOO_LARGE"); }
          chunks.push(value);
        }
        buffer = Buffer.concat(chunks);
      }
      const mediaId = await this.uploadMediaBuffer({ account, buffer, mimeType: "application/pdf", filename: payload.filename });
      return this.send(payload.to, { type: "document", document: { id: mediaId, filename: payload.filename, caption: payload.caption } }, account);
    } catch {
      return { success: false, status: "failed", errorReason: "MEDIA_UPLOAD_FAILED" };
    }
  }
}
export const whatsAppCloudApiService = new WhatsAppCloudApiService();
