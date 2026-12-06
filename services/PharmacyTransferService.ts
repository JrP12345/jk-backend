import crypto from "node:crypto";
import mongoose from "mongoose";
import type { FastifyRequest } from "fastify";
import { PharmacyTransfer, PharmacyTransferEvent } from "../models/PharmacyTransfer.ts";
import { PharmacyDeliveryChallan } from "../models/PharmacyDeliveryChallan.ts";
import { Invoice } from "../models/Invoice.ts";
import { PharmacyDispense } from "../models/PharmacyDispense.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyPurchase } from "../models/PharmacyPurchase.ts";
import { Location } from "../models/Location.ts";
import { allocateDeliveryChallanNumber, allocatePharmacyInvoiceNumber } from "../utilities/invoiceNumber.ts";
import { getLocationTimezone, locationDateKey, locationLocalTimeToDate } from "../utilities/locationTime.ts";
import { calculatePharmacyDocument, PHARMACY_CALCULATION_POLICY } from "./InvoiceCalculationService.ts";
import { Medicine } from "../models/Medicine.ts";
import { assertSaleAllowed } from "../utilities/pharmacySaleControl.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { OperationReceipt } from "../models/OperationReceipt.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { PharmacyProfessionalReview } from "../models/PharmacyProfessionalReview.ts";
import { OrgMember } from "../models/OrgMember.ts";
import { User } from "../models/User.ts";
import { Organization } from "../models/Organization.ts";
import { genuineDetail } from "../utilities/pharmacyEvidence.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { pharmacyRequestAllows } from "./PharmacyCapabilityService.ts";
import { CommandError, executeRecordedCommand } from "./CommandReceiptService.ts";
import { transferInput, type TransferAction } from "../schemas/pharmacyTransfers.ts";
import { withTransaction, createWithSession } from "../utilities/transaction.ts";
import { requireStockTransaction, stockRevisionFilter } from "../utilities/pharmacyInventory.ts";
import { validateCapturedLot } from "../utilities/pharmacyLot.ts";
import { resolveEffectiveMedicineTax, resolveJurisdictionTaxMode, resolvePharmacyDocumentKind, validatePharmacyProfile } from "../utilities/pharmacyTax.ts";
import { validateSellerLicences } from "../utilities/pharmacyLicences.ts";
import { isOrdinaryCounterSchedule } from "../utilities/pharmacyControlledPolicy.ts";
import { medicineSearchFilter } from "../utilities/pharmacySearch.ts";
import { normalizeUnitDefinition } from "../utilities/medicineCatalogue.ts";
import { pinActivePharmacyLocation, pinPharmacyContinuityLocation } from "../utilities/pharmacyCapability.ts";
import { decryptField } from "../utilities/cryptoEnvelope.ts";
import { appendStockMovement } from "./PharmacyStockMovementService.ts";
import { buildB2bInvoicePdf, buildDeliveryChallanPdf } from "../utilities/b2bInvoicePdf.ts";
import { evaluateCompliancePolicy, assertMandatoryRegistrationForCompliance, validateDispatchPartBCompleteness } from "../utilities/pharmacyCompliance.ts";
import {
  cancelDocumentEwayBill,
  cancelWholesaleInvoiceIrn,
  extendDocumentEwayBill,
  generateDocumentEwayBill,
  generateOrRetryWholesaleIrn,
  getDocumentNicEwbJson,
  getWholesaleInvoiceNicEinvoiceJson,
  reconcileDocumentEwayBill,
  reconcileWholesaleInvoiceIrn,
  recordManualDocumentEwayBill,
  recordManualWholesaleInvoiceIrn,
  updateDocumentEwayBillPartB,
} from "./PharmacyComplianceService.ts";
import { updateDocumentDispatch } from "./PharmacyDispatchService.ts";

const fail = (message = "Transfer changed or its approved product/lot evidence needs review") => new CommandError(409, message);
const identifier = (value: unknown) => { if (typeof value !== "string" || !/^[a-f\d]{24}$/i.test(value)) throw new CommandError(400, "An explicit branch and transfer identity are required"); return value.toLowerCase(); };
const normalized = (value: unknown) => String(value || "").normalize("NFKC").trim().toLowerCase();
function productFacts(medicine: any) {
  if (!medicine.unitDefinition) throw fail("Transfer requires reviewed explicit product units");
  const unit = normalizeUnitDefinition(medicine.unitDefinition, medicine.unitDefinition.version);
  return { name: normalized(medicine.name), genericName: normalized(medicine.genericName), manufacturer: normalized(medicine.manufacturer), strength: normalized(medicine.strength),
    category: medicine.category, scheduleType: medicine.scheduleType, requiresScheduleC: Boolean((medicine as any).requiresScheduleC), hsnCode: medicine.hsnCode, gstRate: medicine.gstRate,
    unit: normalizeUnitDefinition(unit, unit.version) };
}
function lotFacts(lot: any) {
  return { batchNumber: lot.batchNumber, expiryDate: new Date(lot.expiryDate).toISOString(),
    expiry: { precision: lot.expirySnapshot.precision, value: lot.expirySnapshot.value, timezone: lot.expirySnapshot.timezone, cutoff: new Date(lot.expirySnapshot.cutoff).toISOString() },
    costBasis: { totalPaise: lot.costBasis.totalPaise, receivedBaseUnits: lot.costBasis.receivedBaseUnits, currency: lot.costBasis.currency },
    sellingPricePaise: lot.sellingPricePaise, mrpPaise: lot.mrpPaise ?? null, hsnCode: lot.hsnCode, gstRate: lot.gstRate };
}
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
async function requireRestrictedTransferReview(medicine: any, organizationId: string, locationId: string, actorId: string) {
  if (isOrdinaryCounterSchedule(medicine.scheduleType)) return;
  if (!["schedule_h", "schedule_h1"].includes(medicine.scheduleType) || !Number.isSafeInteger(medicine.dispensingRevision) || medicine.dispensingRevision < 1 || medicine.dispensingReview?.scheduleType !== medicine.scheduleType ||
      !genuineDetail(medicine.dispensingReview?.reviewReference) || !medicine.dispensingReview?.confirmedAt || !medicine.dispensingReview?.confirmedBy) throw fail("Restricted transfer requires current reviewed product classification");
  const member = await OrgMember.findOneAndUpdate({ organizationId, userId: actorId, role: { $nin: ["patient", "family_member", "guest"] },
    $or: [{ "locationAccess.mode": "all" }, { "locationAccess.mode": "selected", "locationAccess.locationIds": locationId }] }, { $inc: { __v: 1 } });
  const person = await User.findOneAndUpdate({ _id: actorId, isActive: true }, { $inc: { __v: 1 } });
  const professional = await PharmacyProfessionalReview.findOneAndUpdate({ organizationId, locationId, userId: actorId, profession: "pharmacist", active: true, validUntil: { $gt: new Date() } }, { $inc: { __v: 1 } });
  if (!member || !person || !professional || !professional.confirmedBy || !professional.confirmedAt || !Number.isSafeInteger(professional.revision) || professional.revision < 1 ||
      ![professional.registrationNumber, professional.council, professional.address, professional.reviewReference].every(genuineDetail)) throw fail("Current branch pharmacist evidence is required for restricted transfer approval, dispatch or saleable receipt");
}
function remaining(transfer: any) { return transfer.dispatchedQuantity - transfer.receivedQuantity - transfer.quarantinedQuantity - transfer.lostQuantity - transfer.returnedQuantity; }
function dto(transfer: any) {
  return { id: String(transfer._id), organizationId: String(transfer.organizationId), sourceLocationId: String(transfer.sourceLocationId), destinationLocationId: String(transfer.destinationLocationId),
    sourceMedicineId: String(transfer.sourceMedicineId), destinationMedicineId: String(transfer.destinationMedicineId), sourceBatchId: String(transfer.sourceBatchId),
    sourceName: transfer.sourceSnapshot.medicine.name, destinationName: transfer.destinationSnapshot.medicine.name, unit: transfer.sourceSnapshot.medicine.unit,
    lot: transfer.sourceSnapshot.lot, quantity: transfer.quantity, status: transfer.status, revision: transfer.revision, dispatchedQuantity: transfer.dispatchedQuantity,
    receivedQuantity: transfer.receivedQuantity, quarantinedQuantity: transfer.quarantinedQuantity, lostQuantity: transfer.lostQuantity, returnedQuantity: transfer.returnedQuantity,
    inTransitQuantity: remaining(transfer), transportReference: transfer.transportReference, reviewReference: transfer.reviewReference, createdAt: transfer.createdAt, dispatchedAt: transfer.dispatchedAt || null,
    transferTaxKind: transfer.transferTaxKind || "same_gstin_challan",
    ...(transfer.challanId ? { challanId: String(transfer.challanId), challanNumber: transfer.challanNumber } : {}),
    ...(transfer.interBranchInvoiceId ? { interBranchInvoiceId: String(transfer.interBranchInvoiceId), interBranchInvoiceNumber: transfer.interBranchInvoiceNumber } : {}),
    ...(transfer.destinationPurchaseId ? { destinationPurchaseId: String(transfer.destinationPurchaseId), destinationPurchaseInvoiceNumber: transfer.destinationPurchaseInvoiceNumber } : {}) };
}
async function authority(req: FastifyRequest, locationId: unknown) {
  if (!await pharmacyRequestAllows(req, "transferStock") || !await pharmacyRequestAllows(req, "viewCost")) throw new CommandError(403, "Transfer and acquisition-cost grants are required");
  return purchaseScope(req, locationId);
}
async function scoped(req: FastifyRequest, id: string, locationId: unknown) {
  const scope = await authority(req, locationId);
  const transfer = await PharmacyTransfer.findOne({ _id: identifier(id), organizationId: scope.organizationId, $or: [{ sourceLocationId: scope.locationId }, { destinationLocationId: scope.locationId }] });
  if (!transfer) throw new CommandError(404, "Transfer not found at this branch");
  return { scope, transfer };
}
async function bothBranches(req: FastifyRequest, transfer: any, organizationId: string) {
  for (const locationId of [transfer.sourceLocationId, transfer.destinationLocationId].map(String).sort()) {
    if ((await authority(req, locationId)).organizationId !== organizationId) throw new CommandError(404, "Transfer branches must belong to the same organization");
  }
}
async function inventory(medicine: any, organizationId: string, session: mongoose.ClientSession) {
  stockRevisionFilter(medicine.stockRevision ?? 0);
  const lots = await MedicineBatch.find({ medicineId: medicine._id }).limit(5001).session(session);
  if (lots.length > 5000 || !Number.isSafeInteger(medicine.stockQuantity) || medicine.stockQuantity < 0 || lots.some(lot => lot.lotVersion !== 1 || String(lot.locationId) !== String(medicine.locationId))) throw fail("Transfer inventory requires complete owned lot provenance");
  for (const lot of lots) validateCapturedLot(lot, medicine.unitDefinition, organizationId);
  if (lots.reduce((sum, lot) => sum + BigInt(lot.quantity), 0n) !== BigInt(medicine.stockQuantity)) throw fail("Transfer aggregate and batch quantities do not reconcile");
}
async function policy(
  organizationId: string,
  sourceLocationId: string,
  destinationLocationId: string,
  productMeta: { scheduleType: string; requiresScheduleC?: boolean } = { scheduleType: "general", requiresScheduleC: false },
) {
  if (!await Organization.findOneAndUpdate({ _id: organizationId, isActive: true, countryCode: "IN", currency: "INR" }, { $inc: { __v: 1 } })) throw fail("New transfers require an active India/INR organization; existing custody facts remain recorded");
  const rawProfiles: Array<{ locationId: string; profile: any; snap: any }> = [];
  for (const locationId of [sourceLocationId, destinationLocationId]) {
    const profile = await PharmacyTaxProfile.findOne({ organizationId, locationId });
    if (!profile) throw fail("Both branches require actual reviewed issuer/licence profiles");
    if (!profile.confirmedAt || !profile.confirmedBy || profile.revision < 1) throw fail("Both branch issuer profiles require confirmed review evidence");
    validatePharmacyProfile(profile, false);
    rawProfiles.push({
      locationId,
      profile,
      snap: { registration: profile.registration, gstin: profile.gstin || "", stateCode: profile.stateCode, legalName: normalized(profile.legalName), revision: profile.revision,
        electronicReportingRequired: profile.electronicReportingRequired, complianceConfig: profile.complianceConfig,
        drugLicenceNumbers: [...profile.drugLicenceNumbers], reviewReference: profile.reviewReference },
    });
  }
  const [srcEntry, dstEntry] = rawProfiles;
  const source = srcEntry.snap;
  const destination = dstEntry.snap;
  const isSameIssuer =
    source.registration === destination.registration &&
    source.stateCode === destination.stateCode &&
    source.gstin === destination.gstin &&
    source.legalName === destination.legalName;

  const verifyBranchTransferLicences = async (transferDistinctGstin: boolean) => {
    for (const entry of rawProfiles) {
      const todayKey = locationDateKey(new Date(), await getLocationTimezone(entry.locationId));
      validateSellerLicences(entry.profile, todayKey, {
        channel: "transfer",
        transferDistinctGstin,
        scheduleType: productMeta.scheduleType,
        requiresScheduleC: Boolean(productMeta.requiresScheduleC),
        locationId: entry.locationId,
        stateCode: entry.profile.stateCode,
      });
    }
  };

  if (isSameIssuer) {
    await verifyBranchTransferLicences(false);
    return { policy: "same-issuer-manual-transport-v1", transferTaxKind: "same_gstin_challan" as const, source, destination };
  }
  if (source.registration === "regular" && destination.registration === "regular" && source.gstin && destination.gstin && source.gstin !== destination.gstin) {
    if (source.gstin.slice(2, 12) !== destination.gstin.slice(2, 12)) throw fail("Internal branch transfers require GST registrations with the same PAN");
    await verifyBranchTransferLicences(true);
    const transferTaxKind = source.stateCode !== destination.stateCode ? ("inter_branch_igst_invoice" as const) : ("inter_branch_same_state_invoice" as const);
    return { policy: "distinct-gstin-tax-invoice-v1", transferTaxKind, source, destination };
  }
  throw fail("Inter-branch transfers require either matching GSTIN/issuer profiles (Rule 55 challan) or two Regular GSTIN profiles (inter-branch Tax Invoice)");
}
async function issueTransferComplianceDocuments(params: {
  transfer: any;
  source: any;
  lot: any;
  organizationId: string;
  sourceBranch: string;
  destinationBranch: string;
  actorId: string;
  requestKey: string;
  issuedAt: Date;
  session: mongoose.ClientSession;
  prepareOnly?: boolean;
}) {
  const { transfer, source, lot, organizationId, sourceBranch, destinationBranch, actorId, requestKey, issuedAt, session } = params;
  const transferTaxKind = (transfer.issuerSnapshot?.transferTaxKind || transfer.transferTaxKind || "same_gstin_challan") as
    | "same_gstin_challan"
    | "inter_branch_igst_invoice"
    | "inter_branch_same_state_invoice";
  const srcProfile = await PharmacyTaxProfile.findOne({ organizationId, locationId: sourceBranch }).session(session).lean();
  const dstProfile = await PharmacyTaxProfile.findOne({ organizationId, locationId: destinationBranch }).session(session).lean();
  const dstLocation = await Location.findById(destinationBranch).select("name address city pincode stateCode").session(session).lean();
  if (!srcProfile || !dstProfile) return { transferTaxKind };
  if (transferTaxKind === "same_gstin_challan" && (srcProfile.registration !== "regular" || !srcProfile.gstin)) {
    return { transferTaxKind };
  }

  const unitCostPaise = Math.round(lot.costBasis.totalPaise / lot.costBasis.receivedBaseUnits);
  const dispatchDateKey = locationDateKey(issuedAt || new Date(), await getLocationTimezone(sourceBranch));
  const effectiveTax = resolveEffectiveMedicineTax(source, dispatchDateKey);
  const gstRateNum = effectiveTax.gstRate;
  const gstRateBps = Math.round(gstRateNum * 100);
  const hsnCode = effectiveTax.hsnCode;
  const jurisdiction = resolveJurisdictionTaxMode(srcProfile.stateCode, dstProfile.stateCode, srcProfile.registration);
  const isInterstate = jurisdiction.isInterstate;
  const taxMode = jurisdiction.taxMode;
  const lineTaxTreatment = effectiveTax.treatment;
  const lineUnitCode = effectiveTax.unitCode;
  const transferDocKind = resolvePharmacyDocumentKind(srcProfile.registration, [lineTaxTreatment]);
  const calc = calculatePharmacyDocument({
    policy: PHARMACY_CALCULATION_POLICY,
    currency: "INR",
    priceMode: "exclusive",
    taxMode,
    invoiceDiscountPaise: 0,
    roundOffPaise: 0,
    lines: [{
      lineId: "transfer-line-1",
      quantity: transfer.quantity,
      unitPrice: { numeratorPaise: lot.costBasis.totalPaise, denominatorUnits: lot.costBasis.receivedBaseUnits },
      gstRateBps,
      lineDiscountPaise: 0,
    }],
  });
  const calcLine = calc.lines[0];
  const compliance = evaluateCompliancePolicy({ sellerProfile: srcProfile, documentKind: transferTaxKind === "same_gstin_challan" ? "delivery_challan" : "tax_invoice", invoiceType: "B2B", buyerGstRegistration: "registered", buyerGstin: dstProfile.gstin || undefined, isInterstate, movementReason: transferTaxKind === "same_gstin_challan" ? "stock_transfer_same_state" : undefined, lines: [{ gstRate: gstRateNum, taxTreatment: lineTaxTreatment, grossAmountPaise: calcLine.grossAmountPaise }] });
  if (compliance.eInvoiceApplicable && compliance.eInvoiceMode === "blocked") throw fail("Configure a supported e-Invoice reporting mode before preparing this transfer");
  if (!params.prepareOnly && (compliance.eInvoiceApplicable || compliance.eWayBillApplicable && compliance.enforceEwbBeforeDispatch)) throw fail("Prepare transfer documents and record IRN/E-Way Bill clearance before dispatch");
  const eInvoice = { applicable: compliance.eInvoiceApplicable, status: !compliance.eInvoiceApplicable ? "not_applicable" : compliance.eInvoiceMode === "gsp_api" ? "pending_irp" : "pending_manual", providerMode: compliance.eInvoiceMode, retryCount: 0 };
  const eWayBill = { applicable: compliance.eWayBillApplicable, status: compliance.eWayBillApplicable ? "pending" : "not_applicable", providerMode: compliance.eWayBillApplicable ? compliance.eWayBillMode : "none", thresholdPaise: compliance.eWayBillThresholdPaise, mandatoryReason: compliance.eWayBillReason };
  const dispatch = { mode: "delivery", status: params.prepareOnly ? "not_dispatched" : "dispatched", revision: 0, shippingAddress: dstProfile.address, shippingCity: dstProfile.city, shippingPinCode: dstProfile.pincode, shippingStateCode: dstProfile.stateCode };
  const complianceBuyer = { name: dstProfile.legalName, address: dstProfile.address, stateCode: dstProfile.stateCode, pincode: dstProfile.pincode || undefined, gstin: dstProfile.gstin || undefined };

  if (transferTaxKind === "same_gstin_challan") {
    const challanId = new mongoose.Types.ObjectId();
    const num = await allocateDeliveryChallanNumber(sourceBranch, issuedAt);
    if (compliance.eWayBillApplicable) assertMandatoryRegistrationForCompliance({ sellerProfile: srcProfile, buyerSnapshot: complianceBuyer, documentNumber: num.challanNumber, requireEinvoiceFields: false, requireEwbPinFields: true });
    await createWithSession(
      PharmacyDeliveryChallan,
      {
        _id: challanId,
        organizationId,
        locationId: sourceBranch,
        challanNumber: num.challanNumber,
        financialYear: num.financialYear,
        series: num.series,
        issuedAt,
        movementReason: "stock_transfer_same_state",
        reasonNotes: `Branch transfer ${transfer.transportReference}: ${dstLocation?.name || dstProfile.legalName}`,
        status: params.prepareOnly ? "open" : "dispatched",
        revision: 0,
        stockDeducted: !params.prepareOnly,
        eWayBill, dispatch,
        operationKey: `${requestKey}:challan`,
        inventoryMode: "tracked",
        sellerSnapshot: {
          legalName: srcProfile.legalName,
          address: srcProfile.address,
          city: srcProfile.city,
          pincode: srcProfile.pincode,
          stateCode: srcProfile.stateCode,
          gstin: srcProfile.gstin || "",
          wholesaleDrugLicenceNumbers: [...(srcProfile.wholesaleDrugLicenceNumbers || [])],
          authorisedSignatory: srcProfile.wholesaleAuthorisedSignatory || srcProfile.authorisedSignatory,
          profileRevision: srcProfile.revision,
        },
        destinationLocationId: destinationBranch,
        transferId: transfer._id,
        buyerSnapshot: {
          partyId: new mongoose.Types.ObjectId(destinationBranch),
          revision: dstProfile.revision,
          name: `${dstProfile.legalName} (${dstLocation?.name || "Branch"})`,
          address: dstProfile.address || dstLocation?.address || "Branch Depot",
          city: dstProfile.city || dstLocation?.city || undefined,
          pincode: dstProfile.pincode || undefined,
          stateCode: dstProfile.stateCode,
          customerType: "institution",
          gstRegistration: "registered",
          gstin: dstProfile.gstin,
          licence: { number: dstProfile.drugLicenceNumbers?.[0] || "BRANCH", formType: "20_21" },
        },
        placeOfSupply: dstProfile.stateCode,
        taxMode,
        isInterstate,
        supplyBasis: "billing_state",
        totals: {
          taxablePaise: calc.totals.baseAmountPaise,
          invoiceDiscountPaise: 0,
          cgstPaise: calc.totals.cgstPaise,
          sgstPaise: calc.totals.sgstPaise,
          utgstPaise: calc.totals.utgstPaise,
          igstPaise: calc.totals.igstPaise,
          roundOffPaise: calc.totals.roundOffPaise,
          payablePaise: calc.totals.payablePaise,
        },
        lines: [{
          lineId: "transfer-line-1",
          medicineId: source._id,
          description: source.name,
          manufacturer: source.manufacturer,
          hsnCode,
          unitCode: lineUnitCode,
          unitSnapshot: transfer.sourceSnapshot.medicine.unit,
          gstRate: gstRateNum,
          taxTreatment: lineTaxTreatment,
          priceBasis: "wholesale_default",
          billedRateNumeratorPaise: unitCostPaise,
          billedRateDenominatorUnits: 1,
          unitRatePaise: unitCostPaise,
          tradeDiscountBps: 0,
          discountPaise: 0,
          packs: Math.floor(transfer.quantity / transfer.sourceSnapshot.medicine.unit.unitsPerPack),
          looseUnits: transfer.quantity % transfer.sourceSnapshot.medicine.unit.unitsPerPack,
          billedQuantity: transfer.quantity,
          freeQuantity: 0,
          quantity: transfer.quantity,
          taxableAmountPaise: calcLine.baseAmountPaise,
          cgstPaise: calcLine.cgstPaise,
          sgstPaise: calcLine.sgstPaise,
          utgstPaise: calcLine.utgstPaise,
          igstPaise: calcLine.igstPaise,
          totalAmountPaise: calcLine.grossAmountPaise,
          convertedQuantity: 0,
          returnedQuantity: 0,
          batches: [{
            batchId: lot._id,
            batchNumber: lot.batchNumber,
            expiryDate: lot.expiryDate,
            expiryPrecision: lot.expirySnapshot.precision,
            expiryValue: lot.expirySnapshot.value,
            mrpPaise: lot.mrpPaise ?? unitCostPaise,
            unitRatePaise: unitCostPaise,
            billedQuantity: transfer.quantity,
            freeQuantity: 0,
            quantity: transfer.quantity,
            convertedQuantity: 0,
            returnedQuantity: 0,
          }],
        }],
        createdBy: actorId,
      },
      session,
    );
    return { transferTaxKind, challanId, challanNumber: num.challanNumber };
  }

  // Distinct GSTIN / Inter-State Transfer: issue B2B Tax Invoice + destination inward Purchase Draft
  const invoiceId = new mongoose.Types.ObjectId();
  const invNum = await allocatePharmacyInvoiceNumber(sourceBranch, issuedAt);
  if (compliance.eInvoiceApplicable || compliance.eWayBillApplicable) assertMandatoryRegistrationForCompliance({ sellerProfile: srcProfile, buyerSnapshot: complianceBuyer, documentNumber: invNum.invoiceNumber, requireEinvoiceFields: compliance.eInvoiceApplicable, requireEwbPinFields: compliance.eWayBillApplicable });
  const totalTaxPaise = calc.totals.cgstPaise + calc.totals.sgstPaise + calc.totals.utgstPaise + calc.totals.igstPaise;
  const dispenseId = new mongoose.Types.ObjectId();
  const dispenseLineId = new mongoose.Types.ObjectId();
  let buyerParty = await PharmacyParty.findOne({ organizationId, gstin: dstProfile.gstin }).session(session);
  if (buyerParty?.archived) throw fail("Restore the destination branch business party before dispatch");
  if (!buyerParty) buyerParty = await createWithSession(PharmacyParty, {
    organizationId, locationIds: [sourceBranch], kinds: ["customer"], customerType: "institution", name: `${dstProfile.legalName} (${dstLocation?.name || "Branch"})`,
    normalizedName: normalized(`${dstProfile.legalName} ${dstLocation?.name || "Branch"}`), address: dstProfile.address, city: dstProfile.city, pincode: dstProfile.pincode,
    stateCode: dstProfile.stateCode, gstRegistration: "registered", gstin: dstProfile.gstin,
    licence: { number: dstProfile.drugLicenceNumbers[0], formType: "20_21" }, createdBy: actorId, updatedBy: actorId,
  }, session);
  else if (!buyerParty.kinds.includes("customer") || !buyerParty.locationIds.some(id => String(id) === sourceBranch)) {
    buyerParty = await PharmacyParty.findOneAndUpdate({ _id: buyerParty._id, organizationId, archived: false }, { $addToSet: { kinds: "customer", locationIds: sourceBranch }, $inc: { revision: 1 } }, { session, returnDocument: "after" });
  }
  if (!buyerParty) throw fail("Destination branch party changed");
  const invoice = new Invoice({
    _id: invoiceId,
    kind: "pharmacy",
    createdBy: actorId,
    isInterBranchTransfer: true,
    transferId: transfer._id,
    customerSnapshot: {
      anonymous: false,
      partyId: buyerParty._id,
      revision: buyerParty.revision,
      name: `${dstProfile.legalName} (${dstLocation?.name || "Branch"})`,
      address: dstProfile.address,
    },
    calculation: calc,
    organizationId,
    locationId: sourceBranch,
    currency: "INR",
    documentVersion: 4,
    eInvoice, eWayBill, dispatch,
    issuedAt,
    ...invNum,
    taxDocument: {
      version: 4,
      kind: transferDocKind,
      pricingPolicy: PHARMACY_CALCULATION_POLICY,
      supplyMode: "wholesale_b2b",
      signatureMode: "manual_on_print",
      supplyType: jurisdiction.supplyType,
      supplyBasis: "billing_state",
      placeOfSupply: dstProfile.stateCode,
      issuedBy: actorId,
      issuedAt,
      ewayBillAdvisory: calc.totals.payablePaise > 5_000_000,
      issuer: {
        legalName: srcProfile.legalName,
        address: srcProfile.address,
        city: srcProfile.city,
        pincode: srcProfile.pincode,
        stateCode: srcProfile.stateCode,
        registration: srcProfile.registration,
        gstin: srcProfile.gstin,
        drugLicenceNumbers: [...(srcProfile.drugLicenceNumbers || [])],
        wholesaleDrugLicenceNumbers: (srcProfile.wholesaleDrugLicenceNumbers?.length ? srcProfile.wholesaleDrugLicenceNumbers : srcProfile.drugLicenceNumbers) || ["BRANCH"],
        authorisedSignatory: srcProfile.wholesaleAuthorisedSignatory || srcProfile.authorisedSignatory,
        profileRevision: srcProfile.revision,
      },
      recipient: {
        partyId: buyerParty._id,
        name: `${dstProfile.legalName} (${dstLocation?.name || "Branch"})`,
        address: dstProfile.address,
        city: dstProfile.city,
        pincode: dstProfile.pincode,
        stateCode: dstProfile.stateCode,
        customerType: "institution",
        gstRegistration: "registered",
        gstin: dstProfile.gstin,
      },
    },
    items: [{
      pharmacyDispenseId: dispenseId,
      pharmacyDispenseLineId: dispenseLineId,
      calculationLineId: calcLine.lineId,
      description: source.name,
      manufacturer: source.manufacturer,
      priceBasis: "transfer_cost",
      tradeDiscountBps: 0,
      lineDiscountPaise: 0,
      packs: Math.floor(transfer.quantity / transfer.sourceSnapshot.medicine.unit.unitsPerPack),
      looseUnits: transfer.quantity % transfer.sourceSnapshot.medicine.unit.unitsPerPack,
      billedQuantity: transfer.quantity,
      freeQuantity: 0,
      quantity: transfer.quantity,
      amount: calcLine.baseAmountPaise / transfer.quantity / 100,
      totalItemAmount: calcLine.grossAmountPaise / 100,
      hsnSacCode: hsnCode,
      gstRate: gstRateNum,
      unitCode: lineUnitCode,
      taxTreatment: lineTaxTreatment,
      baseAmountPaise: calcLine.baseAmountPaise,
      cgstPaise: calcLine.cgstPaise,
      sgstPaise: calcLine.sgstPaise,
      utgstPaise: calcLine.utgstPaise,
      igstPaise: calcLine.igstPaise,
      grossAmountPaise: calcLine.grossAmountPaise,
    }],
    subtotal: calc.totals.baseAmountPaise / 100,
    taxableAmount: calc.totals.baseAmountPaise / 100,
    tax: totalTaxPaise / 100,
    discount: 0,
    totalAmount: calc.totals.payablePaise / 100,
    cgstTotal: calc.totals.cgstPaise / 100,
    sgstTotal: calc.totals.sgstPaise / 100,
    utgstTotal: calc.totals.utgstPaise / 100,
    igstTotal: calc.totals.igstPaise / 100,
    status: "unpaid",
    amountPaid: 0,
    balanceDue: calc.totals.payablePaise / 100,
    supplierGstin: srcProfile.gstin,
    customerGstin: dstProfile.gstin,
    invoiceType: "B2B",
    placeOfSupply: dstProfile.stateCode,
    isInterstate,
  });
  await invoice.save({ session });
  await createWithSession(PharmacyDispense, {
    _id: dispenseId, kind: "pharmacy", inventoryMode: "tracked", organizationId, locationId: sourceBranch, actorId, invoiceId, operationKey: `transfer_${requestKey}`, prescriptionIds: [],
    lines: [{ _id: dispenseLineId, medicineId: source._id, description: source.name, manufacturer: source.manufacturer, calculationLineId: calcLine.lineId,
      unitSnapshot: transfer.sourceSnapshot.medicine.unit, quantity: transfer.quantity, billedQuantity: transfer.quantity, freeQuantity: 0,
      packs: Math.floor(transfer.quantity / transfer.sourceSnapshot.medicine.unit.unitsPerPack), looseUnits: transfer.quantity % transfer.sourceSnapshot.medicine.unit.unitsPerPack,
      amount: calcLine.baseAmountPaise / transfer.quantity / 100, lineAmount: calcLine.grossAmountPaise / 100, hsnSacCode: hsnCode, gstRate: gstRateNum, unitCode: lineUnitCode, taxTreatment: lineTaxTreatment,
      baseAmountPaise: calcLine.baseAmountPaise, cgstPaise: calcLine.cgstPaise, sgstPaise: calcLine.sgstPaise, utgstPaise: calcLine.utgstPaise, igstPaise: calcLine.igstPaise, grossAmountPaise: calcLine.grossAmountPaise,
      prescriptions: [], batches: [{ batchId: lot._id, batchNumber: lot.batchNumber, quantity: transfer.quantity }],
      pricingAllocations: [{ batchId: lot._id, batchNumber: lot.batchNumber, quantity: transfer.quantity, billedQuantity: transfer.quantity, freeQuantity: 0, unitPrice: unitCostPaise / 100, unitRatePaise: unitCostPaise, mrpPaise: lot.mrpPaise, expiryDate: lot.expiryDate, expiryPrecision: lot.expirySnapshot.precision, expiryValue: lot.expirySnapshot.value, hsnCode, gstRate: gstRateNum }],
    }],
  }, session);

  // Ensure an internal supplier party exists for the source branch GSTIN at destination
  let supplierParty = await PharmacyParty.findOne({ organizationId, gstin: srcProfile.gstin }).session(session);
  if (!supplierParty) {
    supplierParty = (
      await PharmacyParty.create([{
        organizationId,
        locationIds: [destinationBranch],
        kinds: ["supplier"],
        name: `${srcProfile.legalName} (Internal Transfer)`,
        normalizedName: `${srcProfile.legalName} internal transfer`.toLowerCase(),
        address: srcProfile.address || "Branch Depot",
        city: srcProfile.city || undefined,
        pincode: srcProfile.pincode || undefined,
        stateCode: srcProfile.stateCode,
        gstRegistration: "registered",
        gstin: srcProfile.gstin,
        licence: { number: srcProfile.wholesaleDrugLicenceNumbers?.[0] || srcProfile.drugLicenceNumbers?.[0] || "BRANCH", formType: "20B_21B" },
        createdBy: actorId,
        updatedBy: actorId,
        revision: 1,
        archived: false,
      }], { session })
    )[0];
  } else {
    if (supplierParty.archived) throw fail("Restore the source branch supplier before dispatch");
    const needsLoc = !supplierParty.locationIds.some((id: any) => String(id) === destinationBranch);
    const needsKind = !supplierParty.kinds.includes("supplier");
    if (needsLoc || needsKind) {
      await PharmacyParty.updateOne(
        { _id: supplierParty._id },
        { $addToSet: { ...(needsLoc ? { locationIds: destinationBranch } : {}), ...(needsKind ? { kinds: "supplier" } : {}) } },
        { session },
      );
    }
  }

  const dstTimezone = await getLocationTimezone(destinationBranch);
  const purchaseId = new mongoose.Types.ObjectId();
  await createWithSession(
    PharmacyPurchase,
    {
      _id: purchaseId,
      organizationId,
      locationId: destinationBranch,
      supplierId: supplierParty._id,
      supplierSnapshot: {
        partyId: supplierParty._id,
        revision: supplierParty.revision ?? 1,
        name: supplierParty.name,
        address: supplierParty.address,
        stateCode: srcProfile.stateCode,
        gstRegistration: "registered",
        gstin: srcProfile.gstin,
      },
      linkedTransferId: transfer._id,
      linkedInvoiceId: invoiceId,
      supplierInvoiceNumber: invNum.invoiceNumber,
      normalizedInvoiceNumber: invNum.invoiceNumber.toUpperCase(),
      invoiceDate: locationDateKey(issuedAt, dstTimezone),
      invoiceFY: invNum.financialYear,
      currency: "INR",
      statedTotalPaise: calc.totals.payablePaise,
      lines: [{
        lineId: "transfer-line-1",
        medicineId: transfer.destinationMedicineId,
        medicineSnapshot: { name: source.name, genericName: source.genericName, strength: source.strength },
        unitSnapshot: transfer.destinationSnapshot.medicine.unit,
        packs: Math.floor(transfer.quantity / transfer.sourceSnapshot.medicine.unit.unitsPerPack),
        looseUnits: transfer.quantity % transfer.sourceSnapshot.medicine.unit.unitsPerPack,
        freePacks: 0,
        freeLooseUnits: 0,
        billedBaseUnits: transfer.quantity,
        freeBaseUnits: 0,
        baseAmountPaise: calcLine.baseAmountPaise,
        discountPaise: 0,
        gstRateBps,
        hsnCode,
        sellingPricePaise: lot.sellingPricePaise,
        ...(lot.mrpPaise !== undefined ? { mrpPaise: lot.mrpPaise } : {}),
      }],
      notes: `Auto-generated from inter-branch transfer ${transfer.transportReference} (Invoice ${invNum.invoiceNumber})`,
      status: "draft",
      revision: 0,
      createdBy: actorId,
      updatedBy: actorId,
    },
    session,
  );

  return {
    transferTaxKind,
    interBranchInvoiceId: invoiceId,
    interBranchInvoiceNumber: invNum.invoiceNumber,
    destinationPurchaseId: purchaseId,
    destinationPurchaseInvoiceNumber: invNum.invoiceNumber,
  };
}

async function clearPreparedTransferDocument(transfer: any, organizationId: string, session: mongoose.ClientSession) {
  const Model = transfer.challanId ? PharmacyDeliveryChallan : Invoice;
  const doc: any = await (Model as any).findOne({ _id: transfer.challanId || transfer.interBranchInvoiceId, organizationId, locationId: transfer.sourceLocationId, transferId: transfer._id }).session(session);
  if (!doc || ["cancelled", "refunded", "returned"].includes(doc.status)) throw fail("Issued transfer document is unavailable or cancelled");
  if (doc.eInvoice?.applicable && (doc.eInvoice.status !== "irn_generated" || !doc.eInvoice.irn || doc.eInvoice.verificationStatus !== "verified")) {
    throw fail(
      doc.eInvoice.status === "reconciliation_required"
        ? "Reconcile the uncertain e-Invoice IRP submission before dispatch"
        : "Record a verified mandatory IRN before dispatch",
    );
  }
  if (doc.eWayBill?.applicable) {
    const ewb = doc.eWayBill;
    if (ewb.status !== "generated" || !ewb.ewbNo) throw fail("Record the mandatory E-Way Bill and Part B before dispatch");
    let validUntil = Number.NaN;
    const portalDate = typeof ewb.validUntil === "string" && /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})$/.exec(ewb.validUntil);
    try {
      if (portalDate && Number(portalDate[6]) < 60) validUntil = locationLocalTimeToDate(`${portalDate[3]}-${portalDate[2]}-${portalDate[1]}`, `${portalDate[4]}:${portalDate[5]}`, await getLocationTimezone(String(transfer.sourceLocationId))).getTime() + Number(portalDate[6]) * 1000;
      else if (typeof ewb.validUntil === "string" && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(ewb.validUntil)) validUntil = Date.parse(ewb.validUntil);
    } catch { /* Invalid calendar or local time remains blocked. */ }
    if (!Number.isFinite(validUntil) || validUntil <= Date.now()) throw fail("Record a current E-Way Bill validity before dispatch");
    const errors = validateDispatchPartBCompleteness(doc.dispatch || {});
    if (errors.length) throw fail(errors[0]);
    if (ewb.transMode && ewb.transMode !== doc.dispatch?.transportMode || ewb.vehicleNo && ewb.vehicleNo !== doc.dispatch?.vehicleNo) throw fail("Transport details changed; reconcile E-Way Bill Part B before dispatch");
    if (ewb.transDocNo && ewb.transDocNo !== doc.dispatch?.consignmentRef) throw fail("Transport document changed; reconcile E-Way Bill Part B before dispatch");
  }
  const result = await (Model as any).updateOne({ _id: doc._id, organizationId }, { $set: { "dispatch.status": "dispatched", "dispatch.dispatchedAt": new Date(), ...(transfer.challanId ? { status: "dispatched", stockDeducted: true } : {}) }, $inc: { "dispatch.revision": 1 } }, { session });
  if (result.matchedCount !== 1) throw fail();
}

/** Resolve the document from the owned transfer; callers cannot substitute an invoice ID. */
export async function transferCompliance(req: FastifyRequest, transferId: string, operation: string) {
  const readOnly = ["status", "einvoice_json", "ewb_json"].includes(operation);
  if (req.method !== (readOnly ? "GET" : "POST")) throw new CommandError(405, "Use the documented method for transfer compliance");
  const locationId = (req.body as any)?.locationId || (req.query as any)?.locationId;
  const { scope, transfer } = await scoped(req, transferId, locationId);
  if (scope.locationId !== String(transfer.sourceLocationId)) throw new CommandError(403, "Transfer compliance is maintained by the source branch");
  if (!transfer.challanId && !transfer.interBranchInvoiceId) throw fail("Prepare transfer documents before recording clearance");
  const targetKind = transfer.challanId ? "challan" : "invoice", id = String(transfer.challanId || transfer.interBranchInvoiceId);
  if (operation === "status") {
    const Model = targetKind === "challan" ? PharmacyDeliveryChallan : Invoice;
    const doc: any = await (Model as any).findOne({ _id: id, organizationId: scope.organizationId, locationId: scope.locationId, transferId: transfer._id }).lean();
    if (!doc) throw fail("Transfer document is missing");
    return { transferId, documentNumber: doc.invoiceNumber || doc.challanNumber, eInvoice: doc.eInvoice, eWayBill: doc.eWayBill, dispatch: doc.dispatch };
  }
  if (operation === "einvoice_json" && targetKind === "invoice") return getWholesaleInvoiceNicEinvoiceJson(req, id);
  if (operation === "ewb_json") return getDocumentNicEwbJson(req, targetKind, id);
  const inTransitAllowed = ["ewb_reconcile", "ewb_part_b", "ewb_extend"].includes(operation);
  if (inTransitAllowed) {
    if (!["approved", "in_transit"].includes(transfer.status)) {
      throw fail("Transfer E-Way Bill Part B, reconciliation, or validity extension requires an approved or in-transit transfer");
    }
  } else if (transfer.status !== "approved") {
    throw fail("Transfer clearance can be edited only before physical dispatch");
  }
  if (operation === "dispatch") {
    const status = (req.body as any)?.status;
    if (status && !["not_dispatched", "packed"].includes(status)) throw fail("Use the transfer dispatch stage to move stock");
    return updateDocumentDispatch(req, targetKind, id);
  }
  if (operation === "irn_manual" && targetKind === "invoice") return recordManualWholesaleInvoiceIrn(req, id);
  if (operation === "ewb_manual") return recordManualDocumentEwayBill(req, targetKind, id);
  if (operation === "irn_generate" && targetKind === "invoice") return generateOrRetryWholesaleIrn(req, id);
  if (operation === "irn_reconcile" && targetKind === "invoice") return reconcileWholesaleInvoiceIrn(req, id);
  if (operation === "irn_cancel" && targetKind === "invoice") return cancelWholesaleInvoiceIrn(req, id);
  if (operation === "ewb_generate") return generateDocumentEwayBill(req, targetKind, id);
  if (operation === "ewb_reconcile") return reconcileDocumentEwayBill(req, targetKind, id);
  if (operation === "ewb_part_b") return updateDocumentEwayBillPartB(req, targetKind, id);
  if (operation === "ewb_extend") return extendDocumentEwayBill(req, targetKind, id);
  if (operation === "ewb_cancel") return cancelDocumentEwayBill(req, targetKind, id);
  throw new CommandError(400, "Unsupported transfer compliance operation");
}

async function checkedFacts(transfer: any, session: mongoose.ClientSession, dispatch = false) {
  const source = await Medicine.findOne({ _id: transfer.sourceMedicineId, locationId: transfer.sourceLocationId, ...(dispatch ? { deletedAt: null } : {}) }).session(session);
  const destination = await Medicine.findOne({ _id: transfer.destinationMedicineId, locationId: transfer.destinationLocationId, ...(dispatch ? { deletedAt: null } : {}) }).session(session);
  const lot = await MedicineBatch.findOne({ _id: transfer.sourceBatchId, medicineId: transfer.sourceMedicineId, locationId: transfer.sourceLocationId }).session(session);
  if (!source || !destination || !lot || lot.lotVersion !== 1) throw fail();
  if (dispatch) { assertSaleAllowed(source); assertSaleAllowed(destination); assertSaleAllowed(lot); }
  validateCapturedLot(lot, source.unitDefinition, String(transfer.organizationId));
  if (!same(productFacts(source), transfer.sourceSnapshot.medicine) || !same(productFacts(destination), transfer.destinationSnapshot.medicine) || !same(lotFacts(lot), transfer.sourceSnapshot.lot)) throw fail();
  if (dispatch && (lot.status !== "active" || lot.quantity < transfer.quantity || lot.expiryDate <= new Date())) throw fail("The approved source lot is unavailable or expired");
  return { source, destination, lot };
}
async function pinBusiness(transfer: any, session: mongoose.ClientSession) {
  for (const locationId of [transfer.sourceLocationId, transfer.destinationLocationId].map(String).sort()) await pinActivePharmacyLocation(locationId, session, true, true);
}
const commandScope = (organizationId: string, locationId: string, action: TransferAction, transferId?: string) => `pharmacy-transfer:${organizationId}:${locationId}:${action}:${transferId || "new"}`;
function key(req: FastifyRequest) {
  const value = req.headers["idempotency-key"];
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(value)) throw new CommandError(428, "Keep a stable Idempotency-Key for each transfer stage"); return value;
}
export async function recoverPharmacyTransfer(req: FastifyRequest, locationId: string, action: TransferAction, requestKey: string, transferId?: string) {
  const scope = await authority(req, locationId);
  const receipt = await OperationReceipt.findOne({ scope: commandScope(scope.organizationId, scope.locationId, action, transferId), key: requestKey }).select("+responseCiphertext");
  if (!receipt?.resultId) throw new CommandError(404, "Transfer outcome is not confirmed. Keep this stage reference; do not repeat with a new key");
  let result: any; try { result = JSON.parse(decryptField(receipt.responseCiphertext!)); } catch { throw fail("Transfer result requires review; retain the stage reference"); }
  if (result.version !== 1 || result.actorId !== scope.actorId || String(result.eventId) !== String(receipt.resultId) || result.data.organizationId !== scope.organizationId ||
      ![result.data.sourceLocationId, result.data.destinationLocationId].includes(scope.locationId) || transferId && result.data.id !== transferId) throw new CommandError(404, "Transfer result is not visible to this operator and branch");
  return result.data;
}
export async function commandPharmacyTransfer(req: FastifyRequest, action: TransferAction, transferId?: string) {
  const input = transferInput(req.body, action), requestKey = key(req), scope = await authority(req, input.locationId);
  if (transferId) identifier(transferId);
  const operationScope = commandScope(scope.organizationId, scope.locationId, action, transferId);
  if (!await OperationReceipt.exists({ scope: operationScope, key: requestKey })) {
    try {
      const indexes = await MedicineBatch.collection.listIndexes().toArray(), eventIndexes = await PharmacyTransferEvent.collection.listIndexes().toArray();
      if (!indexes.some(row => row.unique && same(row.key, { organizationId: 1, locationId: 1, receiptLineId: 1 }) && row.partialFilterExpression?.lotVersion === 1) ||
          indexes.some(row => row.unique && same(row.key, { medicineId: 1, locationId: 1, batchNumber: 1 })) ||
          !eventIndexes.some(row => row.unique && same(row.key, { transferId: 1, revision: 1 }))) throw fail();
    } catch { throw new CommandError(503, "Prepare current transfer event and receipt identity indexes before a new transfer stage"); }
  }
  const command = await executeRecordedCommand(operationScope, requestKey, { actorId: scope.actorId, ...input }, () => withTransaction(async session => {
    requireStockTransaction(session);
    await authority(req, scope.locationId);
    let transfer: any, batchId: mongoose.Types.ObjectId | undefined;
    const eventId = new mongoose.Types.ObjectId();
    if (action === "create") {
      await bothBranches(req, { sourceLocationId: scope.locationId, destinationLocationId: input.destinationLocationId! }, scope.organizationId);
      const source = await Medicine.findOne({ _id: input.sourceMedicineId, locationId: scope.locationId, deletedAt: null }).session(session);
      const destination = await Medicine.findOne({ _id: input.destinationMedicineId, locationId: input.destinationLocationId, deletedAt: null }).session(session);
      const lot = await MedicineBatch.findOne({ _id: input.sourceBatchId, medicineId: input.sourceMedicineId, locationId: scope.locationId }).session(session);
      if (!source || !destination || !lot || lot.lotVersion !== 1 || lot.status !== "active" || lot.quantity < input.quantity! || lot.expiryDate <= new Date()) throw fail("Select an actual available, unexpired source lot and an owned destination product");
      const sourceProduct = productFacts(source), destinationProduct = productFacts(destination);
      assertSaleAllowed(source); assertSaleAllowed(destination); assertSaleAllowed(lot);
      if (!same(sourceProduct, destinationProduct)) throw fail("Explicit source/destination identity, formulation, schedule, tax and units must match; fuzzy substitution is not supported");
      if (["schedule_x", "narcotic"].includes(source.scheduleType)) throw fail("This category is not supported by the transfer workflow");
      await inventory(source, scope.organizationId, session); await inventory(destination, scope.organizationId, session);
      const issuerSnapshot = await policy(scope.organizationId, scope.locationId, input.destinationLocationId!, {
        scheduleType: source.scheduleType,
        requiresScheduleC: Boolean((source as any).requiresScheduleC),
      });
      transfer = await createWithSession(PharmacyTransfer, { organizationId: scope.organizationId, sourceLocationId: scope.locationId, destinationLocationId: input.destinationLocationId,
        sourceMedicineId: source._id, destinationMedicineId: destination._id, sourceBatchId: lot._id, quantity: input.quantity, createdBy: scope.actorId,
        transferTaxKind: issuerSnapshot.transferTaxKind,
        sourceSnapshot: { medicine: sourceProduct, lot: lotFacts(lot) }, destinationSnapshot: { medicine: destinationProduct }, issuerSnapshot, transportReference: input.transportReference, reviewReference: input.reviewReference }, session);
      await pinBusiness(transfer, session);
    } else {
      transfer = (await scoped(req, transferId!, scope.locationId)).transfer;
      if (transfer.revision !== input.expectedRevision) throw fail("Transfer revision changed; reload the physical transfer before another stage");
      const sourceBranch = String(transfer.sourceLocationId), destinationBranch = String(transfer.destinationLocationId), updates: Record<string, unknown> = {};
      if (["approve", "prepare_documents", "dispatch", "cancel"].includes(action) && scope.locationId !== sourceBranch || action === "receive" && scope.locationId !== destinationBranch) throw new CommandError(403, "Use the branch responsible for this physical stage");
      if (action === "approve") {
        if (transfer.status !== "draft") throw fail(); await bothBranches(req, transfer, scope.organizationId);
        const facts = await checkedFacts(transfer, session, true);
        await requireRestrictedTransferReview(facts.source, scope.organizationId, sourceBranch, scope.actorId);
        await requireRestrictedTransferReview(facts.destination, scope.organizationId, destinationBranch, scope.actorId);
        if (!same(await policy(scope.organizationId, sourceBranch, destinationBranch, { scheduleType: facts.source.scheduleType, requiresScheduleC: Boolean((facts.source as any).requiresScheduleC) }), transfer.issuerSnapshot)) throw fail("Branch issuer review changed before approval");
        Object.assign(updates, { status: "approved", approvedBy: scope.actorId, approvedAt: new Date() }); await pinBusiness(transfer, session);
      } else if (action === "prepare_documents") {
        if (transfer.status !== "approved" || transfer.challanId || transfer.interBranchInvoiceId) throw fail("Prepare documents once for an approved transfer");
        const { source, lot } = await checkedFacts(transfer, session, true);
        await bothBranches(req, transfer, scope.organizationId);
        await inventory(source, scope.organizationId, session);
        await requireRestrictedTransferReview(source, scope.organizationId, sourceBranch, scope.actorId);
        if (!same(await policy(scope.organizationId, sourceBranch, destinationBranch, { scheduleType: source.scheduleType, requiresScheduleC: Boolean((source as any).requiresScheduleC) }), transfer.issuerSnapshot)) throw fail("Branch issuer review changed before document preparation");
        Object.assign(updates, await issueTransferComplianceDocuments({ transfer, source, lot, organizationId: scope.organizationId, sourceBranch, destinationBranch, actorId: scope.actorId, requestKey, issuedAt: new Date(), session, prepareOnly: true }));
        if (!updates.challanId && !updates.interBranchInvoiceId) throw fail("This issuer does not support a transfer compliance document");
        await pinBusiness(transfer, session);
      } else if (action === "dispatch") {
        if (transfer.status !== "approved") throw fail(); const { source, lot } = await checkedFacts(transfer, session, true);
        await requireRestrictedTransferReview(source, scope.organizationId, sourceBranch, scope.actorId);
        if (!same(await policy(scope.organizationId, sourceBranch, destinationBranch, { scheduleType: source.scheduleType, requiresScheduleC: Boolean((source as any).requiresScheduleC) }), transfer.issuerSnapshot)) throw fail("Branch issuer review changed before dispatch");
        await inventory(source, scope.organizationId, session);
        if (transfer.challanId || transfer.interBranchInvoiceId) await clearPreparedTransferDocument(transfer, scope.organizationId, session);
        const changed = await MedicineBatch.updateOne({ _id: lot._id, quantity: lot.quantity, status: "active" }, { $inc: { quantity: -transfer.quantity }, $set: { status: lot.quantity === transfer.quantity ? "depleted" : "active" } }, { session });
        if (changed.modifiedCount !== 1) throw fail();
        const after = source.stockQuantity - transfer.quantity;
        if (after < 0 || !await Medicine.findOneAndUpdate({ _id: source._id, stockQuantity: source.stockQuantity, ...stockRevisionFilter(source.stockRevision ?? 0) }, { $inc: { stockQuantity: -transfer.quantity, stockRevision: 1 }, $set: { stockLedgerStartedAt: source.stockLedgerStartedAt || new Date() } }, { session })) throw fail();
        await appendStockMovement(source, "transfer_out", after, [{ batchId: lot._id, beforeQuantity: lot.quantity, afterQuantity: lot.quantity - transfer.quantity, quantityDelta: -transfer.quantity }], session,
          { actorId: scope.actorId, clientRequestId: requestKey, notes: input.reviewReference, transferSource: { transferId: transfer.id, eventId: String(eventId) } });
        const dispatchedAt = new Date();
        const complianceDocs = transfer.challanId || transfer.interBranchInvoiceId ? {} : await issueTransferComplianceDocuments({
          transfer,
          source,
          lot,
          organizationId: scope.organizationId,
          sourceBranch,
          destinationBranch,
          actorId: scope.actorId,
          requestKey,
          issuedAt: dispatchedAt,
          session,
        });
        Object.assign(updates, { status: "in_transit", dispatchedQuantity: transfer.quantity, dispatchedAt, ...complianceDocs }); await pinBusiness(transfer, session);
      } else if (action === "cancel") {
        if (transfer.challanId || transfer.interBranchInvoiceId) throw fail("Issued transfer documents require reviewed financial adjustment; an issued invoice cannot be discarded by cancelling custody");
        if (!["draft", "approved"].includes(transfer.status)) throw fail("Dispatched stock must be received, returned or resolved; it cannot be cancelled"); updates.status = "cancelled";
      } else {
        if (transfer.status !== "in_transit" || input.quantity! > remaining(transfer)) throw fail("Stage quantity exceeds the actual in-transit balance");
        if (action === "resolve" && input.disposition === "lost") await bothBranches(req, transfer, scope.organizationId);
        if (action === "resolve" && input.disposition === "return_to_source" && scope.locationId !== sourceBranch) throw new CommandError(403, "Only source branch receiving authority can record stock returned to source");
        if (action === "receive" || input.disposition === "return_to_source") {
          const { source, destination, lot } = await checkedFacts(transfer, session), medicine = action === "receive" ? destination : source;
          if (medicine.deletedAt) throw fail("Restore the actual receiving product before recording stock at this branch");
          if (action === "receive" && input.disposition === "saleable") {
            assertSaleAllowed(source); assertSaleAllowed(destination); assertSaleAllowed(lot);
            await requireRestrictedTransferReview(destination, scope.organizationId, destinationBranch, scope.actorId);
            if (lot.expiryDate <= new Date()) throw fail("Expired in-transit stock must be received into quarantine, never saleable stock");
            if (!same(await policy(scope.organizationId, sourceBranch, destinationBranch, { scheduleType: destination.scheduleType, requiresScheduleC: Boolean((destination as any).requiresScheduleC) }), transfer.issuerSnapshot)) throw fail("Branch issuer review changed; use quarantine and obtain a reviewed disposition");
          }
          await inventory(medicine, scope.organizationId, session);
          const after = medicine.stockQuantity + input.quantity!; if (!Number.isSafeInteger(after)) throw fail();
          batchId = new mongoose.Types.ObjectId(); const quarantined = action !== "receive" || input.disposition === "quarantined";
          await createWithSession(MedicineBatch, { _id: batchId, organizationId: scope.organizationId, locationId: medicine.locationId, medicineId: medicine._id,
            lotVersion: 1, receiptKind: "transfer", receiptLineId: crypto.randomUUID(), receivedAt: new Date(), receivedQuantity: input.quantity, quantity: input.quantity,
            transferSource: { transferId: transfer._id, eventId, originalBatchId: lot._id }, unitSnapshot: { ...productFacts(medicine).unit }, costBasis: { ...lotFacts(lot).costBasis },
            expirySnapshot: { ...lotFacts(lot).expiry, cutoff: lot.expiryDate }, expiryDate: lot.expiryDate, batchNumber: lot.batchNumber, sellingPricePaise: lot.sellingPricePaise, sellingPrice: lot.sellingPrice,
            mrpPaise: lot.mrpPaise, mrp: lot.mrp, purchaseCost: lot.purchaseCost, hsnCode: lot.hsnCode, gstRate: lot.gstRate, status: quarantined ? "quarantined" : "active" }, session);
          if (!await Medicine.findOneAndUpdate({ _id: medicine._id, stockQuantity: medicine.stockQuantity, ...stockRevisionFilter(medicine.stockRevision ?? 0) }, { $inc: { stockQuantity: input.quantity, stockRevision: 1 }, $set: { stockLedgerStartedAt: medicine.stockLedgerStartedAt || new Date() } }, { session })) throw fail();
          await appendStockMovement(medicine, action === "receive" ? "transfer_in" : "transfer_return", after, [{ batchId, beforeQuantity: 0, afterQuantity: input.quantity!, quantityDelta: input.quantity! }], session,
            { actorId: scope.actorId, clientRequestId: requestKey, notes: input.reviewReference, transferSource: { transferId: transfer.id, eventId: String(eventId) } });
          await pinPharmacyContinuityLocation(String(medicine.locationId), session);
          if (action === "receive" && transfer.destinationPurchaseId) {
            const purchase = await PharmacyPurchase.findOneAndUpdate({ _id: transfer.destinationPurchaseId, organizationId: scope.organizationId, locationId: destinationBranch, linkedTransferId: transfer._id }, { $inc: { __v: 1 } }, { session, returnDocument: "after", timestamps: false });
            if (!purchase) throw fail("Linked transfer purchase is missing");
            if (purchase.status === "posted" && purchase.posting) {
              const line = purchase.lines[0], priced = purchase.posting.calculation.lines[0];
              const received = transfer.receivedQuantity + transfer.quarantinedQuantity + input.quantity!;
              const total = purchase.posting.costTreatment === "include_tax" ? priced.grossAmountPaise : priced.baseAmountPaise;
              const costPaise = Number((BigInt(total) * BigInt(received) * 2n + BigInt(line.billedBaseUnits)) / (BigInt(line.billedBaseUnits) * 2n));
              await PharmacyPurchase.updateOne({ _id: purchase._id, revision: purchase.revision }, { $set: { receiptProgress: [{ lineId: line.lineId, billedBaseUnits: received, freeBaseUnits: 0, costPaise }] }, $inc: { revision: 1 } }, { session });
            }
          }
        }
        const field = action === "receive" ? input.disposition === "saleable" ? "receivedQuantity" : "quarantinedQuantity" : input.disposition === "lost" ? "lostQuantity" : "returnedQuantity";
        updates[field] = transfer[field] + input.quantity!; if (remaining(transfer) === input.quantity) updates.status = "closed";
      }
      updates.revision = transfer.revision + 1;
      await new PharmacyTransfer({ ...transfer.toObject(), ...updates }).validate();
      transfer = await PharmacyTransfer.findOneAndUpdate({ _id: transfer._id, organizationId: scope.organizationId, revision: input.expectedRevision, status: transfer.status }, { $set: updates }, { session, returnDocument: "after", runValidators: true });
      if (!transfer) throw fail();
    }
    await createWithSession(PharmacyTransferEvent, { _id: eventId, organizationId: scope.organizationId, locationId: scope.locationId, transferId: transfer._id, actorId: scope.actorId,
      revision: transfer.revision, action, quantity: action === "dispatch" ? transfer.quantity : input.quantity || 0, disposition: input.disposition, reviewReference: input.reviewReference, operationKey: requestKey, batchId }, session);
    await createWithSession(AuditLog, { organizationId: scope.organizationId, userId: scope.actorId, action: `PHARMACY_TRANSFER_${action.toUpperCase()}`, targetModel: "PharmacyTransfer", targetId: transfer._id,
      details: { eventId, revision: transfer.revision, quantity: input.quantity, disposition: input.disposition, transportReference: transfer.transportReference, reviewReference: input.reviewReference } }, session);
    const data = { ...dto(transfer), eventId: String(eventId), requestKey, ...(batchId ? { receivedBatchId: String(batchId) } : {}) };
    const saved = await OperationReceipt.updateOne({ scope: operationScope, key: requestKey }, { $set: { responseCiphertext: JSON.stringify({ version: 1, actorId: scope.actorId, eventId: String(eventId), data }) } }).session(session);
    if (saved.matchedCount !== 1) throw fail(); return String(eventId);
  }), { writeConcern: { w: "majority" } });
  return { ...await recoverPharmacyTransfer(req, scope.locationId, action, requestKey, transferId), replayed: command.replayed };
}
export async function readPharmacyTransfer(req: FastifyRequest, transferId: string, locationId: string, eventCursor?: string) {
  const { transfer } = await scoped(req, transferId, locationId);
  const events = await PharmacyTransferEvent.find({ transferId: transfer._id, organizationId: transfer.organizationId, ...(eventCursor ? { _id: { $lt: identifier(eventCursor) } } : {}) }).sort({ _id: -1 }).limit(21).lean();
  return { ...dto(transfer), nextEventsCursor: events.length > 20 ? String(events[19]._id) : null,
    events: events.slice(0, 20).map(event => ({ id: String(event._id), action: event.action, revision: event.revision, quantity: event.quantity, disposition: event.disposition || null, reviewReference: event.reviewReference, createdAt: event.createdAt })) };
}
export async function listPharmacyTransfers(req: FastifyRequest, locationId: string, cursor?: string) {
  const scope = await authority(req, locationId);
  const rows = await PharmacyTransfer.find({ organizationId: scope.organizationId, $or: [{ sourceLocationId: scope.locationId }, { destinationLocationId: scope.locationId }], ...(cursor ? { _id: { $lt: identifier(cursor) } } : {}) }).sort({ _id: -1 }).limit(21).lean();
  return { items: rows.slice(0, 20).map(dto), nextCursor: rows.length > 20 ? String(rows[19]._id) : null };
}
export async function pharmacyTransferDocument(req: FastifyRequest, transferId: string, locationId: string) {
  const { scope, transfer } = await scoped(req, transferId, locationId);
  if (transfer.challanId) {
    const challan = await PharmacyDeliveryChallan.findOne({ _id: transfer.challanId, organizationId: scope.organizationId, locationId: transfer.sourceLocationId, transferId: transfer._id }).lean();
    if (!challan) throw fail("Transfer challan evidence is missing");
    return { buffer: buildDeliveryChallanPdf(challan), number: challan.challanNumber };
  }
  if (transfer.interBranchInvoiceId) {
    const invoice = await Invoice.findOne({ _id: transfer.interBranchInvoiceId, organizationId: scope.organizationId, locationId: transfer.sourceLocationId, transferId: transfer._id, isInterBranchTransfer: true }).lean();
    if (!invoice) throw fail("Transfer invoice evidence is missing");
    return { buffer: buildB2bInvoicePdf(invoice), number: invoice.invoiceNumber! };
  }
  throw new CommandError(409, "Prepare or dispatch the transfer before downloading its issued document");
}
export async function transferProducts(req: FastifyRequest, locationId: string, search: unknown = "") {
  const scope = await authority(req, locationId);
  if (typeof search !== "string" || search.length > 100) throw new CommandError(400, "Search up to 100 characters within one branch");
  const term = search.trim();
  const rows = await Medicine.find({
    locationId: scope.locationId,
    deletedAt: null,
    ...(term ? (/^[A-Za-z0-9._/-]{6,64}$/.test(term) && /\d/.test(term) ? { $or: [{ barcodes: term }, medicineSearchFilter(term)] } : medicineSearchFilter(term)) : {}),
  }).select("name genericName manufacturer marketer strength category scheduleType unitDefinition stockQuantity").sort({ _id: -1 }).limit(20).maxTimeMS(5000).lean();
  return { locationId: scope.locationId, items: rows.map(row => ({ id: String(row._id), name: row.name, identity: [row.genericName, row.strength, row.manufacturer || row.marketer].filter(Boolean).join(" / "), stockQuantity: row.stockQuantity, unit: row.unitDefinition?.baseUnit || null })) };
}
export async function transferSourceLots(req: FastifyRequest, locationId: string, medicineId: string, cursor?: string) {
  const scope = await authority(req, locationId);
  const medicine = await Medicine.findOne({ _id: identifier(medicineId), locationId: scope.locationId, deletedAt: null });
  if (!medicine?.unitDefinition) throw fail("Choose an owned product with explicit reviewed units");
  const rows = await MedicineBatch.find({ organizationId: scope.organizationId, medicineId: medicine._id, locationId: scope.locationId, lotVersion: 1, status: "active", quantity: { $gt: 0 }, expiryDate: { $gt: new Date() }, ...(cursor ? { _id: { $lt: identifier(cursor) } } : {}) }).sort({ _id: -1 }).limit(21).lean();
  for (const lot of rows) validateCapturedLot(lot, medicine.unitDefinition, scope.organizationId);
  return { locationId: scope.locationId, medicineId, items: rows.slice(0, 20).map(lot => ({ id: String(lot._id), quantity: lot.quantity, ...lotFacts(lot) })), nextCursor: rows.length > 20 ? String(rows[19]._id) : null };
}
