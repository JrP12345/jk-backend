import type { FastifyRequest, FastifyReply } from "fastify";
import { readSupplierRates } from "../services/PharmacySupplierRateService.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { successResponse, errorResponse } from "../utilities/helpers.ts";
export async function getSupplierRates(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try { return reply.send(successResponse(await readSupplierRates(req))); }
  catch (error) { return reply.code(error instanceof CommandError ? error.statusCode : 503).send(errorResponse(error instanceof CommandError ? error.message : "Supplier rates are unavailable; retry the read")); }
}
