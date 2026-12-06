import crypto from "node:crypto";
import type { FastifyRequest } from "fastify";
import type { ClientSession } from "mongoose";
import { PharmacyCustomerReminder } from "../models/PharmacyCustomerReminder.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { Invoice } from "../models/Invoice.ts";
import { Organization } from "../models/Organization.ts";
import { Location } from "../models/Location.ts";
import { User } from "../models/User.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { OutboundMessage } from "../models/OutboundMessage.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { OperationReceipt } from "../models/OperationReceipt.ts";
import { CommandError, executeRecordedCommand } from "./CommandReceiptService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { invoiceBalancePaise } from "./InvoicePaymentService.ts";
import { object, identifier, text } from "../schemas/pharmacyPurchases.ts";
import { withTransaction, createWithSession } from "../utilities/transaction.ts";
import { getEffectivePermissions } from "../utilities/permissions.ts";
import { pharmacyAllows } from "../utilities/pharmacyPermissions.ts";
import { enqueuePharmacyWhatsAppTemplate, enqueueTransactionalEmail } from "./CommunicationOutbox.ts";
import { assertPharmacyWhatsAppEligible, normalizePharmacyWhatsAppPhone } from "./PharmacyCommunicationPolicy.ts";
import { phoneHash } from "./WhatsAppSendPolicy.ts";
const recipientHash = (email: string) => crypto.createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
type Reminder = InstanceType<typeof PharmacyCustomerReminder>;
async function reminderAuthority(req: FastifyRequest) {
  if (!req.user || ["patient", "family_member", "guest"].includes(req.user.role)) throw new CommandError(403, "Pharmacy staff access is required");
  const permissions = await getEffectivePermissions(req.user.role, req.user.organization_id, req.user.authVersion, true);
  if (!pharmacyAllows(permissions, "manageCustomers", req.user.role === "root") || !pharmacyAllows(permissions, "viewSales", req.user.role === "root")) throw new CommandError(403, "Customer management and sales read access are required for reminders");
}
export async function listCustomerReminders(req: FastifyRequest) {
  await reminderAuthority(req);
  const query = object(req.query, ["locationId", "partyId", "cursor", "organizationId", "organization_id"]), scope = await purchaseScope(req, query.locationId), partyId = identifier(query.partyId);
  const party = await PharmacyParty.findOne({ _id: partyId, organizationId: scope.organizationId, locationIds: scope.locationId, kinds: "customer" }).select("name email phone communicationConsent archived").lean();
  if (!party) throw new CommandError(404, "Customer not found");
  const org = await Organization.findById(scope.organizationId).select("whatsappConfig.mode whatsappConfig.creditsBalance whatsappConfig.notifications").lean();
  const rows = await PharmacyCustomerReminder.find({ organizationId: scope.organizationId, locationId: scope.locationId, partyId, ...(query.cursor ? { _id: { $lt: identifier(query.cursor) } } : {}) }).sort({ _id: -1 }).limit(26).maxTimeMS(3000).lean(), page = rows.slice(0, 25);
  const messages = await OutboundMessage.find({ _id: { $in: page.flatMap(row => row.messageId ? [row.messageId] : []) }, "payload.organizationId": scope.organizationId, "payload.locationId": scope.locationId }).select("status").limit(25).lean();
  const whatsappConfigured = Boolean(
    org?.whatsappConfig?.mode !== "disabled" &&
    org?.whatsappConfig?.notifications?.sendPharmacyReminderWhatsApp !== false &&
    ((org?.whatsappConfig?.mode || "shared") !== "shared" || (org?.whatsappConfig?.creditsBalance ?? 0) >= 1),
  );
  return {
    locationId: scope.locationId,
    partyId,
    customerName: party.name,
    email: party.email || "",
    phone: party.phone || "",
    whatsappOptIn: Boolean(party.communicationConsent?.whatsappOptIn && !party.communicationConsent?.whatsappOptOut),
    whatsappOptOut: Boolean(party.communicationConsent?.whatsappOptOut),
    archived: party.archived,
    emailConfigured: Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS),
    whatsappConfigured,
    items: page.map(row => ({
      id: String(row._id),
      kind: row.kind,
      channel: row.channel || "email",
      invoiceId: row.invoiceId ? String(row.invoiceId) : undefined,
      dueAt: row.dueAt.toISOString(),
      status: row.status,
      revision: row.revision,
      suppressionReason: row.suppressionReason,
      deliveryStatus: row.messageId ? messages.find(message => String(message._id) === String(row.messageId))?.status || "unavailable" : null,
    })),
    nextCursor: rows.length > 25 ? String(page.at(-1)!._id) : null,
  };
}
export async function scheduleCustomerReminder(req: FastifyRequest) {
  await reminderAuthority(req);
  const input = object(req.body, ["locationId", "partyId", "kind", "channel", "invoiceId", "dueAt", "expectedEmail", "expectedRecipient", "consentConfirmed", "consentReference", "organizationId", "organization_id"]), scope = await purchaseScope(req, input.locationId), partyId = identifier(input.partyId);
  const channel = input.channel === undefined ? "email" : String(input.channel);
  const dueAt = new Date(input.dueAt), now = Date.now();
  if (!["refill", "dues"].includes(input.kind) || !["email", "whatsapp"].includes(channel) || input.consentConfirmed !== true || typeof input.dueAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(input.dueAt) || !Number.isFinite(dueAt.getTime()) || dueAt.getTime() < now - 60000 || dueAt.getTime() > now + 366 * 86400000 || input.kind === "refill" && input.invoiceId !== undefined) throw new CommandError(400, "Confirm customer consent and choose an explicit follow-up time within one year");
  const invoiceId = input.kind === "dues" ? identifier(input.invoiceId) : undefined, consentReference = text(input.consentReference, "customer consent reference", 3, 200);
  const rawExpected = input.expectedRecipient ?? input.expectedEmail;
  const expectedRecipient = text(rawExpected, channel === "whatsapp" ? "confirmed customer WhatsApp number" : "confirmed customer email", 3, 200).trim();
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) throw new CommandError(428, "Keep a stable reminder request reference");
  const result = await executeRecordedCommand(`pharmacy-reminder:${scope.organizationId}:${scope.locationId}`, key, { actorId: scope.actorId, partyId, kind: input.kind, channel, invoiceId, dueAt: dueAt.toISOString(), consentReference, expectedRecipient }, () => withTransaction(async session => {
    if (!session) throw new CommandError(503, "Reminders require transaction support");
    const party = await PharmacyParty.findOneAndUpdate({ _id: partyId, organizationId: scope.organizationId, locationIds: scope.locationId, kinds: "customer", archived: false }, { $inc: { __v: 1 } }, { session });
    let rHash: string;
    if (channel === "whatsapp") {
      try {
        const eligible = await assertPharmacyWhatsAppEligible({
          organizationId: scope.organizationId,
          locationId: scope.locationId,
          partyId,
          expectedPhone: expectedRecipient,
          toggleKey: "sendPharmacyReminderWhatsApp",
          optInReference: consentReference,
          session,
        });
        rHash = eligible.phoneHash;
      } catch (err: any) {
        throw new CommandError(409, err?.message || "Customer WhatsApp consent or configuration is unavailable");
      }
    } else {
      if (!party?.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(party.email)) throw new CommandError(409, "Record the customer's actual email before scheduling a reminder");
      if (party.email.trim().toLowerCase() !== expectedRecipient.toLowerCase()) throw new CommandError(409, "Customer email changed; reload and obtain consent for the current address");
      rHash = recipientHash(party.email);
    }
    const branch = await Location.findOne({ _id: scope.locationId, organizationId: scope.organizationId, isActive: { $ne: false }, "pharmacyCapability.enabled": { $ne: false } }).session(session);
    if (!branch) throw new CommandError(409, "Pharmacy branch is unavailable");
    if (invoiceId) {
      const invoice = await Invoice.findOne({ _id: invoiceId, organizationId: scope.organizationId, locationId: scope.locationId, kind: "pharmacy", deletedAt: null, "customerSnapshot.partyId": partyId }).session(session);
      if (!invoice || invoiceBalancePaise(invoice, true).balancePaise <= 0) throw new CommandError(409, "Choose a current outstanding invoice for this customer");
    }
    const reminder = await createWithSession(PharmacyCustomerReminder, { ...scope, partyId, kind: input.kind, channel, invoiceId, dueAt, consentReference, recipientHash: rHash, status: "scheduled", revision: 0, createdBy: scope.actorId }, session);
    await createWithSession(AuditLog, { organizationId: scope.organizationId, userId: scope.actorId, action: "PHARMACY_REMINDER_SCHEDULED", category: "ADMIN", targetModel: "PharmacyCustomerReminder", targetId: reminder._id, details: { kind: input.kind, channel, dueAt, consentReference } }, session);
    return String(reminder._id);
  }));
  return { id: result.resultId, locationId: scope.locationId, partyId, channel, requestKey: key, replayed: result.replayed };
}
export async function cancelCustomerReminder(req: FastifyRequest) {
  await reminderAuthority(req);
  const body = object(req.body, ["locationId", "organizationId", "organization_id"]), scope = await purchaseScope(req, body.locationId), id = identifier((req.params as { id: string }).id);
  return withTransaction(async session => {
    if (!session) throw new CommandError(503, "Reminders require transaction support");
    const reminder = await PharmacyCustomerReminder.findOneAndUpdate({ _id: id, organizationId: scope.organizationId, locationId: scope.locationId }, { $set: { status: "cancelled" }, $inc: { revision: 1 } }, { session, returnDocument: "after" });
    if (!reminder) throw new CommandError(404, "Reminder not found");
    if (reminder.messageId) await OutboundMessage.updateOne({ _id: reminder.messageId, status: { $in: ["pending", "retrying"] } }, { $set: { status: "suppressed", error: "Customer reminder cancelled" }, $unset: { nextAttemptAt: 1 } }, { session });
    await createWithSession(AuditLog, { organizationId: scope.organizationId, userId: scope.actorId, action: "PHARMACY_REMINDER_CANCELLED", category: "ADMIN", targetModel: "PharmacyCustomerReminder", targetId: reminder._id, details: {} }, session);
    return { id, locationId: scope.locationId, status: "cancelled", deliveryRecallGuaranteed: false };
  });
}
export async function recoverCustomerReminder(req: FastifyRequest) {
  await reminderAuthority(req);
  const query = object(req.query, ["locationId", "organizationId", "organization_id"]), scope = await purchaseScope(req, query.locationId), key = text((req.params as { key: string }).key, "reminder reference", 8, 100);
  if (!/^[a-zA-Z0-9_-]+$/.test(key)) throw new CommandError(400, "Invalid reminder reference");
  const receipt = await OperationReceipt.findOne({ scope: `pharmacy-reminder:${scope.organizationId}:${scope.locationId}`, key }).lean();
  const reminder = receipt?.resultId ? await PharmacyCustomerReminder.findOne({ _id: receipt.resultId, organizationId: scope.organizationId, locationId: scope.locationId, createdBy: scope.actorId }).lean() : null;
  if (!reminder) throw new CommandError(404, "No recorded reminder was found for this reference");
  return { id: String(reminder._id), partyId: String(reminder.partyId), locationId: scope.locationId, requestKey: key };
}
async function deliveryContext(reminder: Reminder, session: ClientSession | null = null) {
  const channel = reminder.channel || "email";
  const [party, user, member, org, branch] = await Promise.all([
    PharmacyParty.findOne({ _id: reminder.partyId, organizationId: reminder.organizationId, locationIds: reminder.locationId, kinds: "customer", archived: false }).session(session),
    User.findOne({ _id: reminder.createdBy, isActive: { $ne: false } }).session(session),
    OrgMember.findOne({ userId: reminder.createdBy, organizationId: reminder.organizationId }).session(session),
    Organization.findOne({ _id: reminder.organizationId, isActive: { $ne: false }, status: { $ne: "inactive" } }).select("name whatsappConfig").session(session),
    Location.findOne({ _id: reminder.locationId, organizationId: reminder.organizationId, isActive: { $ne: false }, "pharmacyCapability.enabled": { $ne: false } }).session(session),
  ]);
  if (!party || !user || !org || !branch || !member || !["all", "selected"].includes(member.locationAccess?.mode || "") || member.locationAccess?.mode === "selected" && !member.locationAccess.locationIds.some(id => String(id) === String(reminder.locationId))) return null;
  let normalizedPhone = "";
  if (channel === "whatsapp") {
    const phone = normalizePharmacyWhatsAppPhone(party.phone);
    if (!phone || phoneHash(phone) !== reminder.recipientHash) return null;
    try {
      await assertPharmacyWhatsAppEligible({
        organizationId: String(reminder.organizationId),
        locationId: String(reminder.locationId),
        partyId: String(reminder.partyId),
        expectedPhone: phone,
        toggleKey: "sendPharmacyReminderWhatsApp",
        session,
      });
    } catch {
      return null;
    }
    normalizedPhone = phone;
  } else {
    if (!party.email || recipientHash(party.email) !== reminder.recipientHash) return null;
  }
  const permissions = await getEffectivePermissions(member.role, String(reminder.organizationId), user.authVersion, true);
  if (!pharmacyAllows(permissions, "manageCustomers") || !pharmacyAllows(permissions, "viewSales")) return null;
  if (reminder.kind === "dues") {
    const invoice = await Invoice.findOne({ _id: reminder.invoiceId, organizationId: reminder.organizationId, locationId: reminder.locationId, kind: "pharmacy", deletedAt: null, "customerSnapshot.partyId": reminder.partyId }).session(session);
    if (!invoice || invoiceBalancePaise(invoice, true).balancePaise <= 0) return null;
  }
  return { party, org, phone: normalizedPhone, channel };
}
export async function mayDeliverPharmacyReminder(id: string, messageId: string) {
  const reminder = await PharmacyCustomerReminder.findOne({ _id: id, status: "queued", messageId }).select("+recipientHash");
  return Boolean(reminder && await deliveryContext(reminder));
}
export async function queueDuePharmacyReminders() {
  const smtpReady = Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
  const queryFilter: Record<string, unknown> = { status: "scheduled", dueAt: { $lte: new Date() }, ...(smtpReady ? {} : { channel: "whatsapp" }) };
  const due = await PharmacyCustomerReminder.find(queryFilter).sort({ dueAt: 1, _id: 1 }).limit(20).select("_id").lean();
  let queuedCount = 0;
  for (const candidate of due) await withTransaction(async session => {
    if (!session) throw new CommandError(503, "Reminders require transaction support");
    const reminder = await PharmacyCustomerReminder.findOneAndUpdate({ _id: candidate._id, status: "scheduled", dueAt: { $lte: new Date() } }, { $inc: { revision: 1 } }, { session, returnDocument: "after" }).select("+recipientHash");
    if (!reminder) return;
    if ((reminder.channel || "email") === "email" && !smtpReady) return;
    const context = await deliveryContext(reminder, session);
    if (!context) { reminder.status = "suppressed"; reminder.suppressionReason = "Consent, customer, invoice or staff access changed"; await reminder.save({ session }); return; }
    const plain = reminder.kind === "dues" ? `You requested an account follow-up from ${context.org.name}. Please contact the pharmacy to review your outstanding balance. If you have already paid, ask the pharmacy to reconcile your payment.` : `You requested a refill follow-up from ${context.org.name}. Please contact the pharmacy if you need assistance. A pharmacist will review any medicine request; this reminder does not prescribe or authorize a refill.`;
    const message = context.channel === "whatsapp"
      ? await enqueuePharmacyWhatsAppTemplate({
          domain: "pharmacy",
          organizationId: String(reminder.organizationId),
          locationId: String(reminder.locationId),
          partyId: String(reminder.partyId),
          to: context.phone,
          templateName: "pharmacy_refill_reminder",
          parameters: [context.org.name, reminder.kind === "dues" ? "account dues" : "refill"],
          messageText: plain,
          reminderId: String(reminder._id),
          toggleKey: "sendPharmacyReminderWhatsApp",
          idempotencyKey: `pharmacy-reminder:${reminder._id}`,
          session,
        })
      : await enqueueTransactionalEmail({ to: context.party.email!, subject: "Your requested pharmacy follow-up", text: plain, html: `<p>${plain.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</p>`, idempotencyKey: `pharmacy-reminder:${reminder._id}`, session });
    if (context.channel === "email") {
      await OutboundMessage.updateOne({ _id: message._id }, { $set: { "payload.pharmacyReminderId": String(reminder._id), "payload.organizationId": String(reminder.organizationId), "payload.locationId": String(reminder.locationId) } }, { session });
    }
    reminder.status = "queued"; reminder.messageId = message._id; await reminder.save({ session });
    await createWithSession(AuditLog, { organizationId: reminder.organizationId, userId: reminder.createdBy, action: "PHARMACY_REMINDER_QUEUED", category: "ADMIN", targetModel: "PharmacyCustomerReminder", targetId: reminder._id, details: { channel: context.channel, messageId: String(message._id), deliveryConfirmed: false } }, session);
    queuedCount++;
  });
  return queuedCount;
}
