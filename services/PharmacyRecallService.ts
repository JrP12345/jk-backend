import crypto from "node:crypto";
import mongoose from "mongoose";
import type { FastifyRequest } from "fastify";
import { AuditLog } from "../models/AuditLog.ts";
import { Invoice } from "../models/Invoice.ts";
import { Location } from "../models/Location.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { Notification } from "../models/Notification.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { Patient } from "../models/Patient.ts";
import { PharmacyDeliveryChallan } from "../models/PharmacyDeliveryChallan.ts";
import { PharmacyDispense } from "../models/PharmacyDispense.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyPickup } from "../models/PharmacyPickup.ts";
import { PharmacyRecall, RECALL_SEVERITIES } from "../models/PharmacyRecall.ts";
import { PharmacyTransfer } from "../models/PharmacyTransfer.ts";
import { Role } from "../models/Role.ts";
import { broadcastRealtimeNotification } from "../notifications/websocket.ts";
import { identifier, object, text, whole } from "../schemas/pharmacyPurchases.ts";
import { requireStockTransaction, stockRevisionFilter } from "../utilities/pharmacyInventory.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { enqueueTransactionalEmail } from "./CommunicationOutbox.ts";
import { tryQueuePharmacyRecallWhatsApp } from "./PharmacyDocumentShareService.ts";
import { resolveStaffLocationGrant } from "./LocationAccessService.ts";
import { assertAccountingDateOpen } from "./PharmacyAccountingPeriodService.ts";
import { pharmacyRequestAllows } from "./PharmacyCapabilityService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { appendStockMovement } from "./PharmacyStockMovementService.ts";

function maskPhone(phone?: string | null) {
  const digits = String(phone || "").replace(/\D/g, "");
  if (digits.length < 4) return "";
  return `${"*".repeat(Math.max(2, digits.length - 4))}${digits.slice(-4)}`;
}

async function assertOrgOwner(req: FastifyRequest, _scope: { actorId: string; organizationId: string }) {
  if (!(await pharmacyRequestAllows(req, "manageSettings"))) {
    throw new CommandError(403, "Closed-loop recall orchestration requires pharmacy owner or organization administrator authority");
  }
}

function presentRecall(doc: any) {
  const obj = typeof doc.toObject === "function" ? doc.toObject() : doc;
  const { _id, __v: _v, normalizedRecallNumber: _n, ...rest } = obj;
  return {
    ...rest,
    id: String(_id),
    medicineId: String(rest.medicineId),
    initiatedLocationId: String(rest.initiatedLocationId),
    ...(rest.globalProductId ? { globalProductId: String(rest.globalProductId) } : {}),
    branchScopes: (rest.branchScopes || []).map((b: any) => ({
      ...b,
      locationId: String(b.locationId),
      medicineId: String(b.medicineId),
      batchIds: (b.batchIds || []).map(String),
    })),
    affectedSupplies: (rest.affectedSupplies || []).map((s: any) => ({
      id: String(s._id),
      supplyType: s.supplyType,
      documentNumber: s.documentNumber,
      locationId: String(s.locationId),
      branchName: s.branchName,
      suppliedAt: s.suppliedAt,
      quantity: s.quantity,
      returnedQuantity: s.returnedQuantity,
      recipientName: s.recipientName,
      recipientPhoneMasked: s.recipientPhoneMasked,
      recipientEmail: s.recipientEmail,
      notificationStatus: s.notificationStatus,
      notifiedAt: s.notifiedAt,
      customerOutcomeNote: s.customerOutcomeNote,
    })),
  };
}

function recallVisibleToGrant(recall: any, grant?: string[]): boolean {
  if (grant === undefined) return true;
  if (grant.includes(String(recall.initiatedLocationId))) return true;
  return (recall.branchScopes || []).some((b: any) => grant.includes(String(b.locationId)));
}

function recallCoveredByGrant(recall: any, grant?: string[]): boolean {
  if (grant === undefined) return true;
  if (!grant.includes(String(recall.initiatedLocationId))) return false;
  return (recall.branchScopes || []).every((b: any) => grant.includes(String(b.locationId)));
}

export async function listPharmacyRecalls(req: FastifyRequest) {
  const query = object(req.query, ["locationId", "status", "cursor", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, query.locationId);
  if (!(await pharmacyRequestAllows(req, "viewStock"))) {
    throw new CommandError(403, "Stock visibility is required to view recalls");
  }
  const grant = req.user?.role === "root" ? undefined : await resolveStaffLocationGrant(scope.actorId, scope.organizationId, req.user!.role, true);
  const filter: Record<string, unknown> = { organizationId: scope.organizationId };
  if (grant !== undefined) {
    filter.$or = [{ initiatedLocationId: { $in: grant } }, { "branchScopes.locationId": { $in: grant } }];
  }
  if (query.status !== undefined && ["holds_applied", "notified", "recovering", "closed"].includes(String(query.status))) {
    filter.status = String(query.status);
  }
  if (query.cursor) filter._id = { $lt: identifier(query.cursor) };

  const rows = await PharmacyRecall.find(filter).sort({ _id: -1 }).limit(26).lean();
  const page = rows.slice(0, 25);
  return {
    locationId: scope.locationId,
    items: page.map(presentRecall),
    nextCursor: rows.length > 25 ? String(page.at(-1)!._id) : null,
  };
}

export async function readPharmacyRecall(req: FastifyRequest, id: string) {
  const query = object(req.query, ["locationId", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, query.locationId);
  if (!(await pharmacyRequestAllows(req, "viewStock"))) {
    throw new CommandError(403, "Stock visibility is required to view recalls");
  }
  const grant = req.user?.role === "root" ? undefined : await resolveStaffLocationGrant(scope.actorId, scope.organizationId, req.user!.role, true);
  const recall = await PharmacyRecall.findOne({ _id: identifier(id), organizationId: scope.organizationId }).lean();
  if (!recall || !recallVisibleToGrant(recall, grant)) throw new CommandError(404, "Recall record not found");
  return presentRecall(recall);
}

export async function initiateClosedLoopRecall(req: FastifyRequest) {
  const body = object(req.body, [
    "locationId",
    "medicineId",
    "batchId",
    "batchNumber",
    "severity",
    "reason",
    "noticeReference",
    "confirmed",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, body.locationId);
  await assertOrgOwner(req, scope);
  if (body.confirmed !== true) {
    throw new CommandError(400, "Explicitly confirm initiating a cross-branch lot recall and quarantine hold");
  }
  const medicineId = identifier(body.medicineId);
  const batchId = body.batchId !== undefined ? identifier(body.batchId) : undefined;
  const reason = text(body.reason, "recall reason", 3, 500);
  const noticeReference = text(body.noticeReference, "recall notice reference", 3, 200);
  const severity = (body.severity === undefined ? "class_ii" : String(body.severity)) as (typeof RECALL_SEVERITIES)[number];
  if (!(RECALL_SEVERITIES as readonly string[]).includes(severity)) {
    throw new CommandError(400, "Invalid recall severity classification");
  }
  const explicitBatchNumber =
    typeof body.batchNumber === "string" && body.batchNumber.trim() ? text(body.batchNumber, "batch number", 1, 100) : undefined;

  const grant = req.user?.role === "root" ? undefined : await resolveStaffLocationGrant(scope.actorId, scope.organizationId, req.user!.role, true);

  const created = await withTransaction(async session => {
    requireStockTransaction(session);
    const seedProduct = await Medicine.findOne({ _id: medicineId, locationId: scope.locationId }).session(session);
    if (!seedProduct) throw new CommandError(404, "Medicine not found at initiating branch");
    const sourceBatch = batchId
      ? await MedicineBatch.findOne({ _id: batchId, organizationId: scope.organizationId, locationId: scope.locationId, medicineId: seedProduct._id }).session(session)
      : null;
    if (batchId && !sourceBatch) throw new CommandError(404, "Selected batch not found at initiating branch");
    const targetBatchNumber = explicitBatchNumber || sourceBatch?.batchNumber;

    const branches = await Location.find({
      organizationId: scope.organizationId,
      isActive: { $ne: false },
      ...(grant ? { _id: { $in: grant } } : {}),
    })
      .select("name pharmacyOfflineOwner")
      .limit(100)
      .session(session);
    const branchMap = new Map(branches.map(b => [String(b._id), b]));

    const identity = [
      { _id: seedProduct._id },
      ...(seedProduct.globalProductId ? [{ globalProductId: seedProduct.globalProductId }] : []),
      ...(seedProduct.barcodes?.length ? [{ barcodes: { $in: seedProduct.barcodes } }] : []),
    ];
    const branchProducts = await Medicine.find({
      locationId: { $in: branches.map(b => b._id) },
      $or: identity,
    }).session(session);
    const productIds = branchProducts.map(m => m._id);

    const matchingLots = await MedicineBatch.find({
      organizationId: scope.organizationId,
      locationId: { $in: branches.map(b => b._id) },
      medicineId: { $in: productIds },
      ...(targetBatchNumber ? { batchNumber: targetBatchNumber } : {}),
    }).session(session);

    const now = new Date();
    await Location.updateMany(
      { _id: { $in: branches.map(b => b._id) }, organizationId: scope.organizationId },
      { $set: { pharmacySaleControlUpdatedAt: now } },
      { session, timestamps: false },
    );

    const branchScopes: any[] = [];
    for (const prod of branchProducts) {
      const branch = branchMap.get(String(prod.locationId));
      if (!branch) continue;
      const lots = matchingLots.filter(l => String(l.medicineId) === String(prod._id) && String(l.locationId) === String(prod.locationId));
      const physicalUnits = lots.reduce((sum, l) => sum + Number(l.quantity || 0), 0);

      // Apply product/lot saleControl holds & transition lots to quarantined
      if (!targetBatchNumber) {
        const nextRev = (prod.saleControl?.revision || 0) + 1;
        prod.set("saleControl", {
          revision: nextRev,
          blocked: true,
          reason,
          reviewReference: noticeReference,
          changedAt: now,
          changedBy: scope.actorId,
          blockedAt: prod.saleControl?.blockedAt || now,
        });
        await prod.save({ session });
      }
      let quarantinedUnits = 0;
      for (const lot of lots) {
        const nextRev = (lot.saleControl?.revision || 0) + 1;
        lot.set("saleControl", {
          revision: nextRev,
          blocked: true,
          reason,
          reviewReference: noticeReference,
          changedAt: now,
          changedBy: scope.actorId,
          blockedAt: lot.saleControl?.blockedAt || now,
        });
        if (lot.status === "active" || lot.status === "expired" || lot.status === "quarantined") {
          lot.status = "quarantined";
          lot.quarantineReason = `${noticeReference}: ${reason}`.slice(0, 300);
          lot.quarantinedAt = lot.quarantinedAt || now;
          if (lot.quantity > 0) quarantinedUnits += lot.quantity;
        }
        await lot.save({ session });
      }

      branchScopes.push({
        locationId: prod.locationId,
        branchName: branch.name,
        medicineId: prod._id,
        batchIds: lots.map(l => l._id),
        physicalUnitsAtStart: physicalUnits,
        quarantinedUnits,
        disposedUnits: 0,
        supplierReturnedUnits: 0,
        customerReturnedUnits: 0,
        holdApplied: true,
        ...(branch.pharmacyOfflineOwner
          ? { offlineNotice: "An offline billing PC holds this branch; contact its operator immediately to halt issuance." }
          : {}),
      });
    }

    // Trace all channels: Retail & Clinical dispenses, Wholesale invoices, Challans, Transfers, Pickups
    const affectedSupplies: any[] = [];
    const seenDocKeys = new Set<string>();

    const dispenses = await PharmacyDispense.find({
      organizationId: scope.organizationId,
      locationId: { $in: branches.map(b => b._id) },
      lines: {
        $elemMatch: {
          medicineId: { $in: productIds },
          ...(targetBatchNumber
            ? { $or: [{ "batches.batchNumber": targetBatchNumber }, { "pricingAllocations.batchNumber": targetBatchNumber }] }
            : {}),
        },
      },
    })
      .sort({ _id: -1 })
      .limit(100)
      .session(session)
      .lean();

    const invoiceIds = [...new Set(dispenses.map(d => d.invoiceId).filter(Boolean))];
    const invoices = invoiceIds.length
      ? await Invoice.find({ _id: { $in: invoiceIds }, organizationId: scope.organizationId })
          .select("invoiceNumber documentVersion patientId customerSnapshot buyerSnapshot")
          .session(session)
          .lean()
      : [];
    const invoiceMap = new Map(invoices.map(i => [String(i._id), i]));
    const retailPartyIds = [
      ...new Set(
        invoices
          .map(i => (i as any).customerSnapshot?.partyId || (i as any).buyerSnapshot?.partyId)
          .filter(Boolean)
          .map(String),
      ),
    ];
    const retailParties = retailPartyIds.length
      ? await PharmacyParty.find({ _id: { $in: retailPartyIds }, organizationId: scope.organizationId })
          .select("name phone email")
          .session(session)
          .lean()
      : [];
    const retailPartyMap = new Map(retailParties.map(p => [String(p._id), p]));
    const patientIds = [...new Set([...dispenses.map(d => d.patientId).filter(Boolean), ...invoices.map(i => i.patientId).filter(Boolean)])];
    const patients = patientIds.length
      ? await Patient.find({ _id: { $in: patientIds }, organizationId: scope.organizationId }).select("name phone email").session(session).lean()
      : [];
    const patientMap = new Map(patients.map(p => [String(p._id), p]));

    for (const d of dispenses) {
      const matchedQty = (d.lines || [])
        .filter((l: any) => productIds.some(pid => String(pid) === String(l.medicineId)))
        .reduce((sum: number, l: any) => {
          if (!targetBatchNumber) return sum + Number(l.quantity || 0);
          const lots = d.inventoryMode === "billing_only" ? l.pricingAllocations || [] : l.batches || [];
          return sum + lots.filter((x: any) => x.batchNumber === targetBatchNumber).reduce((s: number, x: any) => s + Number(x.quantity || 0), 0);
        }, 0);
      if (matchedQty <= 0) continue;
      const inv = invoiceMap.get(String(d.invoiceId));
      const pat = (d.patientId && patientMap.get(String(d.patientId))) || (inv?.patientId && patientMap.get(String(inv.patientId)));
      const partyId = (inv as any)?.customerSnapshot?.partyId || (inv as any)?.buyerSnapshot?.partyId;
      const party = partyId ? retailPartyMap.get(String(partyId)) : undefined;
      const phone = (inv as any)?.customerSnapshot?.phone || party?.phone || (pat as any)?.phone || "";
      const email = (inv as any)?.customerSnapshot?.email || (inv as any)?.buyerSnapshot?.email || party?.email || (pat as any)?.email || "";
      const recName = (inv as any)?.customerSnapshot?.name || party?.name || (pat as any)?.name || "Walk-in customer";
      const sType = d.kind === "clinical" ? "clinical" : "retail";
      const docKey = `${sType}:${String(d.invoiceId)}`;
      if (seenDocKeys.has(docKey)) continue;
      seenDocKeys.add(docKey);
      affectedSupplies.push({
        supplyType: sType,
        documentId: d.invoiceId,
        documentNumber: inv?.invoiceNumber || "Retail/Clinical Bill",
        locationId: d.locationId,
        branchName: branchMap.get(String(d.locationId))?.name || "Branch",
        suppliedAt: d.createdAt || now,
        quantity: matchedQty,
        returnedQuantity: 0,
        recipientName: recName,
        recipientPhoneMasked: maskPhone(phone),
        ...(email ? { recipientEmail: email } : {}),
        ...(partyId ? { partyId } : {}),
        ...(d.patientId ? { patientId: d.patientId } : {}),
        notificationStatus: email || phone ? "not_sent" : "no_contact",
      });
    }

    const wholesaleInvoices = await Invoice.find({
      organizationId: scope.organizationId,
      locationId: { $in: branches.map(b => b._id) },
      documentVersion: 4,
      deletedAt: null,
      "items.medicineId": { $in: productIds },
    })
      .sort({ _id: -1 })
      .limit(100)
      .select("invoiceNumber locationId issuedAt items buyerSnapshot")
      .session(session)
      .lean();
    for (const inv of wholesaleInvoices) {
      const matchedQty = (inv.items || [])
        .filter((it: any) => productIds.some(pid => String(pid) === String(it.medicineId)))
        .reduce((sum: number, it: any) => {
          if (!targetBatchNumber) return sum + Number(it.quantity || 0);
          return (
            sum +
            (it.batches || [])
              .filter((b: any) => b.batchNumber === targetBatchNumber)
              .reduce((s: number, b: any) => s + Number(b.quantity || 0), 0)
          );
        }, 0);
      if (matchedQty <= 0) continue;
      const docKey = `wholesale_invoice:${String(inv._id)}`;
      if (seenDocKeys.has(docKey)) continue;
      seenDocKeys.add(docKey);
      const email = (inv as any).buyerSnapshot?.email || "";
      const phone = (inv as any).buyerSnapshot?.phone || "";
      affectedSupplies.push({
        supplyType: "wholesale_invoice",
        documentId: inv._id,
        documentNumber: inv.invoiceNumber || "Wholesale Invoice",
        locationId: inv.locationId,
        branchName: branchMap.get(String(inv.locationId))?.name || "Branch",
        suppliedAt: inv.issuedAt || now,
        quantity: matchedQty,
        returnedQuantity: 0,
        recipientName: (inv as any).buyerSnapshot?.name || "Wholesale Buyer",
        recipientPhoneMasked: maskPhone(phone),
        ...(email ? { recipientEmail: email } : {}),
        ...((inv as any).buyerSnapshot?.partyId ? { partyId: (inv as any).buyerSnapshot.partyId } : {}),
        notificationStatus: email || phone ? "not_sent" : "no_contact",
      });
    }

    const challans = await PharmacyDeliveryChallan.find({
      organizationId: scope.organizationId,
      locationId: { $in: branches.map(b => b._id) },
      status: { $ne: "returned" },
      "lines.medicineId": { $in: productIds },
    })
      .sort({ _id: -1 })
      .limit(100)
      .select("challanNumber locationId issuedAt buyerId buyerSnapshot lines")
      .session(session)
      .lean();
    for (const ch of challans) {
      const matchedQty = (ch.lines || [])
        .filter((l: any) => productIds.some(pid => String(pid) === String(l.medicineId)))
        .reduce((sum: number, l: any) => {
          if (!targetBatchNumber) return sum + Number(l.quantity || 0);
          return (
            sum +
            (l.batches || [])
              .filter((b: any) => b.batchNumber === targetBatchNumber)
              .reduce((s: number, b: any) => s + Number(b.quantity || 0), 0)
          );
        }, 0);
      if (matchedQty <= 0) continue;
      const email = ch.buyerSnapshot?.email || "";
      const phone = ch.buyerSnapshot?.phone || "";
      affectedSupplies.push({
        supplyType: "challan",
        documentId: ch._id,
        documentNumber: ch.challanNumber,
        locationId: ch.locationId,
        branchName: branchMap.get(String(ch.locationId))?.name || "Branch",
        suppliedAt: ch.issuedAt,
        quantity: matchedQty,
        returnedQuantity: 0,
        recipientName: ch.buyerSnapshot?.name || "Challan Recipient",
        recipientPhoneMasked: maskPhone(phone),
        ...(email ? { recipientEmail: email } : {}),
        ...(ch.buyerId ? { partyId: ch.buyerId } : {}),
        notificationStatus: email || phone ? "not_sent" : "no_contact",
      });
    }

    const transfers = await PharmacyTransfer.find({
      organizationId: scope.organizationId,
      status: { $in: ["in_transit", "closed"] },
      $or: [{ sourceMedicineId: { $in: productIds } }, { destinationMedicineId: { $in: productIds } }],
    })
      .sort({ _id: -1 })
      .limit(50)
      .session(session)
      .lean();
    for (const tr of transfers) {
      const batchVal = (tr as any).sourceSnapshot?.batchNumber;
      if (targetBatchNumber && batchVal && batchVal !== targetBatchNumber) continue;
      affectedSupplies.push({
        supplyType: "transfer",
        documentId: tr._id,
        documentNumber: tr.challanNumber || tr.interBranchInvoiceNumber || tr.transportReference,
        locationId: tr.destinationLocationId,
        branchName: branchMap.get(String(tr.destinationLocationId))?.name || "Destination Branch",
        suppliedAt: tr.dispatchedAt || tr.createdAt || now,
        quantity: tr.dispatchedQuantity || tr.quantity,
        returnedQuantity: 0,
        recipientName: branchMap.get(String(tr.destinationLocationId))?.name || "Receiving Branch",
        recipientPhoneMasked: "",
        notificationStatus: "not_sent",
      });
    }

    const pickups = await PharmacyPickup.find({
      organizationId: scope.organizationId,
      locationId: { $in: branches.map(b => b._id) },
      status: { $in: ["ready", "collected"] },
      "items.medicineId": { $in: productIds },
    })
      .sort({ _id: -1 })
      .limit(50)
      .session(session)
      .lean();
    for (const pk of pickups) {
      const matchedQty = (pk.items || [])
        .filter((it: any) => productIds.some(pid => String(pid) === String(it.medicineId)))
        .reduce((s: number, it: any) => s + Number(it.quantity || 0), 0);
      if (matchedQty <= 0) continue;
      affectedSupplies.push({
        supplyType: "pickup",
        documentId: pk._id,
        documentNumber: pk.invoiceNumber || pk.reference,
        locationId: pk.locationId,
        branchName: branchMap.get(String(pk.locationId))?.name || "Branch",
        suppliedAt: pk.collectedAt || pk.readyAt || pk.createdAt,
        quantity: matchedQty,
        returnedQuantity: 0,
        recipientName: "Pickup customer",
        recipientPhoneMasked: "",
        notificationStatus: "not_sent",
      });
    }

    const totalStockUnits = branchScopes.reduce((s, b) => s + b.physicalUnitsAtStart, 0);
    const quarantinedUnits = branchScopes.reduce((s, b) => s + b.quarantinedUnits, 0);
    const recallNumber = `RCL-${now.getUTCFullYear()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;

    const doc = await createWithSession(
      PharmacyRecall,
      {
        organizationId: scope.organizationId,
        initiatedLocationId: scope.locationId,
        recallNumber,
        normalizedRecallNumber: recallNumber.toUpperCase(),
        medicineId: seedProduct._id,
        ...(seedProduct.globalProductId ? { globalProductId: seedProduct.globalProductId } : {}),
        productName: seedProduct.name,
        ...(targetBatchNumber ? { batchNumber: targetBatchNumber } : {}),
        severity,
        reason,
        noticeReference,
        status: "holds_applied",
        revision: 1,
        branchScopes,
        affectedSupplies,
        summary: {
          totalStockUnits,
          quarantinedUnits,
          disposedUnits: 0,
          supplierReturnedUnits: 0,
          customerReturnedUnits: 0,
          notifiedCount: 0,
        },
        createdBy: scope.actorId,
        updatedBy: scope.actorId,
      },
      session,
    );

    const pharmacyRoles = await Role.find({
      organizationId: scope.organizationId,
      permissions: {
        $in: [
          "MANAGE_ORGANIZATION",
          "PHARMACY_MANAGE_SETTINGS",
          "PHARMACY_SELL",
          "PHARMACY_VIEW_STOCK",
          "PHARMACY_PURCHASE",
          "PHARMACY_RECEIVE_STOCK",
          "PHARMACY_ADJUST_STOCK",
        ],
      },
    })
      .select("name")
      .session(session)
      .lean();
    const eligibleRoleNames = Array.from(
      new Set(["admin", "owner", "pharmacy_owner", "pharmacist", "pharmacy_pharmacist", "location_manager", "staff", "manager", ...pharmacyRoles.map(r => r.name)]),
    );
    const affectedBranchIds = new Set(branchScopes.map(b => String(b.locationId)));
    const candidateMembers = await OrgMember.find({
      organizationId: scope.organizationId,
      role: { $in: eligibleRoleNames },
      status: { $ne: "inactive" },
    })
      .select("userId role locationAccess")
      .limit(200)
      .session(session)
      .lean();
    const branchMembers = candidateMembers
      .filter(m => {
        const mode = m.locationAccess?.mode;
        if (mode === "all" || (!m.locationAccess && m.role === "admin")) return true;
        return (m.locationAccess?.locationIds || []).some(id => affectedBranchIds.has(String(id)));
      })
      .slice(0, 50);
    for (const member of branchMembers) {
      await createWithSession(
        Notification,
        {
          organizationId: scope.organizationId,
          createdBy: scope.actorId,
          targetUser: member.userId,
          category: "system",
          type: "PHARMACY_MEDICINE_RECALL",
          title: `Urgent Medicine Recall ${recallNumber}: ${seedProduct.name}`,
          message: `${targetBatchNumber ? `Batch ${targetBatchNumber}` : "All batches"} quarantined across ${branchScopes.length} branch(es). Ref: ${noticeReference}. ${reason}`,
          priority: severity === "class_i" ? "urgent" : "high",
          severity: "warning",
          entityType: "PharmacyRecall",
          entityId: String(doc._id),
          actionUrl: "/dashboard/pharmacy?section=recalls",
        },
        session,
      );
    }

    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_RECALL_INITIATED",
        category: "ADMIN",
        targetModel: "PharmacyRecall",
        targetId: doc._id,
        details: {
          recallNumber,
          medicineId: String(seedProduct._id),
          batchNumber: targetBatchNumber || null,
          branchCount: branchScopes.length,
          quarantinedUnits,
          affectedSupplyCount: affectedSupplies.length,
          noticeReference,
        },
      },
      session,
    );

    return { doc, branchMembers };
  });

  for (const m of created.branchMembers) {
    try {
      broadcastRealtimeNotification(String(m.userId), {
        type: "notification",
        title: `Recall ${created.doc.recallNumber}`,
        body: `${created.doc.productName} quarantined across branches`,
      } as any);
    } catch {
      // Realtime push is best-effort outside transaction.
    }
  }

  return presentRecall(created.doc);
}

export async function dispatchRecallNotifications(req: FastifyRequest, id: string) {
  const body = object(req.body, ["locationId", "expectedRevision", "messageNote", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, body.locationId);
  await assertOrgOwner(req, scope);
  const expectedRevision = whole(body.expectedRevision, "recall revision", Number.MAX_SAFE_INTEGER - 1);
  const messageNote =
    body.messageNote !== undefined && String(body.messageNote).trim() ? text(body.messageNote, "notification note", 3, 400) : "";

  const grant = req.user?.role === "root" ? undefined : await resolveStaffLocationGrant(scope.actorId, scope.organizationId, req.user!.role, true);
  const recall = await PharmacyRecall.findOne({ _id: identifier(id), organizationId: scope.organizationId });
  if (!recall || !recallVisibleToGrant(recall, grant)) throw new CommandError(404, "Recall record not found");
  if (!recallCoveredByGrant(recall, grant)) throw new CommandError(403, "Access to every affected recall branch is required");
  if (recall.status === "closed") throw new CommandError(409, "Recall is already closed");
  if (recall.revision !== expectedRevision) throw new CommandError(409, "Recall changed; reload before sending alerts");

  const partyIds = [...new Set((recall.affectedSupplies || []).map((s: any) => s.partyId).filter(Boolean).map(String))];
  const parties = partyIds.length
    ? await PharmacyParty.find({ _id: { $in: partyIds }, organizationId: scope.organizationId }).select("email phone").lean()
    : [];
  const partyMap = new Map(parties.map(p => [String(p._id), p]));

  const now = new Date();
  let newlyQueued = 0;

  for (const sup of recall.affectedSupplies as any[]) {
    if (sup.notificationStatus === "queued" || sup.notificationStatus === "acknowledged") continue;
    const partyEmail = sup.partyId ? partyMap.get(String(sup.partyId))?.email : "";
    const email = sup.recipientEmail || partyEmail;
    if (email) {
      const msg = await enqueueTransactionalEmail({
        to: email,
        subject: `Urgent Recall Alert ${recall.recallNumber}: ${recall.productName}${recall.batchNumber ? ` (Batch ${recall.batchNumber})` : ""}`,
        text: `Dear ${sup.recipientName || "Customer"},\n\nPlease stop using and return ${recall.productName}${recall.batchNumber ? ` (Batch ${recall.batchNumber})` : ""} supplied under document ${sup.documentNumber}.\nReason: ${recall.reason}\nRef: ${recall.noticeReference}${messageNote ? `\nInstructions: ${messageNote}` : ""}\n`,
        html: `<p>Dear ${sup.recipientName || "Customer"},</p><p><strong>Urgent Recall Notice (${recall.recallNumber})</strong>: please quarantine/return <strong>${recall.productName}</strong>${recall.batchNumber ? ` (Batch <code>${recall.batchNumber}</code>)` : ""} supplied via document <strong>${sup.documentNumber}</strong>.</p><p>Reason: ${recall.reason} (Ref: ${recall.noticeReference})</p>`,
        idempotencyKey: `pharmacy-recall-email:${String(recall._id)}:${String(sup._id)}`,
      });
      sup.notificationStatus = "queued";
      sup.notifiedAt = now;
      if (msg?._id) sup.outboundMessageId = msg._id;
      newlyQueued++;
    }
    if (sup.partyId) {
      const waMsg = await tryQueuePharmacyRecallWhatsApp({
        organizationId: scope.organizationId,
        locationId: String(sup.locationId || scope.locationId),
        partyId: String(sup.partyId),
        recallId: String(recall._id),
        supplyId: String(sup._id),
        recallNumber: recall.recallNumber,
        productName: recall.productName ?? "",
        batchNumber: recall.batchNumber ?? "",
        documentNumber: sup.documentNumber ?? "",
        reason: recall.reason ?? "",
      });
      if (waMsg && sup.notificationStatus !== "queued") {
        sup.notificationStatus = "queued";
        sup.notifiedAt = now;
        if (waMsg._id) sup.outboundMessageId = waMsg._id;
        newlyQueued++;
      }
    }
    if (sup.notificationStatus !== "queued" && !sup.recipientPhoneMasked) {
      sup.notificationStatus = "no_contact";
    }
  }

  const totalNotified = (recall.affectedSupplies as any[]).filter(s => s.notificationStatus === "queued" || s.notificationStatus === "acknowledged").length;
  const nextStatus = recall.status === "holds_applied" && totalNotified > 0 ? "notified" : recall.status;

  const updated = await PharmacyRecall.findOneAndUpdate(
    { _id: recall._id, organizationId: scope.organizationId, revision: expectedRevision },
    {
      $set: {
        affectedSupplies: recall.affectedSupplies,
        "summary.notifiedCount": totalNotified,
        status: nextStatus,
        updatedBy: scope.actorId,
      },
      $inc: { revision: 1 },
    },
    { returnDocument: "after", runValidators: true },
  );
  if (!updated) throw new CommandError(409, "Recall changed while dispatching notifications");

  await AuditLog.create({
    organizationId: scope.organizationId,
    userId: scope.actorId,
    action: "PHARMACY_RECALL_NOTIFIED",
    category: "ADMIN",
    targetModel: "PharmacyRecall",
    targetId: updated._id,
    details: { recallNumber: updated.recallNumber, newlyQueued, totalNotified },
  });

  return presentRecall(updated);
}

export async function recordRecallDisposition(req: FastifyRequest, id: string) {
  const body = object(req.body, [
    "locationId",
    "expectedRevision",
    "action",
    "batchId",
    "quantity",
    "supplyId",
    "referenceNote",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, body.locationId);
  const action = String(body.action);
  if (!["quarantine_disposal", "supplier_return_record", "customer_return_record", "customer_acknowledged"].includes(action)) {
    throw new CommandError(400, "Invalid recall disposition action");
  }
  if (action === "quarantine_disposal" && !(await pharmacyRequestAllows(req, "adjustStock"))) {
    throw new CommandError(403, "Stock adjustment permission is required for recall quarantine disposal");
  }
  const expectedRevision = whole(body.expectedRevision, "recall revision", Number.MAX_SAFE_INTEGER - 1);
  const note = text(body.referenceNote, "disposition evidence reference", 3, 300);

  const grant = req.user?.role === "root" ? undefined : await resolveStaffLocationGrant(scope.actorId, scope.organizationId, req.user!.role, true);
  return withTransaction(async session => {
    requireStockTransaction(session);
    const recall = await PharmacyRecall.findOne({ _id: identifier(id), organizationId: scope.organizationId }).session(session);
    if (!recall || !recallVisibleToGrant(recall, grant)) throw new CommandError(404, "Recall record not found");
    if (!recallCoveredByGrant(recall, grant)) throw new CommandError(403, "Access to every affected recall branch is required");
    if (recall.status === "closed") throw new CommandError(409, "Recall is already closed");
    if (recall.revision !== expectedRevision) throw new CommandError(409, "Recall changed; reload before recording disposition");

    const now = new Date();
    let branchScopes = (recall.branchScopes as any[]).map(b => (b.toObject ? b.toObject() : { ...b }));
    let affectedSupplies = (recall.affectedSupplies as any[]).map(s => (s.toObject ? s.toObject() : { ...s }));
    let disposedDelta = 0;
    let supplierReturnedDelta = 0;
    let customerReturnedDelta = 0;

    if (action === "quarantine_disposal") {
      const qty = whole(body.quantity, "disposed quantity");
      if (qty <= 0) throw new CommandError(400, "Disposed quantity must be positive");
      const batchId = identifier(body.batchId);
      const batch = await MedicineBatch.findOne({ _id: batchId, organizationId: scope.organizationId, locationId: scope.locationId }).session(session);
      if (!batch || batch.status !== "quarantined" || batch.quantity < qty) {
        throw new CommandError(409, "Selected quarantined batch has insufficient quantity for disposal");
      }
      const bScope = branchScopes.find(b => String(b.locationId) === scope.locationId && String(b.medicineId) === String(batch.medicineId));
      if (!bScope) throw new CommandError(409, "Batch does not belong to this recall branch scope");
      const medicine = await Medicine.findOne({ _id: batch.medicineId, locationId: scope.locationId, deletedAt: null }).session(session);
      if (!medicine) throw new CommandError(404, "Medicine not found");
      await assertAccountingDateOpen({ organizationId: scope.organizationId, locationId: scope.locationId, date: now, session, actorId: scope.actorId, reference: recall.recallNumber });

      const nextBatchQty = batch.quantity - qty;
      const changedBatch = await MedicineBatch.findOneAndUpdate(
        { _id: batch._id, quantity: batch.quantity, status: "quarantined" },
        { $set: { quantity: nextBatchQty, status: "quarantined" } },
        { session },
      );
      if (!changedBatch) throw new CommandError(409, "Batch quantity changed during disposal");
      const nextMedQty = medicine.stockQuantity - qty;
      if (nextMedQty < 0) throw new CommandError(409, "Medicine aggregate stock would become negative");
      const changedMed = await Medicine.findOneAndUpdate(
        { _id: medicine._id, locationId: scope.locationId, stockQuantity: medicine.stockQuantity, ...stockRevisionFilter(medicine.stockRevision ?? 0) },
        { $inc: { stockQuantity: -qty, stockRevision: 1 }, $set: { stockLedgerStartedAt: medicine.stockLedgerStartedAt || now } },
        { session, returnDocument: "after" },
      );
      if (!changedMed) throw new CommandError(409, "Medicine stock changed during disposal");
      await appendStockMovement(
        medicine,
        "adjustment",
        changedMed.stockQuantity,
        [{ batchId: batch._id, beforeQuantity: batch.quantity, afterQuantity: nextBatchQty, quantityDelta: -qty }],
        session,
        { reason: "recall_disposal", notes: `${recall.recallNumber}: ${note}`, actorId: scope.actorId },
      );
      bScope.disposedUnits += qty;
      disposedDelta = qty;
    } else if (action === "supplier_return_record") {
      const qty = whole(body.quantity, "supplier returned quantity");
      if (qty <= 0) throw new CommandError(400, "Supplier returned quantity must be positive");
      const bScope = branchScopes.find(b => String(b.locationId) === scope.locationId);
      if (!bScope) throw new CommandError(409, "Current branch is not in this recall scope");
      bScope.supplierReturnedUnits += qty;
      supplierReturnedDelta = qty;
    } else {
      const supplyId = identifier(body.supplyId);
      const supply = affectedSupplies.find(s => String(s._id) === supplyId);
      if (!supply) throw new CommandError(404, "Affected supply entry not found");
      if (action === "customer_acknowledged") {
        supply.notificationStatus = "acknowledged";
        supply.customerOutcomeNote = note;
      } else {
        const qty = whole(body.quantity, "customer returned quantity");
        if (qty <= 0 || supply.returnedQuantity + qty > supply.quantity) {
          throw new CommandError(400, "Customer returned quantity cannot exceed originally supplied quantity");
        }
        supply.returnedQuantity += qty;
        supply.notificationStatus = "acknowledged";
        supply.customerOutcomeNote = note;
        const bScope = branchScopes.find(b => String(b.locationId) === String(supply.locationId));
        if (bScope) bScope.customerReturnedUnits += qty;
        customerReturnedDelta = qty;
      }
    }

    const updated = await PharmacyRecall.findOneAndUpdate(
      { _id: recall._id, organizationId: scope.organizationId, revision: expectedRevision },
      {
        $set: {
          branchScopes,
          affectedSupplies,
          status: "recovering",
          updatedBy: scope.actorId,
        },
        $inc: {
          revision: 1,
          "summary.disposedUnits": disposedDelta,
          "summary.supplierReturnedUnits": supplierReturnedDelta,
          "summary.customerReturnedUnits": customerReturnedDelta,
        },
      },
      { session, returnDocument: "after", runValidators: true },
    );
    if (!updated) throw new CommandError(409, "Recall changed while recording disposition");

    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_RECALL_DISPOSITION",
        category: "ADMIN",
        targetModel: "PharmacyRecall",
        targetId: updated._id,
        details: { recallNumber: updated.recallNumber, action, referenceNote: note, disposedDelta, supplierReturnedDelta, customerReturnedDelta },
      },
      session,
    );

    return presentRecall(updated);
  }, { writeConcern: { w: "majority" } });
}

export async function closePharmacyRecall(req: FastifyRequest, id: string) {
  const body = object(req.body, [
    "locationId",
    "expectedRevision",
    "closureReference",
    "dispositionSummary",
    "confirmedZeroRemaining",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, body.locationId);
  await assertOrgOwner(req, scope);
  const expectedRevision = whole(body.expectedRevision, "recall revision", Number.MAX_SAFE_INTEGER - 1);
  const closureReference = text(body.closureReference, "closure reference", 3, 200);
  const dispositionSummary = text(body.dispositionSummary, "disposition summary", 3, 500);
  if (body.confirmedZeroRemaining !== true) {
    throw new CommandError(400, "Confirm zero remaining saleable recalled stock across branches before closing");
  }

  const grant = req.user?.role === "root" ? undefined : await resolveStaffLocationGrant(scope.actorId, scope.organizationId, req.user!.role, true);
  return withTransaction(async session => {
    requireStockTransaction(session);
    const recall = await PharmacyRecall.findOne({ _id: identifier(id), organizationId: scope.organizationId }).session(session);
    if (!recall || !recallVisibleToGrant(recall, grant)) throw new CommandError(404, "Recall record not found");
    if (!recallCoveredByGrant(recall, grant)) throw new CommandError(403, "Access to every affected recall branch is required");
    if (recall.status === "closed") throw new CommandError(409, "Recall is already closed");
    if (recall.revision !== expectedRevision) throw new CommandError(409, "Recall changed; reload before closing");

    // Verify no live active/saleable units remain on tracked recall batches.
    const allBatchIds = (recall.branchScopes as any[]).flatMap(b => b.batchIds || []);
    if (allBatchIds.length) {
      const remainingActiveOrPositive = await MedicineBatch.find({
        _id: { $in: allBatchIds },
        organizationId: scope.organizationId,
        quantity: { $gt: 0 },
      })
        .select("batchNumber status quantity")
        .session(session)
        .lean();
      if (remainingActiveOrPositive.length > 0) {
        throw new CommandError(
          409,
          `Cannot close recall while ${remainingActiveOrPositive.reduce((s, l) => s + l.quantity, 0)} physical unit(s) remain across ${remainingActiveOrPositive.length} batch(es); dispose or return to supplier first`,
        );
      }
    }

    const updated = await PharmacyRecall.findOneAndUpdate(
      { _id: recall._id, organizationId: scope.organizationId, revision: expectedRevision, status: { $ne: "closed" } },
      {
        $set: {
          status: "closed",
          closure: {
            closedAt: new Date(),
            closedBy: new mongoose.Types.ObjectId(scope.actorId),
            closureReference,
            dispositionSummary,
          },
          updatedBy: scope.actorId,
        },
        $inc: { revision: 1 },
      },
      { session, returnDocument: "after", runValidators: true },
    );
    if (!updated) throw new CommandError(409, "Recall changed while closing");

    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_RECALL_CLOSED",
        category: "ADMIN",
        targetModel: "PharmacyRecall",
        targetId: updated._id,
        details: { recallNumber: updated.recallNumber, closureReference, dispositionSummary },
      },
      session,
    );

    return presentRecall(updated);
  }, { writeConcern: { w: "majority" } });
}
