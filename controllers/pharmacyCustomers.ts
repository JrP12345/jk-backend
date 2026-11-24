import type { FastifyRequest, FastifyReply } from "fastify";
import { savePharmacyParty } from "../services/PharmacyPurchaseDraftService.ts";
import { object, text, identifier } from "../schemas/pharmacyPurchases.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { successResponse, errorResponse } from "../utilities/helpers.ts";

/** A narrow retail creation boundary; supplier/GST/branch-sharing edits stay in Purchases. */
export async function createCounterCustomer(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const input = object(req.body, ["locationId", "name", "address", "phone", "createSeparateConfirmed"]);
    if (input.createSeparateConfirmed !== undefined && typeof input.createSeparateConfirmed !== "boolean") throw new CommandError(400, "Confirm a separate customer explicitly");
    const locationId = identifier(input.locationId), name = text(input.name, "customer name", 2, 200), address = text(input.address, "customer address", 3, 500);
    let phone = input.phone ? text(input.phone, "customer phone", 7, 30).replace(/[\s()+.-]/g, "") : "";
    if (phone.length === 12 && phone.startsWith("91")) phone = phone.slice(2);
    if (phone && !/^\d{10}$/.test(phone)) throw new CommandError(400, "Enter a 10-digit Indian phone number, optionally with +91");
    const original = req.body;
    try {
      req.body = { locationId, locationIds: [locationId], name, address, phone, email: "", kinds: ["customer"], gstRegistration: "unregistered", archived: false };
      const saved = await savePharmacyParty(req, undefined, { createSeparateConfirmed: input.createSeparateConfirmed === true });
      return reply.code(201).send(successResponse({ id: String(saved._id), name: saved.name, address: saved.address, phone: saved.phone, revision: saved.revision }));
    } finally { req.body = original; }
  } catch (error) {
    if (error instanceof CommandError) return reply.code(error.statusCode).send(errorResponse(error.message, error.details));
    return reply.code(500).send(errorResponse("Customer creation could not be confirmed. Keep the same reference and retry before creating another customer."));
  }
}
