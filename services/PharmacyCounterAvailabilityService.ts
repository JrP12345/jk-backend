import type { FastifyRequest } from "fastify";
import { Location } from "../models/Location.ts";
import { PharmacyOfflineAuthority } from "../models/PharmacyOfflineAuthority.ts";
import { PharmacyOfflineDevice } from "../models/PharmacyOfflineDevice.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { pharmacyRequestAllows } from "./PharmacyCapabilityService.ts";
import { CommandError } from "./CommandReceiptService.ts";

/** Advisory only: transactional stock/drawer ownership remains the write boundary.
 * Never expose signed grants, another actor's IDs or a recoverable device key.
 */
export async function pharmacyCounterAvailability(req: FastifyRequest, locationId: string) {
  const scope = await purchaseScope(req, locationId);
  if (!await pharmacyRequestAllows(req, "sell")) throw new CommandError(403, "Counter selling authority is required");
  const branch = await Location.findOne({ _id: scope.locationId, organizationId: scope.organizationId, isActive: { $ne: false }, "pharmacyCapability.enabled": { $ne: false } }).select("pharmacyOfflineOwner").lean();
  if (!branch) throw new CommandError(404, "Active pharmacy branch not found");
  const row = await PharmacyOfflineAuthority.findOne({ organizationId: scope.organizationId, locationId: scope.locationId, state: "held" })
    .select("authorityId deviceId enrollmentId actorId checkoutActivatedAt validUntil").lean();
  // Two reads can straddle a claim/release. Fail visibly; never guess which side won.
  if (Boolean(branch.pharmacyOfflineOwner) !== Boolean(row) || row && branch.pharmacyOfflineOwner !== row.authorityId) throw new CommandError(503, "Branch ownership is changing. Refresh counter availability.");
  const checkedAt = new Date();
  if (!row) return { locationId, mode: "cloud" as const, checkedAt: checkedAt.toISOString(), offline: null };
  const device = await PharmacyOfflineDevice.findOne({ organizationId: scope.organizationId, locationId: scope.locationId, deviceId: row.deviceId, enrollmentId: row.enrollmentId }).select("deviceName").lean();
  const expired = row.validUntil <= checkedAt;
  return { locationId, mode: expired ? "offline_reconciliation" as const : row.checkoutActivatedAt ? "offline_active" as const : "offline_preparing" as const,
    checkedAt: checkedAt.toISOString(), offline: { deviceName: device?.deviceName || "Designated pharmacy PC", currentOperator: String(row.actorId) === scope.actorId, validUntil: row.validUntil.toISOString() } };
}
