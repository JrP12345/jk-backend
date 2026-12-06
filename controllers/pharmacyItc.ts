import type { FastifyReply, FastifyRequest } from "fastify";
import { CommandError } from "../services/CommandReceiptService.ts";
import {
  listItcEntries,
  listRule37OverduePurchases,
  matchGstr2bJson,
  recordItcAdjustment,
  recordSampleItcReversal,
} from "../services/PharmacyItcService.ts";
import { errorResponse, successResponse } from "../utilities/helpers.ts";

function failure(reply: FastifyReply, error: unknown) {
  if (error instanceof CommandError) return reply.code(error.statusCode).send(errorResponse(error.message));
  reply.request?.log?.error?.({ err: error }, "Pharmacy ITC request failed");
  return reply.code(500).send(errorResponse("ITC operation could not be completed"));
}

export async function getPharmacyItc(req: FastifyRequest, reply: FastifyReply) {
  try {
    return reply.send(successResponse(await listItcEntries(req)));
  } catch (error) {
    return failure(reply, error);
  }
}

export async function postSampleItcReversal(req: FastifyRequest, reply: FastifyReply) {
  try {
    return reply.code(201).send(successResponse(await recordSampleItcReversal(req)));
  } catch (error) {
    return failure(reply, error);
  }
}

export async function postGstr2bMatch(req: FastifyRequest, reply: FastifyReply) {
  try {
    return reply.send(successResponse(await matchGstr2bJson(req)));
  } catch (error) {
    return failure(reply, error);
  }
}

export async function getRule37Monitor(req: FastifyRequest, reply: FastifyReply) {
  try {
    return reply.send(successResponse(await listRule37OverduePurchases(req)));
  } catch (error) {
    return failure(reply, error);
  }
}

export async function postItcAdjustment(req: FastifyRequest, reply: FastifyReply) {
  try {
    return reply.code(201).send(successResponse(await recordItcAdjustment(req)));
  } catch (error) {
    return failure(reply, error);
  }
}
