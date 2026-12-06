import crypto from "node:crypto";
import type mongoose from "mongoose";
import { decryptField, encryptField } from "../utilities/cryptoEnvelope.ts";
import { OutboundMessage } from "../models/OutboundMessage.ts";
import type { SendMessageOptions } from "./SmsWhatsAppService.ts";
import type { EmailOptions, SmtpConfig } from "../notifications/providers/emailProvider.ts";
import { patientCommunicationPolicy, CommunicationPolicyError, type PatientCommunicationContext } from './PatientCommunicationPolicy.ts';
import { assertPharmacyWhatsAppEligible, type PharmacyWhatsAppToggleKey } from "./PharmacyCommunicationPolicy.ts";

export interface WhatsAppDocumentMessage {
  communicationContext?: PatientCommunicationContext;
  to: string;
  organizationId?: string;
  documentUrl: string;
  filename: string;
  caption?: string;
  idempotencyKey?: string;
}

export interface WhatsAppFreeformMessage {
  communicationContext?: PatientCommunicationContext;
  to: string;
  text: string;
  organizationId?: string;
  recipientName?: string;
  idempotencyKey?: string;
}

export interface TransactionalEmailMessage extends EmailOptions {
  communicationContext?: PatientCommunicationContext;
  /** A stable business-event key prevents duplicate sends across retries/pods. */
  idempotencyKey?: string;
  /** Lets callers persist the notification in the business transaction. */
  session?: mongoose.ClientSession | null;
  /** Optional organization SMTP settings; encrypted with the email body. */
  orgSmtp?: SmtpConfig | null;
}

export interface PharmacyWhatsAppDocumentMessage {
  domain: "pharmacy";
  organizationId: string;
  locationId: string;
  partyId?: string;
  to?: string;
  filename: string;
  caption?: string;
  templateName: string;
  parameters: string[];
  documentKind: "retail_invoice" | "wholesale_invoice" | "delivery_challan" | "purchase_order";
  documentId: string;
  toggleKey?: PharmacyWhatsAppToggleKey;
  allowWithoutOptIn?: boolean;
  optInReference?: string;
  idempotencyKey?: string;
  session?: mongoose.ClientSession | null;
}

export interface PharmacyWhatsAppTemplateMessage {
  domain: "pharmacy";
  organizationId: string;
  locationId: string;
  partyId?: string;
  to?: string;
  templateName: string;
  parameters: string[];
  messageText: string;
  reminderId?: string;
  toggleKey?: PharmacyWhatsAppToggleKey;
  allowWithoutOptIn?: boolean;
  optInReference?: string;
  idempotencyKey?: string;
  session?: mongoose.ClientSession | null;
}

function getCommunicationIdempotencyKey(options: SendMessageOptions): string {
  if (options.idempotencyKey) return options.idempotencyKey;
  const channel = options.channel || "whatsapp";
  if (options.appointmentId) return `${channel}_${options.appointmentId}_${options.templateId}`;

  const stablePayload = JSON.stringify({
    channel,
    organizationId: options.organizationId || null,
    patientId: options.communicationContext?.patientId || null,
    phone: options.phone.trim(),
    templateId: options.templateId,
    patientName: options.patientName || "",
    variables: Object.entries(options.variables).sort(([a], [b]) => a.localeCompare(b)),
  });
  return `communication:${crypto.createHash("sha256").update(stablePayload).digest("hex")}`;
}

/**
 * Persist a clinical template delivery. The API never calls the provider: the
 * standalone outbound worker decrypts and dispatches this record after commit.
 */
export async function enqueueCommunicationTemplate(options: SendMessageOptions) {
  if (options.templateId !== 'OTP_VERIFICATION') {
    if (options.channel === 'sms') throw new CommunicationPolicyError('COMMUNICATION_SMS_UNSUPPORTED');
    const context = options.communicationContext || (options.organizationId && options.appointmentId ? { organizationId: options.organizationId, appointmentId: options.appointmentId } : undefined);
    if (!context) throw new CommunicationPolicyError('COMMUNICATION_CONTEXT_REQUIRED');
    const decision = await patientCommunicationPolicy(context, 'whatsapp', options.phone);
    if (decision.context.familyRelationshipId && !['CRM_CONTACT_REQUEST', 'CRM_CARE_FOLLOWUP', 'CRM_FEEDBACK_REQUEST'].includes(options.templateId)) throw new CommunicationPolicyError('COMMUNICATION_FAMILY_CLINICAL_REVIEW_REQUIRED');
    options = { ...options, organizationId: decision.context.organizationId, communicationContext: decision.context, phone: decision.recipient };
  }
  const idempotencyKey = getCommunicationIdempotencyKey(options);
  const normalized: SendMessageOptions = {
    ...options,
    phone: options.phone.trim(),
    channel: options.channel || "whatsapp",
    idempotencyKey,
  };
  const identity = {
    idempotencyKey, kind: "communication_template",
    "payload.organizationId": normalized.organizationId || null,
    "payload.patientId": normalized.communicationContext?.patientId || null,
    "payload.templateId": normalized.templateId,
    "payload.channel": normalized.channel,
  };

  try {
    return await OutboundMessage.findOneAndUpdate(
      identity,
      {
        $setOnInsert: {
          kind: "communication_template",
          idempotencyKey,
          // Retain only safe routing metadata in the normally selected field.
          payload: {
            channel: normalized.channel,
            templateId: normalized.templateId,
            appointmentId: normalized.appointmentId || null,
            organizationId: normalized.organizationId || null,
            ...(normalized.communicationContext || {}),
          },
          sensitivePayloadCiphertext: encryptField(JSON.stringify(normalized)),
          status: "pending",
          attempts: 0,
          maxAttempts: 5,
          nextAttemptAt: new Date(),
        },
      },
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true },
    );
  } catch (error: any) {
    if (error?.code === 11000) {
      const existing = await OutboundMessage.findOne(identity);
      if (existing) return existing;
      throw new CommunicationPolicyError("COMMUNICATION_IDEMPOTENCY_CONFLICT");
    }
    throw error;
  }
}

async function enqueueEncryptedOutbound(
  kind: "whatsapp_document" | "whatsapp_freeform" | "transactional_email" | "communication_template",
  idempotencyKey: string,
  payload: Record<string, unknown>,
  safeMetadata: Record<string, unknown>,
  session?: mongoose.ClientSession | null,
) {
  const identity = {
    idempotencyKey, kind,
    "payload.organizationId": safeMetadata.organizationId || null,
    "payload.patientId": safeMetadata.patientId || null,
  };
  try {
    return await OutboundMessage.findOneAndUpdate(
      identity,
      {
        $setOnInsert: {
          kind,
          idempotencyKey,
          payload: safeMetadata,
          sensitivePayloadCiphertext: encryptField(JSON.stringify(payload)),
          status: "pending",
          attempts: 0,
          maxAttempts: 5,
          nextAttemptAt: new Date(),
        },
      },
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true, ...(session ? { session } : {}) },
    );
  } catch (error: any) {
    if (error?.code === 11000) {
      const query = OutboundMessage.findOne(identity);
      const existing = await (session ? query.session(session) : query);
      if (existing) return existing;
      throw new CommunicationPolicyError("COMMUNICATION_IDEMPOTENCY_CONFLICT");
    }
    throw error;
  }
}

export async function enqueueWhatsAppDocument(options: WhatsAppDocumentMessage) {
  if (!options.communicationContext) throw new CommunicationPolicyError('COMMUNICATION_CONTEXT_REQUIRED');
  const decision = await patientCommunicationPolicy(options.communicationContext, 'whatsapp', options.to);
  if (decision.context.familyRelationshipId) throw new CommunicationPolicyError('COMMUNICATION_FAMILY_CLINICAL_REVIEW_REQUIRED');
  options = { ...options, organizationId: decision.context.organizationId, communicationContext: decision.context, to: decision.recipient };
  const idempotencyKey = options.idempotencyKey || `whatsapp-document:${crypto
    .createHash("sha256")
    .update(JSON.stringify([decision.context.organizationId, decision.context.patientId, options.to, options.documentUrl, options.filename, options.caption || ""]))
    .digest("hex")}`;
  return enqueueEncryptedOutbound(
    "whatsapp_document",
    idempotencyKey,
    { ...options, to: options.to.trim(), idempotencyKey },
    { deliveryType: "document", ...decision.context },
  );
}

export async function enqueueWhatsAppFreeform(options: WhatsAppFreeformMessage) {
  if (!options.communicationContext) throw new CommunicationPolicyError('COMMUNICATION_CONTEXT_REQUIRED');
  const decision = await patientCommunicationPolicy(options.communicationContext, 'whatsapp', options.to);
  if (decision.context.familyRelationshipId) throw new CommunicationPolicyError('COMMUNICATION_FAMILY_CLINICAL_REVIEW_REQUIRED');
  options = { ...options, organizationId: decision.context.organizationId, communicationContext: decision.context, to: decision.recipient };
  const idempotencyKey = options.idempotencyKey || `whatsapp-freeform:${crypto
    .createHash("sha256")
    .update(JSON.stringify([decision.context.organizationId, decision.context.patientId, options.to, options.text]))
    .digest("hex")}`;
  return enqueueEncryptedOutbound(
    "whatsapp_freeform",
    idempotencyKey,
    { ...options, to: options.to.trim(), idempotencyKey },
    { deliveryType: "freeform", ...decision.context },
  );
}

/**
 * Persist a business email before the provider is contacted. Email addresses,
 * message bodies, and capability links stay exclusively in the encrypted
 * payload; normal outbox projections expose only delivery state.
 */
export async function enqueueTransactionalEmail(options: TransactionalEmailMessage) {
  if (options.communicationContext) {
    const decision = await patientCommunicationPolicy(options.communicationContext, 'email', options.to);
    options = { ...options, communicationContext: decision.context, to: decision.recipient };
  }
  const { session, ...email } = options;
  const normalized = { ...email, to: email.to.trim() };
  const idempotencyKey = options.idempotencyKey || `transactional-email:${crypto
    .createHash("sha256")
    .update(JSON.stringify([email.communicationContext?.organizationId, email.communicationContext?.patientId, normalized.to.toLowerCase(), normalized.subject, normalized.text || "", normalized.html, normalized.from || ""]))
    .digest("hex")}`;

  return enqueueEncryptedOutbound(
    "transactional_email",
    idempotencyKey,
    { ...normalized, idempotencyKey },
    { deliveryType: "transactional_email", ...(options.communicationContext || {}) },
    session,
  );
}

/** Persist a pharmacy PDF WhatsApp share; outbound worker renders PDF bytes and dispatches after commit. */
export async function enqueuePharmacyWhatsAppDocument(options: PharmacyWhatsAppDocumentMessage) {
  const { session, ...rest } = options;
  const eligibility = await assertPharmacyWhatsAppEligible({
    organizationId: rest.organizationId,
    locationId: rest.locationId,
    partyId: rest.partyId,
    recipientPhone: rest.to,
    expectedPhone: rest.to,
    toggleKey: rest.toggleKey || "sendPharmacyReceiptWhatsApp",
    allowWithoutOptIn: rest.allowWithoutOptIn,
    optInReference: rest.optInReference,
    session,
  });
  const idempotencyKey =
    rest.idempotencyKey ||
    `pharmacy-whatsapp-doc:${crypto
      .createHash("sha256")
      .update(JSON.stringify([rest.organizationId, rest.locationId, rest.documentKind, rest.documentId, eligibility.phone, rest.filename]))
      .digest("hex")}`;
  return enqueueEncryptedOutbound(
    "whatsapp_document",
    idempotencyKey,
    { ...rest, to: eligibility.phone, idempotencyKey },
    {
      domain: "pharmacy",
      deliveryType: "pharmacy_document",
      organizationId: rest.organizationId,
      locationId: rest.locationId,
      documentKind: rest.documentKind,
      documentId: rest.documentId,
      ...(rest.partyId ? { partyId: rest.partyId } : {}),
    },
    session,
  );
}

/** Persist a pharmacy WhatsApp template / reminder message using the shared OutboundMessage worker. */
export async function enqueuePharmacyWhatsAppTemplate(options: PharmacyWhatsAppTemplateMessage) {
  const { session, ...rest } = options;
  const eligibility = await assertPharmacyWhatsAppEligible({
    organizationId: rest.organizationId,
    locationId: rest.locationId,
    partyId: rest.partyId,
    recipientPhone: rest.to,
    expectedPhone: rest.to,
    toggleKey: rest.toggleKey,
    allowWithoutOptIn: rest.allowWithoutOptIn,
    optInReference: rest.optInReference,
    session,
  });
  const idempotencyKey =
    rest.idempotencyKey ||
    `pharmacy-whatsapp-tpl:${crypto
      .createHash("sha256")
      .update(JSON.stringify([rest.organizationId, rest.locationId, rest.partyId || null, eligibility.phone, rest.templateName, rest.parameters]))
      .digest("hex")}`;
  return enqueueEncryptedOutbound(
    "communication_template",
    idempotencyKey,
    { ...rest, to: eligibility.phone, idempotencyKey },
    {
      domain: "pharmacy",
      deliveryType: "pharmacy_template",
      organizationId: rest.organizationId,
      locationId: rest.locationId,
      templateId: rest.templateName,
      ...(rest.partyId ? { partyId: rest.partyId } : {}),
      ...(rest.reminderId ? { pharmacyReminderId: rest.reminderId } : {}),
    },
    session,
  );
}

export function readEncryptedOutboundPayload<T>(message: { sensitivePayloadCiphertext?: string }): T {
  if (!message.sensitivePayloadCiphertext) {
    throw new Error("Outbound message payload is missing or was not selected");
  }
  return JSON.parse(decryptField(message.sensitivePayloadCiphertext)) as T;
}

export function readCommunicationTemplate(message: { sensitivePayloadCiphertext?: string }): SendMessageOptions {
  const parsed = readEncryptedOutboundPayload<any>(message);
  if (!parsed?.phone || !parsed?.templateId || !parsed?.variables) {
    throw new Error("Communication outbox payload is invalid");
  }
  return parsed as SendMessageOptions;
}
