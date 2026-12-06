import type { FastifyReply, FastifyRequest } from "fastify";
import { CommandError } from "../services/CommandReceiptService.ts";
import { IrpUpstreamError } from "../services/providers/IrpGspProvider.ts";
import { PharmacyInventoryError } from "../utilities/pharmacyInventory.ts";
import { errorResponse, successResponse } from "../utilities/helpers.ts";
import { quoteWholesaleSale, searchWholesaleCustomers, searchWholesaleProducts } from "../services/PharmacyWholesaleQuoteService.ts";
import { listRateContracts, upsertRateContract } from "../services/PharmacyRateContractService.ts";
import { getWholesaleInvoicePdfData, issueWholesaleSale, recoverWholesaleSale } from "../services/PharmacyWholesaleSaleService.ts";
import { PharmacySaveTimings } from "../services/PharmacySaveTimings.ts";
import {
  cancelCreditNoteIrn,
  cancelDocumentEwayBill,
  cancelFinancialNoteIrn,
  cancelWholesaleInvoiceIrn,
  complianceGatewaySettings,
  extendDocumentEwayBill,
  generateDocumentEwayBill,
  generateOrRecordCreditNoteIrn,
  generateOrRecordFinancialNoteIrn,
  generateOrRetryWholesaleIrn,
  getComplianceGatewayCapabilities,
  getComplianceGatewayStatus,
  getCreditNoteComplianceStatus,
  getCreditNoteNicEinvoiceJson,
  getDocumentNicEwbJson,
  getFinancialNoteComplianceStatus,
  getFinancialNoteNicEinvoiceJson,
  getWholesaleInvoiceNicEinvoiceJson,
  reconcileCreditNoteIrn,
  reconcileDocumentEwayBill,
  reconcileFinancialNoteIrn,
  reconcileWholesaleInvoiceIrn,
  recordManualDocumentEwayBill,
  recordManualWholesaleInvoiceIrn,
  resetComplianceGatewaySession,
  testComplianceGatewayConnection,
  updateDocumentEwayBillPartB,
} from "../services/PharmacyComplianceService.ts";
import { getWholesaleDispatchPdfData, updateDocumentDispatch } from "../services/PharmacyDispatchService.ts";
import {
  convertChallanToInvoice,
  getDeliveryChallan,
  getDeliveryChallanPdfData,
  issueDeliveryChallan,
  listDeliveryChallans,
  returnDeliveryChallan,
} from "../services/PharmacyDeliveryChallanService.ts";

function failure(reply: FastifyReply, error: unknown, req?: FastifyRequest, fallback?: string) {
  if (error instanceof CommandError || error instanceof PharmacyInventoryError) {
    return reply.code(error.statusCode).send(errorResponse(error.message, error instanceof CommandError ? error.details : undefined));
  }
  if (error instanceof IrpUpstreamError) {
    return reply.code(error.statusCode).send(errorResponse(error.message));
  }
  if ((error as { code?: number }).code === 11000) {
    return reply.code(409).send(errorResponse("Wholesale invoice source or reference conflicts; recover the original reference"));
  }
  req?.log.error({ errorName: error instanceof Error ? error.name : "Unknown", route: req?.routeOptions?.url }, "Pharmacy wholesale operation failed");
  return reply.code(500).send(errorResponse(fallback || "Wholesale operation could not be confirmed. Keep the same reference and check the result before retrying."));
}

export async function postWholesaleQuote(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    return reply.send(successResponse(await quoteWholesaleSale(req)));
  } catch (error) {
    return failure(reply, error, req);
  }
}

export async function postWholesaleInvoice(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  const started = performance.now();
  const timings = new PharmacySaveTimings();
  try {
    const saved = await issueWholesaleSale(req, timings);
    reply.header("Server-Timing", timings.header(performance.now() - started));
    return reply.code(201).send(successResponse(saved));
  } catch (error) {
    reply.header("Server-Timing", timings.header(performance.now() - started));
    return failure(reply, error, req, "Wholesale invoice could not be confirmed. Keep the same reference and check the result before another issue.");
  }
}

export async function getWholesaleOperation(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    return reply.send(
      successResponse(await recoverWholesaleSale(req, (req.query as { locationId?: string }).locationId, (req.params as { key: string }).key)),
    );
  } catch (error) {
    return failure(reply, error, req);
  }
}

export async function getWholesaleInvoicePdf(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const { filename, buffer } = await getWholesaleInvoicePdfData(req, (req.params as { id: string }).id);
    reply.header("Content-Type", "application/pdf");
    reply.header("Content-Disposition", `attachment; filename="${filename}"`);
    return reply.send(buffer);
  } catch (error) {
    return failure(reply, error, req);
  }
}

export async function getWholesaleProducts(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    return reply.send(successResponse(await searchWholesaleProducts(req)));
  } catch (error) {
    return failure(reply, error, req);
  }
}

export async function getWholesaleCustomers(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    return reply.send(successResponse(await searchWholesaleCustomers(req)));
  } catch (error) {
    return failure(reply, error, req);
  }
}

export function pharmacyComplianceGatewayController(write = false) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "no-store");
    try {
      return reply.send(successResponse(await complianceGatewaySettings(req, write)));
    } catch (error) {
      return failure(reply, error, req);
    }
  };
}

export async function getPharmacyComplianceGatewayCapabilities(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    return reply.send(successResponse(await getComplianceGatewayCapabilities(req)));
  } catch (error) {
    return failure(reply, error, req);
  }
}

export async function getPharmacyComplianceGatewayStatus(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    return reply.send(successResponse(await getComplianceGatewayStatus(req)));
  } catch (error) {
    return failure(reply, error, req);
  }
}

export async function postPharmacyComplianceGatewayTest(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    return reply.send(successResponse(await testComplianceGatewayConnection(req)));
  } catch (error) {
    return failure(reply, error, req);
  }
}

export async function postPharmacyComplianceGatewayResetSession(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    return reply.send(successResponse(await resetComplianceGatewaySession(req)));
  } catch (error) {
    return failure(reply, error, req);
  }
}

export function putWholesaleDispatch(targetKind: "invoice" | "challan") {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "no-store");
    try {
      return reply.send(successResponse(await updateDocumentDispatch(req, targetKind, (req.params as { id: string }).id)));
    } catch (error) {
      return failure(reply, error, req);
    }
  };
}

export async function getWholesaleDispatchPdf(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const type = (req.query as { type?: string }).type === "packing" ? "packing" : "dispatch";
    const { filename, buffer } = await getWholesaleDispatchPdfData(req, (req.params as { id: string }).id, type);
    reply.header("Content-Type", "application/pdf");
    reply.header("Content-Disposition", `attachment; filename="${filename}"`);
    return reply.send(buffer);
  } catch (error) {
    return failure(reply, error, req);
  }
}

export async function getWholesaleEinvoiceJson(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const { filename, payload } = await getWholesaleInvoiceNicEinvoiceJson(req, (req.params as { id: string }).id);
    if ((req.query as { download?: string }).download === "1") {
      reply.header("Content-Type", "application/json; charset=utf-8");
      reply.header("Content-Disposition", `attachment; filename="${filename}"`);
      return reply.send(JSON.stringify(payload, null, 2));
    }
    return reply.send(successResponse({ filename, payload }));
  } catch (error) {
    return failure(reply, error, req);
  }
}

export async function postWholesaleIrnGenerate(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    return reply.send(successResponse(await generateOrRetryWholesaleIrn(req, (req.params as { id: string }).id)));
  } catch (error) {
    return failure(reply, error, req);
  }
}

export async function postWholesaleIrnReconcile(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    return reply.send(successResponse(await reconcileWholesaleInvoiceIrn(req, (req.params as { id: string }).id)));
  } catch (error) {
    return failure(reply, error, req);
  }
}

export async function postWholesaleIrnManual(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    return reply.send(successResponse(await recordManualWholesaleInvoiceIrn(req, (req.params as { id: string }).id)));
  } catch (error) {
    return failure(reply, error, req);
  }
}

export async function postWholesaleIrnCancel(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    return reply.send(successResponse(await cancelWholesaleInvoiceIrn(req, (req.params as { id: string }).id)));
  } catch (error) {
    return failure(reply, error, req);
  }
}

export function getDocumentEwbJson(targetKind: "invoice" | "challan") {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "no-store");
    try {
      const { filename, payload } = await getDocumentNicEwbJson(req, targetKind, (req.params as { id: string }).id);
      if ((req.query as { download?: string }).download === "1") {
        reply.header("Content-Type", "application/json; charset=utf-8");
        reply.header("Content-Disposition", `attachment; filename="${filename}"`);
        return reply.send(JSON.stringify(payload, null, 2));
      }
      return reply.send(successResponse({ filename, payload }));
    } catch (error) {
      return failure(reply, error, req);
    }
  };
}

export function postDocumentEwbGenerate(targetKind: "invoice" | "challan") {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "no-store");
    try {
      return reply.send(successResponse(await generateDocumentEwayBill(req, targetKind, (req.params as { id: string }).id)));
    } catch (error) {
      return failure(reply, error, req);
    }
  };
}

export function postDocumentEwbReconcile(targetKind: "invoice" | "challan") {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "no-store");
    try {
      return reply.send(successResponse(await reconcileDocumentEwayBill(req, targetKind, (req.params as { id: string }).id)));
    } catch (error) {
      return failure(reply, error, req);
    }
  };
}

export function postDocumentEwbManual(targetKind: "invoice" | "challan") {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "no-store");
    try {
      return reply.send(successResponse(await recordManualDocumentEwayBill(req, targetKind, (req.params as { id: string }).id)));
    } catch (error) {
      return failure(reply, error, req);
    }
  };
}

export function postDocumentEwbPartB(targetKind: "invoice" | "challan") {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "no-store");
    try {
      return reply.send(successResponse(await updateDocumentEwayBillPartB(req, targetKind, (req.params as { id: string }).id)));
    } catch (error) {
      return failure(reply, error, req);
    }
  };
}

export function postDocumentEwbExtend(targetKind: "invoice" | "challan") {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "no-store");
    try {
      return reply.send(successResponse(await extendDocumentEwayBill(req, targetKind, (req.params as { id: string }).id)));
    } catch (error) {
      return failure(reply, error, req);
    }
  };
}

export function postDocumentEwbCancel(targetKind: "invoice" | "challan") {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "no-store");
    try {
      return reply.send(successResponse(await cancelDocumentEwayBill(req, targetKind, (req.params as { id: string }).id)));
    } catch (error) {
      return failure(reply, error, req);
    }
  };
}

export async function getCreditNoteCompliance(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    return reply.send(successResponse(await getCreditNoteComplianceStatus(req, (req.params as { id: string }).id)));
  } catch (error) {
    return failure(reply, error, req);
  }
}

export async function getCreditNoteEinvoiceJson(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const { filename, payload } = await getCreditNoteNicEinvoiceJson(req, (req.params as { id: string }).id);
    if ((req.query as { download?: string }).download === "1") {
      reply.header("Content-Type", "application/json; charset=utf-8");
      reply.header("Content-Disposition", `attachment; filename="${filename}"`);
      return reply.send(JSON.stringify(payload, null, 2));
    }
    return reply.send(successResponse({ filename, payload }));
  } catch (error) {
    return failure(reply, error, req);
  }
}

export function postCreditNoteIrn(manual: boolean) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "no-store");
    try {
      return reply.send(successResponse(await generateOrRecordCreditNoteIrn(req, (req.params as { id: string }).id, manual)));
    } catch (error) {
      return failure(reply, error, req);
    }
  };
}

export async function postCreditNoteIrnReconcile(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    return reply.send(successResponse(await reconcileCreditNoteIrn(req, (req.params as { id: string }).id)));
  } catch (error) {
    return failure(reply, error, req);
  }
}

export async function postCreditNoteIrnCancel(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    return reply.send(successResponse(await cancelCreditNoteIrn(req, (req.params as { id: string }).id)));
  } catch (error) {
    return failure(reply, error, req);
  }
}

export async function getFinancialNoteCompliance(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    return reply.send(successResponse(await getFinancialNoteComplianceStatus(req, (req.params as { id: string }).id)));
  } catch (error) {
    return failure(reply, error, req);
  }
}

export async function getFinancialNoteEinvoiceJson(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const { filename, payload } = await getFinancialNoteNicEinvoiceJson(req, (req.params as { id: string }).id);
    if ((req.query as { download?: string }).download === "1") {
      reply.header("Content-Type", "application/json; charset=utf-8");
      reply.header("Content-Disposition", `attachment; filename="${filename}"`);
      return reply.send(JSON.stringify(payload, null, 2));
    }
    return reply.send(successResponse({ filename, payload }));
  } catch (error) {
    return failure(reply, error, req);
  }
}

export function postFinancialNoteIrn(manual: boolean) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "no-store");
    try {
      return reply.send(successResponse(await generateOrRecordFinancialNoteIrn(req, (req.params as { id: string }).id, manual)));
    } catch (error) {
      return failure(reply, error, req);
    }
  };
}

export async function postFinancialNoteIrnReconcile(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    return reply.send(successResponse(await reconcileFinancialNoteIrn(req, (req.params as { id: string }).id)));
  } catch (error) {
    return failure(reply, error, req);
  }
}

export async function postFinancialNoteIrnCancel(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    return reply.send(successResponse(await cancelFinancialNoteIrn(req, (req.params as { id: string }).id)));
  } catch (error) {
    return failure(reply, error, req);
  }
}

export async function postDeliveryChallan(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    return reply.code(201).send(successResponse(await issueDeliveryChallan(req)));
  } catch (error) {
    return failure(reply, error, req);
  }
}

export async function getDeliveryChallanList(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    return reply.send(successResponse(await listDeliveryChallans(req)));
  } catch (error) {
    return failure(reply, error, req);
  }
}

export async function getDeliveryChallanDetail(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    return reply.send(successResponse(await getDeliveryChallan(req, (req.params as { id: string }).id)));
  } catch (error) {
    return failure(reply, error, req);
  }
}

export async function getDeliveryChallanPdf(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const { filename, buffer } = await getDeliveryChallanPdfData(req, (req.params as { id: string }).id);
    reply.header("Content-Type", "application/pdf");
    reply.header("Content-Disposition", `attachment; filename="${filename}"`);
    return reply.send(buffer);
  } catch (error) {
    return failure(reply, error, req);
  }
}

export async function postConvertChallan(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    return reply.code(201).send(successResponse(await convertChallanToInvoice(req, (req.params as { id: string }).id)));
  } catch (error) {
    return failure(reply, error, req);
  }
}

export async function postReturnChallan(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    return reply.code(201).send(successResponse(await returnDeliveryChallan(req, (req.params as { id: string }).id)));
  } catch (error) {
    return failure(reply, error, req);
  }
}

export async function getWholesaleRateContracts(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    return reply.send(successResponse(await listRateContracts(req)));
  } catch (error) {
    return failure(reply, error, req);
  }
}

export async function putWholesaleRateContract(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    return reply.send(successResponse(await upsertRateContract(req)));
  } catch (error) {
    return failure(reply, error, req);
  }
}
