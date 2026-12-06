import crypto from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import mongoose from "mongoose";
import { Medicine } from "../models/Medicine.ts";
import { PharmacyB2bExchangeMessage } from "../models/PharmacyB2bExchangeMessage.ts";
import { PharmacyPartnerOrder } from "../models/PharmacyPartnerOrder.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { object, text } from "../schemas/pharmacyPurchases.ts";

interface ParsedExchangeLine {
  externalCode: string;
  quantity: number;
}

function parseCsvLines(rawCsv: string): ParsedExchangeLine[] {
  const rows = rawCsv
    .split(/\r?\n/)
    .map(r => r.trim())
    .filter(Boolean);
  const out: ParsedExchangeLine[] = [];
  for (const row of rows) {
    const [code, qtyRaw] = row.split(",").map(c => c.trim().replace(/^"|"$/g, ""));
    if (!code || code.toLowerCase() === "externalcode" || code.toLowerCase() === "sku") continue;
    const qty = Math.max(1, Math.round(Number(qtyRaw || 1)));
    out.push({ externalCode: code, quantity: qty });
  }
  return out;
}

function parseEdiX12Lines(rawEdi: string): ParsedExchangeLine[] {
  const segments = rawEdi.split("~").map(s => s.trim()).filter(Boolean);
  const out: ParsedExchangeLine[] = [];
  for (const seg of segments) {
    const parts = seg.split("*");
    if (parts[0] === "PO1" || parts[0] === "IT1") {
      const qty = Math.max(1, Math.round(Number(parts[2] || 1)));
      const externalCode = (parts[7] || parts[6] || parts[1] || "SKU").trim();
      out.push({ externalCode, quantity: qty });
    }
  }
  return out;
}

export async function ingestB2bExchangeMessage(req: FastifyRequest, reply: FastifyReply) {
  const secret = process.env.PHARMACY_B2B_EXCHANGE_SECRET;
  if (secret) {
    const authSig = String(req.headers["x-b2b-signature"] || "");
    const payloadBytes = (req as any).rawBody || JSON.stringify(req.body || {});
    const expected = crypto.createHmac("sha256", secret).update(payloadBytes).digest("hex");
    const sigBuf = Buffer.from(authSig);
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      throw new CommandError(401, "Invalid B2B exchange authentication signature");
    }
  }

  const input = object(req.body, [
    "locationId",
    "provider",
    "messageType",
    "externalMessageId",
    "idempotencyKey",
    "partnerName",
    "payload",
    "rawText",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, input.locationId);
  const provider = String(input.provider || "generic_json");
  if (!["generic_json", "generic_csv", "edi_x12_850_810", "pharmarack", "retailio"].includes(provider)) {
    throw new CommandError(400, "Unsupported B2B exchange provider");
  }
  if (provider === "pharmarack" && process.env.PHARMARACK_API_ENABLED !== "true") {
    throw new CommandError(503, "Pharmarack live adapter requires official partner agreement and PHARMARACK_API_ENABLED=true; use generic_json/generic_csv/edi_x12_850_810");
  }
  if (provider === "retailio" && process.env.RETAILIO_API_ENABLED !== "true") {
    throw new CommandError(503, "Retailio live adapter requires official partner agreement and RETAILIO_API_ENABLED=true; use generic_json/generic_csv/edi_x12_850_810");
  }

  const messageType = String(input.messageType || "order");
  if (!["order", "ack", "invoice", "dispatch", "grn"].includes(messageType)) {
    throw new CommandError(400, "messageType must be order, ack, invoice, dispatch, or grn");
  }
  const externalMessageId = text(input.externalMessageId, "external message ID", 2, 120);
  const idempotencyKey = text(input.idempotencyKey || `${provider}:${externalMessageId}`, "idempotency key", 3, 120);

  const existing = await PharmacyB2bExchangeMessage.findOne({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
    idempotencyKey,
  }).lean();
  if (existing) {
    return reply.send({ success: true, data: { ...existing, id: String(existing._id), replayed: true } });
  }

  let parsedLines: ParsedExchangeLine[] = [];
  if (provider === "generic_csv" && typeof input.rawText === "string") {
    parsedLines = parseCsvLines(input.rawText);
  } else if (provider === "edi_x12_850_810" && typeof input.rawText === "string") {
    parsedLines = parseEdiX12Lines(input.rawText);
  } else if (Array.isArray((input.payload as { lines?: unknown[] } | undefined)?.lines)) {
    parsedLines = ((input.payload as { lines: Array<Record<string, unknown>> }).lines).map(l => ({
      externalCode: String(l?.externalCode || l?.sku || "SKU").trim(),
      quantity: Math.max(1, Math.round(Number(l?.quantity || 1))),
    }));
  }

  const medicines = await Medicine.find({
    locationId: scope.locationId,
    deletedAt: null,
  })
    .select("name hsnCode barcodes")
    .limit(500)
    .lean();

  const productMappings = parsedLines.map(line => {
    const matched = medicines.find(
      m =>
        m.name.toLowerCase() === line.externalCode.toLowerCase() ||
        (Array.isArray((m as any).barcodes) && (m as any).barcodes.includes(line.externalCode)) ||
        (m as any).hsnCode === line.externalCode,
    );
    return {
      externalCode: line.externalCode,
      ...(matched ? { medicineId: matched._id } : {}),
      quantity: line.quantity,
    };
  });

  const saved = await withTransaction(async session => {
    if (!session) throw new CommandError(503, "B2B exchange ingestion requires transaction support");
    let linkedPartnerOrderId: mongoose.Types.ObjectId | undefined;
    if (messageType === "order" && parsedLines.length > 0) {
      const partyName = typeof input.partnerName === "string" && input.partnerName.trim() ? input.partnerName.trim() : `${provider} Partner`;
      const matchedParty = await (await import("../models/PharmacyParty.ts")).PharmacyParty.findOne({
        organizationId: scope.organizationId,
        locationIds: scope.locationId,
        archived: false,
        normalizedName: partyName.toLowerCase(),
      })
        .select("_id gstin")
        .session(session)
        .lean();
      const poDoc = await createWithSession(
        PharmacyPartnerOrder,
        {
          buyerOrganizationId: new mongoose.Types.ObjectId(scope.organizationId),
          buyerLocationId: new mongoose.Types.ObjectId(scope.locationId),
          buyerPartyName: partyName,
          ...(matchedParty?.gstin ? { buyerGstin: matchedParty.gstin } : {}),
          buyerOrderId: new mongoose.Types.ObjectId(),
          buyerOrderNumber: externalMessageId,
          supplierOrganizationId: new mongoose.Types.ObjectId(scope.organizationId),
          supplierLocationId: new mongoose.Types.ObjectId(scope.locationId),
          supplierPartyId: matchedParty?._id || new mongoose.Types.ObjectId(),
          status: "received",
          lines: productMappings.map((pm, idx) => ({
            lineId: `b2b_${idx + 1}`,
            medicineName: pm.externalCode,
            quantity: pm.quantity,
            unitLabel: "unit",
          })),
        },
        session,
      );
      linkedPartnerOrderId = poDoc._id;
    }

    const msg = await createWithSession(
      PharmacyB2bExchangeMessage,
      {
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        provider,
        direction: "inbound",
        messageType,
        externalMessageId,
        idempotencyKey,
        ...(typeof input.partnerName === "string" && input.partnerName.trim() ? { partnerName: input.partnerName.trim() } : {}),
        productMappings,
        ...(linkedPartnerOrderId ? { linkedPartnerOrderId } : {}),
        status: messageType === "ack" || messageType === "grn" || messageType === "invoice" ? "reconciled" : "processed",
        payloadSummary: `${provider} ${messageType} (${parsedLines.length} lines)`,
        actorId: scope.actorId,
      },
      session,
    );
    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_B2B_EXCHANGE_INGESTED",
        category: "BILLING",
        targetModel: "PharmacyB2bExchangeMessage",
        targetId: msg._id,
        details: { provider, messageType, externalMessageId, linesCount: parsedLines.length },
      },
      session,
    );
    return msg;
  });

  return reply.code(201).send({
    success: true,
    data: { ...saved.toJSON(), id: String(saved._id), replayed: false },
  });
}

export async function listB2bExchangeMessages(req: FastifyRequest, reply: FastifyReply) {
  const query = object(req.query, ["locationId", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, query.locationId);
  const items = await PharmacyB2bExchangeMessage.find({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
  })
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
  return reply.send({ success: true, data: { items } });
}
