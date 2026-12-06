import mongoose, { type ClientSession } from "mongoose";
import type { FastifyRequest } from "fastify";
import { AuditLog } from "../models/AuditLog.ts";
import { Medicine } from "../models/Medicine.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyPurchase } from "../models/PharmacyPurchase.ts";
import { PharmacyPurchaseOrder } from "../models/PharmacyPurchaseOrder.ts";
import {
  PharmacySupplierContract,
  SUPPLIER_CONTRACT_PRICE_BASES,
  type SupplierContractPriceBasis,
} from "../models/PharmacySupplierContract.ts";
import { calendarDate, identifier, object, text, whole } from "../schemas/pharmacyPurchases.ts";
import { getLocationTimezone, locationDateKey } from "../utilities/locationTime.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { requireStockTransaction } from "../utilities/pharmacyInventory.ts";
import { pharmacyRequestAllows } from "./PharmacyCapabilityService.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { purchaseScope, scopedPurchase } from "./PharmacyPurchaseDraftService.ts";

export interface ExpectedSupplierRate {
  source: "contract_branch" | "contract_org" | "po_quote" | "none";
  contractId?: string;
  contractRevision?: number;
  contractReference?: string;
  expectedUnitRatePaise: number | null;
  toleranceBps: number;
  tolerancePaise: number;
  blockOverTolerance: boolean;
}

export interface LineVarianceSnapshot {
  source: "contract_branch" | "contract_org" | "po_quote" | "none";
  contractId?: string;
  contractRevision?: number;
  contractReference?: string;
  expectedUnitRatePaise: number;
  effectiveUnitRatePaise: number;
  toleranceBps: number;
  tolerancePaise: number;
  variancePerUnitPaise: number;
  totalVariancePaise: number;
  varianceBps: number;
  exceeded: boolean;
}

export async function listSupplierContracts(req: FastifyRequest) {
  const query = object(req.query, ["locationId", "supplierId", "medicineId", "activeOnly", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, query.locationId);
  if (!(await pharmacyRequestAllows(req, "viewPurchases")) || !(await pharmacyRequestAllows(req, "viewCost"))) {
    throw new CommandError(403, "Purchase and acquisition-cost access are required");
  }

  const filter: Record<string, unknown> = {
    organizationId: scope.organizationId,
    $or: [{ locationId: scope.locationId }, { locationId: null }],
  };
  if (query.supplierId !== undefined) filter.supplierId = identifier(query.supplierId);
  if (query.medicineId !== undefined) filter.medicineId = identifier(query.medicineId);
  if (query.activeOnly !== "false") filter.active = true;

  const rows = await PharmacySupplierContract.find(filter).sort({ updatedAt: -1, _id: -1 }).limit(200).lean();
  const supplierIds = [...new Set(rows.map(r => String(r.supplierId)))];
  const medicineIds = [...new Set(rows.map(r => String(r.medicineId)))];
  const [suppliers, medicines] = await Promise.all([
    supplierIds.length
      ? PharmacyParty.find({ _id: { $in: supplierIds }, organizationId: scope.organizationId }).select("name gstin").lean()
      : Promise.resolve([]),
    medicineIds.length
      ? Medicine.find({ _id: { $in: medicineIds }, deletedAt: null }).select("name genericName strength unitDefinition").lean()
      : Promise.resolve([]),
  ]);
  const supplierMap = new Map(suppliers.map(s => [String(s._id), s]));
  const medicineMap = new Map(medicines.map(m => [String(m._id), m]));

  return {
    locationId: scope.locationId,
    items: rows.map(row => {
      const sup = supplierMap.get(String(row.supplierId));
      const med = medicineMap.get(String(row.medicineId));
      return {
        id: String(row._id),
        scope: row.locationId ? "branch" : "organization",
        locationId: row.locationId ? String(row.locationId) : null,
        supplierId: String(row.supplierId),
        supplierName: sup?.name || "Supplier",
        medicineId: String(row.medicineId),
        medicineName: med?.name || "Product",
        baseUnit: med?.unitDefinition?.baseUnit || "unit",
        contractReference: row.contractReference || "",
        priceBasis: row.priceBasis,
        unitRatePaise: row.unitRatePaise,
        unitVersion: row.unitVersion,
        toleranceBps: row.toleranceBps,
        tolerancePaise: row.tolerancePaise,
        blockOverTolerance: row.blockOverTolerance,
        validFrom: row.validFrom,
        validUntil: row.validUntil || null,
        active: row.active,
        revision: row.revision,
        updatedAt: row.updatedAt,
      };
    }),
  };
}

export async function saveSupplierContract(req: FastifyRequest) {
  const body = object(req.body, [
    "locationId",
    "organizationWide",
    "supplierId",
    "medicineId",
    "contractReference",
    "priceBasis",
    "unitRatePaise",
    "toleranceBps",
    "tolerancePaise",
    "blockOverTolerance",
    "validFrom",
    "validUntil",
    "active",
    "expectedRevision",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, body.locationId);
  if (!(await pharmacyRequestAllows(req, "managePurchases"))) {
    throw new CommandError(403, "Purchase management permission is required to save supplier rate contracts");
  }
  const supplierId = identifier(body.supplierId);
  const medicineId = identifier(body.medicineId);
  const organizationWide = body.organizationWide === true;
  const targetLocationId = organizationWide ? null : new mongoose.Types.ObjectId(scope.locationId);
  const priceBasis = (body.priceBasis === undefined ? "contract_rate" : String(body.priceBasis)) as SupplierContractPriceBasis;
  if (!(SUPPLIER_CONTRACT_PRICE_BASES as readonly string[]).includes(priceBasis)) {
    throw new CommandError(400, "Invalid supplier contract price basis");
  }
  const unitRatePaise = whole(body.unitRatePaise, "contract unit rate (paise)");
  if (unitRatePaise <= 0) throw new CommandError(400, "Contract unit rate must be greater than zero");
  const toleranceBps = body.toleranceBps === undefined ? 0 : whole(body.toleranceBps, "tolerance bps", 10000);
  const tolerancePaise = body.tolerancePaise === undefined ? 0 : whole(body.tolerancePaise, "tolerance paise");
  const blockOverTolerance = body.blockOverTolerance === undefined ? true : Boolean(body.blockOverTolerance);
  const active = body.active === undefined ? true : Boolean(body.active);
  const validFrom = calendarDate(body.validFrom);
  const validUntil = body.validUntil !== undefined && String(body.validUntil).trim() ? calendarDate(body.validUntil) : undefined;
  if (validUntil && validUntil < validFrom) throw new CommandError(400, "Contract valid-until date cannot precede valid-from date");
  const contractReference =
    body.contractReference !== undefined && String(body.contractReference).trim()
      ? text(body.contractReference, "contract reference", 2, 80)
      : undefined;
  const expectedRevision = body.expectedRevision === undefined ? undefined : whole(body.expectedRevision, "contract revision", Number.MAX_SAFE_INTEGER - 1);

  return withTransaction(async session => {
    requireStockTransaction(session);
    const supplier = await PharmacyParty.findOne({ _id: supplierId, organizationId: scope.organizationId, locationIds: scope.locationId, kinds: "supplier", archived: false }).session(session);
    const medicine = await Medicine.findOne({ _id: medicineId, locationId: scope.locationId, deletedAt: null }).session(session);
    if (!supplier) throw new CommandError(404, "Active supplier not found at this branch");
    if (!medicine?.unitDefinition) throw new CommandError(404, "Reviewed medicine with unit definition not found at this branch");

    const existing = await PharmacySupplierContract.findOne({
      organizationId: scope.organizationId,
      locationId: targetLocationId,
      supplierId,
      medicineId,
    }).session(session);
    if (existing && expectedRevision !== undefined && existing.revision !== expectedRevision) {
      throw new CommandError(409, "Supplier contract changed; reload before updating");
    }

    const payload = {
      ...(contractReference ? { contractReference } : {}),
      priceBasis,
      unitRatePaise,
      unitVersion: medicine.unitDefinition.version,
      toleranceBps,
      tolerancePaise,
      blockOverTolerance,
      validFrom,
      ...(validUntil ? { validUntil } : {}),
      active,
      updatedBy: scope.actorId,
    };

    const saved = existing
      ? await PharmacySupplierContract.findOneAndUpdate(
          { _id: existing._id, organizationId: scope.organizationId, revision: existing.revision },
          {
            $set: payload,
            ...(validUntil ? {} : { $unset: { validUntil: 1 } }),
            ...(contractReference ? {} : { $unset: { contractReference: 1 } }),
            $inc: { revision: 1 },
          },
          { session, returnDocument: "after", runValidators: true },
        )
      : await createWithSession(
          PharmacySupplierContract,
          {
            organizationId: scope.organizationId,
            locationId: targetLocationId,
            supplierId,
            medicineId,
            ...payload,
            revision: 1,
          },
          session,
        );
    if (!saved) throw new CommandError(409, "Supplier contract changed while saving");

    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: existing ? "PHARMACY_SUPPLIER_CONTRACT_UPDATED" : "PHARMACY_SUPPLIER_CONTRACT_CREATED",
        category: "BILLING",
        targetModel: "PharmacySupplierContract",
        targetId: saved._id,
        details: {
          locationId: targetLocationId ? String(targetLocationId) : null,
          supplierId,
          medicineId,
          unitRatePaise,
          toleranceBps,
          tolerancePaise,
          blockOverTolerance,
          revision: saved.revision,
        },
      },
      session,
    );

    return {
      id: String(saved._id),
      scope: saved.locationId ? "branch" : "organization",
      supplierId: String(saved.supplierId),
      medicineId: String(saved.medicineId),
      unitRatePaise: saved.unitRatePaise,
      unitVersion: saved.unitVersion,
      toleranceBps: saved.toleranceBps,
      tolerancePaise: saved.tolerancePaise,
      blockOverTolerance: saved.blockOverTolerance,
      validFrom: saved.validFrom,
      validUntil: saved.validUntil || null,
      active: saved.active,
      revision: saved.revision,
    };
  });
}

export async function resolveExpectedSupplierRate(params: {
  organizationId: string;
  locationId: string;
  supplierId: string;
  medicineId: string;
  invoiceDate: string;
  unitVersion: number;
  purchaseOrder?: any;
  session?: ClientSession | null;
}): Promise<ExpectedSupplierRate> {
  const contracts = await PharmacySupplierContract.find({
    organizationId: params.organizationId,
    supplierId: params.supplierId,
    medicineId: params.medicineId,
    active: true,
    validFrom: { $lte: params.invoiceDate },
    $and: [
      { $or: [{ locationId: params.locationId }, { locationId: null }] },
      { $or: [{ validUntil: { $exists: false } }, { validUntil: null }, { validUntil: { $gte: params.invoiceDate } }] },
    ],
  })
    .session(params.session ?? null)
    .lean();

  const matching = contracts.filter(c => c.unitVersion === params.unitVersion);
  const branchContract = matching.find(c => c.locationId && String(c.locationId) === params.locationId);
  const orgContract = matching.find(c => !c.locationId);
  const chosen = branchContract || orgContract;
  if (chosen) {
    return {
      source: branchContract ? "contract_branch" : "contract_org",
      contractId: String(chosen._id),
      contractRevision: chosen.revision,
      ...(chosen.contractReference ? { contractReference: chosen.contractReference } : {}),
      expectedUnitRatePaise: chosen.unitRatePaise,
      toleranceBps: chosen.toleranceBps ?? 0,
      tolerancePaise: chosen.tolerancePaise ?? 0,
      blockOverTolerance: chosen.blockOverTolerance !== false,
    };
  }

  if (params.purchaseOrder?.response?.lines?.length) {
    const orderLine = params.purchaseOrder.lines?.find((l: any) => String(l.medicineId) === params.medicineId);
    const responseLine = orderLine
      ? params.purchaseOrder.response.lines.find((rl: any) => rl.lineId === orderLine.lineId)
      : null;
    if (
      responseLine &&
      typeof responseLine.quotedUnitPricePaise === "number" &&
      Number.isSafeInteger(responseLine.quotedUnitPricePaise) &&
      responseLine.quotedUnitPricePaise > 0
    ) {
      return {
        source: "po_quote",
        contractReference: params.purchaseOrder.reference,
        expectedUnitRatePaise: responseLine.quotedUnitPricePaise,
        toleranceBps: 0,
        tolerancePaise: 0,
        blockOverTolerance: true,
      };
    }
  }

  return {
    source: "none",
    expectedUnitRatePaise: null,
    toleranceBps: 0,
    tolerancePaise: 0,
    blockOverTolerance: false,
  };
}

export function evaluatePurchaseLineVariance(params: {
  baseAmountPaise: number;
  discountPaise: number;
  billedBaseUnits: number;
  freeBaseUnits: number;
  expected: ExpectedSupplierRate;
}): { snapshot?: LineVarianceSnapshot; blockPosting: boolean; overchargePaise: number } {
  const { expected } = params;
  if (expected.expectedUnitRatePaise === null || expected.source === "none") {
    return { snapshot: undefined, blockPosting: false, overchargePaise: 0 };
  }
  const totalUnits = params.billedBaseUnits + params.freeBaseUnits;
  if (totalUnits <= 0) {
    return { snapshot: undefined, blockPosting: false, overchargePaise: 0 };
  }
  const netLinePaise = params.baseAmountPaise - params.discountPaise;
  const effectiveUnitRatePaise = Math.round(netLinePaise / totalUnits);
  const expectedUnitRatePaise = expected.expectedUnitRatePaise;
  const variancePerUnitPaise = effectiveUnitRatePaise - expectedUnitRatePaise;
  const totalVariancePaise = netLinePaise - expectedUnitRatePaise * totalUnits;

  const pctAllowance = expected.toleranceBps > 0 ? Math.floor((expectedUnitRatePaise * expected.toleranceBps) / 10000) : 0;
  const allowedDeltaPaise = Math.max(expected.tolerancePaise, pctAllowance);
  const exceeded = totalVariancePaise > allowedDeltaPaise * totalUnits;
  const varianceBps =
    expectedUnitRatePaise > 0 ? Math.round((variancePerUnitPaise * 10000) / expectedUnitRatePaise) : 0;

  return {
    snapshot: {
      source: expected.source,
      ...(expected.contractId ? { contractId: expected.contractId } : {}),
      ...(expected.contractRevision !== undefined ? { contractRevision: expected.contractRevision } : {}),
      ...(expected.contractReference ? { contractReference: expected.contractReference } : {}),
      expectedUnitRatePaise,
      effectiveUnitRatePaise,
      toleranceBps: expected.toleranceBps,
      tolerancePaise: expected.tolerancePaise,
      variancePerUnitPaise,
      totalVariancePaise,
      varianceBps,
      exceeded,
    },
    blockPosting: exceeded && expected.blockOverTolerance,
    overchargePaise: totalVariancePaise > 0 ? totalVariancePaise : 0,
  };
}

export async function evaluatePurchaseDraftVariance(params: {
  organizationId: string;
  locationId: string;
  supplierId: string;
  invoiceDate: string;
  purchaseOrder?: any;
  lines: Array<{
    lineId: string;
    medicineId: string | mongoose.Types.ObjectId;
    billedBaseUnits: number;
    freeBaseUnits: number;
    baseAmountPaise: number;
    discountPaise: number;
    unitSnapshot?: { version?: number | null };
  }>;
  session?: ClientSession | null;
}) {
  const lineResults: Array<{ lineId: string; snapshot?: LineVarianceSnapshot; blockPosting: boolean; overchargePaise: number }> = [];
  for (const line of params.lines) {
    const unitVersion = line.unitSnapshot?.version || 1;
    const expected = await resolveExpectedSupplierRate({
      organizationId: params.organizationId,
      locationId: params.locationId,
      supplierId: params.supplierId,
      medicineId: String(line.medicineId),
      invoiceDate: params.invoiceDate,
      unitVersion,
      purchaseOrder: params.purchaseOrder,
      session: params.session,
    });
    const evaluated = evaluatePurchaseLineVariance({
      baseAmountPaise: line.baseAmountPaise,
      discountPaise: line.discountPaise,
      billedBaseUnits: line.billedBaseUnits,
      freeBaseUnits: line.freeBaseUnits,
      expected,
    });
    lineResults.push({ lineId: line.lineId, ...evaluated });
  }

  const exceededLines = lineResults.filter(r => r.snapshot?.exceeded);
  const blockedLines = lineResults.filter(r => r.blockPosting);
  const totalOverchargePaise = exceededLines.reduce((sum, r) => sum + r.overchargePaise, 0);

  return {
    lineResults,
    hasExceeded: exceededLines.length > 0,
    requiresApproval: blockedLines.length > 0,
    exceededCount: exceededLines.length,
    totalOverchargePaise,
  };
}

export async function decidePurchaseVarianceApproval(req: FastifyRequest, id: string) {
  const body = object(req.body, [
    "locationId",
    "expectedRevision",
    "decision",
    "reviewReference",
    "reviewNote",
    "organizationId",
    "organization_id",
  ]);
  const { scope } = await scopedPurchase(req, id, body.locationId);
  if (req.user?.role !== "root" && !(await pharmacyRequestAllows(req, "approvePurchaseVariance"))) {
    throw new CommandError(403, "Supervisor rate-variance approval permission is required");
  }
  const decision = String(body.decision);
  if (!["approved", "rejected"].includes(decision)) {
    throw new CommandError(400, "Variance decision must be 'approved' or 'rejected'");
  }
  const expectedRevision = whole(body.expectedRevision, "draft revision", Number.MAX_SAFE_INTEGER - 1);
  const reviewReference = text(body.reviewReference, "approval reference", 3, 120);
  const reviewNote =
    body.reviewNote !== undefined && String(body.reviewNote).trim()
      ? text(body.reviewNote, "approval note", 3, 500)
      : undefined;

  return withTransaction(async session => {
    requireStockTransaction(session);
    const current = await PharmacyPurchase.findOne({
      _id: identifier(id),
      organizationId: scope.organizationId,
      locationId: scope.locationId,
    }).session(session);
    if (!current) throw new CommandError(404, "Purchase draft not found");
    if (current.status !== "draft") throw new CommandError(409, "Rate variance decisions apply only before posting");
    if (current.revision !== expectedRevision) throw new CommandError(409, "Purchase draft changed; reload before reviewing variance");
    if (!current.varianceApproval || current.varianceApproval.status !== "pending_approval") {
      throw new CommandError(409, "This purchase draft is not awaiting rate variance approval");
    }
    if (req.user?.role !== "root" && String(current.updatedBy) === scope.actorId) {
      throw new CommandError(403, "Segregation of duties: the operator who entered this draft cannot self-approve its rate variance");
    }

    const now = new Date();
    const updatedApproval = {
      ...((current.varianceApproval as any)?.toObject ? (current.varianceApproval as any).toObject() : current.varianceApproval),
      status: decision,
      reviewedAt: now,
      reviewedBy: new mongoose.Types.ObjectId(scope.actorId),
      reviewReference,
      ...(reviewNote ? { reviewNote } : {}),
      targetDraftRevision: current.revision,
    };
    const updated = await PharmacyPurchase.findOneAndUpdate(
      { _id: current._id, organizationId: scope.organizationId, locationId: scope.locationId, status: "draft", revision: expectedRevision },
      { $set: { varianceApproval: updatedApproval } },
      { session, returnDocument: "after", runValidators: true },
    );
    if (!updated) throw new CommandError(409, "Purchase draft changed while saving variance decision");

    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: decision === "approved" ? "PHARMACY_PURCHASE_VARIANCE_APPROVED" : "PHARMACY_PURCHASE_VARIANCE_REJECTED",
        category: "BILLING",
        targetModel: "PharmacyPurchase",
        targetId: current._id,
        details: {
          locationId: scope.locationId,
          draftRevision: current.revision,
          exceededCount: current.varianceApproval.exceededCount,
          totalOverchargePaise: current.varianceApproval.totalOverchargePaise,
          reviewReference,
          ...(reviewNote ? { reviewNote } : {}),
        },
      },
      session,
    );

    const obj = updated.toObject();
    const { _id, __v: _v, normalizedInvoiceNumber: _n, ...rest } = obj as any;
    return { ...rest, id: String(_id) };
  });
}

export async function currentBranchDateKey(locationId: string) {
  return locationDateKey(new Date(), await getLocationTimezone(locationId));
}
