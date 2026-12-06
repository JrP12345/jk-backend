import { WorkerLoop } from "../utilities/workerLoop.ts";
import { mayDeliverPharmacyReminder } from "./PharmacyCustomerReminderService.ts";
import crypto from "node:crypto";
import { OutboundMessage } from "../models/OutboundMessage.ts";
import {
  readCommunicationTemplate,
  readEncryptedOutboundPayload,
  type PharmacyWhatsAppDocumentMessage,
  type PharmacyWhatsAppTemplateMessage,
  type TransactionalEmailMessage,
  type WhatsAppDocumentMessage,
  type WhatsAppFreeformMessage,
} from "./CommunicationOutbox.ts";
import { dispatchSmsWhatsAppNotification } from "./SmsWhatsAppService.ts";
import { whatsAppCloudApiService, type MetaWhatsAppResponse } from "./WhatsAppCloudApiService.ts";
import { NotificationLog } from "../models/NotificationLog.ts";
import { Organization } from "../models/Organization.ts";
import { UsageRecord } from "../models/UsageRecord.ts";
import { Invoice } from "../models/Invoice.ts";
import { PharmacyDeliveryChallan } from "../models/PharmacyDeliveryChallan.ts";
import { PharmacyPurchaseOrder } from "../models/PharmacyPurchaseOrder.ts";
import { emailProvider } from "../notifications/providers/emailProvider.ts";
import { resolveWhatsAppAccount, recordWhatsAppCredentialError } from "./WhatsAppAccountService.ts";
import { assertWhatsAppConsent, assertApprovedTemplate, isPermanentWhatsAppFailure } from "./WhatsAppSendPolicy.ts";
import { claimWhatsAppIntent } from "./WhatsAppLedger.ts";
import { patientCommunicationPolicy, CommunicationPolicyError } from './PatientCommunicationPolicy.ts';
import { assertPharmacyWhatsAppEligible } from "./PharmacyCommunicationPolicy.ts";
import { buildB2bInvoicePdf, buildDeliveryChallanPdf, buildPurchaseOrderPdf, buildRetailInvoicePdf } from "../utilities/b2bInvoicePdf.ts";
import { recordCommunicationRecovery } from './CommunicationRecoveryService.ts';
import { withTransaction } from '../utilities/transaction.ts';

import {
  OUTBOUND_MESSAGE_WORKER_BATCH_SIZE,
  OUTBOUND_MESSAGE_WORKER_POLL_MS,
  WORKER_BACKPRESSURE_QUEUE_AGE_SEC,
  WORKER_BACKPRESSURE_PENDING_LIMIT,
} from "../utilities/scalability.ts";

const LOCK_DURATION_MS = 60_000;
const PERMANENT_COMMUNICATION_FAILURES = new Set([
  "PATIENT_OPTED_OUT_WHATSAPP",
  "WHATSAPP_DISABLED_FOR_ORGANIZATION",
  "INSUFFICIENT_CREDITS",
  "RECIPIENT_NOT_ON_WHATSAPP",
  "SMS provider is not configured",
  "PHARMACY_RECIPIENT_PHONE_REQUIRED",
  "COMMUNICATION_CONSENT_REQUIRED",
  "COMMUNICATION_CHANNEL_DISABLED",
  "COMMUNICATION_WORKSPACE_INACTIVE",
  "COMMUNICATION_SUBJECT_UNAVAILABLE",
  "COMMUNICATION_RECIPIENT_CHANGED",
  "PHARMACY_DOCUMENT_NOT_FOUND",
]);

class PermanentDeliveryError extends Error {}

export interface OutboundMessageMetrics {
  countsCapped?: boolean;
  oldestMessageAgeMs: number | null;
  pendingCount: number;
  retryingCount: number;
  processingCount: number;
  failedCount: number;
  sentCount: number;
  inBackpressure: boolean;
}

/** Durable dispatcher for receipts and encrypted clinical communication templates. */
export class OutboundMessageDeliveryWorker {
  private loop = new WorkerLoop();
  public getProgress() { return this.loop.progress(); }
  private stopped = false;
  private inBackpressure = false;
  private busy = false;

  public start(intervalMs = OUTBOUND_MESSAGE_WORKER_POLL_MS) { this.stopped = false; this.loop.start(() => this.processBatch(OUTBOUND_MESSAGE_WORKER_BATCH_SIZE), intervalMs); }

  public async stop() { this.stopped = true; await this.loop.stop(); }

  public async processBatch(batchSize = OUTBOUND_MESSAGE_WORKER_BATCH_SIZE) {
    if (this.stopped || this.busy) return { processed: 0 };
    this.busy = true;
    try {
      const results = await Promise.allSettled(Array.from({ length: batchSize }, () => this.processOne()));
      return { processed: results.filter((result) => result.status === "fulfilled" && result.value).length };
    } finally { this.busy = false; }
  }

  private async dispatchDirectWhatsApp(message: any) {
    const payload = readEncryptedOutboundPayload<WhatsAppDocumentMessage & WhatsAppFreeformMessage>(message);
    if (!payload.communicationContext) throw new CommunicationPolicyError('COMMUNICATION_CONTEXT_REQUIRED');
    await patientCommunicationPolicy(payload.communicationContext, 'whatsapp', payload.to);
    const key = `outbound:${message.idempotencyKey}`;
    const existing = await NotificationLog.findOne({ idempotencyKey: key });
    if (existing && ["accepted", "sent", "delivered", "read"].includes(existing.status)) return existing.status;
    if (existing?.status === "sending" || existing?.errorReason === "AMBIGUOUS_NETWORK") throw new PermanentDeliveryError("AMBIGUOUS_NETWORK");
    const account = await resolveWhatsAppAccount(payload.organizationId);
    const windowOpen = await assertWhatsAppConsent(account, payload.to);
    const document = message.kind === "whatsapp_document";
    const sandbox = process.env.NODE_ENV === "test";
    if (!document && !windowOpen && !sandbox) throw new PermanentDeliveryError("SESSION_WINDOW_CLOSED");
    if (document && !windowOpen && !sandbox) await assertApprovedTemplate(account, "document_ready", process.env.META_WHATSAPP_LANG || "en");
    const claim = await claimWhatsAppIntent(key, {
      organizationId: payload.organizationId, recipientPhone: payload.to, channel: "whatsapp", templateId: document ? "DOCUMENT_READY" : "TWO_WAY_ASSISTANT",
      messageContent: document ? "[Document notification]" : payload.text, status: "sending",
    }, account);
    if (!claim.claimed) return claim.log?.status;
    const intent = claim.log!;
    let result = document
      ? (!windowOpen && !sandbox
        ? await whatsAppCloudApiService.sendTemplateMessage({ to: payload.to, templateName: "document_ready", parameters: [payload.filename, payload.documentUrl], credentials: account })
        : (/\.pdf(?:\?|$)/i.test(payload.documentUrl) || sandbox
          ? await whatsAppCloudApiService.sendDocumentMessage({ ...payload, credentials: account })
          : await whatsAppCloudApiService.sendFreeformTextMessage({ to: payload.to, text: `${payload.caption || payload.filename}\n${payload.documentUrl}`, credentials: account })))
      : await whatsAppCloudApiService.sendFreeformTextMessage({ ...payload, credentials: account });
    if (!result.success && result.errorReason === "MEDIA_UPLOAD_FAILED") {
      result = await whatsAppCloudApiService.sendFreeformTextMessage({ to: payload.to, text: `${payload.caption || payload.filename}\n${payload.documentUrl}`, credentials: account });
    }
    await recordWhatsAppCredentialError(account, result.errorCode);
    await NotificationLog.updateOne({ _id: intent._id }, { $set: { status: result.status, providerMessageId: result.providerMessageId, metaMessageId: result.providerMessageId, errorReason: result.errorReason } });
    if (!result.success) throw isPermanentWhatsAppFailure(result.errorReason) ? new PermanentDeliveryError(result.errorReason) : new Error(result.errorReason);
    return result.status;
  }

  private async renderPharmacyDocumentPdf(payload: PharmacyWhatsAppDocumentMessage): Promise<Buffer> {
    if (payload.documentKind === "retail_invoice" || payload.documentKind === "wholesale_invoice") {
      const inv = await Invoice.findOne({
        _id: payload.documentId,
        organizationId: payload.organizationId,
        locationId: payload.locationId,
        kind: "pharmacy",
        deletedAt: null,
      }).lean();
      if (!inv) throw new PermanentDeliveryError("PHARMACY_DOCUMENT_NOT_FOUND");
      return payload.documentKind === "wholesale_invoice" ? buildB2bInvoicePdf(inv) : buildRetailInvoicePdf(inv);
    }
    if (payload.documentKind === "delivery_challan") {
      const challan = await PharmacyDeliveryChallan.findOne({
        _id: payload.documentId,
        organizationId: payload.organizationId,
        locationId: payload.locationId,
      }).lean();
      if (!challan) throw new PermanentDeliveryError("PHARMACY_DOCUMENT_NOT_FOUND");
      return buildDeliveryChallanPdf(challan);
    }
    const order = await PharmacyPurchaseOrder.findOne({
      _id: payload.documentId,
      organizationId: payload.organizationId,
      locationId: payload.locationId,
    }).lean();
    if (!order) throw new PermanentDeliveryError("PHARMACY_DOCUMENT_NOT_FOUND");
    return buildPurchaseOrderPdf(order);
  }

  private async dispatchPharmacyWhatsApp(message: any) {
    const payload = readEncryptedOutboundPayload<PharmacyWhatsAppDocumentMessage & PharmacyWhatsAppTemplateMessage>(message);
    if (message.payload?.pharmacyReminderId && !(await mayDeliverPharmacyReminder(String(message.payload.pharmacyReminderId), String(message._id)))) {
      throw new PermanentDeliveryError("Pharmacy reminder consent or authority changed");
    }
    const eligibility = await assertPharmacyWhatsAppEligible({
      organizationId: payload.organizationId,
      locationId: payload.locationId,
      partyId: payload.partyId,
      recipientPhone: payload.to,
      expectedPhone: payload.to,
      toggleKey: payload.toggleKey,
      allowWithoutOptIn: payload.allowWithoutOptIn,
    });
    const key = `outbound:${message.idempotencyKey}`;
    const existing = await NotificationLog.findOne({ idempotencyKey: key });
    if (existing && ["accepted", "sent", "delivered", "read"].includes(existing.status)) return existing.status;
    if (existing?.status === "sending" || existing?.errorReason === "AMBIGUOUS_NETWORK") throw new PermanentDeliveryError("AMBIGUOUS_NETWORK");

    const account = await resolveWhatsAppAccount(payload.organizationId);
    const windowOpen = await assertWhatsAppConsent(account, eligibility.phone);
    const isDocument = message.kind === "whatsapp_document";
    const sandbox = process.env.NODE_ENV === "test" || (process.env.WHATSAPP_SANDBOX_MODE === "true" && process.env.NODE_ENV !== "production");

    const claim = await claimWhatsAppIntent(
      key,
      {
        organizationId: payload.organizationId,
        recipientPhone: eligibility.phone,
        channel: "whatsapp",
        templateId: payload.templateName || (isDocument ? "PHARMACY_DOCUMENT_SHARE" : "PHARMACY_TEMPLATE"),
        messageContent: isDocument ? `[Pharmacy PDF: ${payload.filename}]` : payload.messageText || "[Pharmacy WhatsApp notification]",
        status: "sending",
      },
      account,
    );
    if (!claim.claimed) return claim.log?.status;
    const intent = claim.log!;

    let charged = false;
    if ((eligibility.org.whatsappConfig?.mode || "shared") === "shared") {
      const reserved = await Organization.updateOne(
        { _id: eligibility.org._id, "whatsappConfig.creditsBalance": { $gte: 1 } },
        { $inc: { "whatsappConfig.creditsBalance": -1, "whatsappConfig.creditsUsedThisMonth": 1 } },
      );
      if (!reserved.modifiedCount) {
        await NotificationLog.updateOne({ _id: intent._id }, { $set: { status: "failed", errorReason: "INSUFFICIENT_CREDITS" } });
        throw new PermanentDeliveryError("INSUFFICIENT_CREDITS");
      }
      charged = true;
    }

    let result: MetaWhatsAppResponse;
    try {
      if (isDocument) {
        const buffer = await this.renderPharmacyDocumentPdf(payload);
        if (!windowOpen && !sandbox) {
          await assertApprovedTemplate(account, payload.templateName, process.env.META_WHATSAPP_LANG || "en", payload.parameters.length);
          const mediaId = await whatsAppCloudApiService.uploadMediaBuffer({
            account,
            buffer,
            mimeType: "application/pdf",
            filename: payload.filename,
          });
          result = await whatsAppCloudApiService.sendTemplateMessage({
            to: eligibility.phone,
            templateName: payload.templateName,
            parameters: payload.parameters,
            headerDocument: { id: mediaId, filename: payload.filename },
            credentials: account,
          });
        } else {
          result = await whatsAppCloudApiService.sendDocumentMessage({
            to: eligibility.phone,
            documentUrl: "",
            filename: payload.filename,
            caption: payload.caption,
            buffer,
            credentials: account,
          });
        }
      } else if (windowOpen) {
        result = await whatsAppCloudApiService.sendFreeformTextMessage({
          to: eligibility.phone,
          text: payload.messageText,
          credentials: account,
        });
      } else {
        if (!sandbox) {
          await assertApprovedTemplate(account, payload.templateName, process.env.META_WHATSAPP_LANG || "en", payload.parameters.length);
        }
        result = await whatsAppCloudApiService.sendTemplateMessage({
          to: eligibility.phone,
          templateName: payload.templateName,
          parameters: payload.parameters,
          credentials: account,
        });
      }
    } catch (err: any) {
      result = {
        success: false,
        status: "failed",
        errorReason: err?.message || "PHARMACY_WHATSAPP_DISPATCH_FAILED",
      };
    }

    await recordWhatsAppCredentialError(account, result.errorCode);
    await NotificationLog.updateOne(
      { _id: intent._id },
      {
        $set: {
          status: result.status,
          providerMessageId: result.providerMessageId,
          metaMessageId: result.providerMessageId,
          errorReason: result.errorReason,
          creditsDeducted: charged && (result.success || result.errorReason === "AMBIGUOUS_NETWORK") ? 1 : 0,
        },
      },
    );
    if (!result.success && result.errorReason !== "AMBIGUOUS_NETWORK" && charged) {
      await Organization.updateOne(
        { _id: eligibility.org._id },
        { $inc: { "whatsappConfig.creditsBalance": 1, "whatsappConfig.creditsUsedThisMonth": -1 } },
      );
    }
    if (payload.organizationId) {
      await UsageRecord.findOneAndUpdate(
        { organizationId: payload.organizationId },
        { $inc: { [result.success ? "whatsappSentCount" : "whatsappFailedCount"]: 1 } },
        { upsert: true },
      );
    }
    if (!result.success) {
      throw isPermanentWhatsAppFailure(result.errorReason) || PERMANENT_COMMUNICATION_FAILURES.has(result.errorReason || "")
        ? new PermanentDeliveryError(result.errorReason)
        : new Error(result.errorReason);
    }
    return result.status;
  }

  private async processOne(): Promise<boolean> {
    const now = new Date();
    const lockedBy = crypto.randomUUID();
    const message = await OutboundMessage.findOneAndUpdate(
      {
        status: { $in: ["pending", "retrying", "processing"] },
        nextAttemptAt: { $lte: now },
        $or: [
          { lockedUntil: { $exists: false } },
          { lockedUntil: null },
          { lockedUntil: { $lte: now } },
        ],
      },
      {
        $set: { status: "processing", lockedAt: now, lockedUntil: new Date(now.getTime() + LOCK_DURATION_MS), lockedBy },
        $inc: { attempts: 1 },
      },
      { sort: { nextAttemptAt: 1, createdAt: 1 }, returnDocument: "after" },
    ).select("+sensitivePayloadCiphertext");
    if (!message) return false;
    const heartbeat = setInterval(() => {
      void OutboundMessage.updateOne({ _id: message._id, status: "processing", lockedBy }, { $set: { lockedUntil: new Date(Date.now() + LOCK_DURATION_MS) } }).catch(() => {});
    }, 20_000);
    heartbeat.unref?.();

    try {
      let deliveryStatus = 'accepted';
      if (message.kind === "payment_receipt") {
        // Old fan-out rows never pinned consent or recipient evidence. They
        // cannot be revived by a later grant or described as provider acceptance.
        throw new CommunicationPolicyError('COMMUNICATION_LEGACY_REVIEW_REQUIRED');
      } else if (message.kind === "communication_template") {
        if (message.payload?.domain === "pharmacy") {
          deliveryStatus = (await this.dispatchPharmacyWhatsApp(message)) || "accepted";
        } else {
          const options = readCommunicationTemplate(message);
          if (options.templateId !== 'OTP_VERIFICATION' && (!options.communicationContext?.recipientHash || !options.communicationContext?.consentEvidenceHash)) throw new CommunicationPolicyError('COMMUNICATION_LEGACY_REVIEW_REQUIRED');
          const delivery = await dispatchSmsWhatsAppNotification(options);
          if (!delivery) throw new CommunicationPolicyError('COMMUNICATION_CHANNEL_DISABLED');
          deliveryStatus = delivery.status;
          // A disabled channel is an intentional suppression, not a retryable
          // provider failure. Failed provider/consent outcomes carry a log reason.
          if (delivery?.status === "failed") {
            const failure = new Error(delivery.errorReason || "Communication provider rejected delivery");
            if (PERMANENT_COMMUNICATION_FAILURES.has(delivery.errorReason || "") || isPermanentWhatsAppFailure(delivery.errorReason)) {
              throw new PermanentDeliveryError(failure.message);
            }
            throw failure;
          }
        }
      } else if (message.kind === "whatsapp_document" || message.kind === "whatsapp_freeform") {
        deliveryStatus = (message.payload?.domain === "pharmacy"
          ? await this.dispatchPharmacyWhatsApp(message)
          : await this.dispatchDirectWhatsApp(message)) || 'accepted';
      } else if (message.kind === "transactional_email") {
        if (message.payload.pharmacyReminderId && !await mayDeliverPharmacyReminder(String(message.payload.pharmacyReminderId), String(message._id))) throw new PermanentDeliveryError("Pharmacy reminder consent or authority changed");
        const email = readEncryptedOutboundPayload<TransactionalEmailMessage>(message);
        if (email.communicationContext) await patientCommunicationPolicy(email.communicationContext, 'email', email.to);
        if (email.communicationContext) {
          if (message.emailAttemptedAt) throw new PermanentDeliveryError('EMAIL_ACCEPTANCE_UNCONFIRMED');
          const claim = await OutboundMessage.updateOne({ _id: message._id, status: 'processing', lockedBy, emailAttemptedAt: null }, { $set: { emailAttemptedAt: new Date() } });
          if (!claim.modifiedCount) throw new PermanentDeliveryError('EMAIL_ACCEPTANCE_UNCONFIRMED');
        }
        let sent: boolean;
        try { sent = await emailProvider.sendEmail(email, email.orgSmtp); }
        catch (error) { if (email.communicationContext) throw new PermanentDeliveryError('EMAIL_ACCEPTANCE_UNCONFIRMED'); throw error; }
        if (!sent) throw email.communicationContext ? new PermanentDeliveryError('EMAIL_ACCEPTANCE_UNCONFIRMED') : new Error("Transactional email provider rejected delivery");
      } else {
        throw new PermanentDeliveryError(`Unsupported outbound message kind: ${(message as any).kind}`);
      }

      await OutboundMessage.updateOne(
        { _id: message._id, status: "processing", lockedBy },
        { $set: { status: ['accepted', 'sent', 'delivered', 'read'].includes(deliveryStatus) ? deliveryStatus : 'accepted', [`${['sent', 'delivered', 'read'].includes(deliveryStatus) ? deliveryStatus : 'accepted'}At`]: new Date() }, $unset: { lockedAt: 1, lockedUntil: 1, lockedBy: 1, nextAttemptAt: 1 } },
      );
    } catch (error: any) {
      const retry = !(error instanceof CommunicationPolicyError) && !(error instanceof PermanentDeliveryError) && !isPermanentWhatsAppFailure(error.message) && message.attempts < message.maxAttempts;
      await withTransaction(async () => {
        const changed = await OutboundMessage.updateOne(
          { _id: message._id, status: "processing", lockedBy },
          retry
          ? {
              $set: {
                status: "retrying",
                error: error?.message || "Outbound delivery failed",
                nextAttemptAt: new Date(Date.now() + Math.pow(2, Math.max(0, message.attempts - 1)) * 1000),
              },
              $unset: { lockedAt: 1, lockedUntil: 1, lockedBy: 1 },
            }
          : {
              $set: { status: error instanceof CommunicationPolicyError ? 'suppressed' : "failed", error: error?.message || "Outbound delivery failed" },
              $unset: { lockedAt: 1, lockedUntil: 1, lockedBy: 1, nextAttemptAt: 1 },
            },
        );
        if (!retry && changed.modifiedCount) await recordCommunicationRecovery(message);
      });
    } finally { clearInterval(heartbeat); }
    return true;
  }

  /**
   * Real-time metrics for monitoring queue depth, age, and backpressure state.
   */
  public async getMetrics(): Promise<OutboundMessageMetrics> {
    const stats = await OutboundMessage.aggregate([
      { $match: { status: { $in: ["pending", "retrying", "processing", "failed"] } } },
      { $limit: 5000 },
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ]).option({ maxTimeMS: 2_000 });

    const counts: Record<string, number> = {
      pending: 0,
      retrying: 0,
      processing: 0,
      failed: 0,
      sent: 0,
    };

    for (const item of stats) {
      if (item._id && typeof counts[item._id] === "number") {
        counts[item._id] = item.count;
      }
    }

    const oldest = await OutboundMessage.findOne(
      { status: { $in: ["pending", "retrying"] } },
      { createdAt: 1 },
    )
      .sort({ createdAt: 1 })
      .lean();

    const oldestMessageAgeMs = oldest?.createdAt
      ? Math.max(0, Date.now() - new Date(oldest.createdAt).getTime())
      : null;

    this.inBackpressure =
      counts.pending >= WORKER_BACKPRESSURE_PENDING_LIMIT ||
      (oldestMessageAgeMs !== null && oldestMessageAgeMs >= WORKER_BACKPRESSURE_QUEUE_AGE_SEC * 1000);

    return {
      oldestMessageAgeMs,
      countsCapped: stats.reduce((sum, item) => sum + item.count, 0) >= 5000,
      pendingCount: counts.pending,
      retryingCount: counts.retrying,
      processingCount: counts.processing,
      failedCount: counts.failed,
      sentCount: counts.sent,
      inBackpressure: this.inBackpressure,
    };
  }
}

export const outboundMessageDeliveryWorker = new OutboundMessageDeliveryWorker();
