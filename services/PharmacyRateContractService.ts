import type { FastifyRequest } from "fastify";
import mongoose from "mongoose";
import { AuditLog } from "../models/AuditLog.ts";
import { Medicine } from "../models/Medicine.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { CONTRACT_PRICE_BASES, PharmacyRateContract, type ContractPriceBasis } from "../models/PharmacyRateContract.ts";
import { calendarDate, identifier, object, text, whole } from "../schemas/pharmacyPurchases.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { requireStockTransaction } from "../utilities/pharmacyInventory.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { pharmacyRequestAllows } from "./PharmacyCapabilityService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";

export interface ActiveRateContract {
  contractId: string;
  partyId: string;
  medicineId: string;
  tenderReference?: string;
  priceBasis: ContractPriceBasis;
  unitRatePaise?: number;
  tradeDiscountBps: number;
  validFrom?: string;
  validUntil?: string;
  maxBaseUnits?: number;
  suppliedBaseUnits: number;
  remainingUnits?: number;
  revision: number;
}

export function isRateContractActiveOnDate(contract: any, todayKey: string): boolean {
  if (!contract?.active) return false;
  if (contract.validFrom && todayKey < contract.validFrom) return false;
  if (contract.validUntil && todayKey > contract.validUntil) return false;
  return true;
}

export async function resolveActiveContractMap(params: {
  organizationId: string;
  locationId: string;
  partyId: string;
  medicineIds: string[];
  todayKey: string;
  session?: mongoose.ClientSession | null;
}): Promise<Map<string, ActiveRateContract>> {
  const out = new Map<string, ActiveRateContract>();
  if (!params.partyId || !params.medicineIds.length) return out;

  const query = PharmacyRateContract.find({
    organizationId: params.organizationId,
    locationId: params.locationId,
    partyId: params.partyId,
    medicineId: { $in: params.medicineIds },
    active: true,
  });
  if (params.session) query.session(params.session);
  const rows = await query.lean();

  for (const row of rows) {
    if (!isRateContractActiveOnDate(row, params.todayKey)) continue;
    const rem =
      typeof row.maxBaseUnits === "number"
        ? Math.max(0, row.maxBaseUnits - Number(row.suppliedBaseUnits || 0))
        : undefined;
    out.set(String(row.medicineId), {
      contractId: String(row._id),
      partyId: String(row.partyId),
      medicineId: String(row.medicineId),
      ...(row.tenderReference ? { tenderReference: row.tenderReference } : {}),
      priceBasis: row.priceBasis as ContractPriceBasis,
      ...(typeof row.unitRatePaise === "number" ? { unitRatePaise: row.unitRatePaise } : {}),
      tradeDiscountBps: Number(row.tradeDiscountBps || 0),
      ...(row.validFrom ? { validFrom: row.validFrom } : {}),
      ...(row.validUntil ? { validUntil: row.validUntil } : {}),
      ...(typeof row.maxBaseUnits === "number" ? { maxBaseUnits: row.maxBaseUnits } : {}),
      suppliedBaseUnits: Number(row.suppliedBaseUnits || 0),
      ...(rem !== undefined ? { remainingUnits: rem } : {}),
      revision: Number(row.revision || 0),
    });
  }
  return out;
}

export async function listRateContracts(req: FastifyRequest) {
  const query = object(req.query, ["locationId", "partyId", "activeOnly", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, query.locationId);
  if (!(await pharmacyRequestAllows(req, "viewWholesale")) && !(await pharmacyRequestAllows(req, "sellWholesale")) && !(await pharmacyRequestAllows(req, "manageWholesaleParties"))) {
    throw new CommandError(403, "Wholesale access is required to view buyer rate contracts");
  }
  const partyId = identifier(query.partyId);
  const party = await PharmacyParty.findOne({
    _id: partyId,
    organizationId: scope.organizationId,
    locationIds: scope.locationId,
    kinds: "customer",
  })
    .select("name customerType")
    .lean();
  if (!party) throw new CommandError(404, "Wholesale customer not found");

  const rows = await PharmacyRateContract.find({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
    partyId,
    ...(query.activeOnly === "true" ? { active: true } : {}),
  })
    .sort({ active: -1, updatedAt: -1 })
    .limit(200)
    .lean();

  const medIds = rows.map(r => r.medicineId);
  const meds = medIds.length
    ? await Medicine.find({ _id: { $in: medIds }, locationId: scope.locationId })
        .select("name genericName strength manufacturer unitDefinition wholesalePricing")
        .lean()
    : [];
  const medMap = new Map(meds.map(m => [String(m._id), m]));

  return {
    locationId: scope.locationId,
    partyId,
    partyName: party.name,
    items: rows.map(row => {
      const med = medMap.get(String(row.medicineId));
      return {
        id: String(row._id),
        partyId: String(row.partyId),
        medicineId: String(row.medicineId),
        medicineName: med?.name || "Unknown product",
        genericName: med?.genericName || "",
        baseUnit: med?.unitDefinition?.baseUnit || "unit",
        tenderReference: row.tenderReference || "",
        priceBasis: row.priceBasis,
        ...(row.unitRatePaise !== undefined ? { unitRatePaise: row.unitRatePaise } : {}),
        tradeDiscountBps: row.tradeDiscountBps,
        validFrom: row.validFrom || "",
        validUntil: row.validUntil || "",
        ...(row.maxBaseUnits !== undefined ? { maxBaseUnits: row.maxBaseUnits } : {}),
        suppliedBaseUnits: row.suppliedBaseUnits,
        remainingUnits: typeof row.maxBaseUnits === "number" ? Math.max(0, row.maxBaseUnits - row.suppliedBaseUnits) : null,
        active: row.active,
        revision: row.revision,
      };
    }),
  };
}

export async function upsertRateContract(req: FastifyRequest) {
  const body = object(req.body, [
    "locationId",
    "partyId",
    "medicineId",
    "expectedRevision",
    "tenderReference",
    "priceBasis",
    "unitRatePaise",
    "tradeDiscountBps",
    "validFrom",
    "validUntil",
    "maxBaseUnits",
    "active",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, body.locationId);
  const canEdit =
    (await pharmacyRequestAllows(req, "manageWholesaleParties")) ||
    (await pharmacyRequestAllows(req, "overrideWholesalePrice"));
  if (!canEdit) {
    throw new CommandError(403, "Buyer management or wholesale price override permission is required to manage rate contracts");
  }

  const partyId = identifier(body.partyId);
  const medicineId = identifier(body.medicineId);
  const priceBasis = String(body.priceBasis || "contract_rate") as ContractPriceBasis;
  if (!(CONTRACT_PRICE_BASES as readonly string[]).includes(priceBasis)) {
    throw new CommandError(400, "Invalid contract price basis");
  }
  const unitRatePaise =
    priceBasis === "contract_rate"
      ? whole(body.unitRatePaise, "contract unit rate (paise)", Number.MAX_SAFE_INTEGER)
      : undefined;
  const tradeDiscountBps =
    body.tradeDiscountBps === undefined
      ? 0
      : whole(body.tradeDiscountBps, "contract trade discount bps", 10000);
  const tenderReference =
    typeof body.tenderReference === "string" && body.tenderReference.trim()
      ? text(body.tenderReference, "tender or MOU reference", 2, 100)
      : undefined;
  const validFrom =
    typeof body.validFrom === "string" && body.validFrom.trim()
      ? calendarDate(body.validFrom.trim())
      : undefined;
  const validUntil =
    typeof body.validUntil === "string" && body.validUntil.trim()
      ? calendarDate(body.validUntil.trim())
      : undefined;
  if (validFrom && validUntil && validFrom > validUntil) {
    throw new CommandError(400, "Contract valid-from date cannot be after valid-until date");
  }
  const maxBaseUnits =
    body.maxBaseUnits === undefined || body.maxBaseUnits === null || body.maxBaseUnits === ""
      ? undefined
      : whole(body.maxBaseUnits, "contract max quantity", 10_000_000);
  if (maxBaseUnits !== undefined && maxBaseUnits < 1) {
    throw new CommandError(400, "Contract max quantity must be at least 1 base unit");
  }
  const active = body.active === undefined ? true : Boolean(body.active);
  const expectedRevision =
    body.expectedRevision === undefined ? 0 : whole(body.expectedRevision, "contract revision", Number.MAX_SAFE_INTEGER - 1);

  return withTransaction(async session => {
    requireStockTransaction(session);
    const party = await PharmacyParty.findOne({ _id: partyId, organizationId: scope.organizationId, locationIds: scope.locationId, kinds: "customer", archived: false })
      .select("_id name")
      .session(session)
      .lean();
    const medicine = await Medicine.findOne({ _id: medicineId, locationId: scope.locationId, deletedAt: null })
      .select("_id name")
      .session(session)
      .lean();
    const existing = await PharmacyRateContract.findOne({ organizationId: scope.organizationId, locationId: scope.locationId, partyId, medicineId }).session(session);
    if (!party) throw new CommandError(404, "Wholesale customer not found");
    if (!medicine) throw new CommandError(404, "Product not found at this branch");

    if (existing) {
      if (existing.revision !== expectedRevision) {
        throw new CommandError(409, "Rate contract changed; reload before updating");
      }
      if (maxBaseUnits !== undefined && maxBaseUnits < existing.suppliedBaseUnits) {
        throw new CommandError(409, `Contract max units (${maxBaseUnits}) cannot be less than already supplied units (${existing.suppliedBaseUnits})`);
      }
      existing.tenderReference = tenderReference;
      existing.priceBasis = priceBasis;
      existing.unitRatePaise = unitRatePaise;
      existing.tradeDiscountBps = tradeDiscountBps;
      existing.validFrom = validFrom;
      existing.validUntil = validUntil;
      existing.maxBaseUnits = maxBaseUnits;
      existing.active = active;
      existing.revision = existing.revision + 1;
      existing.updatedBy = new mongoose.Types.ObjectId(scope.actorId);
      await existing.save({ session });

      await createWithSession(
        AuditLog,
        {
          organizationId: scope.organizationId,
          userId: scope.actorId,
          action: "PHARMACY_RATE_CONTRACT_UPDATED",
          category: "ADMIN",
          targetModel: "PharmacyRateContract",
          targetId: existing._id,
          details: { partyId, medicineId, priceBasis, unitRatePaise, tradeDiscountBps, tenderReference, maxBaseUnits, active, revision: existing.revision },
        },
        session,
      );
      return {
        ...existing.toObject(),
        id: String(existing._id),
        remainingUnits: typeof existing.maxBaseUnits === "number" ? Math.max(0, existing.maxBaseUnits - existing.suppliedBaseUnits) : null,
      };
    }

    if (expectedRevision !== 0) {
      throw new CommandError(409, "Rate contract not found at expected revision");
    }
    const created = await createWithSession(
      PharmacyRateContract,
      {
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        partyId,
        medicineId,
        ...(tenderReference ? { tenderReference } : {}),
        priceBasis,
        ...(unitRatePaise !== undefined ? { unitRatePaise } : {}),
        tradeDiscountBps,
        ...(validFrom ? { validFrom } : {}),
        ...(validUntil ? { validUntil } : {}),
        ...(maxBaseUnits !== undefined ? { maxBaseUnits } : {}),
        suppliedBaseUnits: 0,
        active,
        revision: 1,
        updatedBy: scope.actorId,
      },
      session,
    );
    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_RATE_CONTRACT_UPDATED",
        category: "ADMIN",
        targetModel: "PharmacyRateContract",
        targetId: created._id,
        details: { partyId, medicineId, priceBasis, unitRatePaise, tradeDiscountBps, tenderReference, maxBaseUnits, active, revision: 1 },
      },
      session,
    );
    return {
      ...created.toObject(),
      id: String(created._id),
      remainingUnits: typeof created.maxBaseUnits === "number" ? Math.max(0, created.maxBaseUnits - created.suppliedBaseUnits) : null,
    };
  });
}
