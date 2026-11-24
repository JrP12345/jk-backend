import type { FastifyReply, FastifyRequest } from "fastify";
import { pharmacyCounterAvailability } from "../services/PharmacyCounterAvailabilityService.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { errorResponse, successResponse } from "../utilities/helpers.ts";

export async function getPharmacyCounterAvailability(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try { return reply.send(successResponse(await pharmacyCounterAvailability(req, (req.params as { locationId: string }).locationId))); }
  catch (failure) {
    return reply.code(failure instanceof CommandError ? failure.statusCode : 500).send(errorResponse(failure instanceof CommandError ? failure.message : "Counter availability could not be confirmed. Refresh before billing."));
  }
}
