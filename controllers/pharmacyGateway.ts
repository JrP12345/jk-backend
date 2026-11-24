import type { FastifyRequest, FastifyReply } from "fastify";
import { merchantGatewaySettings, createPharmacyPaymentIntent, readPharmacyPaymentIntent, confirmPharmacyPayment, pharmacyPaymentWebhook, readPharmacySettlements } from "../services/PharmacyGatewayService.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { successResponse, errorResponse } from "../utilities/helpers.ts";
export const pharmacyGatewayController = (action: "settings" | "save" | "create" | "read" | "confirm" | "webhook" | "settlements") => async (req: FastifyRequest, reply: FastifyReply) => {
  reply.header("Cache-Control", "no-store");
  try { return reply.send(successResponse(await (action === "settings" || action === "save" ? merchantGatewaySettings(req, action === "save") : action === "create" ? createPharmacyPaymentIntent(req) : action === "read" ? readPharmacyPaymentIntent(req) : action === "confirm" ? confirmPharmacyPayment(req) : action === "settlements" ? readPharmacySettlements(req) : pharmacyPaymentWebhook(req)))); }
  catch (error) { return reply.code(error instanceof CommandError ? error.statusCode : 503).send(errorResponse(error instanceof CommandError ? error.message : "Online payment outcome is uncertain. Reconcile the original checkout before collecting again.")); }
};
