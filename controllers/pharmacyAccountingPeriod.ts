import type { FastifyReply, FastifyRequest } from "fastify";
import { CommandError, commandHash } from "../services/CommandReceiptService.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { object, text } from "../schemas/pharmacyPurchases.ts";
import { purchaseScope } from "../services/PharmacyPurchaseDraftService.ts";
import {
  closeAccountingPeriod,
  closeFinancialYearAndCarryForward,
  exportGstr3bPreparationJson,
  getGstAndFinanceReconciliation,
  getGstr3bPreparation,
  listAccountingPeriods,
  recordStatutoryFilingAcknowledgement,
  reopenAccountingPeriod,
} from "../services/PharmacyAccountingPeriodService.ts";
import { buildGstr3bJournalTallyXml } from "../utilities/pharmacyAccountingExport.ts";
import { successResponse, errorResponse } from "../utilities/helpers.ts";

function failure(reply: FastifyReply, error: unknown) {
  if (error instanceof CommandError) {
    return reply.code(error.statusCode).send(errorResponse(error.message));
  }
  if ((error as { code?: number })?.code === 11000) {
    return reply.code(409).send(errorResponse("Accounting period record conflict; refresh and try again"));
  }
  reply.request?.log?.error?.(
    {
      err: error,
      errMessage: error instanceof Error ? error.message : String(error),
      errCode: (error as any)?.code,
      errCodeName: (error as any)?.codeName,
    },
    "Accounting period request failed",
  );
  return reply.code(500).send(errorResponse("Accounting period operation failed; refresh and try again"));
}

export async function getGstr3bPrep(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const q = object(req.query, ["locationId", "periodKey", "startDate", "endDate", "organizationId", "organization_id"]);
    const scope = await purchaseScope(req, q.locationId);
    const data = await getGstr3bPreparation(scope, {
      periodKey: typeof q.periodKey === "string" ? q.periodKey : undefined,
      startDate: typeof q.startDate === "string" ? q.startDate : undefined,
      endDate: typeof q.endDate === "string" ? q.endDate : undefined,
    });
    return reply.send(successResponse(data));
  } catch (error) {
    return failure(reply, error);
  }
}

export async function postGstr3bJsonExport(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const body = object(req.body, ["locationId", "periodKey", "startDate", "endDate", "organizationId", "organization_id"]);
    const scope = await purchaseScope(req, body.locationId);
    const exported = await exportGstr3bPreparationJson(scope, {
      periodKey: typeof body.periodKey === "string" ? body.periodKey : undefined,
      startDate: typeof body.startDate === "string" ? body.startDate : undefined,
      endDate: typeof body.endDate === "string" ? body.endDate : undefined,
    });
    await AuditLog.create({
      organizationId: scope.organizationId,
      userId: scope.actorId,
      action: "PHARMACY_GSTR3B_WORKSHEET_EXPORTED",
      category: "ADMIN",
      targetModel: "Location",
      targetId: scope.locationId,
      details: {
        filename: exported.filename,
        periodKey: body.periodKey,
        digest: commandHash(exported.data),
      },
    });
    return reply
      .header("Content-Type", "application/json; charset=utf-8")
      .header("Content-Disposition", `attachment; filename="${exported.filename}"`)
      .send(JSON.stringify(exported.data, null, 2));
  } catch (error) {
    return failure(reply, error);
  }
}

export async function postGstr3bTallyExport(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const body = object(req.body, [
      "locationId",
      "periodKey",
      "startDate",
      "endDate",
      "companyName",
      "ledgers",
      "organizationId",
      "organization_id",
    ]);
    const scope = await purchaseScope(req, body.locationId);
    const prep = await getGstr3bPreparation(scope, {
      periodKey: typeof body.periodKey === "string" ? body.periodKey : undefined,
      startDate: typeof body.startDate === "string" ? body.startDate : undefined,
      endDate: typeof body.endDate === "string" ? body.endDate : undefined,
    });
    const rawLedgers = (body.ledgers && typeof body.ledgers === "object" ? body.ledgers : {}) as Record<string, unknown>;
    const str = (k: string, def: string) => (typeof rawLedgers[k] === "string" && rawLedgers[k] ? String(rawLedgers[k]).trim() : def);
    const xmlDoc = buildGstr3bJournalTallyXml({
      locationId: scope.locationId,
      periodKey: prep.periodKey || prep.endDate.slice(0, 7),
      endDate: prep.endDate,
      companyName: typeof body.companyName === "string" && body.companyName.trim() ? body.companyName.trim() : undefined,
      ledgers: {
        outputIgst: str("outputIgst", "Output IGST"),
        outputCgst: str("outputCgst", "Output CGST"),
        outputSgst: str("outputSgst", "Output SGST"),
        inputIgst: str("inputIgst", "Input IGST"),
        inputCgst: str("inputCgst", "Input CGST"),
        inputSgst: str("inputSgst", "Input SGST"),
        gstCashPayable: str("gstCashPayable", "Electronic Cash Ledger GST Payable"),
      },
      setOff: prep.gstr3b.table6_1,
    });
    const periodLabel = prep.periodKey || prep.endDate;
    return reply
      .header("Content-Type", "application/xml; charset=utf-8")
      .header("Content-Disposition", `attachment; filename="pharmacy-gstr3b-${periodLabel}-tally.xml"`)
      .send(xmlDoc);
  } catch (error) {
    return failure(reply, error);
  }
}

export async function getGstReconciliation(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const q = object(req.query, ["locationId", "periodKey", "startDate", "endDate", "organizationId", "organization_id"]);
    const scope = await purchaseScope(req, q.locationId);
    const data = await getGstAndFinanceReconciliation(scope, {
      periodKey: typeof q.periodKey === "string" ? q.periodKey : undefined,
      startDate: typeof q.startDate === "string" ? q.startDate : undefined,
      endDate: typeof q.endDate === "string" ? q.endDate : undefined,
    });
    return reply.send(successResponse(data));
  } catch (error) {
    return failure(reply, error);
  }
}

export async function getAccountingPeriods(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const q = object(req.query, ["locationId", "organizationId", "organization_id"]);
    const scope = await purchaseScope(req, q.locationId);
    const rows = await listAccountingPeriods(scope);
    return reply.send(successResponse({ locationId: scope.locationId, periods: rows }));
  } catch (error) {
    return failure(reply, error);
  }
}

export async function postCloseAccountingPeriod(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const body = object(req.body, ["locationId", "periodKey", "notes", "organizationId", "organization_id"]);
    const scope = await purchaseScope(req, body.locationId);
    const closed = await closeAccountingPeriod(scope, {
      periodKey: text(body.periodKey, "period key (YYYY-MM)", 6, 16),
      notes: typeof body.notes === "string" ? body.notes : undefined,
    });
    return reply.code(201).send(successResponse(closed, `Accounting period ${closed.periodKey} closed and locked`));
  } catch (error) {
    return failure(reply, error);
  }
}

export async function postReopenAccountingPeriod(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const params = req.params as { periodKey: string };
    const body = object(req.body, [
      "locationId",
      "periodType",
      "authorizedBy",
      "authorizationReference",
      "reason",
      "organizationId",
      "organization_id",
    ]);
    const scope = await purchaseScope(req, body.locationId);
    const reopened = await reopenAccountingPeriod(scope, {
      periodKey: params.periodKey,
      periodType: body.periodType === "financial_year" ? "financial_year" : "gst_month",
      authorizedBy: text(body.authorizedBy, "authorized approver name", 2, 120),
      authorizationReference: text(body.authorizationReference, "authorization reference", 3, 120),
      reason: text(body.reason, "reopening reason", 8, 500),
    });
    return reply.send(successResponse(reopened, `Accounting period ${reopened.periodKey} reopened with audit trail`));
  } catch (error) {
    return failure(reply, error);
  }
}

export async function postRecordFilingAck(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const params = req.params as { periodKey: string };
    const body = object(req.body, ["locationId", "acknowledgementNumber", "filedAt", "notes", "organizationId", "organization_id"]);
    const scope = await purchaseScope(req, body.locationId);
    const saved = await recordStatutoryFilingAcknowledgement(scope, {
      periodKey: params.periodKey,
      acknowledgementNumber: text(body.acknowledgementNumber, "GSTN acknowledgement reference", 4, 80),
      filedAt: typeof body.filedAt === "string" ? body.filedAt : undefined,
      notes: typeof body.notes === "string" ? body.notes : undefined,
    });
    return reply.send(successResponse(saved, `Recorded GSTN portal acknowledgement for ${saved.periodKey}`));
  } catch (error) {
    return failure(reply, error);
  }
}

export async function postFyCloseAndCarryForward(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const body = object(req.body, ["locationId", "financialYear", "nextFinancialYear", "dryRun", "organizationId", "organization_id"]);
    const scope = await purchaseScope(req, body.locationId);
    const result = await closeFinancialYearAndCarryForward(scope, {
      financialYear: text(body.financialYear, "financial year (YYYY-YY)", 6, 16),
      nextFinancialYear: typeof body.nextFinancialYear === "string" && body.nextFinancialYear ? body.nextFinancialYear : undefined,
      dryRun: Boolean(body.dryRun),
    });
    return reply.send(
      successResponse(
        result,
        result.dryRun
          ? `FY ${result.closingFinancialYear} carry-forward preview generated`
          : `FY ${result.closingFinancialYear} closed and opening balances carried forward to FY ${result.openingFinancialYear}`,
      ),
    );
  } catch (error) {
    return failure(reply, error);
  }
}
