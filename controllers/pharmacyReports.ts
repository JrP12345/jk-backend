import type { FastifyReply, FastifyRequest } from "fastify";
import { CommandError, commandHash } from "../services/CommandReceiptService.ts";
import { reportCatalogue, readPharmacyReport, pharmacyReportCsv, exportPharmacyGstr1JsonReport } from "../services/PharmacyReportService.ts";
import { successResponse, errorResponse } from "../utilities/helpers.ts";
import { accountingExportOptions, accountingLedgers, pharmacyTallyXml } from "../utilities/pharmacyAccountingExport.ts";
import { object } from "../schemas/pharmacyPurchases.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { purchaseScope } from "../services/PharmacyPurchaseDraftService.ts";

function failure(reply: FastifyReply, error: unknown) {
  if (error instanceof CommandError) return reply.code(error.statusCode).send(errorResponse(error.message));
  if ((error as { code?: number }).code === 50) return reply.code(409).send(errorResponse("Report exceeded its query budget; narrow the period or page size"));
  return reply.code(500).send(errorResponse("The report could not be confirmed. Refresh the source and try again."));
}

export async function getPharmacyReportCatalogue(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try { return reply.send(successResponse(await reportCatalogue(req, (req.query as { locationId?: string }).locationId))); } catch (error) { return failure(reply, error); }
}

export async function exportPharmacyAccounting(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const body = object(req.body, ["filters", "ledgers", "options"]), ledgers = accountingLedgers(body.ledgers);
    const options = accountingExportOptions(body.options, ledgers);
    req.query = body.filters;
    const page = await readPharmacyReport(req, (req.params as { kind: string }).kind, true, false, true);
    const document = pharmacyTallyXml(page, ledgers, options);
    const scope = await purchaseScope(req, page.locationId);
    await AuditLog.create({
      organizationId: scope.organizationId,
      userId: scope.actorId,
      action: "PHARMACY_ACCOUNTING_EXPORTED",
      category: "ADMIN",
      targetModel: "Location",
      targetId: page.locationId,
      details: {
        kind: page.kind,
        reportDigest: page.digest,
        ledgerMappingDigest: commandHash({ ledgers, options }),
        documentDigest: commandHash(document),
        rowCount: page.rows.length,
      },
    });
    return reply.header("Content-Type", "application/xml; charset=utf-8").header("Content-Disposition", `attachment; filename="pharmacy-${page.kind}-${page.endDate}-tally.xml"`).header("X-Report-Digest", page.digest).send(document);
  } catch (error) { return failure(reply, error); }
}

export async function exportPharmacyGstr1Json(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const body = object(req.body, ["kind", "filters"]);
    if (typeof body.kind !== "string") throw new CommandError(400, "Specify reviewed report kind for GSTR-1 JSON export");
    req.query = body.filters;
    const result = await exportPharmacyGstr1JsonReport(req, body.kind);
    return reply
      .header("Content-Type", "application/json; charset=utf-8")
      .header("Content-Disposition", `attachment; filename="GSTR1_${result.payload.gstin}_${result.payload.fp}.json"`)
      .header("X-Report-Digest", result.digest)
      .send(JSON.stringify(result.payload, null, 2));
  } catch (error) {
    return failure(reply, error);
  }
}

export const getPharmacyReport = (exporting = false, basicAlert = false, complete = false) => async (req: FastifyRequest, reply: FastifyReply) => {
  reply.header("Cache-Control", "no-store");
  try {
    const page = await readPharmacyReport(req, (req.params as { kind: string }).kind, exporting, basicAlert, complete);
    if (!exporting) return reply.send(successResponse(page));
    return reply.header("Content-Type", "text/csv; charset=utf-8").header("Content-Disposition", `attachment; filename="pharmacy-${page.kind}-${page.endDate}.csv"`).header("X-Report-Digest", page.digest).send(pharmacyReportCsv(page));
  } catch (error) { return failure(reply, error); }
};
