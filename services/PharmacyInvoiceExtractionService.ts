import crypto from "node:crypto";
import type { FastifyRequest } from "fastify";
import { PharmacyInvoiceExtraction } from "../models/PharmacyInvoiceExtraction.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { CommandError, executeRecordedCommand } from "./CommandReceiptService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { object, identifier, text } from "../schemas/pharmacyPurchases.ts";
import { validateUploadMetadata, prepareUploadBytes } from "../utilities/uploadPolicy.ts";
import { encryptField, decryptField } from "../utilities/cryptoEnvelope.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
const version = "2024-11-30", maximumBytes = 4 * 1024 * 1024;
function provider() {
  const raw = process.env.PHARMACY_INVOICE_OCR_ENDPOINT, key = process.env.PHARMACY_INVOICE_OCR_KEY;
  if (!raw || !key || process.env.PHARMACY_INVOICE_OCR_ENABLED !== "true") throw new CommandError(503, "Invoice OCR needs an approved Azure Document Intelligence resource and explicit activation");
  let endpoint: URL; try { endpoint = new URL(raw); } catch { throw new CommandError(503, "Invoice OCR endpoint is invalid"); }
  if (endpoint.protocol !== "https:" || !/^[a-z0-9-]+\.cognitiveservices\.azure\.com$/i.test(endpoint.hostname) || endpoint.port || endpoint.username || endpoint.password || endpoint.pathname !== "/" || endpoint.search || endpoint.hash) throw new CommandError(503, "Invoice OCR requires the resource's HTTPS Azure endpoint");
  return { endpoint, key };
}
export function invoiceExtractionProjection(raw: unknown) {
  const result = raw as { documents?: Array<{ fields?: Record<string, any> }> };
  if (!Array.isArray(result?.documents) || result.documents.length !== 1) throw new CommandError(409, "Extract one supplier invoice at a time");
  const fields = result.documents[0].fields || {};
  const content = (field: any) => { const value = typeof field?.content === "string" ? field.content : ""; if (value.length > 2000 || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value)) throw new CommandError(409, "Extracted field exceeds supported limits"); return value; };
  const items = fields.Items?.valueArray;
  if (!Array.isArray(items) || !items.length || items.length > 100) throw new CommandError(409, "OCR requires 1 to 100 explicit invoice items; use manual entry for other documents");
  return { supplier: content(fields.VendorName), invoiceNumber: content(fields.InvoiceId), invoiceDate: content(fields.InvoiceDate), invoiceTotal: content(fields.InvoiceTotal),
    rows: items.map((item: any, index: number) => {
      const row = item?.valueObject || {};
      const rawQty = content(row.Quantity);
      const plusMatch = rawQty.match(/^\s*(\d+(?:\.\d+)?)\s*\+\s*(\d+(?:\.\d+)?)\s*$/);
      const quantity = plusMatch ? plusMatch[1] : rawQty;
      const freeQuantity = content(row.FreeQuantity) || content(row.SchemeFree) || content(row.FreeQty) || (plusMatch ? plusMatch[2] : "0");
      return { line: index + 1, description: content(row.Description), productCode: content(row.ProductCode), quantity, freeQuantity, unit: content(row.Unit), unitPrice: content(row.UnitPrice), amount: content(row.Amount), taxRate: content(row.TaxRate), confidencePercent: typeof item.confidence === "number" && item.confidence >= 0 && item.confidence <= 1 ? Math.round(item.confidence * 100) : null };
    }) };
}
async function json(response: Response) {
  const reader = response.body?.getReader(); if (!reader) throw Error("Empty provider response");
  const chunks: Uint8Array[] = []; let length = 0;
  try { while (true) { const { done, value } = await reader.read(); if (done) break; length += value.length; if (length > 2 * 1024 * 1024) throw Error("Provider response exceeds limit"); chunks.push(value); } }
  finally { await reader.cancel().catch(() => {}); }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, any>;
}
export async function beginInvoiceExtraction(req: FastifyRequest) {
  const config = provider(), input = object(req.body, ["locationId", "supplierId", "name", "contentType", "base64Data", "processingConfirmed", "organizationId", "organization_id"]), scope = await purchaseScope(req, input.locationId), supplierId = identifier(input.supplierId), key = req.headers["idempotency-key"];
  if (input.processingConfirmed !== true || !["application/pdf", "image/png", "image/jpeg"].includes(input.contentType) || validateUploadMetadata(input.name, input.contentType, "other") || typeof input.base64Data !== "string" || input.base64Data.length > Math.ceil(maximumBytes / 3) * 4 || Buffer.from(input.base64Data, "base64").toString("base64") !== input.base64Data) throw new CommandError(400, "Confirm OCR processing of a PDF, PNG or JPEG invoice up to 4 MB");
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) throw new CommandError(428, "A stable invoice extraction reference is required");
  let bytes: Buffer; try { ({ buffer: bytes } = await prepareUploadBytes(Buffer.from(input.base64Data, "base64"), input.contentType, maximumBytes, "other")); } catch { throw new CommandError(400, "Invoice file is empty, too large or has an invalid signature or active content"); }
  if (input.contentType === "application/pdf" && /\/(?:JavaScript|JS|Launch|OpenAction|AA|EmbeddedFile|RichMedia|Encrypt|XFA)\b/i.test(bytes.toString("latin1"))) throw new CommandError(400, "Use a flattened invoice PDF without embedded content");
  if (!await PharmacyParty.exists({ _id: supplierId, organizationId: scope.organizationId, locationIds: scope.locationId, kinds: "supplier", archived: false })) throw new CommandError(404, "Supplier not found");
  const fileSha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  const reservation = await executeRecordedCommand(`pharmacy-ocr:${scope.organizationId}:${scope.locationId}:${scope.actorId}`, key, { supplierId, fileSha256, name: input.name, contentType: input.contentType }, () => withTransaction(async session => {
    if (!session) throw new CommandError(503, "Invoice extraction requires transaction support");
    const row = await createWithSession(PharmacyInvoiceExtraction, { ...scope, supplierId, requestKey: key, fileSha256, fileName: input.name, status: "submitting" }, session);
    await createWithSession(AuditLog, { organizationId: scope.organizationId, userId: scope.actorId, action: "PHARMACY_INVOICE_OCR_REQUESTED", category: "ADMIN", targetModel: "PharmacyInvoiceExtraction", targetId: row._id, details: { provider: "azure_document_intelligence", fileSha256, processingConfirmed: true } }, session);
    return String(row._id);
  }));
  if (!reservation.replayed) {
    try {
      const response = await fetch(new URL(`/documentintelligence/documentModels/prebuilt-invoice:analyze?api-version=${version}`, config.endpoint), { method: "POST", headers: { "Ocp-Apim-Subscription-Key": config.key, "Content-Type": input.contentType }, body: new Uint8Array(bytes), redirect: "error", signal: AbortSignal.timeout(20000) });
      if (response.status !== 202) {
        await response.body?.cancel();
        await PharmacyInvoiceExtraction.updateOne({ _id: reservation.resultId, status: "submitting" }, { $set: { status: response.status >= 500 ? "unknown" : "failed", failureReason: "Provider did not confirm extraction acceptance" } });
      } else {
        const operation = new URL(response.headers.get("operation-location") || "");
        if (operation.origin !== config.endpoint.origin || !/^\/documentintelligence\/documentModels\/prebuilt-invoice\/analyzeResults\/[a-zA-Z0-9-]+$/.test(operation.pathname) || operation.search !== `?api-version=${version}` || operation.hash) throw Error("Invalid OCR operation location");
        await response.body?.cancel();
        await PharmacyInvoiceExtraction.updateOne({ _id: reservation.resultId, status: "submitting" }, { $set: { status: "processing", operationCiphertext: encryptField(operation.href) } });
      }
    } catch { await PharmacyInvoiceExtraction.updateOne({ _id: reservation.resultId, status: "submitting" }, { $set: { status: "unknown", failureReason: "Provider outcome is unknown; this request will not be submitted again automatically" } }); }
  }
  return { id: reservation.resultId, locationId: scope.locationId, supplierId, requestKey: key, replayed: reservation.replayed };
}
export async function readInvoiceExtraction(req: FastifyRequest) {
  const query = object(req.query, ["locationId", "supplierId", "organizationId", "organization_id"]), scope = await purchaseScope(req, query.locationId), supplierId = identifier(query.supplierId), key = text((req.params as { key: string }).key, "extraction reference", 8, 100);
  const row = await PharmacyInvoiceExtraction.findOne({ organizationId: scope.organizationId, locationId: scope.locationId, supplierId, actorId: scope.actorId, requestKey: key }).select("+operationCiphertext +extracted");
  if (!row) throw new CommandError(404, "Invoice extraction not found");
  if (row.status === "processing") {
    const config = provider(), url = new URL(decryptField(row.operationCiphertext));
    if (url.origin !== config.endpoint.origin || !/^\/documentintelligence\/documentModels\/prebuilt-invoice\/analyzeResults\/[a-zA-Z0-9-]+$/.test(url.pathname) || url.search !== `?api-version=${version}`) throw new CommandError(409, "OCR resource changed; review the original extraction");
    const response = await fetch(url, { headers: { "Ocp-Apim-Subscription-Key": config.key }, redirect: "error", signal: AbortSignal.timeout(15000) });
    if (!response.ok) { await response.body?.cancel(); throw new CommandError(503, "Extraction status is unavailable; check the same reference again"); }
    const result = await json(response);
    if (result.status === "succeeded") {
      try { row.extracted = invoiceExtractionProjection(result.analyzeResult); row.status = "succeeded"; }
      catch { row.status = "failed"; row.failureReason = "Extracted invoice is ambiguous or exceeds supported item limits; use manual entry"; }
      await row.save();
    } else if (result.status === "failed") { row.status = "failed"; row.failureReason = "Provider could not extract this invoice; use manual entry"; await row.save(); }
  }
  const status = row.status === "submitting" && Date.now() - row.createdAt.getTime() > 45000 ? "unknown" : row.status;
  return { id: String(row._id), locationId: scope.locationId, supplierId, requestKey: key, fileName: row.fileName, status, failureReason: row.failureReason, extracted: row.status === "succeeded" ? row.extracted : null };
}
