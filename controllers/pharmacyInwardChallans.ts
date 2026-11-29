import type { FastifyReply, FastifyRequest } from "fastify";
import { CommandError } from "../services/CommandReceiptService.ts";
import { listInwardChallans, receiveInwardChallan, reconcileInwardChallanToPurchase } from "../services/PharmacyInwardChallanService.ts";
import { errorResponse, successResponse } from "../utilities/helpers.ts";
import { PharmacyInventoryError } from "../utilities/pharmacyInventory.ts";

function failure(reply: FastifyReply, error: unknown) {
  if (error instanceof CommandError || error instanceof PharmacyInventoryError) {
    return reply.code(error.statusCode).send(errorResponse(error.message));
  }
  if ((error as { code?: number }).code === 11000) {
    return reply.code(409).send(errorResponse("Inward challan number or request key already exists"));
  }
  return reply.code(500).send(errorResponse("Inward challan operation failed"));
}

export async function getInwardChallans(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    return reply.send(successResponse(await listInwardChallans(req)));
  } catch (err) {
    return failure(reply, err);
  }
}

export async function postInwardChallan(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const res = await receiveInwardChallan(req);
    return reply.code(res.replayed ? 200 : 201).send(successResponse(res));
  } catch (err) {
    return failure(reply, err);
  }
}

export async function postReconcileInwardChallan(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    return reply.send(successResponse(await reconcileInwardChallanToPurchase(req, (req.params as { id: string }).id)));
  } catch (err) {
    return failure(reply, err);
  }
}
