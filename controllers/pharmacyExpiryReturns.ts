import type { FastifyRequest, FastifyReply } from "fastify";
import { prepareExpiryReturns } from "../services/PharmacyExpiryReturnPreparationService.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { successResponse, errorResponse } from "../utilities/helpers.ts";
export async function getExpiryReturnPreparation(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try { return reply.send(successResponse(await prepareExpiryReturns(req))); }
  catch (error) { return reply.code(error instanceof CommandError ? error.statusCode : 503).send(errorResponse(error instanceof CommandError ? error.message : "Expiry return sources need review; no return has been recorded")); }
}
