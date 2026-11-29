import type { FastifyReply, FastifyRequest } from "fastify";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { identifier, object, text } from "../schemas/pharmacyPurchases.ts";

export async function recordColdChainExcursion(req: FastifyRequest, reply: FastifyReply) {
  const { batchId } = req.params as { batchId: string };
  const id = identifier(batchId);
  const input = object(req.body, [
    "locationId",
    "temperatureCelsius",
    "minAllowedCelsius",
    "maxAllowedCelsius",
    "notes",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, input.locationId);
  const temp = Number(input.temperatureCelsius);
  const minAllowed = Number(input.minAllowedCelsius ?? 2);
  const maxAllowed = Number(input.maxAllowedCelsius ?? 8);
  if (!Number.isFinite(temp) || !Number.isFinite(minAllowed) || !Number.isFinite(maxAllowed) || minAllowed > maxAllowed) {
    throw new CommandError(400, "Valid cold-chain temperature and allowed range are required");
  }
  const notes = typeof input.notes === "string" && input.notes.trim() ? text(input.notes, "excursion notes", 2, 240) : undefined;
  const outOfRange = temp < minAllowed || temp > maxAllowed;

  const updated = await withTransaction(async session => {
    if (!session) throw new CommandError(503, "Cold-chain audit requires transaction support");
    const entry = {
      recordedAt: new Date(),
      recordedTempC: temp,
      minTempC: minAllowed,
      maxTempC: maxAllowed,
      outOfRange,
      recordedBy: scope.actorId,
      notes: notes || (outOfRange ? `Out-of-range excursion (${temp}°C)` : `In-range check (${temp}°C)`),
    };
    const update: Record<string, unknown> = {
      $push: { coldChainExcursions: entry },
    };
    if (outOfRange) {
      update.$set = {
        status: "quarantined",
        quarantineReason: `Cold-chain excursion (${temp}°C outside ${minAllowed}–${maxAllowed}°C)`,
        quarantinedAt: new Date(),
      };
    }
    const batch = await MedicineBatch.findOneAndUpdate(
      { _id: id, organizationId: scope.organizationId, locationId: scope.locationId },
      update,
      { session, returnDocument: "after" },
    );
    if (!batch) throw new CommandError(404, "Batch not found at this branch");
    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: outOfRange ? "PHARMACY_COLD_CHAIN_QUARANTINE" : "PHARMACY_COLD_CHAIN_LOG",
        category: "ADMIN",
        targetModel: "MedicineBatch",
        targetId: batch._id,
        details: { temp, minAllowed, maxAllowed, outOfRange, notes },
      },
      session,
    );
    return batch;
  });

  return reply.send({
    success: true,
    data: {
      batchId: String(updated._id),
      status: updated.status,
      outOfRange,
      excursionsCount: updated.coldChainExcursions?.length || 0,
    },
  });
}
