import { AuditLog } from "../models/AuditLog.ts";
import { Organization } from "../models/Organization.ts";
import { SetupRequest } from "../models/SetupRequest.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { CommandError } from "./CommandReceiptService.ts";
import type { provisionOrganization } from "./OrganizationProvisioningService.ts";

/** Serialize conversion and commit the tenant, request link and audit record together. */
export async function provisionFromSetupRequest(requestId: string, actorId: string, provision: () => ReturnType<typeof provisionOrganization>) {
  return withTransaction(async session => {
    if (!session?.inTransaction()) throw new CommandError(503, "Setup request conversion requires a transaction-capable database");
    const request = await SetupRequest.findOneAndUpdate(
      { _id: requestId }, { $inc: { __v: 1 } }, { session, returnDocument: "after", timestamps: false },
    ).select("status organizationId").lean();
    if (!request) throw new CommandError(404, "Setup request not found");
    if (request.organizationId) {
      const linked = await Organization.findById(request.organizationId).select("name city").session(session).lean();
      if (!linked) throw new CommandError(409, "This request was already converted and its organization is unavailable");
      return { organization: { id: String(linked._id), name: linked.name, city: linked.city }, replayed: true };
    }
    if (request.status === "closed") throw new CommandError(409, "Reopen the setup request before creating an organization");

    const result = await provision();
    await SetupRequest.updateOne({ _id: requestId }, {
      $set: { status: "closed", organizationId: result.organization.id, reviewedBy: actorId },
    }).session(session);
    await createWithSession(AuditLog, {
      userId: actorId,
      organizationId: result.organization.id,
      action: "SETUP_REQUEST_PROVISIONED",
      category: "ADMIN",
      targetId: requestId,
      targetModel: "SetupRequest",
    }, session);
    return result;
  });
}
