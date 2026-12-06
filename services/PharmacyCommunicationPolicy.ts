import type { ClientSession } from "mongoose";
import type { FastifyRequest } from "fastify";
import { AuditLog } from "../models/AuditLog.ts";
import { Location } from "../models/Location.ts";
import { Organization } from "../models/Organization.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { WhatsAppRecipient } from "../models/WhatsAppRecipient.ts";
import { identifier, object, text, whole } from "../schemas/pharmacyPurchases.ts";
import { withTransaction, createWithSession } from "../utilities/transaction.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { CommunicationPolicyError } from "./PatientCommunicationPolicy.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { pharmacyRequestAllows } from "./PharmacyCapabilityService.ts";
import { whatsAppCloudApiService } from "./WhatsAppCloudApiService.ts";
import { phoneHash } from "./WhatsAppSendPolicy.ts";

export type PharmacyWhatsAppToggleKey =
  | "sendPharmacyReceiptWhatsApp"
  | "sendPharmacyReminderWhatsApp"
  | "sendPharmacyProcurementWhatsApp";

export function normalizePharmacyWhatsAppPhone(raw?: string | null) {
  const digits = whatsAppCloudApiService.formatPhoneNumber(raw || "");
  if (!/^[1-9]\d{7,14}$/.test(digits)) return null;
  return digits;
}

export async function assertPharmacyWhatsAppEligible(params: {
  organizationId: string;
  locationId: string;
  partyId?: string;
  recipientPhone?: string;
  expectedPhone?: string;
  toggleKey?: PharmacyWhatsAppToggleKey;
  allowWithoutOptIn?: boolean;
  optInReference?: string;
  session?: ClientSession | null;
}) {
  const ses = params.session || null;
  const org = await Organization.findById(params.organizationId)
    .select("name isActive status whatsappConfig.mode whatsappConfig.creditsBalance whatsappConfig.notifications")
    .session(ses)
    .lean();
  if (!org || org.isActive === false || org.status === "inactive") {
    throw new CommunicationPolicyError("COMMUNICATION_WORKSPACE_INACTIVE");
  }
  if (org.whatsappConfig?.mode === "disabled") {
    throw new CommunicationPolicyError("WHATSAPP_DISABLED_FOR_ORGANIZATION");
  }
  if (
    params.toggleKey &&
    (org.whatsappConfig?.notifications as Record<string, unknown> | undefined)?.[params.toggleKey] === false
  ) {
    throw new CommunicationPolicyError("COMMUNICATION_CHANNEL_DISABLED");
  }
  if ((org.whatsappConfig?.mode || "shared") === "shared" && Number(org.whatsappConfig?.creditsBalance ?? 0) < 1) {
    throw new CommunicationPolicyError("INSUFFICIENT_CREDITS");
  }

  const branch = await Location.findOne({
    _id: params.locationId,
    organizationId: params.organizationId,
    isActive: { $ne: false },
    "pharmacyCapability.enabled": { $ne: false },
  })
    .select("name")
    .session(ses)
    .lean();
  if (!branch) throw new CommunicationPolicyError("COMMUNICATION_WORKSPACE_INACTIVE");

  const senderScope = org.whatsappConfig?.mode === "dedicated" ? params.organizationId : "platform";

  let party: any = null;
  if (params.partyId) {
    party = await PharmacyParty.findOne({
      _id: params.partyId,
      organizationId: params.organizationId,
      locationIds: params.locationId,
      archived: false,
    })
      .session(ses)
      .lean();
    if (!party) throw new CommunicationPolicyError("COMMUNICATION_SUBJECT_UNAVAILABLE");
  }

  const phone = normalizePharmacyWhatsAppPhone(party?.phone || params.recipientPhone);
  if (!phone) throw new CommunicationPolicyError("PHARMACY_RECIPIENT_PHONE_REQUIRED");

  if (params.expectedPhone) {
    const expected = normalizePharmacyWhatsAppPhone(params.expectedPhone);
    if (!expected || expected !== phone) {
      throw new CommunicationPolicyError("COMMUNICATION_RECIPIENT_CHANGED");
    }
  }

  const pHash = phoneHash(phone);
  const optedOutRecipient = await WhatsAppRecipient.exists({
    scope: senderScope,
    phoneHash: pHash,
    optedOut: true,
  }).session(ses);
  if (optedOutRecipient || party?.communicationConsent?.whatsappOptOut) {
    throw new CommunicationPolicyError("PATIENT_OPTED_OUT_WHATSAPP");
  }

  if (!params.allowWithoutOptIn) {
    const hasSavedOptIn = Boolean(party?.communicationConsent?.whatsappOptIn);
    if (!hasSavedOptIn) {
      if (party && params.optInReference && params.optInReference.trim().length >= 3) {
        await PharmacyParty.updateOne(
          { _id: party._id, organizationId: params.organizationId, "communicationConsent.whatsappOptOut": { $ne: true } },
          {
            $set: {
              "communicationConsent.whatsappOptIn": true,
              "communicationConsent.whatsappOptInAt": new Date(),
              "communicationConsent.whatsappOptInRef": params.optInReference.trim().slice(0, 120),
              "communicationConsent.phoneHash": pHash,
            },
          },
          ...(ses ? [{ session: ses }] : []),
        );
      } else {
        throw new CommunicationPolicyError("COMMUNICATION_CONSENT_REQUIRED");
      }
    }
  }

  return { org, branch, party, phone, phoneHash: pHash, senderScope };
}

export async function updatePartyWhatsAppConsent(req: FastifyRequest, partyId: string) {
  const body = object(req.body, [
    "locationId",
    "expectedRevision",
    "whatsappOptIn",
    "whatsappOptOut",
    "consentReference",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, body.locationId);
  const canCustomers = await pharmacyRequestAllows(req, "manageCustomers");
  const canPurchases = await pharmacyRequestAllows(req, "managePurchases");
  if (req.user?.role !== "root" && !canCustomers && !canPurchases) {
    throw new CommandError(403, "Customer or supplier management permission is required to update WhatsApp consent");
  }
  const optIn = Boolean(body.whatsappOptIn);
  const optOut = Boolean(body.whatsappOptOut);
  if (optIn && optOut) {
    throw new CommandError(400, "A party cannot simultaneously opt in and opt out of WhatsApp messages");
  }
  const consentRef =
    body.consentReference !== undefined && String(body.consentReference).trim()
      ? text(body.consentReference, "consent reference", 3, 120)
      : undefined;
  if (optIn && !consentRef) {
    throw new CommandError(400, "Record a customer/supplier consent reference before enabling WhatsApp opt-in");
  }
  const expectedRevision =
    body.expectedRevision !== undefined ? whole(body.expectedRevision, "party revision", Number.MAX_SAFE_INTEGER - 1) : undefined;

  return withTransaction(async session => {
    const party = await PharmacyParty.findOne({
      _id: identifier(partyId),
      organizationId: scope.organizationId,
      locationIds: scope.locationId,
      archived: false,
    }).session(session);
    if (!party) throw new CommandError(404, "Business party not found");
    if (expectedRevision !== undefined && party.revision !== expectedRevision) {
      throw new CommandError(409, "Business party changed; reload before updating consent");
    }
    const phone = normalizePharmacyWhatsAppPhone(party.phone);
    if (optIn && !phone) {
      throw new CommandError(409, "Record a valid phone number on the party before enabling WhatsApp consent");
    }
    const now = new Date();
    const pHash = phone ? phoneHash(phone) : undefined;

    const updated = await PharmacyParty.findOneAndUpdate(
      { _id: party._id, organizationId: scope.organizationId, ...(expectedRevision !== undefined ? { revision: expectedRevision } : {}) },
      {
        $set: {
          "communicationConsent.whatsappOptIn": optIn,
          "communicationConsent.whatsappOptOut": optOut,
          ...(optIn ? { "communicationConsent.whatsappOptInAt": now, "communicationConsent.whatsappOptInRef": consentRef } : {}),
          ...(optOut ? { "communicationConsent.whatsappOptOutAt": now } : {}),
          ...(pHash ? { "communicationConsent.phoneHash": pHash } : {}),
          updatedBy: scope.actorId,
        },
        $inc: { revision: 1 },
      },
      { session, returnDocument: "after", runValidators: true },
    );
    if (!updated) throw new CommandError(409, "Business party changed while saving WhatsApp consent");

    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_PARTY_WHATSAPP_CONSENT_UPDATED",
        category: "ADMIN",
        targetModel: "PharmacyParty",
        targetId: updated._id,
        details: { locationId: scope.locationId, whatsappOptIn: optIn, whatsappOptOut: optOut, consentRef: consentRef || null },
      },
      session,
    );

    const obj = updated.toObject();
    const { _id, __v: _v, normalizedName: _n, ...rest } = obj as any;
    return { ...rest, id: String(_id) };
  });
}
