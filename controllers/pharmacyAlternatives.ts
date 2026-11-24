import type { FastifyRequest, FastifyReply } from "fastify";
import { Medicine } from "../models/Medicine.ts";
import { purchaseScope } from "../services/PharmacyPurchaseDraftService.ts";
import { identifier, object } from "../schemas/pharmacyPurchases.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { COUNTER_PRODUCT_FIELDS, counterProduct } from "../utilities/pharmacyCounterProduct.ts";
import { successResponse, errorResponse } from "../utilities/helpers.ts";
const normalize = (value: unknown) => typeof value === "string" ? value.normalize("NFKC").toLowerCase().trim().replace(/\s+/g, " ") : "";
const literal = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export async function comparePharmacyAlternatives(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const query = object(req.query, ["locationId", "cursor", "organizationId", "organization_id"]), scope = await purchaseScope(req, query.locationId);
    const source = await Medicine.findOne({ _id: identifier((req.params as { id: string }).id), locationId: scope.locationId, deletedAt: null }).select(`${COUNTER_PRODUCT_FIELDS} category`).lean();
    if (!source) throw new CommandError(404, "Source medicine not found");
    if (!normalize(source.genericName) || !normalize(source.strength) || !source.unitDefinition?.baseUnit || !source.category) throw new CommandError(409, "Record the source generic name, explicit strength, dosage form and units before comparing medicines");
    // Bounded, literal identity candidates; no fuzzy clinical equivalence or automatic replacement.
    const candidates = await Medicine.find({ locationId: scope.locationId, deletedAt: null, _id: { $ne: source._id, ...(query.cursor ? { $gt: identifier(query.cursor) } : {}) }, genericName: { $regex: `^${literal(source.genericName)}$`, $options: "i" }, category: source.category }).select(`${COUNTER_PRODUCT_FIELDS} category`).sort({ _id: 1 }).limit(26).maxTimeMS(3000).lean();
    const page = candidates.slice(0, 25);
    const matches = page.filter(row => normalize(row.genericName) === normalize(source.genericName) && normalize(row.strength) === normalize(source.strength) && row.unitDefinition?.baseUnit === source.unitDefinition!.baseUnit);
    return reply.send(successResponse({ locationId: scope.locationId, source: { ...counterProduct(source), dosageForm: source.category }, items: matches.map(row => ({ ...counterProduct(row), dosageForm: row.category })), nextCursor: candidates.length > 25 ? String(page.at(-1)!._id) : null, basis: "Exact recorded generic name, strength, dosage form and base unit. Pharmacist review is required; these matches do not authorize a prescription change. Prices and available stock are rechecked when billing." }));
  } catch (error) { return reply.code(error instanceof CommandError ? error.statusCode : 503).send(errorResponse(error instanceof CommandError ? error.message : "Medicine comparison is unavailable")); }
}
