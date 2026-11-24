import type { FastifyRequest, FastifyReply } from "fastify";
import { requestPharmacyReportExport, readPharmacyReportExport, downloadPharmacyReportExport } from "../services/PharmacyReportExportService.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { successResponse, errorResponse } from "../utilities/helpers.ts";
export const reportExportController = (action: "request" | "read" | "download") => async (req: FastifyRequest, reply: FastifyReply) => {
  reply.header("Cache-Control", "no-store");
  try {
    if (action === "download") { const result = await downloadPharmacyReportExport(req); return reply.header("Content-Type", "text/csv; charset=utf-8").header("Content-Disposition", `attachment; filename="pharmacy-${result.kind}-prepared.csv"`).header("X-Report-Digest", result.digest).send(result.bytes); }
    return reply.send(successResponse(await (action === "request" ? requestPharmacyReportExport(req) : readPharmacyReportExport(req))));
  } catch (error) { return reply.code(error instanceof CommandError ? error.statusCode : 503).send(errorResponse(error instanceof CommandError ? error.message : "Report export outcome could not be confirmed. Check the original request reference.")); }
};
