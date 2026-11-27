import type { FastifyReply, FastifyRequest } from "fastify";
import { publicMedicinePage, readStorefrontSettings, saveStorefrontSettings } from "../services/PharmacyStorefrontService.ts";
import { requestPublicPickup, readPublicPickup, readPublicPickupAttachment, pickupPage, scanPickup, readStaffPickupAttachment, transitionPickup } from "../services/PharmacyPickupService.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { errorResponse, successResponse } from "../utilities/helpers.ts";

function endpoint(work: (req: FastifyRequest) => Promise<unknown>, status = 200) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer");
    try { return reply.code(status).send(successResponse(await work(req))); }
    catch (failure) {
      if (failure instanceof CommandError) return reply.code(failure.statusCode).send(errorResponse(failure.message));
      if ((failure as { code?: number }).code === 11000) return reply.code(409).send(errorResponse("This ticket or bill is already linked. Check the original pickup before trying again"));
      req.log.error({ err: failure instanceof Error ? failure.name : "Unknown" }, "Pharmacy pickup operation failed");
      return reply.code(500).send(errorResponse("The pickup operation could not be confirmed. Keep the same reference and check again"));
    }
  };
}
function streamAttachment(work: (req: FastifyRequest) => Promise<{ bytes: Buffer; contentType: string; name: string; download: boolean }>) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "private, no-store").header("Referrer-Policy", "no-referrer").header("X-Content-Type-Options", "nosniff");
    try {
      const { bytes, contentType, name, download } = await work(req);
      const safeName = name.replace(/["\\\r\n;]/g, "_").slice(0, 120) || "attachment";
      reply.header("Content-Type", contentType).header("Content-Disposition", `${download ? "attachment" : "inline"}; filename="${safeName}"`);
      return reply.code(200).send(bytes);
    } catch (failure) {
      if (failure instanceof CommandError) return reply.code(failure.statusCode).send(errorResponse(failure.message));
      req.log.error({ err: failure instanceof Error ? failure.name : "Unknown" }, "Pharmacy pickup attachment retrieval failed");
      return reply.code(503).send(errorResponse("Attachment could not be loaded right now"));
    }
  };
}
export const getPublicMedicines = endpoint(publicMedicinePage);
export const createPublicPickup = endpoint(requestPublicPickup, 201);
export const getPublicPickup = endpoint(readPublicPickup);
export const getPublicPickupAttachment = streamAttachment(readPublicPickupAttachment);
export const getPickupQueue = endpoint(pickupPage);
export const resolvePickupTicket = endpoint(scanPickup);
export const getStaffPickupAttachment = streamAttachment(readStaffPickupAttachment);
export const updatePickup = endpoint(transitionPickup);
export const getStorefront = endpoint(readStorefrontSettings);
export const updateStorefront = endpoint(saveStorefrontSettings);
