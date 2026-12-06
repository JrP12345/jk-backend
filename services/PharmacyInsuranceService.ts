import crypto from "node:crypto";
import mongoose from "mongoose";
import type { FastifyReply, FastifyRequest } from "fastify";
import { Claim } from "../models/Claim.ts";
import { InsuranceTariff } from "../models/InsuranceTariff.ts";
import { Invoice } from "../models/Invoice.ts";
import { InvoiceCollectionReceipt } from "../models/InvoiceCollectionReceipt.ts";
import { Patient } from "../models/Patient.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { appendInvoiceCollection, invoiceBalancePaise } from "./InvoicePaymentService.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { pharmacyRequestAllows } from "./PharmacyCapabilityService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { identifier, object, text, whole } from "../schemas/pharmacyPurchases.ts";

function validPercent(value: unknown, fallback = 0) {
  if (value === undefined || value === "") return fallback;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0 || num > 100) {
    throw new CommandError(400, "Co-pay percentage must be a finite number between 0 and 100");
  }
  return num;
}

export async function calculatePharmacyInsuranceSplit(params: {
  organizationId: unknown;
  tpaName: string;
  defaultCopayPercent?: number;
  preAuthCeilingPaise?: number;
  lines: Array<{ serviceCode?: string; totalPaise: number }>;
}) {
  const tariffs = await InsuranceTariff.find({
    organizationId: String(params.organizationId) as any,
    tpaName: params.tpaName.trim(),
    isActive: true,
  }).lean();
  const byCode = new Map(tariffs.map(t => [t.serviceCode.toUpperCase(), t]));

  let grossPaise = 0;
  let disallowedPaise = 0;
  let rawPayerPaise = 0;
  let patientCopayPaise = 0;

  for (const line of params.lines) {
    const amount = Math.max(0, Math.round(line.totalPaise));
    grossPaise += amount;
    const tariff = line.serviceCode ? byCode.get(line.serviceCode.trim().toUpperCase()) : undefined;
    if (tariff?.isDisallowed) {
      disallowedPaise += amount;
      patientCopayPaise += amount;
      continue;
    }
    const copayPct = tariff ? tariff.coPayPercentage : validPercent(params.defaultCopayPercent, 0);
    const copay = Math.round((amount * Math.max(0, Math.min(100, copayPct))) / 100);
    const payer = amount - copay;
    rawPayerPaise += payer;
    patientCopayPaise += copay;
  }

  let payerSharePaise = rawPayerPaise;
  let preAuthExceededPaise = 0;
  if (typeof params.preAuthCeilingPaise === "number" && params.preAuthCeilingPaise >= 0 && payerSharePaise > params.preAuthCeilingPaise) {
    preAuthExceededPaise = payerSharePaise - params.preAuthCeilingPaise;
    payerSharePaise = params.preAuthCeilingPaise;
    patientCopayPaise += preAuthExceededPaise;
  }

  return {
    grossPaise,
    payerSharePaise,
    patientCopayPaise,
    disallowedPaise,
    preAuthExceededPaise,
  };
}

export async function quotePharmacyInsuranceSplit(req: FastifyRequest, reply: FastifyReply) {
  const input = object(req.body, [
    "locationId",
    "tpaName",
    "defaultCopayPercent",
    "preAuthCeilingPaise",
    "lines",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, input.locationId);
  const tpaName = text(input.tpaName, "TPA / payer name", 2, 120);
  const rawLines = Array.isArray(input.lines) ? input.lines : [];
  if (!rawLines.length) throw new CommandError(400, "Split-billing quote requires at least 1 line");

  const split = await calculatePharmacyInsuranceSplit({
    organizationId: scope.organizationId,
    tpaName,
    defaultCopayPercent: validPercent(input.defaultCopayPercent, 0),
    preAuthCeilingPaise: input.preAuthCeilingPaise !== undefined ? whole(input.preAuthCeilingPaise, "pre-auth ceiling") : undefined,
    lines: rawLines.map((l: any) => ({
      serviceCode: typeof l?.serviceCode === "string" ? l.serviceCode : undefined,
      totalPaise: whole(l?.totalPaise ?? 0, "line total"),
    })),
  });

  return reply.send({ success: true, data: split });
}

export async function submitPharmacyInsuranceClaim(req: FastifyRequest, reply: FastifyReply) {
  const input = object(req.body, [
    "locationId",
    "invoiceId",
    "patientId",
    "payerName",
    "policyNumber",
    "preAuthCode",
    "preAuthCeilingPaise",
    "defaultCopayPercent",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, input.locationId);
  const invoiceId = identifier(input.invoiceId);
  const patientId = identifier(input.patientId);
  const payerName = text(input.payerName, "TPA / insurer name", 2, 120);
  const policyNumber = text(input.policyNumber, "policy number", 2, 80);

  const [invoice, patient] = await Promise.all([
    Invoice.findOne({ _id: invoiceId, organizationId: scope.organizationId, locationId: scope.locationId, deletedAt: null, status: { $nin: ["cancelled", "refunded"] } }).lean(),
    Patient.findOne({ _id: patientId, organizationId: scope.organizationId, deletedAt: null }).select("_id").lean(),
  ]);
  if (!invoice) throw new CommandError(404, "Active pharmacy/clinical invoice not found at this branch");
  if (!patient) throw new CommandError(404, "Patient not found in this organization");
  if ((invoice as any).patientId && String((invoice as any).patientId) !== patientId) {
    throw new CommandError(400, "Invoice patient does not match claim patient");
  }
  const invBal = invoiceBalancePaise(invoice, false);
  if (invBal.balancePaise <= 0) {
    throw new CommandError(409, "Invoice has no remaining unpaid balance to claim");
  }
  if (await Claim.exists({ organizationId: scope.organizationId, invoiceId, status: { $in: ["submitted", "under_review", "approved", "settled"] } })) {
    throw new CommandError(409, "An active or settled insurance claim already exists for this invoice");
  }

  const grandPaise = Math.round(Number((invoice as any).totalAmount || 0) * 100);
  const split = await calculatePharmacyInsuranceSplit({
    organizationId: scope.organizationId,
    tpaName: payerName,
    defaultCopayPercent: validPercent(input.defaultCopayPercent, 0),
    preAuthCeilingPaise: input.preAuthCeilingPaise !== undefined ? whole(input.preAuthCeilingPaise, "pre-auth ceiling") : undefined,
    lines: [{ totalPaise: grandPaise }],
  });

  const claim = await withTransaction(async session => {
    if (!session) throw new CommandError(503, "Insurance claim submission requires transaction support");
    const created = await createWithSession(
      Claim,
      {
        claimNumber: `CLM-${crypto.randomBytes(4).toString("hex").toUpperCase()}`,
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        patientId,
        invoiceId,
        payerName,
        policyNumber,
        preAuthCode: typeof input.preAuthCode === "string" ? input.preAuthCode.trim() : "",
        totalClaimAmount: split.payerSharePaise / 100,
        status: "submitted",
        submittedAt: new Date(),
      },
      session,
    );
    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_INSURANCE_CLAIM_SUBMITTED",
        category: "BILLING",
        targetModel: "Claim",
        targetId: created._id,
        details: { invoiceId, payerName, payerSharePaise: split.payerSharePaise, patientCopayPaise: split.patientCopayPaise },
      },
      session,
    );
    return created;
  });

  return reply.code(201).send({
    success: true,
    data: {
      claimId: String(claim._id),
      claimNumber: claim.claimNumber,
      split,
    },
  });
}

export async function listPharmacyClaims(req: FastifyRequest, reply: FastifyReply) {
  const query = object(req.query, ["locationId", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, query.locationId);
  const items = await Claim.find({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
  })
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
  return reply.send({ success: true, data: { items } });
}

export async function adjudicatePharmacyClaim(req: FastifyRequest, reply: FastifyReply) {
  const { id } = req.params as { id: string };
  const input = object(req.body, [
    "locationId",
    "status",
    "approvedAmount",
    "copayAmount",
    "rejectionReason",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, input.locationId);
  const claimId = identifier(id);
  const status = String(input.status || "");
  if (!["approved", "settled", "rejected", "under_review"].includes(status)) {
    throw new CommandError(400, "Valid claim status (under_review, approved, settled, rejected) is required");
  }
  if (status === "settled" && req.user?.role !== "root" && !await pharmacyRequestAllows(req, "collect")) {
    throw new CommandError(403, "Collection permission (PHARMACY_COLLECT_PAYMENT) is required to settle claims");
  }

  const updated = await withTransaction(async session => {
    if (!session) throw new CommandError(503, "Claim adjudication requires transaction support");
    const claim = await Claim.findOne({
      _id: claimId,
      organizationId: scope.organizationId,
      locationId: scope.locationId,
    }).session(session);
    if (!claim) throw new CommandError(404, "Insurance claim not found");

    const allowed: Record<string, string[]> = {
      submitted: ["under_review", "approved", "rejected"],
      under_review: ["approved", "rejected"],
      approved: ["settled"],
      rejected: [],
      settled: [],
    };
    if (!allowed[claim.status]?.includes(status)) {
      throw new CommandError(409, `Cannot transition claim from ${claim.status} to ${status}`);
    }

    if (input.approvedAmount !== undefined) {
      const amt = Number(input.approvedAmount);
      if (!Number.isFinite(amt) || amt < 0 || amt > claim.totalClaimAmount) {
        throw new CommandError(400, "Approved amount cannot exceed submitted claim total");
      }
      claim.approvedAmount = amt;
    }
    if (input.copayAmount !== undefined) {
      const copay = Number(input.copayAmount);
      if (!Number.isFinite(copay) || copay < 0 || copay > claim.totalClaimAmount) {
        throw new CommandError(400, "Co-pay amount must be finite and within the claim total");
      }
      claim.copayAmount = copay;
    }
    if (typeof input.rejectionReason === "string") claim.rejectionReason = input.rejectionReason;
    claim.status = status as any;
    claim.adjudicatedAt = new Date();
    await claim.save({ session });

    if (status === "settled" && claim.invoiceId) {
      const settledAmt = Number(claim.approvedAmount ?? claim.totalClaimAmount);
      const settledPaise = Math.round(settledAmt * 100);
      if (settledPaise > 0) {
        const invoice = await Invoice.findOne({
          _id: claim.invoiceId,
          organizationId: scope.organizationId,
          locationId: scope.locationId,
          deletedAt: null,
        }).session(session);
        if (!invoice) throw new CommandError(404, "Claimed invoice not found at this branch");
        const before = invoiceBalancePaise(invoice, true);
        if (settledPaise > before.balancePaise) {
          throw new CommandError(409, "Claim settlement amount exceeds remaining invoice balance");
        }
        const paidAt = new Date();
        const receiptId = new mongoose.Types.ObjectId();
        const opKey = `claim-settle-${claim._id}`;
        const entries = [
          {
            componentId: `claim-${claim.claimNumber}`,
            amountPaise: settledPaise,
            paymentMethod: "insurance",
            referenceNumber: claim.claimNumber,
            notes: `TPA settlement (${claim.payerName})`,
          },
        ];
        const colResult = appendInvoiceCollection(invoice, entries, {
          key: opKey,
          actorId: scope.actorId,
          receiptId,
          paidAt,
          strictLedger: true,
        });
        invoice.paymentRevision = (invoice.paymentRevision ?? 0) + 1;
        await invoice.save({ session });
        await createWithSession(
          InvoiceCollectionReceipt,
          {
            _id: receiptId,
            organizationId: scope.organizationId,
            locationId: scope.locationId,
            invoiceId: invoice._id,
            invoiceNumber: invoice.invoiceNumber,
            actorId: scope.actorId,
            operationKey: opKey,
            currency: invoice.currency || "INR",
            paidAt,
            ...colResult,
            creditedPaise: before.creditedPaise,
            revision: invoice.paymentRevision,
            cashTenderedPaise: 0,
            cashChangePaise: 0,
            evidenceMode: "staff_confirmed_manual",
            entries,
          },
          session,
        );
      }
    }

    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_INSURANCE_CLAIM_ADJUDICATED",
        category: "BILLING",
        targetModel: "Claim",
        targetId: claim._id,
        details: { status, approvedAmount: claim.approvedAmount },
      },
      session,
    );
    return claim;
  });

  return reply.send({ success: true, data: updated.toJSON() });
}
