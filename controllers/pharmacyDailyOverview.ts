import type { FastifyRequest, FastifyReply } from "fastify";
import { pharmacyDailyOverview } from "../services/PharmacyDailyOverviewService.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { errorResponse, successResponse } from "../utilities/helpers.ts";

export async function getPharmacyDailyOverview(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try { return reply.send(successResponse(await pharmacyDailyOverview(req))); }
  catch (error) {
    if (!(error instanceof CommandError)) req.log.error({ err: error }, "Pharmacy daily overview failed");
    return reply.code(error instanceof CommandError ? error.statusCode : 500).send(errorResponse(error instanceof CommandError ? error.message : "Daily overview could not be confirmed. Refresh before relying on these totals."));
  }
}
