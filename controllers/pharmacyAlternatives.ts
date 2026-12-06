import type { FastifyRequest, FastifyReply } from "fastify";
import { Medicine } from "../models/Medicine.ts";
import { purchaseScope } from "../services/PharmacyPurchaseDraftService.ts";
import { identifier, object } from "../schemas/pharmacyPurchases.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { COUNTER_PRODUCT_FIELDS, counterProduct } from "../utilities/pharmacyCounterProduct.ts";
import { medicineSearchAnchor, normalizeMedicineSearch } from "../utilities/medicineSearchIndex.ts";
import { successResponse, errorResponse } from "../utilities/helpers.ts";

const normalize = (value: unknown) => typeof value === "string" ? value.normalize("NFKC").toLowerCase().trim().replace(/\s+/g, " ") : "";
const literal = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export async function comparePharmacyAlternatives(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const query = object(req.query, ["locationId", "cursor", "organizationId", "organization_id"]), scope = await purchaseScope(req, query.locationId);
    const source = await Medicine.findOne({ _id: identifier((req.params as { id: string }).id), locationId: scope.locationId, deletedAt: null }).select(`${COUNTER_PRODUCT_FIELDS} category`).lean();
    if (!source) throw new CommandError(404, "Source medicine not found");
    if (!normalize(source.genericName) || !normalize(source.strength) || !source.unitDefinition?.baseUnit || !source.category) {
      throw new CommandError(409, "Record the source generic name, explicit strength, dosage form and units before comparing medicines");
    }
    const targetGeneric = normalizeMedicineSearch(source.genericName);
    const matches: any[] = [];
    let scanAfter = query.cursor ? identifier(query.cursor) : null;
    let hasMoreCandidates = false;
    // Bounded indexed cursor scan over normalized generic name to avoid empty filtered pages.
    for (let round = 0; round < 5 && matches.length < 25; round++) {
      const candidates = await Medicine.find({
        locationId: scope.locationId,
        deletedAt: null,
        _id: { $ne: source._id, ...(scanAfter ? { $gt: scanAfter } : {}) },
        "searchIndex.genericName.grams": medicineSearchAnchor(targetGeneric.replace(/-/g, "") || targetGeneric),
        "searchIndex.genericName.value": new RegExp(`^${literal(targetGeneric)}$`),
        category: source.category,
        "unitDefinition.baseUnit": source.unitDefinition.baseUnit,
      })
        .select(`${COUNTER_PRODUCT_FIELDS} category`)
        .sort({ _id: 1 })
        .limit(26)
        .maxTimeMS(3000)
        .lean();
      if (!candidates.length) {
        hasMoreCandidates = false;
        break;
      }
      const batch = candidates.slice(0, 25);
      for (const row of batch) {
        if (normalize(row.strength) === normalize(source.strength)) {
          matches.push(row);
          if (matches.length === 25) {
            scanAfter = String(row._id);
            hasMoreCandidates = candidates.length > 25 || batch.indexOf(row) < batch.length - 1;
            break;
          }
        }
      }
      if (matches.length === 25) break;
      scanAfter = String(batch.at(-1)!._id);
      hasMoreCandidates = candidates.length > 25;
      if (!hasMoreCandidates) break;
    }
    return reply.send(successResponse({
      locationId: scope.locationId,
      source: { ...counterProduct(source), dosageForm: source.category },
      items: matches.map(row => ({ ...counterProduct(row), dosageForm: row.category })),
      nextCursor: hasMoreCandidates && scanAfter ? scanAfter : null,
      basis: "Exact recorded generic name, strength, dosage form and base unit (Rule 65(11A) read-only comparison). Pharmacist review is required; these matches do not authorize a prescription substitution. Prices and available stock are rechecked when billing.",
    }));
  } catch (error) {
    return reply.code(error instanceof CommandError ? error.statusCode : 503).send(errorResponse(error instanceof CommandError ? error.message : "Medicine comparison is unavailable"));
  }
}
