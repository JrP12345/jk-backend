import type { FastifyReply, FastifyRequest } from "fastify";
import { readPurchaseReturnSource, quotePurchaseReturn, commitPurchaseReturn, commitUnlinkedSupplierReturn, recoverPurchaseReturn, readPurchaseReturnCompliance } from "../services/PharmacyPurchaseReturnService.ts";
import {
  cancelDocumentEwayBill,
  extendDocumentEwayBill,
  generateDocumentEwayBill,
  getDocumentNicEwbJson,
  reconcileDocumentEwayBill,
  recordManualDocumentEwayBill,
  updateDocumentEwayBillPartB,
} from "../services/PharmacyComplianceService.ts";
import { updateDocumentDispatch } from "../services/PharmacyDispatchService.ts";
import { IrpUpstreamError } from "../services/providers/IrpGspProvider.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { PharmacyInventoryError } from "../utilities/pharmacyInventory.ts";
import { successResponse, errorResponse } from "../utilities/helpers.ts";
function failure(reply: FastifyReply, error: unknown) {
  if (error instanceof CommandError || error instanceof PharmacyInventoryError) return reply.code(error.statusCode).send(errorResponse(error.message));
  if (error instanceof IrpUpstreamError) return reply.code(error.statusCode).send(errorResponse(error.message));
  if ((error as { code?: number }).code === 11000) return reply.code(409).send(errorResponse("Supplier return identity conflicts; recover the original reference"));
  return reply.code(500).send(errorResponse("Supplier return could not be confirmed. Keep the same reference and check before posting again."));
}
export async function readSupplierReturnSource(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store"); try { return reply.send(successResponse(await readPurchaseReturnSource(req, (req.params as { id: string }).id, (req.query as { locationId?: string }).locationId))); } catch (error) { return failure(reply, error); }
}
export async function previewSupplierReturn(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store"); try { return reply.send(successResponse(await quotePurchaseReturn(req, (req.params as { id: string }).id))); } catch (error) { return failure(reply, error); }
}
export async function postSupplierReturn(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store"); try { return reply.code(201).send(successResponse(await commitPurchaseReturn(req, (req.params as { id: string }).id))); } catch (error) { return failure(reply, error); }
}
export async function postUnlinkedSupplierReturn(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store"); try { return reply.code(201).send(successResponse(await commitUnlinkedSupplierReturn(req))); } catch (error) { return failure(reply, error); }
}
export async function recoverSupplierReturn(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store"); try { return reply.send(successResponse(await recoverPurchaseReturn(req, (req.query as { locationId?: string }).locationId, (req.params as { key: string }).key))); } catch (error) { return failure(reply, error); }
}
export async function getSupplierReturnCompliance(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store"); try { return reply.send(successResponse(await readPurchaseReturnCompliance(req, (req.params as { id: string }).id))); } catch (error) { return failure(reply, error); }
}
export async function putSupplierReturnDispatch(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store"); try { return reply.send(successResponse(await updateDocumentDispatch(req, "purchase_return", (req.params as { id: string }).id))); } catch (error) { return failure(reply, error); }
}
export async function getSupplierReturnEwbJson(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const { filename, payload } = await getDocumentNicEwbJson(req, "purchase_return", (req.params as { id: string }).id);
    if ((req.query as { download?: string }).download === "1") {
      reply.header("Content-Type", "application/json; charset=utf-8");
      reply.header("Content-Disposition", `attachment; filename="${filename}"`);
      return reply.send(JSON.stringify(payload, null, 2));
    }
    return reply.send(successResponse({ filename, payload }));
  } catch (error) { return failure(reply, error); }
}
export async function postSupplierReturnEwbGenerate(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store"); try { return reply.send(successResponse(await generateDocumentEwayBill(req, "purchase_return", (req.params as { id: string }).id))); } catch (error) { return failure(reply, error); }
}
export async function postSupplierReturnEwbReconcile(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store"); try { return reply.send(successResponse(await reconcileDocumentEwayBill(req, "purchase_return", (req.params as { id: string }).id))); } catch (error) { return failure(reply, error); }
}
export async function postSupplierReturnEwbManual(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store"); try { return reply.send(successResponse(await recordManualDocumentEwayBill(req, "purchase_return", (req.params as { id: string }).id))); } catch (error) { return failure(reply, error); }
}
export async function postSupplierReturnEwbPartB(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store"); try { return reply.send(successResponse(await updateDocumentEwayBillPartB(req, "purchase_return", (req.params as { id: string }).id))); } catch (error) { return failure(reply, error); }
}
export async function postSupplierReturnEwbExtend(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store"); try { return reply.send(successResponse(await extendDocumentEwayBill(req, "purchase_return", (req.params as { id: string }).id))); } catch (error) { return failure(reply, error); }
}
export async function postSupplierReturnEwbCancel(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store"); try { return reply.send(successResponse(await cancelDocumentEwayBill(req, "purchase_return", (req.params as { id: string }).id))); } catch (error) { return failure(reply, error); }
}
