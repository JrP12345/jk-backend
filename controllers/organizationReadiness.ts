import type { FastifyReply, FastifyRequest } from "fastify";
import { readOrganizationReadiness } from "../services/OrganizationReadinessService.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { errorResponse, successResponse } from "../utilities/helpers.ts";
import { safeError } from "../utilities/safeError.ts";

export async function getOrganizationReadiness(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const { locationId } = req.params as { locationId: string };
    return reply.send(successResponse(await readOrganizationReadiness(req, locationId)));
  } catch (error) {
    if (error instanceof CommandError) return reply.code(error.statusCode).send(errorResponse(error.message));
    req.log.error({ error: safeError(error) }, "Unable to verify organization readiness");
    return reply.code(500).send(errorResponse("Unable to verify branch readiness. Try again."));
  }
}
