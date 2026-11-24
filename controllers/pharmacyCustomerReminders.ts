import type { FastifyRequest, FastifyReply } from "fastify";
import { listCustomerReminders, scheduleCustomerReminder, cancelCustomerReminder, recoverCustomerReminder } from "../services/PharmacyCustomerReminderService.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { successResponse, errorResponse } from "../utilities/helpers.ts";
export const customerReminderController = (action: "list" | "schedule" | "cancel" | "recover") => async (req: FastifyRequest, reply: FastifyReply) => {
  reply.header("Cache-Control", "no-store");
  try { return reply.send(successResponse(await (action === "list" ? listCustomerReminders(req) : action === "schedule" ? scheduleCustomerReminder(req) : action === "recover" ? recoverCustomerReminder(req) : cancelCustomerReminder(req)))); }
  catch (error) { return reply.code(error instanceof CommandError ? error.statusCode : 503).send(errorResponse(error instanceof CommandError ? error.message : "Reminder outcome could not be confirmed. Keep the same request reference.")); }
};
