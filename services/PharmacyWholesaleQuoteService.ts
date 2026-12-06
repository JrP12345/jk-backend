import type mongoose from "mongoose";
import type { FastifyRequest } from "fastify";
import { Location } from "../models/Location.ts";
import { Organization } from "../models/Organization.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { WHOLESALE_SCHEME_PRESETS, wholesaleQuoteInput, type WholesalePriceBasis, type WholesaleQuoteInput, type WholesaleQuoteLineInput, type WholesaleSchemeInput } from "../schemas/pharmacyWholesale.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { pharmacyRequestAllows } from "./PharmacyCapabilityService.ts";
import { CommandError, commandHash } from "./CommandReceiptService.ts";
import { calculatePharmacyDocument, PHARMACY_CALCULATION_POLICY, type CalculationLine } from "./InvoiceCalculationService.ts";
import { createCounterStockPreparer, loadActiveReservedBatchMap, type CounterStockPreparation } from "./PharmacyInventoryService.ts";
import { normalizeUnitDefinition, toBaseUnits } from "../utilities/medicineCatalogue.ts";
import { createCapturedLotValidator, lotExpiry } from "../utilities/pharmacyLot.ts";
import { normalizeBillingSupply } from "../utilities/pharmacyInventoryMode.ts";
import { assertSaleAllowed } from "../utilities/pharmacySaleControl.ts";
import { toPaise, inclusiveTax, validatePharmacyProfile, resolveEffectiveMedicineTax, resolvePharmacyDocumentKind } from "../utilities/pharmacyTax.ts";
import { withTransaction } from "../utilities/transaction.ts";
import { getLocationTimezone, locationDateKey } from "../utilities/locationTime.ts";
import { B2B_CUSTOMER_TYPES, validateBuyerWholesaleEligibility, validateSellerWholesaleAuthorisation } from "../utilities/pharmacyWholesaleEligibility.ts";
import { evaluateSellerLicences, resolveSellerWholesaleLicenceNumbers, validateSellerLicences } from "../utilities/pharmacyLicences.ts";
import { assertControlledWorkflowAllowed, isControlledSchedule, isControlledWorkflowEnvEnabled, isOrdinaryCounterSchedule } from "../utilities/pharmacyControlledPolicy.ts";
import { assertDpcoCeilingCompliance } from "./PharmacyDpcoService.ts";
import { resolveWholesaleTaxContext } from "../utilities/pharmacyWholesaleGst.ts";
import { assertMandatoryRegistrationForCompliance, evaluateCompliancePolicy } from "../utilities/pharmacyCompliance.ts";
import { identifier, object, text } from "../schemas/pharmacyPurchases.ts";
import { escapeRegex } from "../utilities/helpers.ts";
import { medicineSearchFilter, customerSearchFilter } from "../utilities/pharmacySearch.ts";
import { loadCustomerLedgerSnapshot } from "../utilities/pharmacyCustomerLedger.ts";
import { resolveActiveContractMap, type ActiveRateContract } from "./PharmacyRateContractService.ts";

export function halfUp(numerator: bigint, denominator: bigint): bigint {
  return (numerator * 2n + denominator) / (denominator * 2n);
}

function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

export function reduceFraction(numerator: bigint, denominator: bigint): { numerator: number; denominator: number } {
  const divisor = gcdBigInt(numerator, denominator);
  const num = numerator / divisor;
  const den = denominator / divisor;
  if (num < 0n || den < 1n || num > BigInt(Number.MAX_SAFE_INTEGER) || den > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new CommandError(409, "Wholesale unit price fraction exceeds supported bounds");
  }
  return { numerator: Number(num), denominator: Number(den) };
}

function lotEffectiveCostPaise(lot: any, quantity: number): number | null {
  if (lot.costBasis && Number.isSafeInteger(lot.costBasis.totalPaise) && Number.isSafeInteger(lot.costBasis.receivedBaseUnits) && lot.costBasis.receivedBaseUnits > 0) {
    const val = halfUp(BigInt(lot.costBasis.totalPaise) * BigInt(quantity), BigInt(lot.costBasis.receivedBaseUnits));
    return val <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(val) : null;
  }
  if (typeof lot.purchaseCost === "number" && Number.isFinite(lot.purchaseCost) && lot.purchaseCost >= 0) {
    return Number(BigInt(toPaise(lot.purchaseCost)) * BigInt(quantity));
  }
  return null;
}

function resolveBatchWholesaleRate(
  lot: any,
  medicine: any,
  priceBasis: "ptr" | "pts" | "wholesale_default" | "default",
): number | null {
  const medPricing = medicine.wholesalePricing;
  if (priceBasis === "ptr") {
    return lot?.ptrPaise ?? medPricing?.ptrPaise ?? null;
  }
  if (priceBasis === "pts") {
    return lot?.ptsPaise ?? medPricing?.ptsPaise ?? null;
  }
  return medPricing?.defaultRatePaise ?? lot?.ptrPaise ?? medPricing?.ptrPaise ?? lot?.ptsPaise ?? medPricing?.ptsPaise ?? null;
}

function resolveWholesaleEligibleMedicine(medicine: any, minimumHsnDigits: number, allowScheduleX = false, todayKey?: string) {
  assertSaleAllowed(medicine);
  if (!medicine?.unitDefinition) {
    throw new CommandError(409, `Configure base and pack units for ${medicine?.name || "product"} before wholesale quoting`);
  }
  const allowedSchedules = allowScheduleX
    ? ["general", "otc", "schedule_g", "schedule_h", "schedule_h1", "schedule_x", "narcotic"]
    : ["general", "otc", "schedule_g", "schedule_h", "schedule_h1"];
  if (!allowedSchedules.includes(medicine.scheduleType || "") || !medicine.dispensingReview?.confirmedAt || (medicine.dispensingRevision || 0) < 1) {
    throw new CommandError(409, `${medicine.name} requires a reviewed dispensing classification (general, Schedule H, or Schedule H1; Schedule X requires vault custody & signed indent) for wholesale quoting`);
  }
  const effective = resolveEffectiveMedicineTax(medicine, todayKey);
  if (!/^\d{4}(\d{2})?(\d{2})?$/.test(effective.hsnCode) || effective.hsnCode.length < minimumHsnDigits ||
      (effective.treatment === "taxable" && effective.gstRate <= 0)) {
    throw new CommandError(409, `Review HSN and GST classification for ${medicine.name} before wholesale quoting`);
  }
  inclusiveTax(0, effective.gstRate);
  return {
    ...effective,
    reviewReference: medicine.taxClassification.reviewReference as string,
  };
}

export async function searchWholesaleProducts(req: FastifyRequest) {
  const query = object(req.query, ["locationId", "customerId", "search", "barcode", "cursor", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, query.locationId);
  if (query.search !== undefined && query.barcode !== undefined) throw new CommandError(400, "Use either an exact barcode or product search");
  const barcode = query.barcode === undefined ? undefined : text(query.barcode, "barcode", 1, 100);
  const search = query.search === undefined ? "" : text(query.search, "product search", 0, 100);
  const customerId = query.customerId ? identifier(query.customerId) : undefined;
  const canViewCost = await pharmacyRequestAllows(req, "viewCost");

  const [rows, location, taxProfile] = await Promise.all([
    Medicine.find({
      locationId: scope.locationId,
      deletedAt: null,
      ...(barcode ? { barcodes: barcode } : medicineSearchFilter(search)),
      ...(query.cursor ? { _id: { $gt: identifier(query.cursor) } } : {}),
    })
      .select(`name genericName composition strength manufacturer marketer dosageFormText rackLocation barcodes packBarcodes unitDefinition stockQuantity stockRevision price hsnCode gstRate taxClassification scheduleType requiresScheduleC dispensingRevision dispensingReview saleControl wholesalePricing billingSupply specialtyProfile${canViewCost ? " costPrice" : ""}`)
      .sort({ _id: 1 })
      .limit(26)
      .maxTimeMS(3000)
      .lean(),
    Location.findOne({ _id: scope.locationId, organizationId: scope.organizationId }).select("pharmacyCapability").lean(),
    PharmacyTaxProfile.findOne({ organizationId: scope.organizationId, locationId: scope.locationId }).select("dispensaryMode stateCode locationId drugLicences").lean(),
  ]);

  const page = rows.slice(0, 25);
  const medIds = page.map(row => row._id);
  const now = new Date();
  const todayKey = locationDateKey(now, await getLocationTimezone(scope.locationId));
  const contractMap = customerId
    ? await resolveActiveContractMap({
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        partyId: customerId,
        medicineIds: medIds.map(String),
        todayKey,
      })
    : new Map<string, ActiveRateContract>();
  const batches = medIds.length
    ? await MedicineBatch.find({
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        medicineId: { $in: medIds },
        status: "active",
        expiryDate: { $gt: now },
        quantity: { $gt: 0 },
        "saleControl.blocked": { $ne: true },
      })
        .select(`medicineId batchNumber expiryDate expirySnapshot quantity ptrPaise ptsPaise mrpPaise mrp sellingPricePaise hsnCode gstRate${canViewCost ? " costBasis purchaseCost" : ""}`)
        .sort({ expiryDate: 1, receivedAt: 1, _id: 1 })
        .limit(500)
        .lean()
    : [];

  const reservedMap = await loadActiveReservedBatchMap({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
    medicineIds: medIds,
  });

  const batchesByMed = new Map<string, any[]>();
  for (const batch of batches) {
    const key = String(batch.medicineId);
    const list = batchesByMed.get(key) || [];
    list.push(batch);
    batchesByMed.set(key, list);
  }

  const items = page.map((row: any) => {
    let medReserved = 0;
    const eligibleBatches = (batchesByMed.get(String(row._id)) || []).map((batch: any) => {
      const lotMrp = batch.mrpPaise ?? (typeof batch.mrp === "number" ? (() => { try { return toPaise(batch.mrp); } catch { return undefined; } })() : undefined);
      const lotCost = canViewCost ? (lotEffectiveCostPaise(batch, 1) ?? undefined) : undefined;
      const reservedQty = reservedMap.get(String(batch._id)) ?? 0;
      const availableQty = Math.max(0, batch.quantity - reservedQty);
      medReserved += Math.min(batch.quantity, reservedQty);
      return {
        id: String(batch._id),
        batchNumber: batch.batchNumber,
        expiryValue: batch.expirySnapshot?.value || batch.expiryDate.toISOString().slice(0, 10),
        expiryPrecision: batch.expirySnapshot?.precision || "day",
        expiryDate: batch.expiryDate.toISOString(),
        quantity: availableQty,
        physicalQuantity: batch.quantity,
        ...(reservedQty > 0 ? { reservedQuantity: reservedQty } : {}),
        ...(lotMrp !== undefined ? { mrpPaise: lotMrp } : {}),
        ...(batch.ptrPaise !== undefined ? { ptrPaise: batch.ptrPaise } : {}),
        ...(batch.ptsPaise !== undefined ? { ptsPaise: batch.ptsPaise } : {}),
        hsnCode: batch.hsnCode || "",
        gstRate: batch.gstRate ?? 0,
        ...(canViewCost && lotCost !== undefined ? { effectiveCostPaise: lotCost } : {}),
      };
    }).filter((b: { quantity: number }) => b.quantity > 0);

    const firstBatch = eligibleBatches[0];
    let retailPricePaise: number | undefined;
    try { retailPricePaise = toPaise(row.price); } catch { /* noop */ }
    const defaultRatePaise = row.wholesalePricing?.defaultRatePaise;
    const ptrPaise = firstBatch?.ptrPaise ?? row.wholesalePricing?.ptrPaise;
    const ptsPaise = firstBatch?.ptsPaise ?? row.wholesalePricing?.ptsPaise;
    const activeSchemes = Array.isArray(row.wholesalePricing?.schemes)
      ? row.wholesalePricing.schemes
          .filter((scheme: any) => scheme && scheme.active !== false)
          .map((scheme: any) => ({
            label: scheme.label,
            buyQuantity: scheme.buyQuantity,
            freeQuantity: scheme.freeQuantity,
            unit: (scheme.unit || "base") as "base" | "pack",
          }))
      : [];
    const mrpPaise = firstBatch?.mrpPaise ?? row.billingSupply?.mrpPaise;
    const contract = contractMap.get(String(row._id));
    const hasWholesaleRate = [defaultRatePaise, ptrPaise, ptsPaise, contract?.unitRatePaise].some(v => Number.isSafeInteger(v)) || Boolean(contract);
    const controlled = isControlledSchedule(row.scheduleType);
    const controlledAllowed =
      !controlled ||
      (isControlledWorkflowEnvEnabled() &&
        Boolean(row.scheduleType === "schedule_x" ? location?.pharmacyCapability?.scheduleXEnabled : location?.pharmacyCapability?.ndpsEnabled) &&
        Boolean(location?.pharmacyCapability?.controlledQualification?.reviewReference) &&
        evaluateSellerLicences(taxProfile, todayKey, {
          channel: "wholesale",
          scheduleType: row.scheduleType,
          requiresScheduleC: Boolean((row as any).requiresScheduleC),
          locationId: scope.locationId,
          stateCode: taxProfile?.stateCode,
        }).eligible);
    const eligible = Boolean(
      !row.saleControl?.blocked &&
      row.unitDefinition &&
      (isOrdinaryCounterSchedule(row.scheduleType) || ["schedule_h", "schedule_h1", "schedule_x", "narcotic"].includes(row.scheduleType || "")) &&
      controlledAllowed &&
      row.dispensingReview?.confirmedAt &&
      (row.dispensingRevision || 0) >= 1 &&
      row.taxClassification?.confirmedAt,
    );

    let effectiveTax: { hsnCode: string; gstRate: number; treatment: string; effectiveFrom?: string };
    try {
      effectiveTax = resolveEffectiveMedicineTax(row, todayKey);
    } catch {
      effectiveTax = {
        hsnCode: row.taxClassification?.hsnCode || row.hsnCode || "",
        gstRate: row.taxClassification?.gstRate ?? row.gstRate ?? 0,
        treatment: row.taxClassification?.treatment || "taxable",
      };
    }

    let effectiveCostPaise: number | undefined;
    if (canViewCost) {
      if (firstBatch?.effectiveCostPaise !== undefined) {
        effectiveCostPaise = firstBatch.effectiveCostPaise;
      } else if (typeof row.costPrice === "number" && Number.isFinite(row.costPrice)) {
        try { effectiveCostPaise = toPaise(row.costPrice); } catch { /* noop */ }
      }
    }

    return {
      id: String(row._id),
      name: row.name,
      genericName: row.genericName,
      ...((row as any).composition ? { composition: (row as any).composition } : {}),
      strength: row.strength,
      manufacturer: row.manufacturer,
      ...((row as any).marketer ? { marketer: (row as any).marketer } : {}),
      ...((row as any).dosageFormText ? { dosageFormText: (row as any).dosageFormText } : {}),
      rackLocation: row.rackLocation,
      barcodes: row.barcodes || [],
      ...((row as any).packBarcodes ? { packBarcodes: (row as any).packBarcodes } : {}),
      unitDefinition: row.unitDefinition,
      stockQuantity: Math.max(0, row.stockQuantity - medReserved),
      physicalStockQuantity: row.stockQuantity,
      ...(medReserved > 0 ? { reservedQuantity: medReserved } : {}),
      stockRevision: row.stockRevision ?? 0,
      hsnCode: effectiveTax.hsnCode,
      gstRate: effectiveTax.gstRate,
      taxTreatment: effectiveTax.treatment,
      scheduleType: row.scheduleType || "general",
      requiresScheduleC: Boolean((row as any).requiresScheduleC),
      ...(row.specialtyProfile ? { specialtyProfile: row.specialtyProfile } : {}),
      retailPricePaise,
      ...(mrpPaise !== undefined ? { mrpPaise } : {}),
      wholesalePricing: {
        ...(defaultRatePaise !== undefined ? { defaultRatePaise } : {}),
        ...(ptrPaise !== undefined ? { ptrPaise } : {}),
        ...(ptsPaise !== undefined ? { ptsPaise } : {}),
        ...(activeSchemes.length ? { schemes: activeSchemes } : {}),
      },
      ...(contract
        ? {
            contractRate: {
              contractId: contract.contractId,
              priceBasis: contract.priceBasis,
              ...(contract.unitRatePaise !== undefined ? { unitRatePaise: contract.unitRatePaise } : {}),
              tradeDiscountBps: contract.tradeDiscountBps,
              ...(contract.tenderReference ? { tenderReference: contract.tenderReference } : {}),
              ...(contract.validUntil ? { validUntil: contract.validUntil } : {}),
              ...(contract.maxBaseUnits !== undefined ? { maxBaseUnits: contract.maxBaseUnits } : {}),
              suppliedBaseUnits: contract.suppliedBaseUnits,
              ...(contract.remainingUnits !== undefined ? { remainingUnits: contract.remainingUnits } : {}),
            },
          }
        : {}),
      eligibleBatches,
      hasWholesaleRate,
      eligible,
      ...(row.saleControl?.blocked ? { saleBlocked: true, saleBlockReason: row.saleControl.reason || "Sale hold" } : {}),
      ...(canViewCost && effectiveCostPaise !== undefined ? { effectiveCostPaise } : {}),
    };
  });

  return { items, nextCursor: rows.length > 25 ? String(page.at(-1)!._id) : null, costVisibility: canViewCost };
}

export async function searchWholesaleCustomers(req: FastifyRequest) {
  const query = object(req.query, ["locationId", "search", "cursor", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, query.locationId);
  const search = query.search === undefined ? "" : text(query.search, "customer search", 0, 100);
  const todayKey = locationDateKey(new Date(), await getLocationTimezone(scope.locationId));

  const rows = await PharmacyParty.find({
    organizationId: scope.organizationId,
    locationIds: scope.locationId,
    kinds: "customer",
    customerType: { $in: [...B2B_CUSTOMER_TYPES] },
    archived: false,
    ...(search.trim() ? { normalizedName: { $regex: escapeRegex(search.trim().normalize("NFKC").toLowerCase()), $options: "i" } } : customerSearchFilter("")),
    ...(query.cursor ? { _id: { $gt: identifier(query.cursor) } } : {}),
  })
    .select("name kinds customerType address city pincode stateCode shippingAddress shippingCity shippingPincode shippingStateCode phone email gstRegistration gstin licence creditPolicy revision")
    .sort({ _id: 1 })
    .limit(26)
    .maxTimeMS(3000)
    .lean();

  const page = rows.slice(0, 25);
  return {
    items: page.map(row => {
      const check = validateBuyerWholesaleEligibility(row, todayKey);
      return {
        id: String(row._id),
        name: row.name,
        customerType: row.customerType || "retail",
        address: row.address,
        ...(row.city ? { city: row.city } : {}),
        ...(row.pincode ? { pincode: row.pincode } : {}),
        stateCode: row.stateCode || row.gstin?.slice(0, 2),
        shippingAddress: row.shippingAddress,
        ...(row.shippingCity ? { shippingCity: row.shippingCity } : {}),
        ...(row.shippingPincode ? { shippingPincode: row.shippingPincode } : {}),
        shippingStateCode: row.shippingStateCode,
        phone: row.phone,
        email: row.email,
        gstRegistration: row.gstRegistration,
        gstin: row.gstin,
        licence: row.licence,
        creditPolicy: row.creditPolicy,
        revision: row.revision,
        wholesaleEligible: check.eligible,
        eligibilityReasons: check.reasons,
      };
    }),
    nextCursor: rows.length > 25 ? String(page.at(-1)!._id) : null,
  };
}

export interface PreparedWholesaleLine {
  lineId: string;
  medicineId: string;
  description: string;
  manufacturer?: string;
  hsnCode: string;
  gstRate: number;
  gstRateBps: number;
  taxTreatment: string;
  unitCode: string;
  taxReviewReference: string;
  unitSnapshot: ReturnType<typeof normalizeUnitDefinition>;
  packs: number;
  looseUnits: number;
  billedQuantity: number;
  freePacks: number;
  freeLooseUnits: number;
  freeQuantity: number;
  quantity: number;
  scheme?: WholesaleSchemeInput;
  priceBasis: WholesalePriceBasis;
  overrideReason?: string;
  contractId?: string;
  contractTenderReference?: string;
  billedRateNumeratorPaise: number;
  billedRateDenominatorUnits: number;
  unitRateNumeratorPaise: number;
  unitRateDenominatorUnits: number;
  tradeDiscountBps: number;
  flatDiscountPaise: number;
  lineDiscountPaise: number;
  mrpPaise?: number;
  batches: Array<{
    batchId?: string;
    batchNumber: string;
    expiryDate: Date;
    expiryValue: string;
    expiryPrecision: string;
    quantity: number;
    billedQuantity: number;
    freeQuantity: number;
    mrpPaise: number;
    unitRatePaise: number;
  }>;
  effectiveCostPaise?: number;
}

export async function prepareWholesaleSale(params: {
  input: WholesaleQuoteInput & { lines: WholesaleQuoteLineInput[] };
  scope: { organizationId: string; locationId: string; actorId: string };
  issuer: any;
  location: any;
  party: any;
  session: mongoose.ClientSession | null;
  canViewCost: boolean;
  retainStock: boolean;
  enforceStockRevision: boolean;
  excludeReservationSourceId?: string;
}) {
  const { input, scope, issuer, location, party, session, canViewCost, retainStock, enforceStockRevision, excludeReservationSourceId } = params;

  const branchMode = (location.pharmacyCapability?.inventoryMode || "tracked") as "tracked" | "billing_only";
  if (input.expectedInventoryMode && input.expectedInventoryMode !== branchMode) {
    throw new CommandError(409, "Branch inventory mode changed; reload the wholesale workspace");
  }
  const billingOnly = branchMode === "billing_only";

  const todayKey = locationDateKey(new Date(), await getLocationTimezone(scope.locationId));
  validatePharmacyProfile(issuer, false);
  const sellerAuth = validateSellerWholesaleAuthorisation(issuer, location.pharmacyCapability, todayKey, { locationId: scope.locationId });
  if (!sellerAuth.eligible) throw new CommandError(409, sellerAuth.reasons[0]);

  const buyerEligibility = validateBuyerWholesaleEligibility(party, todayKey, {
    shippingStateCode: input.shippingStateCode,
    supplyNature: input.supplyNature,
    thirdPartyShipTo: input.thirdPartyShipTo,
  });
  if (!buyerEligibility.eligible) {
    throw new CommandError(409, buyerEligibility.reasons[0]);
  }

  const taxContext = resolveWholesaleTaxContext({
    sellerStateCode: issuer.stateCode,
    sellerRegistration: issuer.registration,
    buyerBillingStateCode: party.stateCode || buyerEligibility.buyerStateCode!,
    buyerShippingStateCode: input.supplyNature === "third_party_bill_to_ship_to" ? input.thirdPartyShipTo?.stateCode : party.shippingStateCode,
    overrideShippingStateCode: input.supplyNature === "counter_pickup" ? undefined : input.shippingStateCode,
    supplyNature: input.supplyNature,
  });

  const medicines = await Medicine.find({
    _id: { $in: input.lines.map(line => line.medicineId) },
    locationId: scope.locationId,
    deletedAt: null,
  }).session(session);
  const byId = new Map(medicines.map(med => [String(med._id), med]));
  const contractMap = await resolveActiveContractMap({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
    partyId: String(party._id),
    medicineIds: [...new Set(input.lines.map(line => line.medicineId))],
    todayKey,
    session,
  });
  const requestedContractQtyByMed = new Map<string, number>();

  const validateLot = createCapturedLotValidator();
  const prepareStock = billingOnly
      ? null
    : await createCounterStockPreparer(
        medicines,
        scope,
        session,
        retainStock,
        validateLot,
        retainStock,
        retainStock ? { actorId: scope.actorId, organizationId: scope.organizationId } : undefined,
        excludeReservationSourceId,
      );

  const stockPreparations = new Map<string, CounterStockPreparation>();
  const calcLines: CalculationLine[] = [];
  const preparedLines: PreparedWholesaleLine[] = [];

  for (const line of input.lines) {
    const medicine = byId.get(line.medicineId);
    if (!medicine) throw new CommandError(404, "Selected wholesale product was not found at this branch");
    const controlled = isControlledSchedule(medicine.scheduleType);
    if (controlled) {
      assertControlledWorkflowAllowed({
        scheduleType: medicine.scheduleType as "schedule_x" | "narcotic",
        channel: "wholesale",
        capability: location.pharmacyCapability,
        profile: issuer,
        todayKey,
        locationId: scope.locationId,
      });
      if (retainStock && input.scheduleXControl?.vaultCustodyVerified !== true) {
        throw new CommandError(409, `Verified vault custody and signed buyer indent are required for ${medicine.name}`);
      }
    }
    validateSellerLicences(issuer, todayKey, {
      channel: "wholesale",
      scheduleType: medicine.scheduleType,
      requiresScheduleC: Boolean((medicine as any).requiresScheduleC),
      locationId: scope.locationId,
      stateCode: issuer.stateCode,
    });
    const buyerLineCheck = validateBuyerWholesaleEligibility(party, todayKey, {
      scheduleType: medicine.scheduleType,
      requiresScheduleC: Boolean((medicine as any).requiresScheduleC),
      shippingStateCode: input.shippingStateCode,
      supplyNature: input.supplyNature,
      thirdPartyShipTo: input.thirdPartyShipTo,
    });
    if (!buyerLineCheck.eligible) {
      throw new CommandError(409, buyerLineCheck.reasons[0]);
    }
    const taxClass = resolveWholesaleEligibleMedicine(medicine, issuer.minimumHsnDigits, controlled, todayKey);
    const unit = normalizeUnitDefinition(medicine.unitDefinition, medicine.unitDefinition!.version);
    if (unit.version !== line.expectedUnitVersion) {
      throw new CommandError(409, `Unit definition changed for ${medicine.name}; refresh products before quoting`);
    }
    if (!billingOnly && enforceStockRevision && (medicine.stockRevision ?? 0) !== line.expectedStockRevision) {
      throw new CommandError(409, `Stock changed for ${medicine.name}; refresh products before issuing`);
    }

    let billedQuantity: number;
    let packs: number;
    let looseUnits: number;
    if (line.packs !== undefined || line.looseUnits !== undefined) {
      packs = line.packs ?? 0;
      looseUnits = line.looseUnits ?? 0;
      if (looseUnits >= unit.unitsPerPack) {
        throw new CommandError(400, `Loose units for ${medicine.name} must be fewer than ${unit.unitsPerPack} ${unit.baseUnit}`);
      }
      billedQuantity = toBaseUnits(packs, unit.unitsPerPack) + looseUnits;
      if (line.quantity !== undefined && line.quantity !== billedQuantity) {
        throw new CommandError(400, `Pack/loose conversion mismatch for ${medicine.name}`);
      }
    } else {
      billedQuantity = line.quantity!;
      packs = Math.floor(billedQuantity / unit.unitsPerPack);
      looseUnits = billedQuantity % unit.unitsPerPack;
    }
    if (!Number.isSafeInteger(billedQuantity) || billedQuantity < 1) {
      throw new CommandError(400, `Enter a positive billed quantity for ${medicine.name}`);
    }

    let explicitFreeQty: number | undefined;
    if (line.freePacks !== undefined || line.freeLooseUnits !== undefined || line.freeQuantity !== undefined) {
      if (line.freePacks !== undefined || line.freeLooseUnits !== undefined) {
        const rawFreePacks = line.freePacks ?? 0;
        const rawFreeLoose = line.freeLooseUnits ?? 0;
        if (rawFreeLoose >= unit.unitsPerPack) {
          throw new CommandError(400, `Free loose units for ${medicine.name} must be fewer than ${unit.unitsPerPack} ${unit.baseUnit}`);
        }
        explicitFreeQty = toBaseUnits(rawFreePacks, unit.unitsPerPack) + rawFreeLoose;
        if (line.freeQuantity !== undefined && line.freeQuantity !== explicitFreeQty) {
          throw new CommandError(400, `Free pack/loose conversion mismatch for ${medicine.name}`);
        }
      } else {
        explicitFreeQty = line.freeQuantity!;
      }
    }

    let freeQuantity = 0;
    let resolvedScheme: WholesaleSchemeInput | undefined;
    if (line.scheme?.mode === "configured") {
      const targetUnit = line.scheme.unit || "base";
      const match = (medicine.wholesalePricing?.schemes || []).find(
        (candidate: any) =>
          candidate &&
          candidate.active !== false &&
          candidate.buyQuantity === line.scheme!.buyQuantity &&
          candidate.freeQuantity === line.scheme!.freeQuantity &&
          (candidate.unit || "base") === targetUnit &&
          (!line.scheme!.label || String(candidate.label).toLowerCase() === line.scheme!.label.toLowerCase()),
      );
      if (!match) {
        throw new CommandError(409, `Selected wholesale scheme is not configured or is inactive for ${medicine.name}`);
      }
      const triggerCountBase = targetUnit === "pack" ? packs : billedQuantity;
      const triggers = Math.floor(triggerCountBase / match.buyQuantity);
      if (triggers < 1) {
        throw new CommandError(409, `Scheme ${match.label} on ${medicine.name} requires at least ${match.buyQuantity} ${targetUnit === "pack" ? unit.packUnit : unit.baseUnit} billed`);
      }
      freeQuantity = targetUnit === "pack"
        ? toBaseUnits(triggers * match.freeQuantity, unit.unitsPerPack)
        : triggers * match.freeQuantity;
      if (!Number.isSafeInteger(freeQuantity) || freeQuantity < 1) {
        throw new CommandError(400, `Calculated free quantity exceeds supported limits for ${medicine.name}`);
      }
      if (explicitFreeQty !== undefined && explicitFreeQty !== freeQuantity) {
        throw new CommandError(400, `Free quantity mismatch for scheme ${match.label} on ${medicine.name}`);
      }
      resolvedScheme = {
        mode: "configured",
        label: match.label,
        buyQuantity: match.buyQuantity,
        freeQuantity: match.freeQuantity,
        unit: (match.unit || "base") as "base" | "pack",
      };
    } else if (line.scheme?.mode === "preset") {
      const targetUnit = line.scheme.unit || "base";
      const preset = WHOLESALE_SCHEME_PRESETS.find(
        item => item.buyQuantity === line.scheme!.buyQuantity && item.freeQuantity === line.scheme!.freeQuantity,
      );
      if (!preset) {
        throw new CommandError(400, "Supported quick wholesale scheme presets are 10+1, 10+2, and 20+5");
      }
      const triggerCountBase = targetUnit === "pack" ? packs : billedQuantity;
      const triggers = Math.floor(triggerCountBase / preset.buyQuantity);
      if (triggers < 1) {
        throw new CommandError(409, `Scheme ${preset.label} on ${medicine.name} requires at least ${preset.buyQuantity} ${targetUnit === "pack" ? unit.packUnit : unit.baseUnit} billed`);
      }
      freeQuantity = targetUnit === "pack"
        ? toBaseUnits(triggers * preset.freeQuantity, unit.unitsPerPack)
        : triggers * preset.freeQuantity;
      if (!Number.isSafeInteger(freeQuantity) || freeQuantity < 1) {
        throw new CommandError(400, `Calculated free quantity exceeds supported limits for ${medicine.name}`);
      }
      if (explicitFreeQty !== undefined && explicitFreeQty !== freeQuantity) {
        throw new CommandError(400, `Free quantity mismatch for preset ${preset.label} on ${medicine.name}`);
      }
      resolvedScheme = {
        mode: "preset",
        label: line.scheme.label || preset.label,
        buyQuantity: preset.buyQuantity,
        freeQuantity: preset.freeQuantity,
        unit: targetUnit,
      };
    } else {
      freeQuantity = explicitFreeQty ?? 0;
      if (freeQuantity > 0) {
        resolvedScheme = {
          mode: "manual",
          label: line.scheme?.label || `Manual +${freeQuantity} free`,
          ...(line.scheme?.unit ? { unit: line.scheme.unit } : {}),
        };
      }
    }

    const freePacks = Math.floor(freeQuantity / unit.unitsPerPack);
    const freeLooseUnits = freeQuantity % unit.unitsPerPack;
    const totalQuantity = billedQuantity + freeQuantity;
    if (!Number.isSafeInteger(totalQuantity) || totalQuantity < 1) {
      throw new CommandError(400, `Total supplied quantity exceeds supported bounds for ${medicine.name}`);
    }

    const appliedGstRate = issuer.registration === "regular" ? taxClass.gstRate : 0;
    const gstRateBps = Math.round(appliedGstRate * 100);
    let billedRateNumeratorPaise: number;
    let billedRateDenominatorUnits: number;
    let numeratorPaise: number;
    let denominatorUnits: number;
    let mrpPaise: number | undefined;
    let effectiveCostPaise: number | undefined;
    const batchesOut: PreparedWholesaleLine["batches"] = [];

    let resolvedContract: ActiveRateContract | undefined;
    if (line.priceBasis === "contract") {
      resolvedContract = contractMap.get(String(medicine._id));
      if (!resolvedContract) {
        throw new CommandError(409, `No active buyer rate contract is configured for ${medicine.name} with ${party.name}`);
      }
      const nextContractQty = (requestedContractQtyByMed.get(String(medicine._id)) || 0) + totalQuantity;
      requestedContractQtyByMed.set(String(medicine._id), nextContractQty);
      if (
        typeof resolvedContract.maxBaseUnits === "number" &&
        resolvedContract.suppliedBaseUnits + nextContractQty > resolvedContract.maxBaseUnits
      ) {
        throw new CommandError(
          409,
          `Rate contract cap exceeded for ${medicine.name}: ${Math.max(0, resolvedContract.maxBaseUnits - resolvedContract.suppliedBaseUnits)} ${unit.baseUnit} remaining`,
        );
      }
    }

    if (billingOnly) {
      if (line.batchAllocations?.length) {
        throw new CommandError(400, "Manual batch allocation applies only to tracked stock branches");
      }
      if (!medicine.billingSupply) {
        throw new CommandError(409, `Record billing supply batch, expiry and MRP for ${medicine.name} in the catalogue`);
      }
      const supply = normalizeBillingSupply(medicine.billingSupply);
      const branchTimezone = await getLocationTimezone(scope.locationId);
      const expiry = lotExpiry(supply.expiry, branchTimezone);
      if (expiry.cutoff.getTime() <= Date.now()) {
        throw new CommandError(409, `Billing supply for ${medicine.name} is expired`);
      }
      if (retainStock) {
        const pinned = await Medicine.collection.updateOne(
          { _id: medicine._id, locationId: medicine.locationId },
          { $inc: { __v: 1 } },
          { session: session! },
        );
        if (pinned.matchedCount !== 1) throw new CommandError(409, "Catalogue product changed; refresh wholesale screen");
      }
      mrpPaise = supply.mrpPaise;
      let rawNum: number;
      let rawDen: number;
      if (line.priceBasis === "manual") {
        rawNum = line.manualUnitPricePaise!;
        rawDen = line.rateUnit === "pack" ? unit.unitsPerPack : 1;
      } else if (line.priceBasis === "contract") {
        if (resolvedContract!.priceBasis === "contract_rate") {
          rawNum = resolvedContract!.unitRatePaise!;
          rawDen = 1;
        } else {
          const basis = resolvedContract!.priceBasis === "wholesale_default" ? "default" : resolvedContract!.priceBasis;
          const resolved = resolveBatchWholesaleRate(null, medicine, basis);
          if (resolved === null) {
            throw new CommandError(409, `Contract ${basis.toUpperCase()} rate is not configured for ${medicine.name}`);
          }
          rawNum = resolved;
          rawDen = 1;
        }
      } else {
        const resolved = resolveBatchWholesaleRate(null, medicine, line.priceBasis);
        if (resolved === null) {
          throw new CommandError(409, `Wholesale ${line.priceBasis.toUpperCase()} rate is not configured for ${medicine.name}`);
        }
        rawNum = resolved;
        rawDen = 1;
      }
      if (BigInt(rawNum) * BigInt(10000 + gstRateBps) > BigInt(supply.mrpPaise) * BigInt(rawDen) * 10000n) {
        throw new CommandError(409, `Billed wholesale rate with GST exceeds captured MRP for ${medicine.name}`);
      }
      const billedReduced = reduceFraction(BigInt(rawNum), BigInt(rawDen));
      billedRateNumeratorPaise = billedReduced.numerator;
      billedRateDenominatorUnits = billedReduced.denominator;
      const calcReduced = freeQuantity === 0
        ? billedReduced
        : reduceFraction(BigInt(billedRateNumeratorPaise) * BigInt(billedQuantity), BigInt(billedRateDenominatorUnits) * BigInt(totalQuantity));
      numeratorPaise = calcReduced.numerator;
      denominatorUnits = calcReduced.denominator;
      if (canViewCost && typeof medicine.costPrice === "number" && Number.isFinite(medicine.costPrice)) {
        effectiveCostPaise = Number(BigInt(toPaise(medicine.costPrice)) * BigInt(totalQuantity));
      }
      const approxRate = Number(halfUp(BigInt(billedRateNumeratorPaise), BigInt(billedRateDenominatorUnits)));
      batchesOut.push({
        batchNumber: supply.batchNumber,
        expiryDate: expiry.cutoff,
        expiryValue: expiry.value,
        expiryPrecision: expiry.precision,
        quantity: totalQuantity,
        billedQuantity,
        freeQuantity,
        mrpPaise: supply.mrpPaise,
        unitRatePaise: approxRate,
      });
    } else {
      const { selected, preparation } = await prepareStock!(medicine, totalQuantity, line.batchAllocations);
      if (preparation) stockPreparations.set(line.lineId, preparation);
      let weightedBilledNumerator = 0n;
      let lineCostTotal = 0;
      let hasAllBatchCosts = canViewCost;
      let lowestMrp: number | undefined;
      let remainingBilledToAttribute = billedQuantity;

      if (line.priceBasis === "manual") {
        const rawDen = line.rateUnit === "pack" ? unit.unitsPerPack : 1;
        const firstCheckMrp = selected.reduce((minMrp: number | undefined, row) => {
          const lotMrp = row.batch.mrpPaise ?? (typeof row.batch.mrp === "number" ? toPaise(row.batch.mrp) : undefined);
          if (lotMrp === undefined) return minMrp;
          return minMrp === undefined ? lotMrp : Math.min(minMrp, lotMrp);
        }, undefined);
        if (firstCheckMrp !== undefined && BigInt(line.manualUnitPricePaise!) * BigInt(10000 + gstRateBps) > BigInt(firstCheckMrp) * BigInt(rawDen) * 10000n) {
          throw new CommandError(409, `Billed wholesale rate with GST exceeds captured MRP for ${medicine.name}`);
        }
      }

      for (const { batch, quantity } of selected) {
        if (batch.hsnCode !== taxClass.hsnCode || typeof batch.gstRate !== "number" || !Number.isFinite(batch.gstRate) || !taxClass.allowedBatchGstRates.has(batch.gstRate)) {
          throw new CommandError(409, `Batch ${batch.batchNumber} tax classification differs from ${medicine.name}; reconcile before quoting`);
        }
        const lotMrp = batch.mrpPaise ?? (typeof batch.mrp === "number" ? toPaise(batch.mrp) : undefined);
        if (lotMrp === undefined) {
          throw new CommandError(409, `Wholesale quoting requires reviewed MRP on batch ${batch.batchNumber} of ${medicine.name}`);
        }
        lowestMrp = lowestMrp === undefined ? lotMrp : Math.min(lowestMrp, lotMrp);

        const billedHere = Math.min(remainingBilledToAttribute, quantity);
        remainingBilledToAttribute -= billedHere;
        const freeHere = quantity - billedHere;

        let lotRatePaise: number;
        if (line.priceBasis === "manual") {
          lotRatePaise = Number(halfUp(BigInt(line.manualUnitPricePaise!), BigInt(line.rateUnit === "pack" ? unit.unitsPerPack : 1)));
          if (billedHere > 0 && BigInt(line.manualUnitPricePaise!) * BigInt(10000 + gstRateBps) > BigInt(lotMrp) * BigInt(line.rateUnit === "pack" ? unit.unitsPerPack : 1) * 10000n) {
            throw new CommandError(409, `Billed wholesale rate with GST exceeds captured MRP on batch ${batch.batchNumber} of ${medicine.name}`);
          }
        } else if (line.priceBasis === "contract") {
          if (resolvedContract!.priceBasis === "contract_rate") {
            lotRatePaise = resolvedContract!.unitRatePaise!;
          } else {
            const basis = resolvedContract!.priceBasis === "wholesale_default" ? "default" : resolvedContract!.priceBasis;
            const resolved = resolveBatchWholesaleRate(batch, medicine, basis);
            if (resolved === null) {
              if (billedHere > 0) {
                throw new CommandError(409, `Contract ${basis.toUpperCase()} rate is not configured for ${medicine.name} (batch ${batch.batchNumber})`);
              }
              lotRatePaise = 0;
            } else {
              lotRatePaise = resolved;
            }
          }
          if (billedHere > 0) {
            if (BigInt(lotRatePaise) * BigInt(10000 + gstRateBps) > BigInt(lotMrp) * 10000n) {
              throw new CommandError(409, `Contract wholesale rate with GST exceeds captured MRP on batch ${batch.batchNumber} of ${medicine.name}`);
            }
            weightedBilledNumerator += BigInt(lotRatePaise) * BigInt(billedHere);
          }
        } else {
          const resolved = resolveBatchWholesaleRate(batch, medicine, line.priceBasis);
          if (resolved === null) {
            if (billedHere > 0) {
              throw new CommandError(409, `Wholesale ${line.priceBasis.toUpperCase()} rate is not configured for ${medicine.name} (batch ${batch.batchNumber})`);
            }
            lotRatePaise = 0;
          } else {
            lotRatePaise = resolved;
          }
          if (billedHere > 0) {
            if (BigInt(lotRatePaise) * BigInt(10000 + gstRateBps) > BigInt(lotMrp) * 10000n) {
              throw new CommandError(409, `Billed wholesale rate with GST exceeds captured MRP on batch ${batch.batchNumber} of ${medicine.name}`);
            }
            weightedBilledNumerator += BigInt(lotRatePaise) * BigInt(billedHere);
          }
        }

        if (hasAllBatchCosts) {
          const lotCost = lotEffectiveCostPaise(batch, quantity);
          if (lotCost === null) hasAllBatchCosts = false;
          else lineCostTotal += lotCost;
        }

        batchesOut.push({
          batchId: String(batch._id),
          batchNumber: batch.batchNumber,
          expiryDate: batch.expiryDate,
          expiryValue: batch.expirySnapshot!.value,
          expiryPrecision: batch.expirySnapshot!.precision,
          quantity,
          billedQuantity: billedHere,
          freeQuantity: freeHere,
          mrpPaise: lotMrp,
          unitRatePaise: lotRatePaise,
        });
      }

      mrpPaise = lowestMrp;
      if (line.priceBasis === "manual") {
        const billedReduced = reduceFraction(BigInt(line.manualUnitPricePaise!), BigInt(line.rateUnit === "pack" ? unit.unitsPerPack : 1));
        billedRateNumeratorPaise = billedReduced.numerator;
        billedRateDenominatorUnits = billedReduced.denominator;
      } else {
        const billedReduced = reduceFraction(weightedBilledNumerator, BigInt(billedQuantity));
        billedRateNumeratorPaise = billedReduced.numerator;
        billedRateDenominatorUnits = billedReduced.denominator;
      }
      const billedUnitRateExcl = billedQuantity > 0
        ? Number(halfUp(BigInt(billedRateNumeratorPaise), BigInt(billedRateDenominatorUnits)))
        : 0;
      if (billedUnitRateExcl > 0) {
        await assertDpcoCeilingCompliance({
          organizationId: scope.organizationId,
          genericName: medicine.genericName || medicine.name,
          strength: medicine.strength || undefined,
          dosageForm: (medicine as any).dosageFormText || medicine.category,
          effectiveDateKey: todayKey,
          unitSellingPaiseExclTax: billedUnitRateExcl,
          gstRatePercent: taxClass.gstRate,
        });
      }
      const calcReduced = freeQuantity === 0
        ? { numerator: billedRateNumeratorPaise, denominator: billedRateDenominatorUnits }
        : reduceFraction(BigInt(billedRateNumeratorPaise) * BigInt(billedQuantity), BigInt(billedRateDenominatorUnits) * BigInt(totalQuantity));
      numeratorPaise = calcReduced.numerator;
      denominatorUnits = calcReduced.denominator;
      if (canViewCost && hasAllBatchCosts) {
        effectiveCostPaise = lineCostTotal;
      }
    }

    const preDiscountBase = halfUp(BigInt(numeratorPaise) * BigInt(totalQuantity), BigInt(denominatorUnits));
    if (preDiscountBase > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new CommandError(409, "Wholesale line total exceeds supported monetary bound");
    }
    const effectiveTradeDiscountBps =
      line.priceBasis === "contract" && line.tradeDiscountBps === 0
        ? (resolvedContract?.tradeDiscountBps ?? 0)
        : line.tradeDiscountBps;
    const pctDiscount = effectiveTradeDiscountBps > 0
      ? (preDiscountBase * BigInt(effectiveTradeDiscountBps) + 5000n) / 10000n
      : 0n;
    const totalLineDiscount = pctDiscount + BigInt(line.discountPaise);
    if (totalLineDiscount > preDiscountBase) {
      throw new CommandError(409, `Trade discount exceeds base amount for ${medicine.name}`);
    }

    const calcLine: CalculationLine = {
      lineId: line.lineId,
      quantity: totalQuantity,
      unitPrice: { numeratorPaise, denominatorUnits },
      gstRateBps,
      lineDiscountPaise: Number(totalLineDiscount),
      ...(mrpPaise !== undefined ? { mrp: { numeratorPaise: mrpPaise, denominatorUnits: 1 } } : {}),
    };
    calcLines.push(calcLine);

    preparedLines.push({
      lineId: line.lineId,
      medicineId: String(medicine._id),
      description: medicine.name,
      ...(medicine.manufacturer ? { manufacturer: medicine.manufacturer } : {}),
      hsnCode: taxClass.hsnCode,
      gstRate: appliedGstRate,
      gstRateBps,
      taxTreatment: taxClass.treatment,
      unitCode: taxClass.unitCode,
      taxReviewReference: taxClass.reviewReference,
      unitSnapshot: unit,
      packs,
      looseUnits,
      billedQuantity,
      freePacks,
      freeLooseUnits,
      freeQuantity,
      quantity: totalQuantity,
      ...(resolvedScheme ? { scheme: resolvedScheme } : {}),
      priceBasis: line.priceBasis,
      ...(line.overrideReason ? { overrideReason: line.overrideReason } : {}),
      ...(resolvedContract
        ? {
            contractId: resolvedContract.contractId,
            ...(resolvedContract.tenderReference ? { contractTenderReference: resolvedContract.tenderReference } : {}),
          }
        : {}),
      billedRateNumeratorPaise,
      billedRateDenominatorUnits,
      unitRateNumeratorPaise: numeratorPaise,
      unitRateDenominatorUnits: denominatorUnits,
      tradeDiscountBps: effectiveTradeDiscountBps,
      flatDiscountPaise: line.discountPaise,
      lineDiscountPaise: Number(totalLineDiscount),
      ...(mrpPaise !== undefined ? { mrpPaise } : {}),
      batches: batchesOut,
      ...(canViewCost && effectiveCostPaise !== undefined ? { effectiveCostPaise } : {}),
    });
  }

  const calculation = calculatePharmacyDocument({
    policy: PHARMACY_CALCULATION_POLICY,
    currency: "INR",
    priceMode: "exclusive",
    taxMode: taxContext.taxMode,
    lines: calcLines,
    invoiceDiscountPaise: input.invoiceDiscountPaise,
    roundOffPaise: input.roundOffPaise,
  });

  const effectiveShippingAddress = input.supplyNature === "counter_pickup"
    ? issuer.address
    : (input.shippingAddress || input.thirdPartyShipTo?.address || party.shippingAddress || party.address);
  const effectiveShippingCity = input.supplyNature === "counter_pickup"
    ? issuer.city
    : (input.shippingCity || input.thirdPartyShipTo?.city || party.shippingCity || party.city);
  const effectiveShippingPinCode = input.supplyNature === "counter_pickup"
    ? issuer.pincode
    : (input.shippingPinCode || input.thirdPartyShipTo?.pincode || party.shippingPincode || party.pincode);
  const effectiveShippingStateCode = input.supplyNature === "counter_pickup"
    ? issuer.stateCode
    : (taxContext.shippingStateCode || taxContext.placeOfSupplyStateCode);
  const quoteHash = commandHash({
    channel: "wholesale",
    locationId: scope.locationId,
    inventoryMode: branchMode,
    sellerRevision: issuer.revision,
    customerId: String(party._id),
    customerRevision: party.revision,
    taxContext,
    ...(input.thirdPartyShipTo ? { thirdPartyShipTo: input.thirdPartyShipTo } : {}),
    effectiveShippingAddress,
    ...(effectiveShippingCity ? { effectiveShippingCity } : {}),
    ...(effectiveShippingPinCode ? { effectiveShippingPinCode } : {}),
    effectiveShippingStateCode,
    calculation,
    lines: preparedLines.map(l => ({
      lineId: l.lineId,
      medicineId: l.medicineId,
      billedQuantity: l.billedQuantity,
      freeQuantity: l.freeQuantity,
      quantity: l.quantity,
      ...(l.scheme ? { scheme: l.scheme } : {}),
      priceBasis: l.priceBasis,
      billedRateNumeratorPaise: l.billedRateNumeratorPaise,
      billedRateDenominatorUnits: l.billedRateDenominatorUnits,
      unitRateNumeratorPaise: l.unitRateNumeratorPaise,
      unitRateDenominatorUnits: l.unitRateDenominatorUnits,
      lineDiscountPaise: l.lineDiscountPaise,
      batches: l.batches.map(b => ({
        batchId: b.batchId,
        batchNumber: b.batchNumber,
        expiryValue: b.expiryValue,
        expiryPrecision: b.expiryPrecision,
        billedQuantity: b.billedQuantity,
        freeQuantity: b.freeQuantity,
        quantity: b.quantity,
        mrpPaise: b.mrpPaise,
        unitRatePaise: b.unitRatePaise,
      })),
    })),
  });

  return {
    inventoryMode: branchMode,
    billingOnly,
    issuer,
    party,
    buyerEligibility,
    taxContext,
    effectiveShippingAddress,
    ...(effectiveShippingCity ? { effectiveShippingCity } : {}),
    ...(effectiveShippingPinCode ? { effectiveShippingPinCode } : {}),
    effectiveShippingStateCode,
    calculation,
    preparedLines,
    quoteHash,
    stockPreparations,
    commitStockBatches: prepareStock?.commitBatches,
  };
}

export async function quoteWholesaleSale(req: FastifyRequest) {
  const input = wholesaleQuoteInput(req.body);
  const scope = await purchaseScope(req, input.locationId);

  if (input.lines.some(line => line.priceBasis === "manual")) {
    if (!await pharmacyRequestAllows(req, "overrideWholesalePrice")) {
      throw new CommandError(403, "Authorised wholesale price override permission is required for manual unit rates");
    }
  }
  const canViewCost = await pharmacyRequestAllows(req, "viewCost");

  return withTransaction(async session => {
    const organization = await Organization.findById(scope.organizationId).select("countryCode currency").session(session).lean();
    if (organization?.countryCode !== "IN" || organization.currency !== "INR") {
      throw new CommandError(409, "Wholesale B2B quotations require an India/INR organization profile");
    }

    const location = await Location.findOne({ _id: scope.locationId, organizationId: scope.organizationId })
      .select("pharmacyCapability")
      .session(session)
      .lean();
    if (!location) throw new CommandError(404, "Branch not found");

    const issuer = await PharmacyTaxProfile.findOne({ organizationId: scope.organizationId, locationId: scope.locationId })
      .session(session)
      .lean();
    if (!issuer) throw new CommandError(409, "Configure and review the branch tax profile before wholesale quoting");

    const party = await PharmacyParty.findOne({
      _id: input.customerId,
      organizationId: scope.organizationId,
      locationIds: scope.locationId,
    }).session(session).lean();
    if (!party) throw new CommandError(404, "Business customer not found at this branch");

    const prepared = await prepareWholesaleSale({
      input,
      scope,
      issuer,
      location,
      party,
      session,
      canViewCost,
      retainStock: false,
      enforceStockRevision: false,
    });

    const linesWithCalculation = prepared.preparedLines.map((line, index) => {
      const calc = prepared.calculation.lines[index];
      let marginFields: { effectiveCostPaise?: number; marginPaise?: number; marginBps?: number } = {};
      if (canViewCost && line.effectiveCostPaise !== undefined) {
        const marginPaise = calc.baseAmountPaise - line.effectiveCostPaise;
        const marginBps = calc.baseAmountPaise > 0 ? Math.round((marginPaise * 10000) / calc.baseAmountPaise) : 0;
        marginFields = {
          effectiveCostPaise: line.effectiveCostPaise,
          marginPaise,
          marginBps,
        };
      }
      const { effectiveCostPaise: _omitCost, taxReviewReference: _omitRef, ...publicLine } = line;
      return {
        ...publicLine,
        batches: publicLine.batches.map(({ expiryDate: _omitDate, ...batch }) => batch),
        amountBeforeDiscountPaise: calc.amountBeforeDiscountPaise,
        invoiceDiscountAllocatedPaise: calc.invoiceDiscountPaise,
        taxableAmountPaise: calc.baseAmountPaise,
        cgstPaise: calc.cgstPaise,
        sgstPaise: calc.sgstPaise,
        utgstPaise: calc.utgstPaise,
        igstPaise: calc.igstPaise,
        lineTotalPaise: calc.grossAmountPaise,
        ...marginFields,
      };
    });

    let profitability: { totalCostPaise: number; totalTaxablePaise: number; totalMarginPaise: number; totalMarginBps: number } | undefined;
    if (canViewCost && prepared.preparedLines.every(l => l.effectiveCostPaise !== undefined)) {
      const totalCostPaise = prepared.preparedLines.reduce((sum, l) => sum + l.effectiveCostPaise!, 0);
      const totalTaxablePaise = prepared.calculation.totals.baseAmountPaise;
      const totalMarginPaise = totalTaxablePaise - totalCostPaise;
      const totalMarginBps = totalTaxablePaise > 0 ? Math.round((totalMarginPaise * 10000) / totalTaxablePaise) : 0;
      profitability = { totalCostPaise, totalTaxablePaise, totalMarginPaise, totalMarginBps };
    }

    const ledger = await loadCustomerLedgerSnapshot({
      organizationId: scope.organizationId,
      locationId: scope.locationId,
      customerId: String(party._id),
      creditPolicy: party.creditPolicy,
      session,
    });

    const documentKind = resolvePharmacyDocumentKind(
      issuer.registration,
      prepared.preparedLines.map(l => l.taxTreatment),
    );
    const compliancePreview = evaluateCompliancePolicy({
      sellerProfile: issuer,
      buyerGstRegistration: party.gstRegistration,
      buyerGstin: party.gstin ?? undefined,
      documentKind,
      invoiceType: "B2B",
      isInterstate: prepared.taxContext.taxMode === "igst",
      lines: prepared.preparedLines.map((l, idx) => ({
        gstRate: l.gstRate,
        taxTreatment: l.taxTreatment,
        grossAmountPaise: prepared.calculation.lines[idx].grossAmountPaise,
      })),
      roundOffPaise: input.roundOffPaise,
    });

    const issuanceBlockers: string[] = [];
    if (issuer.electronicReportingRequired && compliancePreview.eInvoiceMode === "blocked") {
      issuanceBlockers.push("Live B2B invoice issuance is restricted because mandatory GST e-Invoicing / electronic reporting integration is not yet connected for this branch.");
    } else if (compliancePreview.eInvoiceApplicable || compliancePreview.eWayBillApplicable) {
      try {
        assertMandatoryRegistrationForCompliance({
          sellerProfile: issuer,
          buyerSnapshot: {
            name: party.name,
            address: party.address,
            city: party.city ?? undefined,
            pincode: party.pincode ?? undefined,
            stateCode: prepared.taxContext.buyerBillingStateCode,
            gstin: party.gstin ?? undefined,
            gstRegistration: party.gstRegistration,
            shippingAddress: prepared.effectiveShippingAddress,
            shippingCity: prepared.effectiveShippingCity ?? undefined,
            shippingPinCode: prepared.effectiveShippingPinCode ?? undefined,
            shippingStateCode: prepared.effectiveShippingStateCode,
          },
          documentNumber: "QUOTE-CHECK",
          requireEinvoiceFields: compliancePreview.eInvoiceApplicable,
          requireEwbPinFields: compliancePreview.eWayBillApplicable,
        });
      } catch (err) {
        if (err instanceof Error) issuanceBlockers.push(err.message);
      }
    }

    return {
      channel: "wholesale" as const,
      locationId: scope.locationId,
      currency: "INR" as const,
      inventoryMode: prepared.inventoryMode,
      quoteHash: prepared.quoteHash,
      issuanceEligible: issuanceBlockers.length === 0,
      issuanceBlockers,
      compliancePreview,
      seller: {
        legalName: issuer.legalName,
        ...(issuer.gstin ? { gstin: issuer.gstin } : {}),
        registration: issuer.registration,
        stateCode: issuer.stateCode,
        ...(issuer.city ? { city: issuer.city } : {}),
        ...(issuer.pincode ? { pincode: issuer.pincode } : {}),
        wholesaleDrugLicenceNumbers: resolveSellerWholesaleLicenceNumbers(issuer),
        authorisedSignatory: issuer.wholesaleAuthorisedSignatory || issuer.authorisedSignatory,
        ...(issuer.complianceConfig ? { complianceConfig: issuer.complianceConfig } : {}),
        revision: issuer.revision,
      },
      buyer: {
        id: String(party._id),
        name: party.name,
        customerType: party.customerType || "retail",
        gstRegistration: party.gstRegistration,
        ...(party.gstin ? { gstin: party.gstin } : {}),
        stateCode: prepared.taxContext.buyerBillingStateCode,
        address: party.address,
        ...(party.city ? { city: party.city } : {}),
        ...(party.pincode ? { pincode: party.pincode } : {}),
        shippingAddress: prepared.effectiveShippingAddress,
        ...(prepared.effectiveShippingCity ? { shippingCity: prepared.effectiveShippingCity } : {}),
        ...(prepared.effectiveShippingPinCode ? { shippingPincode: prepared.effectiveShippingPinCode } : {}),
        shippingStateCode: prepared.effectiveShippingStateCode,
        ...(input.thirdPartyShipTo ? { thirdPartyShipTo: input.thirdPartyShipTo } : {}),
        licence: party.licence,
        creditPolicy: party.creditPolicy || null,
        creditSummary: ledger.creditSummary,
        revision: party.revision,
      },
      taxContext: prepared.taxContext,
      calculation: prepared.calculation,
      lines: linesWithCalculation,
      costVisibility: canViewCost,
      ...(canViewCost && profitability ? { profitability } : {}),
    };
  }, { readConcern: { level: "snapshot" } });
}
