import mongoose from "mongoose";
import { normalizeUnitDefinition } from "../utilities/medicineCatalogue.ts";
import type { FastifyRequest } from "fastify";
import { Medicine } from "../models/Medicine.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { pharmacyQuoteInput, pharmacySaleInput } from "../schemas/pharmacySales.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { CommandError, commandHash } from "./CommandReceiptService.ts";
import { loadPharmacyIssuer, pricePharmacySupply } from "./PharmacyDocumentService.ts";
import { calculatePharmacyDocument, PHARMACY_CALCULATION_POLICY } from "./InvoiceCalculationService.ts";
import { createCounterStockPreparer, type CounterStockPreparation } from "./PharmacyInventoryService.ts";
import { createCapturedLotValidator } from "../utilities/pharmacyLot.ts";
import { resolveRetailTaxContext, toPaise } from "../utilities/pharmacyTax.ts";
import { withTransaction } from "../utilities/transaction.ts";
import { authorizeExternalSale, reviewedControlledExternalMedicine, reviewedExternalMedicine } from "./PharmacyExternalPrescriptionService.ts";
import { normalizeBillingSupply } from "../utilities/pharmacyInventoryMode.ts";
import { lotExpiry } from "../utilities/pharmacyLot.ts";
import { PharmacyInventoryError, requireStockTransaction } from "../utilities/pharmacyInventory.ts";
import { pickupForCounter } from "./PharmacyPickupService.ts";
import { saleBlocked } from "../utilities/pharmacySaleControl.ts";
import { Organization } from "../models/Organization.ts";
import { Location } from "../models/Location.ts";
import { validateSellerLicences } from "../utilities/pharmacyLicences.ts";
import { assertControlledWorkflowAllowed, isControlledSchedule } from "../utilities/pharmacyControlledPolicy.ts";
import { hasOrdinaryCounterReview, isNonLotRetailProduct } from "../utilities/pharmacyCounterProduct.ts";
import { locationDateKey } from "../utilities/locationTime.ts";
import { assertDpcoCeilingCompliance } from "./PharmacyDpcoService.ts";

type SaleInput = ReturnType<typeof pharmacySaleInput>;
type Scope = { organizationId: string; locationId: string; actorId: string };
type SupplyPrice = { quantity: number; unitPrice: number; hsnCode: string; gstRate?: number };
type SupplyAllocation =
  | (SupplyPrice & { nonLot: true; batchId?: never; batchNumber?: never; expiryDate?: never; mrpPaise?: never; expiryPrecision?: never; expiryValue?: never })
  | (SupplyPrice & { nonLot?: never; batchId?: string; batchNumber: string; expiryDate: Date; mrpPaise: number; expiryPrecision: string; expiryValue: string });
/** Read-only preparation used by both the provisional quote and committed issue. */
export async function prepareCounterSale(input: SaleInput, scope: Scope, issuer: any, session: mongoose.ClientSession | null, enforceVersions: boolean, external?: Awaited<ReturnType<typeof authorizeExternalSale>>, retainStock = false) {
  const location = await Location.findOne({ _id: scope.locationId, organizationId: scope.organizationId, isActive: { $ne: false } })
    .select("pharmacyCapability timezone").session(session).lean();
  if (!location) throw new CommandError(404, "Pharmacy branch not found");
  const inventoryMode = location.pharmacyCapability?.inventoryMode || "tracked";
  const billingOnly = inventoryMode === "billing_only";
  if ((input.expectedInventoryMode || "tracked") !== inventoryMode) throw new CommandError(409, "Branch inventory mode changed; reload the counter before saving");
  const organization = await Organization.findById(scope.organizationId).select("workspaceProfile timezone").session(session).lean();
  const timezone = location.timezone || organization?.timezone || "Asia/Kolkata";
  const captured: any[] = [], versions: Array<{ lineId: string; medicineId: string; expectedUnitVersion: number; expectedStockRevision: number; quantity: number; discountPaise: number }> = [];
  const stockPreparations = new Map<string, CounterStockPreparation>();
  const validateLot = createCapturedLotValidator();
  const medicines = await Medicine.find({ _id: { $in: input.lines.map(line => line.medicineId) }, locationId: scope.locationId, deletedAt: null }).session(session);
  const todayKey = locationDateKey(new Date(), timezone);
  const byId = new Map(medicines.map(medicine => [String(medicine._id), medicine]));
  const prepareStock = billingOnly ? null : await createCounterStockPreparer(medicines, scope, session, retainStock, validateLot, retainStock, retainStock ? { actorId: scope.actorId, organizationId: scope.organizationId } : undefined);
  const checkedCeilings = new Set<string>();
  for (const line of input.lines) {
    const medicine = byId.get(line.medicineId);
    if (!medicine) throw new CommandError(409, "An item in this cart is no longer available in this branch's catalogue.");
    if (saleBlocked(medicine)) throw new CommandError(409, `${medicine.name} is on a sale hold. Ask an authorized administrator to review it.`);
    if (!medicine.unitDefinition) throw new CommandError(409, `Set up billing units for ${medicine.name} in Inventory before selling it.`);
    if (medicine.unitDefinition.version !== line.expectedUnitVersion || !billingOnly && enforceVersions && medicine.stockRevision !== line.expectedStockRevision) throw new CommandError(409, `Units or stock changed for ${medicine.name}. Refresh the item before saving.`);
    validateSellerLicences(issuer, todayKey, {
      channel: "retail",
      scheduleType: medicine.scheduleType,
      requiresScheduleC: Boolean((medicine as any).requiresScheduleC),
      workspaceProfile: organization?.workspaceProfile,
      locationId: scope.locationId,
      stateCode: issuer.stateCode,
    });
    const prescribed = external?.document.lines.find(allowed => allowed.medicineId === line.medicineId);
    const controlled = isControlledSchedule(medicine.scheduleType);
    if (controlled) {
      if (!external || !prescribed) {
        throw new CommandError(
          409,
          `${medicine.name} is a controlled (${medicine.scheduleType}) medicine and cannot be sold over the counter without an approved prescription and retained copy upload`,
        );
      }
      assertControlledWorkflowAllowed({
        scheduleType: medicine.scheduleType as "schedule_x" | "narcotic",
        channel: "retail",
        capability: (location as any)?.pharmacyCapability,
        profile: issuer,
        workspaceProfile: organization?.workspaceProfile,
        todayKey,
        locationId: scope.locationId,
      });
      if (retainStock && input.scheduleXControl?.vaultCustodyVerified !== true) {
        throw new CommandError(409, `Verified double-lock vault custody is required before dispensing ${medicine.name}`);
      }
    }
    const externalAllowed = Boolean(
      external &&
      (controlled ? reviewedControlledExternalMedicine(medicine) : reviewedExternalMedicine(medicine)) &&
      (prescribed
        ? prescribed.expectedDispensingRevision === medicine.dispensingRevision &&
          prescribed.expectedUnitVersion === line.expectedUnitVersion &&
          line.quantity <= prescribed.quantity - prescribed.supplied
        : medicine.scheduleType === "general"),
    );
    const ordinaryAllowed = !external && hasOrdinaryCounterReview(medicine);
    if (external ? !externalAllowed : !ordinaryAllowed) {
      throw new CommandError(409, external
        ? `${medicine.name} does not match the approved prescription or its remaining quantity. Review the prescription before supplying it.`
        : `${medicine.name} cannot be sold in this counter workflow. Review its dispensing classification or use its authorized prescription workflow.`);
    }
    let allocations: SupplyAllocation[];
    if (billingOnly && isNonLotRetailProduct(medicine)) {
      if (external || input.externalPrescription || input.pickup) throw new CommandError(409, "General merchandise without batch details is available in ordinary counter sales only");
      allocations = [{ nonLot: true, quantity: line.quantity, unitPrice: medicine.price, hsnCode: medicine.hsnCode, gstRate: medicine.gstRate }];
    } else if (billingOnly) {
      if (!medicine.billingSupply) throw new CommandError(409, `Record billing supply batch, expiry and MRP for ${medicine.name} in the catalogue`);
      const stored = medicine.billingSupply;
      const supply = normalizeBillingSupply({ batchNumber: stored.batchNumber, expiry: { precision: stored.expiry?.precision, value: stored.expiry?.value }, mrpPaise: stored.mrpPaise }), expiry = lotExpiry(supply.expiry, timezone), pricePaise = toPaise(medicine.price);
      if (expiry.cutoff.getTime() <= Date.now()) throw new CommandError(409, `The billing batch for ${medicine.name} has expired. Review the batch and expiry in the catalogue.`);
      if (pricePaise > supply.mrpPaise) throw new CommandError(409, `The selling price for ${medicine.name} exceeds its recorded MRP. Correct the price in the catalogue.`);
      allocations = [{ batchNumber: supply.batchNumber, expiryDate: expiry.cutoff, quantity: line.quantity, unitPrice: medicine.price, hsnCode: medicine.hsnCode, gstRate: medicine.gstRate,
        mrpPaise: supply.mrpPaise, expiryPrecision: expiry.precision, expiryValue: expiry.value }];
    } else {
      const { selected, preparation } = await prepareStock!(medicine, line.quantity).catch(error => {
        if (error instanceof PharmacyInventoryError) throw new PharmacyInventoryError(`${medicine.name}: ${error.message}`, error.statusCode);
        throw error;
      });
      if (preparation) stockPreparations.set(line.lineId, preparation);
      if (selected.some(({ batch }) => batch.mrpPaise === undefined || batch.sellingPricePaise! > batch.mrpPaise)) throw new CommandError(409, "Counter issue requires reviewed unit prices and MRP");
      allocations = selected.map(({ batch, quantity }) => ({ batchId: String(batch._id), batchNumber: batch.batchNumber, expiryDate: batch.expiryDate, quantity, unitPrice: batch.sellingPrice, hsnCode: batch.hsnCode || "", gstRate: batch.gstRate,
        mrpPaise: batch.mrpPaise!, expiryPrecision: batch.expirySnapshot!.precision, expiryValue: batch.expirySnapshot!.value }));
    }
    const priced = pricePharmacySupply(medicine, allocations, issuer, todayKey), unit = medicine.unitDefinition;
    for (const lot of allocations) {
      const ceilingInput = {
        organizationId: scope.organizationId,
        genericName: medicine.genericName || medicine.name,
        strength: medicine.strength || undefined,
        dosageForm: medicine.dosageFormText || medicine.category,
        effectiveDateKey: todayKey,
        unitSellingPaiseInclTax: Math.max(toPaise(lot.unitPrice), lot.mrpPaise ?? 0),
        gstRatePercent: priced.gstRate,
      };
      const ceilingKey = JSON.stringify(ceilingInput);
      if (!checkedCeilings.has(ceilingKey)) {
        await assertDpcoCeilingCompliance(ceilingInput);
        checkedCeilings.add(ceilingKey);
      }
    }
    captured.push({ calculationLineId: line.lineId, medicineId: medicine._id, description: medicine.name, quantity: line.quantity,
      unitSnapshot: normalizeUnitDefinition(unit, unit.version),
      ...priced, discountPaise: line.discountPaise, prescriptions: [], batches: billingOnly ? [] : allocations.map(({ batchId, batchNumber, quantity }) => ({ batchId, batchNumber, quantity })),
      pricingAllocations: allocations.map(lot => ({ ...lot, unitPrice: toPaise(lot.unitPrice) / 100 })),
    });
    versions.push({ ...line, medicineId: String(medicine._id), expectedUnitVersion: unit.version, expectedStockRevision: billingOnly ? 0 : medicine.stockRevision });
  }
  if (billingOnly && retainStock) {
    requireStockTransaction(session);
    // Pin the validated products together. A concurrent catalogue edit still conflicts
    // with the transaction and requires fresh validation on retry.
    const pinned = await Medicine.collection.updateMany({
      _id: { $in: medicines.map(medicine => medicine._id) },
      locationId: new mongoose.Types.ObjectId(scope.locationId),
      deletedAt: null,
    }, { $inc: { __v: 1 } }, { session: session! });
    if (pinned.matchedCount !== medicines.length) throw new CommandError(409, "Catalogue product changed; reload the sale");
  }
  const retailContext = resolveRetailTaxContext(issuer);
  const calculation = calculatePharmacyDocument({ policy: PHARMACY_CALCULATION_POLICY, currency: "INR", priceMode: "inclusive", taxMode: retailContext.taxMode, invoiceDiscountPaise: input.invoiceDiscountPaise, roundOffPaise: input.roundOffPaise,
    lines: captured.map(line => ({ lineId: line.calculationLineId, quantity: line.quantity, unitPrice: { numeratorPaise: line.grossAmountPaise, denominatorUnits: line.quantity }, lineDiscountPaise: line.discountPaise, gstRateBps: Math.round(line.gstRate * 100) })) });
  const quoteHash = commandHash({ locationId: scope.locationId, inventoryMode, pickup: input.pickup || null, externalPrescription: input.externalPrescription || null, issuerRevision: issuer.revision, customerId: input.customerId || null, customerRevision: input.expectedCustomerRevision ?? null, versions,
    lines: captured.map(line => ({ ...line, medicineId: String(line.medicineId), pricingAllocations: line.pricingAllocations.map((lot: SupplyAllocation) => lot.nonLot ? lot : ({ ...lot, expiryDate: lot.expiryDate.toISOString() })) })), calculation });
  return { captured, calculation, versions, quoteHash, stockPreparations, commitStockBatches: prepareStock?.commitBatches, inventoryMode };
}
export async function quoteCounterSale(req: FastifyRequest) {
  const input = pharmacyQuoteInput(req.body), scope = await purchaseScope(req, input.locationId);
  return withTransaction(async session => {
    if (input.pickup) await pickupForCounter(scope, input.pickup, input.lines);
    const external = input.externalPrescription ? await authorizeExternalSale(req, scope, input.externalPrescription, input.lines) : undefined;
    const issuer = await loadPharmacyIssuer(scope.organizationId, scope.locationId, true);
    let customer: { id: string; revision: number; name: string; memberDiscountBps?: number } | null = null;
    if (input.customerId) {
      const party = await PharmacyParty.findOne({ _id: input.customerId, organizationId: scope.organizationId, locationIds: scope.locationId, kinds: "customer", archived: false }).session(session);
      if (!party || party.gstin) throw new CommandError(409, "Customer unavailable or requires a separately reviewed B2B workflow");
      customer = { id: String(party._id), revision: party.revision, name: party.name, ...(typeof party.memberDiscountBps === "number" ? { memberDiscountBps: party.memberDiscountBps } : {}) };
      input.expectedCustomerRevision = party.revision;
    }
    const prepared = await prepareCounterSale(input, scope, issuer, session, false, external);
    if (prepared.calculation.totals.payablePaise >= 5_000_000 && !customer) throw new CommandError(409, "Select a recorded customer with actual name/address for this high-value invoice");
    return { locationId: scope.locationId, currency: "INR", quoteHash: prepared.quoteHash, customer, calculation: prepared.calculation,
      lines: prepared.captured.map(line => ({ lineId: line.calculationLineId, medicineId: String(line.medicineId), description: line.description, quantity: line.quantity, unitSnapshot: line.unitSnapshot,
        ...(line.pricingAllocations[0]?.nonLot ? { nonLotUnitPricePaise: toPaise(line.pricingAllocations[0].unitPrice) } : {}),
        batches: line.pricingAllocations.filter((lot: SupplyAllocation) => !lot.nonLot).map((lot: SupplyAllocation) => ({ batchId: lot.batchId, batchNumber: lot.batchNumber, quantity: lot.quantity, expiryValue: lot.expiryValue, expiryPrecision: lot.expiryPrecision, sellingPricePaise: toPaise(lot.unitPrice), mrpPaise: lot.mrpPaise })) })),
      issueInput: { locationId: scope.locationId, ...(input.pickup ? { pickup: input.pickup } : {}), expectedInventoryMode: prepared.inventoryMode, expectedProfileRevision: issuer.revision, expectedTotalPaise: prepared.calculation.totals.payablePaise, expectedQuoteHash: prepared.quoteHash,
        ...(input.externalPrescription ? { externalPrescription: input.externalPrescription } : {}),
        ...(input.scheduleXControl ? { scheduleXControl: input.scheduleXControl } : {}),
        ...(customer ? { customerId: customer.id, expectedCustomerRevision: customer.revision } : {}), invoiceDiscountPaise: input.invoiceDiscountPaise, roundOffPaise: input.roundOffPaise, lines: prepared.versions } };
  }, { readConcern: { level: "snapshot" } });
}
