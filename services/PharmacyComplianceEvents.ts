import { eventBus } from "../events/eventBus.ts";
import type { DomainEventPayload } from "../events/types.ts";
import { processQueuedEinvoiceJob } from "./PharmacyComplianceService.ts";

eventBus.subscribe("pharmacy.einvoice.generate", async (event: DomainEventPayload) => {
  const meta = event.metadata;
  if (!meta?.organizationId || !meta?.locationId || !meta?.targetId || !meta?.targetKind) {
    return;
  }
  const targetKind =
    meta.targetKind === "credit_note"
      ? "credit_note"
      : meta.targetKind === "financial_note"
        ? "financial_note"
        : "invoice";
  await processQueuedEinvoiceJob({
    organizationId: String(meta.organizationId),
    locationId: String(meta.locationId),
    targetKind,
    targetId: String(meta.targetId),
    actorId: meta.actorId ? String(meta.actorId) : undefined,
    requestKey: String(meta.requestKey || event.eventId || "einvoice-job"),
  });
});
