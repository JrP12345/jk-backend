import type { FastifyReply, FastifyRequest } from "fastify";
import { errorResponse, successResponse } from "../utilities/helpers.ts";
import { PharmacyInventoryError } from "../utilities/pharmacyInventory.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import {
  closePharmacyRecall,
  dispatchRecallNotifications,
  initiateClosedLoopRecall,
  listPharmacyRecalls,
  readPharmacyRecall,
  recordRecallDisposition,
} from "../services/PharmacyRecallService.ts";

export const pharmacyRecallController =
  (kind: "list" | "read" | "initiate" | "notify" | "dispose" | "close") =>
  async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "no-store");
    try {
      const { id } = req.params as { id: string };
      let data: unknown;
      if (kind === "list") data = await listPharmacyRecalls(req);
      else if (kind === "read") data = await readPharmacyRecall(req, id);
      else if (kind === "initiate") data = await initiateClosedLoopRecall(req);
      else if (kind === "notify") data = await dispatchRecallNotifications(req, id);
      else if (kind === "dispose") data = await recordRecallDisposition(req, id);
      else data = await closePharmacyRecall(req, id);
      return reply.code(kind === "initiate" ? 201 : 200).send(successResponse(data));
    } catch (error) {
      const known = error instanceof CommandError || error instanceof PharmacyInventoryError;
      if (!known) req.log.error({ err: error }, "Pharmacy recall operation failed");
      return reply
        .code(known ? error.statusCode : 500)
        .send(errorResponse(known ? error.message : "Recall operation could not be completed"));
    }
  };
