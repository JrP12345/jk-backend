import type { FastifyReply, FastifyRequest } from "fastify";
import { listItcEntries, matchGstr2bJson, recordSampleItcReversal } from "../services/PharmacyItcService.ts";

export async function getPharmacyItc(req: FastifyRequest, reply: FastifyReply) {
  return reply.send({ success: true, data: await listItcEntries(req) });
}

export async function postSampleItcReversal(req: FastifyRequest, reply: FastifyReply) {
  return reply.code(201).send({ success: true, data: await recordSampleItcReversal(req) });
}

export async function postGstr2bMatch(req: FastifyRequest, reply: FastifyReply) {
  return reply.send({ success: true, data: await matchGstr2bJson(req) });
}
