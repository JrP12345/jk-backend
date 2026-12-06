import type { FastifyReply, FastifyRequest } from "fastify";
import { CommandError } from "../services/CommandReceiptService.ts";
import { errorResponse, successResponse } from "../utilities/helpers.ts";
import { updatePartyWhatsAppConsent } from "../services/PharmacyCommunicationPolicy.ts";
import {
  sendDeliveryChallanWhatsApp,
  sendPurchaseOrderWhatsApp,
  sendRetailInvoiceWhatsApp,
  sendWholesaleInvoiceWhatsApp,
} from "../services/PharmacyDocumentShareService.ts";

export const pharmacyDocumentShareController =
  (kind: "retail" | "wholesale" | "challan" | "purchase_order" | "party_consent") =>
  async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "no-store");
    try {
      const id = (req.params as { id: string }).id;
      const result =
        kind === "retail"
          ? await sendRetailInvoiceWhatsApp(req, id)
          : kind === "wholesale"
            ? await sendWholesaleInvoiceWhatsApp(req, id)
            : kind === "challan"
              ? await sendDeliveryChallanWhatsApp(req, id)
              : kind === "purchase_order"
                ? await sendPurchaseOrderWhatsApp(req, id)
                : await updatePartyWhatsAppConsent(req, id);
      return reply.send(successResponse(result));
    } catch (error) {
      const status = error instanceof CommandError ? error.statusCode : 500;
      const msg = error instanceof CommandError ? error.message : "WhatsApp share could not be queued.";
      return reply.code(status).send(errorResponse(msg));
    }
  };
