import type { FastifyRequest, FastifyReply } from "fastify";
import { prescriptionFileHistory, historicalFileDownload } from "../services/PharmacyFileHistoryService.ts";
import { readFileCustody, updateFileCustody, reconcileFileUploads, purgeFileBytes } from "../services/PharmacyFileCustodyService.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { successResponse, errorResponse } from "../utilities/helpers.ts";
const actions = { history: prescriptionFileHistory, download: historicalFileDownload, read: readFileCustody, update: updateFileCustody, reconcile: reconcileFileUploads, purge: purgeFileBytes };
export function pharmacyFileRecordController(action: keyof typeof actions) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "no-store");
    try { return reply.send(successResponse(await actions[action](req))); }
    catch (error) { return reply.code(error instanceof CommandError ? error.statusCode : 503).send(errorResponse(error instanceof CommandError ? error.message : "File record outcome needs review. Keep the original reference and reload the record.")); }
  };
}
