import type { FastifyRequest, FastifyReply } from "fastify";
import { beginInvoiceExtraction, readInvoiceExtraction } from "../services/PharmacyInvoiceExtractionService.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { successResponse, errorResponse } from "../utilities/helpers.ts";
export const invoiceExtractionController = (create = false) => async (req: FastifyRequest, reply: FastifyReply) => {
  reply.header("Cache-Control", "no-store");
  try { return reply.send(successResponse(await (create ? beginInvoiceExtraction(req) : readInvoiceExtraction(req)))); }
  catch (error) { return reply.code(error instanceof CommandError ? error.statusCode : 503).send(errorResponse(error instanceof CommandError ? error.message : "Extraction status could not be confirmed. Retain the original reference.")); }
};
