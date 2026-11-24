import type { FastifyRequest, FastifyReply } from "fastify";
import { attachPrescriptionFile, downloadPrescriptionAttachment, listPrescriptionAttachments, type PrescriptionFileSource } from "../services/PharmacyPrescriptionAttachmentService.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { successResponse, errorResponse } from "../utilities/helpers.ts";
export function prescriptionAttachmentController(action: "list" | "upload" | "download", sourceKind: PrescriptionFileSource = "outside") {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "no-store");
    try { return reply.code(action === "upload" ? 201 : 200).send(successResponse(await (action === "upload" ? attachPrescriptionFile(req, sourceKind) : action === "download" ? downloadPrescriptionAttachment(req, sourceKind) : listPrescriptionAttachments(req, sourceKind)))); }
    catch (error) { return reply.code(error instanceof CommandError ? error.statusCode : 503).send(errorResponse(error instanceof CommandError ? error.message : "File result could not be confirmed; retain the original file and reference")); }
  };
}
