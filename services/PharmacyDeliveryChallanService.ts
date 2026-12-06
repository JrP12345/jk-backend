import type { FastifyRequest } from "fastify";
import mongoose from "mongoose";
import { AuditLog } from "../models/AuditLog.ts";
import { Invoice } from "../models/Invoice.ts";
import { Location } from "../models/Location.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { OperationReceipt } from "../models/OperationReceipt.ts";
import { Organization } from "../models/Organization.ts";
import { PharmacyCashEvent } from "../models/PharmacyCashEvent.ts";
import { PharmacyComplianceGateway } from "../models/PharmacyComplianceGateway.ts";
import {
  CHALLAN_MOVEMENT_REASONS,
  CONVERTIBLE_CHALLAN_REASONS,
  PharmacyDeliveryChallan,
  type ChallanMovementReason,
} from "../models/PharmacyDeliveryChallan.ts";
import { PharmacyDispense } from "../models/PharmacyDispense.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { identifier, object, text, whole } from "../schemas/pharmacyPurchases.ts";
import { wholesaleIssueInput, wholesaleQuoteInput } from "../schemas/pharmacyWholesale.ts";
import { buildDeliveryChallanPdf } from "../utilities/b2bInvoicePdf.ts";
import { decryptField } from "../utilities/cryptoEnvelope.ts";
import { allocateDeliveryChallanNumber, allocatePharmacyInvoiceNumber, indiaFinancialYear } from "../utilities/invoiceNumber.ts";
import { getLocationTimezone, locationDateKey } from "../utilities/locationTime.ts";
import { pinActivePharmacyLocation } from "../utilities/pharmacyCapability.ts";
import { evaluateCompliancePolicy, assertMandatoryRegistrationForCompliance } from "../utilities/pharmacyCompliance.ts";
import { loadCustomerLedgerSnapshot } from "../utilities/pharmacyCustomerLedger.ts";
import { requireStockTransaction } from "../utilities/pharmacyInventory.ts";
import { counterInvoiceDocument } from "../utilities/pharmacyInvoiceDocument.ts";
import { resolvePharmacyDocumentKind, UTGST_STATE_CODES } from "../utilities/pharmacyTax.ts";
import { buildWholesaleControlledContext, validateBuyerWholesaleEligibility, validateSellerWholesaleAuthorisation } from "../utilities/pharmacyWholesaleEligibility.ts";
import { resolveSellerDrugLicenceNumbers, resolveSellerWholesaleLicenceNumbers, validateSellerLicences } from "../utilities/pharmacyLicences.ts";
import { assertControlledWorkflowAllowed, isControlledSchedule } from "../utilities/pharmacyControlledPolicy.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { CommandError, executeRecordedCommand } from "./CommandReceiptService.ts";
import { calculatePharmacyDocument, PHARMACY_CALCULATION_POLICY, type CalculationLine } from "./InvoiceCalculationService.ts";
import { reduceFraction } from "./PharmacyWholesaleQuoteService.ts";
import { appendInvoiceCollection, invoiceBalancePaise } from "./InvoicePaymentService.ts";
import { pharmacyRequestAllows } from "./PharmacyCapabilityService.ts";
import { recordPharmacyCollection } from "./PharmacyCollectionService.ts";
import { enqueueEinvoiceOutboxJob } from "./PharmacyComplianceService.ts";
import { requireReadyPharmacyDispenseIndexes } from "./PharmacyDispenseIndexes.ts";
import { parseDispatchFields } from "./PharmacyDispatchService.ts";
import { dispenseMedicineFEFO } from "./PharmacyInventoryService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { prepareRestrictedSupply, recordRestrictedSupply } from "./PharmacyRestrictedSupply.ts";
import { appendStockMovement } from "./PharmacyStockMovementService.ts";
import { prepareWholesaleSale } from "./PharmacyWholesaleQuoteService.ts";
import { assertAccountingDateOpen } from "./PharmacyAccountingPeriodService.ts";

const challanOpScope = (organizationId: string, locationId: string) =>
  `pharmacy-delivery-challan:${organizationId}:${locationId}`;
const challanConvertScope = (organizationId: string, locationId: string) =>
  `pharmacy-challan-convert:${organizationId}:${locationId}`;
const challanReturnScope = (organizationId: string, locationId: string) =>
  `pharmacy-challan-return:${organizationId}:${locationId}`;

function remLineQty(line: any): number {
  return Math.max(0, Number(line.quantity || 0) - Number(line.convertedQuantity || 0) - Number(line.returnedQuantity || 0));
}

function remLotQty(lot: any): number {
  return Math.max(0, Number(lot.quantity || 0) - Number(lot.convertedQuantity || 0) - Number(lot.returnedQuantity || 0));
}

function parseChallanLineSubset(rawLines: unknown): Array<{ lineId: string; quantity: number }> | undefined {
  if (rawLines === undefined) return undefined;
  if (!Array.isArray(rawLines) || !rawLines.length || rawLines.length > 100) {
    throw new CommandError(400, "Specify 1 to 100 challan lines for partial processing");
  }
  const seen = new Set<string>();
  return rawLines.map((row: unknown) => {
    const item = object(row, ["lineId", "quantity"]);
    const lineId = text(item.lineId, "challan line ID", 1, 100);
    const quantity = whole(item.quantity, "partial challan quantity", Number.MAX_SAFE_INTEGER);
    if (!quantity || seen.has(lineId)) {
      throw new CommandError(400, "Specify distinct challan lines with positive whole quantities");
    }
    seen.add(lineId);
    return { lineId, quantity };
  });
}

function selectChallanSlices(challanLines: any[], requested?: Array<{ lineId: string; quantity: number }>) {
  const byId = new Map<string, any>();
  for (const l of challanLines) byId.set(l.lineId, l);

  const pairs: Array<{ line: any; takeQty: number }> = [];
  if (!requested) {
    for (const line of challanLines) {
      const rem = remLineQty(line);
      if (rem > 0) pairs.push({ line, takeQty: rem });
    }
  } else {
    for (const reqLine of requested) {
      const line = byId.get(reqLine.lineId);
      if (!line) throw new CommandError(404, `Challan line ${reqLine.lineId} not found`);
      const rem = remLineQty(line);
      if (reqLine.quantity > rem) {
        throw new CommandError(409, `Requested quantity (${reqLine.quantity}) exceeds remaining challan balance (${rem}) for ${line.description}`);
      }
      pairs.push({ line, takeQty: reqLine.quantity });
    }
  }
  if (!pairs.length) throw new CommandError(409, "No remaining units left on this delivery challan");

  const isFullRemainder =
    !requested ||
    (pairs.length === challanLines.filter(l => remLineQty(l) > 0).length && pairs.every(p => p.takeQty === remLineQty(p.line)));

  const slices = pairs.map(({ line, takeQty }) => {
    const totalOrig = Number(line.quantity);
    const origBilled = Number(line.billedQuantity ?? totalOrig);
    const closedBefore = totalOrig - remLineQty(line);
    const billedBefore =
      closedBefore === 0
        ? 0
        : Math.floor((closedBefore * origBilled) / totalOrig);
    const billedAfter = Math.floor(((closedBefore + takeQty) * origBilled) / totalOrig);
    const billedQuantity = billedAfter - billedBefore;
    const freeQuantity = takeQty - billedQuantity;

    const fullLineDiscount = Number(line.lineDiscountPaise || 0);
    const discBefore = closedBefore === 0 ? 0 : Math.floor((closedBefore * fullLineDiscount) / totalOrig);
    const discAfter = Math.floor(((closedBefore + takeQty) * fullLineDiscount) / totalOrig);
    const lineDiscountPaise = discAfter - discBefore;

    let remToTake = takeQty;
    let remBilledToTake = billedQuantity;
    const lotSlices: Array<{ lot: any; takeQty: number; billedQty: number; freeQty: number }> = [];
    for (const lot of line.batches || []) {
      if (remToTake <= 0) break;
      const lotRem = remLotQty(lot);
      if (lotRem <= 0) continue;
      const takeLot = Math.min(remToTake, lotRem);
      const lotBilled = Math.min(remBilledToTake, takeLot);
      const lotFree = takeLot - lotBilled;
      remToTake -= takeLot;
      remBilledToTake -= lotBilled;
      lotSlices.push({ lot, takeQty: takeLot, billedQty: lotBilled, freeQty: lotFree });
    }
    if (remToTake !== 0) {
      throw new CommandError(409, `Challan lot balance mismatch for ${line.description}`);
    }
    return { line, takeQty, billedQuantity, freeQuantity, lineDiscountPaise, lotSlices };
  });

  return { slices, isFullRemainder };
}

function summarizeChallanRemaining(row: any) {
  let remUnits = 0;
  let totalUnits = 0;
  for (const l of row.lines || []) {
    totalUnits += Number(l.quantity || 0);
    remUnits += remLineQty(l);
  }
  const origPayable = row.totals?.payablePaise ?? row.calculation?.totals?.payablePaise ?? 0;
  const remainingPayablePaise =
    totalUnits > 0 && remUnits < totalUnits
      ? Math.round((origPayable * remUnits) / totalUnits)
      : remUnits === 0
        ? 0
        : origPayable;
  return { remainingQuantity: remUnits, remainingPayablePaise };
}

function parseChallanIssueInput(raw: unknown) {
  const body = object(raw, [
    "locationId",
    "customerId",
    "expectedCustomerRevision",
    "expectedProfileRevision",
    "expectedInventoryMode",
    "movementReason",
    "reasonNotes",
    "supplyNature",
    "thirdPartyShipTo",
    "shippingStateCode",
    "shippingAddress",
    "shippingCity",
    "shippingPinCode",
    "scheduleXControl",
    "dispatch",
    "invoiceDiscountPaise",
    "roundOffPaise",
    "lines",
    "organizationId",
    "organization_id",
  ]);
  const movementReason = String(body.movementReason || "") as ChallanMovementReason;
  if (!(CHALLAN_MOVEMENT_REASONS as readonly string[]).includes(movementReason)) {
    throw new CommandError(
      400,
      "Delivery challans are restricted strictly to CGST Rule 55 movement reasons: sale_on_approval, quantity_unknown, stock_transfer_same_state, job_work, or exhibition_or_testing.",
    );
  }
  const quote = wholesaleQuoteInput({
    locationId: body.locationId,
    customerId: body.customerId,
    ...(body.expectedInventoryMode !== undefined ? { expectedInventoryMode: body.expectedInventoryMode } : {}),
    ...(body.supplyNature !== undefined ? { supplyNature: body.supplyNature } : {}),
    ...(body.thirdPartyShipTo !== undefined ? { thirdPartyShipTo: body.thirdPartyShipTo } : {}),
    ...(body.shippingStateCode !== undefined ? { shippingStateCode: body.shippingStateCode } : {}),
    ...(body.shippingAddress !== undefined ? { shippingAddress: body.shippingAddress } : {}),
    ...(body.shippingCity !== undefined ? { shippingCity: body.shippingCity } : {}),
    ...(body.shippingPinCode !== undefined ? { shippingPinCode: body.shippingPinCode } : {}),
    ...(body.scheduleXControl !== undefined ? { scheduleXControl: body.scheduleXControl } : {}),
    invoiceDiscountPaise: body.invoiceDiscountPaise ?? 0,
    roundOffPaise: body.roundOffPaise ?? 0,
    lines: body.lines,
  });
  const reasonNotes =
    typeof body.reasonNotes === "string" && body.reasonNotes.trim()
      ? text(body.reasonNotes, "Rule 55 movement reason notes", 3, 500)
      : undefined;
  const dispatchFields = body.dispatch !== undefined ? parseDispatchFields(body.dispatch, false) : undefined;
  return {
    quote,
    expectedCustomerRevision: whole(body.expectedCustomerRevision, "customer revision", Number.MAX_SAFE_INTEGER - 1),
    expectedProfileRevision: whole(body.expectedProfileRevision, "issuer profile revision", Number.MAX_SAFE_INTEGER),
    movementReason,
    reasonNotes,
    dispatchFields,
  };
}

export async function issueDeliveryChallan(req: FastifyRequest) {
  const input = parseChallanIssueInput(req.body);
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) {
    throw new CommandError(428, "A stable Idempotency-Key is required to issue a Delivery Challan");
  }
  const scope = await purchaseScope(req, input.quote.locationId);
  if (input.quote.lines.some(line => line.priceBasis === "manual") && !(await pharmacyRequestAllows(req, "overrideWholesalePrice"))) {
    throw new CommandError(403, "Wholesale price override permission is required for manual provisional challan rates");
  }

  let committedDto: Record<string, any> | undefined;
  const cmd = await executeRecordedCommand(
    challanOpScope(scope.organizationId, scope.locationId),
    key,
    { actorId: scope.actorId, ...input },
    () =>
      withTransaction(async session => {
        requireStockTransaction(session);
        const org = await Organization.findById(scope.organizationId).select("countryCode currency").session(session).lean();
        if (org?.countryCode !== "IN" || org.currency !== "INR") {
          throw new CommandError(409, "Delivery challans require an India/INR organization");
        }
        const location = await Location.findOne({ _id: scope.locationId, organizationId: scope.organizationId })
          .select("pharmacyCapability")
          .session(session)
          .lean();
        if (!location) throw new CommandError(404, "Branch not found");

        const issuer = await PharmacyTaxProfile.findOneAndUpdate(
          { organizationId: scope.organizationId, locationId: scope.locationId },
          { $inc: { __v: 1 } },
          { session, returnDocument: "after" },
        );
        if (!issuer || issuer.revision !== input.expectedProfileRevision) {
          throw new CommandError(409, "Branch tax profile changed or is missing; reload before issuing challan");
        }

        const issuedAt = new Date();
        await assertAccountingDateOpen({ organizationId: scope.organizationId, locationId: scope.locationId, date: issuedAt, session, actorId: scope.actorId, reference: "delivery_challan_issue" });
        const timezone = await getLocationTimezone(scope.locationId);
        const todayKey = locationDateKey(issuedAt, timezone);
        const sellerAuth = validateSellerWholesaleAuthorisation(issuer.toObject(), location.pharmacyCapability, todayKey, { locationId: scope.locationId });
        if (!sellerAuth.eligible) throw new CommandError(409, sellerAuth.reasons[0]);

        const party = await PharmacyParty.findOneAndUpdate(
          {
            _id: input.quote.customerId,
            organizationId: scope.organizationId,
            locationIds: scope.locationId,
            kinds: "customer",
            archived: false,
            revision: input.expectedCustomerRevision,
          },
          { $inc: { __v: 1 } },
          { session, returnDocument: "after", timestamps: false },
        );
        if (!party) throw new CommandError(409, "Business consignee changed or is unavailable");

        const buyerAuth = validateBuyerWholesaleEligibility(party.toObject(), todayKey, {
          shippingStateCode: input.quote.shippingStateCode,
          supplyNature: input.quote.supplyNature,
          thirdPartyShipTo: input.quote.thirdPartyShipTo,
        });
        if (!buyerAuth.eligible) throw new CommandError(409, buyerAuth.reasons[0]);
        if (input.dispatchFields?.shippingStateCode) {
          const dispBuyerAuth = validateBuyerWholesaleEligibility(party.toObject(), todayKey, {
            shippingStateCode: input.dispatchFields.shippingStateCode,
            supplyNature: input.quote.supplyNature,
            thirdPartyShipTo: input.quote.thirdPartyShipTo,
          });
          if (!dispBuyerAuth.eligible) throw new CommandError(409, dispBuyerAuth.reasons[0]);
        }

        if (input.movementReason === "stock_transfer_same_state") {
          if (party.gstin && issuer.gstin && party.gstin.slice(2, 12) !== issuer.gstin.slice(2, 12)) {
            throw new CommandError(
              409,
              "Rule 55 intra-state stock transfers apply only within the same PAN / entity; use a Tax Invoice or Sale-on-Approval challan for a separate distributor.",
            );
          }
          if ((input.quote.shippingStateCode || party.shippingStateCode || party.stateCode) !== issuer.stateCode) {
            throw new CommandError(409, "Inter-state stock transfers between distinct GSTINs require a Tax Invoice, not an intra-state stock transfer challan");
          }
        }

        const prepared = await prepareWholesaleSale({
          input: input.quote,
          scope,
          issuer,
          location,
          party,
          session,
          canViewCost: true,
          retainStock: true,
          enforceStockRevision: false,
        });

        const challanId = new mongoose.Types.ObjectId();
        const numberInfo = await allocateDeliveryChallanNumber(scope.locationId, issuedAt);
        const lineDocs: any[] = [];

        const sxFields = buildWholesaleControlledContext(party, input.quote.scheduleXControl);
        for (let i = 0; i < prepared.preparedLines.length; i++) {
          const line = prepared.preparedLines[i];
          const calcLine = prepared.calculation.lines.find(c => c.lineId === line.lineId)!;
          if (prepared.billingOnly) {
            const reviewed = await prepareRestrictedSupply(line.medicineId, scope.locationId, line.quantity, {
              organizationId: scope.organizationId,
              challanId,
              dispenseId: challanId,
              dispensedBy: scope.actorId,
              dispensedAt: issuedAt,
              wholesaleSale: true,
              channel: "wholesale",
              movementKind: "challan_out",
              ...sxFields,
            });
            await recordRestrictedSupply(
              reviewed,
              line.batches.map(lot => ({ batchNumber: lot.batchNumber, expiryDate: lot.expiryDate, quantity: lot.quantity })),
            );
          } else {
            const mvNotes = `Delivery challan ${numberInfo.challanNumber} (${input.movementReason}): ${line.billedQuantity} billed + ${line.freeQuantity} free`;
            const result = await dispenseMedicineFEFO(
              line.medicineId,
              scope.locationId,
              line.quantity,
              session,
              {
                organizationId: scope.organizationId,
                challanId,
                dispenseId: challanId,
                dispensedBy: scope.actorId,
                dispensedAt: issuedAt,
                wholesaleSale: true,
                channel: "wholesale",
                movementKind: "challan_out",
                ...sxFields,
                notes: mvNotes,
                wholesaleSupply: {
                  billedQuantity: line.billedQuantity,
                  freeQuantity: line.freeQuantity,
                  ...(line.scheme?.label ? { schemeLabel: line.scheme.label } : {}),
                },
              },
              prepared.stockPreparations.get(line.lineId),
            );
            const expectedBatches = line.batches.map(b => ({ batchId: b.batchId, batchNumber: b.batchNumber, quantity: b.quantity }));
            if (JSON.stringify(result.dispensedBatches) !== JSON.stringify(expectedBatches)) {
              throw new CommandError(409, "Eligible batch stock changed while reserving challan stock; reload and try again");
            }
          }

          lineDocs.push({
            lineId: line.lineId,
            medicineId: line.medicineId,
            description: line.description,
            ...(line.manufacturer ? { manufacturer: line.manufacturer } : {}),
            hsnCode: line.hsnCode,
            unitCode: line.unitCode,
            taxTreatment: line.taxTreatment,
            gstRate: line.gstRate,
            unitSnapshot: line.unitSnapshot,
            priceBasis: line.priceBasis,
            packs: line.packs,
            looseUnits: line.looseUnits,
            billedQuantity: line.billedQuantity,
            freePacks: line.freePacks,
            freeLooseUnits: line.freeLooseUnits,
            freeQuantity: line.freeQuantity,
            ...(line.scheme ? { scheme: line.scheme } : {}),
            billedRateNumeratorPaise: line.billedRateNumeratorPaise,
            billedRateDenominatorUnits: line.billedRateDenominatorUnits,
            quantity: line.quantity,
            tradeDiscountBps: line.tradeDiscountBps,
            lineDiscountPaise: line.lineDiscountPaise,
            taxableAmountPaise: calcLine.baseAmountPaise,
            cgstPaise: calcLine.cgstPaise,
            sgstPaise: calcLine.sgstPaise,
            utgstPaise: calcLine.utgstPaise,
            igstPaise: calcLine.igstPaise,
            totalAmountPaise: calcLine.grossAmountPaise,
            batches: line.batches.map(b => ({
              batchId: b.batchId,
              batchNumber: b.batchNumber,
              expiryDate: b.expiryDate,
              expiryPrecision: b.expiryPrecision,
              expiryValue: b.expiryValue,
              mrpPaise: b.mrpPaise,
              unitRatePaise: b.unitRatePaise,
              billedQuantity: b.billedQuantity,
              freeQuantity: b.freeQuantity,
              quantity: b.quantity,
            })),
          });
        }
        await prepared.commitStockBatches?.();

        const policyEval = evaluateCompliancePolicy({
          sellerProfile: issuer,
          documentKind: "delivery_challan",
          isInterstate: prepared.taxContext.taxMode === "igst",
          movementReason: input.movementReason,
          lines: lineDocs.map(l => ({ gstRate: l.gstRate, taxTreatment: l.taxTreatment, totalAmountPaise: l.totalAmountPaise })),
        });

        const dispatchState = {
          mode: input.dispatchFields?.mode || "delivery",
          status: "not_dispatched" as const,
          revision: 0,
          shippingAddress: input.dispatchFields?.shippingAddress || prepared.effectiveShippingAddress || party.address,
          shippingCity: input.dispatchFields?.shippingCity || prepared.effectiveShippingCity || party.shippingCity || party.city,
          shippingStateCode: input.dispatchFields?.shippingStateCode || prepared.effectiveShippingStateCode,
          shippingPinCode: input.dispatchFields?.shippingPinCode || prepared.effectiveShippingPinCode || party.shippingPincode || party.pincode,
          ...(input.dispatchFields?.transporterName ? { transporterName: input.dispatchFields.transporterName } : {}),
          ...(input.dispatchFields?.transporterId ? { transporterId: input.dispatchFields.transporterId } : {}),
          ...(input.dispatchFields?.transportMode ? { transportMode: input.dispatchFields.transportMode } : {}),
          ...(input.dispatchFields?.vehicleNo ? { vehicleNo: input.dispatchFields.vehicleNo } : {}),
          ...(input.dispatchFields?.vehicleType ? { vehicleType: input.dispatchFields.vehicleType } : {}),
          ...(input.dispatchFields?.consignmentRef ? { consignmentRef: input.dispatchFields.consignmentRef } : {}),
          ...(input.dispatchFields?.consignmentDate ? { consignmentDate: input.dispatchFields.consignmentDate } : {}),
          ...(input.dispatchFields?.distanceKm !== undefined ? { distanceKm: input.dispatchFields.distanceKm } : {}),
          ...(input.dispatchFields?.packageCount !== undefined ? { packageCount: input.dispatchFields.packageCount } : {}),
          ...(input.dispatchFields?.grossWeightKg !== undefined ? { grossWeightKg: input.dispatchFields.grossWeightKg } : {}),
          ...(input.dispatchFields?.packingNotes ? { packingNotes: input.dispatchFields.packingNotes } : {}),
        };

        const challan = await createWithSession(
          PharmacyDeliveryChallan,
          {
            _id: challanId,
            organizationId: scope.organizationId,
            locationId: scope.locationId,
            challanNumber: numberInfo.challanNumber,
            financialYear: numberInfo.financialYear,
            series: numberInfo.series,
            issuedAt,
            movementReason: input.movementReason,
            ...(input.reasonNotes ? { reasonNotes: input.reasonNotes } : {}),
            status: "open",
            revision: 0,
            stockDeducted: !prepared.billingOnly,
            operationKey: key,
            inventoryMode: prepared.inventoryMode,
            sellerSnapshot: {
              legalName: issuer.legalName,
              address: issuer.address,
              city: issuer.city,
              pincode: issuer.pincode,
              stateCode: issuer.stateCode,
              gstin: issuer.gstin || "",
              wholesaleDrugLicenceNumbers: resolveSellerWholesaleLicenceNumbers(issuer),
              authorisedSignatory: issuer.wholesaleAuthorisedSignatory || issuer.authorisedSignatory,
              profileRevision: issuer.revision,
            },
            buyerId: party._id,
            buyerSnapshot: {
              partyId: party._id,
              revision: party.revision,
              name: party.name,
              address: party.address,
              city: party.city,
              pincode: party.pincode,
              stateCode: prepared.taxContext.buyerBillingStateCode,
              shippingAddress: dispatchState.shippingAddress,
              shippingCity: dispatchState.shippingCity,
              shippingPincode: dispatchState.shippingPinCode,
              shippingStateCode: dispatchState.shippingStateCode,
              phone: party.phone,
              email: party.email,
              customerType: party.customerType,
              gstRegistration: party.gstRegistration,
              gstin: party.gstin,
              licence: party.licence,
            },
            placeOfSupply: prepared.taxContext.placeOfSupplyStateCode,
            taxMode: prepared.taxContext.taxMode,
            isInterstate: prepared.taxContext.taxMode === "igst",
            supplyNature: prepared.taxContext.supplyNature,
            placeOfSupplyRule: prepared.taxContext.placeOfSupplyRule,
            supplyBasis: prepared.taxContext.supplyBasis,
            ...(input.quote.thirdPartyShipTo ? { thirdPartyShipTo: input.quote.thirdPartyShipTo } : {}),
            totals: {
              invoiceDiscountPaise: prepared.calculation.totals.invoiceDiscountPaise ?? 0,
              taxablePaise: prepared.calculation.totals.baseAmountPaise,
              cgstPaise: prepared.calculation.totals.cgstPaise,
              sgstPaise: prepared.calculation.totals.sgstPaise,
              utgstPaise: prepared.calculation.totals.utgstPaise,
              igstPaise: prepared.calculation.totals.igstPaise,
              roundOffPaise: prepared.calculation.totals.roundOffPaise ?? 0,
              payablePaise: prepared.calculation.totals.payablePaise,
            },
            lines: lineDocs,
            dispatch: dispatchState,
            eWayBill: {
              applicable: policyEval.eWayBillApplicable,
              ...(policyEval.eWayBillReason ? { mandatoryReason: policyEval.eWayBillReason } : {}),
              thresholdPaise: policyEval.eWayBillThresholdPaise,
              status: policyEval.eWayBillApplicable ? "pending" : "not_applicable",
              providerMode: policyEval.eWayBillMode,
            },
            createdBy: scope.actorId,
          },
          session,
        );

        await createWithSession(
          AuditLog,
          {
            organizationId: scope.organizationId,
            userId: scope.actorId,
            action: "PHARMACY_DELIVERY_CHALLAN_ISSUED",
            category: "BILLING",
            targetModel: "PharmacyDeliveryChallan",
            targetId: challan._id,
            details: {
              challanNumber: challan.challanNumber,
              movementReason: challan.movementReason,
              buyerId: String(party._id),
              payablePaise: challan.totals.payablePaise,
            },
          },
          session,
        );

        await pinActivePharmacyLocation(scope.locationId, session);

        committedDto = {
          id: String(challan._id),
          challanId: String(challan._id),
          challanNumber: challan.challanNumber,
          movementReason: challan.movementReason,
          convertible: CONVERTIBLE_CHALLAN_REASONS.has(challan.movementReason),
          status: challan.status,
          revision: challan.revision,
          issuedAt: challan.issuedAt.toISOString(),
          placeOfSupply: challan.placeOfSupply,
          totals: challan.totals,
          dispatch: challan.dispatch,
          eWayBill: challan.eWayBill,
          linesCount: challan.lines.length,
          requestKey: key,
        };

        await OperationReceipt.updateOne(
          { scope: challanOpScope(scope.organizationId, scope.locationId), key },
          { $set: { responseCiphertext: JSON.stringify({ version: 1, actorId: scope.actorId, data: committedDto }) } },
        ).session(session);
        return String(challan._id);
      }),
    { writeConcern: { w: "majority" } },
  );

  if (!cmd.replayed && committedDto) return { ...committedDto, replayed: false };
  const rec = await OperationReceipt.findOne({ scope: challanOpScope(scope.organizationId, scope.locationId), key })
    .select("+responseCiphertext")
    .lean();
  const parsed = rec?.responseCiphertext ? JSON.parse(decryptField(rec.responseCiphertext)) : null;
  if (!parsed?.data) throw new CommandError(409, "Delivery challan receipt needs review");
  return { ...parsed.data, replayed: true };
}

export async function convertChallanToInvoice(req: FastifyRequest, rawId: string) {
  const scope = await purchaseScope(req, (req.body as any)?.locationId || (req.query as any)?.locationId);
  const challanId = identifier(rawId);
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) {
    throw new CommandError(428, "A stable Idempotency-Key is required to convert a Delivery Challan");
  }

  const body = object(req.body, [
    "locationId",
    "expectedChallanRevision",
    "expectedProfileRevision",
    "expectedCustomerRevision",
    "creditOverrideReference",
    "creditOverrideReason",
    "paymentTermsDays",
    "advanceAppliedPaise",
    "postDatedCheque",
    "payment",
    "roundOffPaise",
    "lines",
    "includeDocument",
    "organizationId",
    "organization_id",
  ]);
  const requestedLines = parseChallanLineSubset(body.lines);
  const expectedChallanRevision = whole(body.expectedChallanRevision ?? 0, "challan revision", Number.MAX_SAFE_INTEGER - 1);
  const expectedProfileRevision = whole(body.expectedProfileRevision ?? 1, "issuer profile revision", Number.MAX_SAFE_INTEGER);
  const expectedCustomerRevision = whole(body.expectedCustomerRevision ?? 0, "customer revision", Number.MAX_SAFE_INTEGER - 1);
  const roundOffPaise = body.roundOffPaise === undefined ? 0 : Number(body.roundOffPaise);
  if (!Number.isSafeInteger(roundOffPaise) || Math.abs(roundOffPaise) > 99) {
    throw new CommandError(400, "Round-off must be between -99 and 99 paise");
  }

  if (body.payment && !(await pharmacyRequestAllows(req, "collect"))) {
    throw new CommandError(403, "Pharmacy collection permission is required to record payment with challan conversion");
  }
  if (body.creditOverrideReference && !(await pharmacyRequestAllows(req, "overrideCreditPolicy"))) {
    throw new CommandError(403, "Authorised commercial credit override permission is required");
  }

  const parsedIssueExtras = wholesaleIssueInput({
    locationId: scope.locationId,
    customerId: "0".repeat(24),
    expectedCustomerRevision,
    expectedProfileRevision,
    expectedTotalPaise: 100000000,
    ...(body.creditOverrideReference ? { creditOverrideReference: body.creditOverrideReference } : {}),
    ...(body.creditOverrideReason ? { creditOverrideReason: body.creditOverrideReason } : {}),
    ...(body.paymentTermsDays !== undefined ? { paymentTermsDays: body.paymentTermsDays } : {}),
    ...(body.advanceAppliedPaise !== undefined ? { advanceAppliedPaise: body.advanceAppliedPaise } : {}),
    ...(body.postDatedCheque !== undefined ? { postDatedCheque: body.postDatedCheque } : {}),
    ...(body.roundOffPaise !== undefined ? { roundOffPaise } : {}),
    lines: [{ lineId: "challan_check_1", medicineId: "0".repeat(24), expectedUnitVersion: 1, expectedStockRevision: 0, quantity: 1, priceBasis: "ptr" }],
  });

  await requireReadyPharmacyDispenseIndexes();

  let committedDto: Record<string, any> | undefined;
  const cmd = await executeRecordedCommand(
    challanConvertScope(scope.organizationId, scope.locationId),
    key,
    { actorId: scope.actorId, challanId, body },
    () =>
      withTransaction(async session => {
        requireStockTransaction(session);

        // Atomically lock and guard Delivery Challan against duplicate concurrent conversion
        const challan = await PharmacyDeliveryChallan.findOneAndUpdate(
          {
            _id: challanId,
            organizationId: scope.organizationId,
            locationId: scope.locationId,
            status: { $in: ["open", "dispatched", "partial"] },
            revision: expectedChallanRevision,
          },
          { $inc: { __v: 1 } },
          { session, returnDocument: "after" },
        );
        if (!challan) {
          throw new CommandError(409, "Delivery challan is already converted, returned, or modified; refresh before converting");
        }
        if (!CONVERTIBLE_CHALLAN_REASONS.has(challan.movementReason as ChallanMovementReason)) {
          throw new CommandError(
            409,
            `Delivery challans for "${challan.movementReason}" cannot be converted directly into a taxable B2B sales invoice under GST Rule 55.`,
          );
        }

        const [issuer, location] = await Promise.all([
          PharmacyTaxProfile.findOneAndUpdate(
            { organizationId: scope.organizationId, locationId: scope.locationId },
            { $inc: { __v: 1 } },
            { session, returnDocument: "after" },
          ),
          Location.findOne({ _id: scope.locationId, organizationId: scope.organizationId })
            .select("pharmacyCapability")
            .session(session)
            .lean(),
        ]);
        if (!issuer || issuer.revision !== expectedProfileRevision) {
          throw new CommandError(409, "Branch tax profile changed; reload before converting challan");
        }
        const issuedAt = new Date();
        await assertAccountingDateOpen({ organizationId: scope.organizationId, locationId: scope.locationId, date: issuedAt, session, actorId: scope.actorId, reference: "delivery_challan_convert" });
        const timezone = await getLocationTimezone(scope.locationId);
        const todayKey = locationDateKey(issuedAt, timezone);
        const sellerAuth = validateSellerWholesaleAuthorisation(issuer.toObject(), location?.pharmacyCapability, todayKey, { locationId: scope.locationId });
        if (!sellerAuth.eligible) {
          throw new CommandError(409, sellerAuth.reasons[0]);
        }

        const party = await PharmacyParty.findOneAndUpdate(
          {
            _id: challan.buyerId,
            organizationId: scope.organizationId,
            locationIds: scope.locationId,
            kinds: "customer",
            archived: false,
            revision: expectedCustomerRevision,
          },
          { $inc: { __v: 1 } },
          { session, returnDocument: "after", timestamps: false },
        );
        if (!party) throw new CommandError(409, "Buyer profile changed or is unavailable");

        const challanSupplyNature = ((challan as any).supplyNature || "ordinary_delivery") as "ordinary_delivery" | "third_party_bill_to_ship_to" | "counter_pickup";
        const challanThirdPartyShipTo = (challan as any).thirdPartyShipTo;
        const challanShipState = challan.dispatch?.shippingStateCode || challan.buyerSnapshot?.shippingStateCode || challanThirdPartyShipTo?.stateCode || challan.placeOfSupply;
        const buyerAuth = validateBuyerWholesaleEligibility(party.toObject(), todayKey, {
          ...(challanShipState ? { shippingStateCode: challanShipState } : {}),
          supplyNature: challanSupplyNature,
          ...(challanThirdPartyShipTo ? { thirdPartyShipTo: challanThirdPartyShipTo } : {}),
        });
        if (!buyerAuth.eligible) throw new CommandError(409, buyerAuth.reasons[0]);

        const { slices: convSlices, isFullRemainder } = selectChallanSlices(challan.lines, requestedLines);
        const convertedMeds = await Medicine.find({
          _id: { $in: convSlices.map(s => s.line.medicineId) },
          locationId: scope.locationId,
        }).select("scheduleType requiresScheduleC").session(session).lean();
        for (const med of convertedMeds) {
          validateSellerLicences(issuer.toObject(), todayKey, {
            channel: "wholesale",
            scheduleType: med.scheduleType,
            requiresScheduleC: Boolean((med as any).requiresScheduleC),
            locationId: scope.locationId,
            stateCode: issuer.stateCode,
          });
          if (isControlledSchedule(med.scheduleType)) {
            assertControlledWorkflowAllowed({
              scheduleType: med.scheduleType,
              channel: "wholesale",
              capability: location?.pharmacyCapability,
              profile: issuer.toObject(),
              todayKey,
              locationId: scope.locationId,
            });
          }
          const lineBuyer = validateBuyerWholesaleEligibility(party.toObject(), todayKey, {
            scheduleType: med.scheduleType,
            requiresScheduleC: Boolean((med as any).requiresScheduleC),
            ...(challanShipState ? { shippingStateCode: challanShipState } : {}),
            supplyNature: challanSupplyNature,
            ...(challanThirdPartyShipTo ? { thirdPartyShipTo: challanThirdPartyShipTo } : {}),
          });
          if (!lineBuyer.eligible) throw new CommandError(409, lineBuyer.reasons[0]);
        }
        const calcLines: CalculationLine[] = convSlices.map(({ line, takeQty, billedQuantity, freeQuantity, lineDiscountPaise }) => {
          const unitPrice = freeQuantity === 0
            ? { numeratorPaise: line.billedRateNumeratorPaise, denominatorUnits: line.billedRateDenominatorUnits }
            : (() => {
                const reduced = reduceFraction(
                  BigInt(line.billedRateNumeratorPaise) * BigInt(billedQuantity),
                  BigInt(line.billedRateDenominatorUnits) * BigInt(takeQty),
                );
                return { numeratorPaise: reduced.numerator, denominatorUnits: reduced.denominator };
              })();
          return {
            lineId: line.lineId,
            quantity: takeQty,
            unitPrice,
            lineDiscountPaise,
            gstRateBps: Math.round((line.gstRate || 0) * 100),
          };
        });
        const priorConversions = Array.isArray((challan as any).conversions) ? (challan as any).conversions.length : 0;
        const effectiveRoundOff =
          body.roundOffPaise !== undefined
            ? roundOffPaise
            : isFullRemainder && priorConversions === 0
              ? (challan.totals?.roundOffPaise ?? 0)
              : 0;
        const invoiceDiscountPaise =
          isFullRemainder && priorConversions === 0 ? (challan.totals?.invoiceDiscountPaise ?? 0) : 0;
        const calculation = calculatePharmacyDocument({
          policy: PHARMACY_CALCULATION_POLICY,
          currency: "INR",
          priceMode: "exclusive",
          taxMode: challan.taxMode,
          lines: calcLines,
          invoiceDiscountPaise,
          roundOffPaise: effectiveRoundOff,
        });

        const totals = calculation.totals;
        const paymentObj = body.payment ? wholesaleIssueInput({
          locationId: scope.locationId,
          customerId: String(party._id),
          expectedCustomerRevision,
          expectedProfileRevision,
          expectedTotalPaise: totals.payablePaise,
          payment: body.payment,
          lines: [{ lineId: "check_line_1", medicineId: String(challan.lines[0].medicineId), expectedUnitVersion: 1, expectedStockRevision: 0, quantity: 1, priceBasis: "ptr" }],
        }).payment : undefined;

        const collectedPaise = paymentObj?.entries.reduce((s, e) => s + e.amountPaise, 0) || 0;
        const advanceAppliedPaise = parsedIssueExtras.advanceAppliedPaise || 0;
        const newCreditPaise = totals.payablePaise - collectedPaise - advanceAppliedPaise;
        if (newCreditPaise < 0) throw new CommandError(400, "Payment plus advance exceeds converted invoice total");
        if (parsedIssueExtras.postDatedCheque && parsedIssueExtras.postDatedCheque.amountPaise > newCreditPaise) {
          throw new CommandError(400, "PDC amount exceeds unpaid invoice balance");
        }

        let creditDueAt: Date | undefined;
        let creditOverrideSnapshot: any;
        if (advanceAppliedPaise > 0 || newCreditPaise > 0) {
          const ledger = await loadCustomerLedgerSnapshot({
            organizationId: scope.organizationId,
            locationId: scope.locationId,
            customerId: String(party._id),
            creditPolicy: party.creditPolicy,
            session,
            asOf: issuedAt,
          });
          if (advanceAppliedPaise > ledger.creditSummary.advanceBalancePaise) {
            throw new CommandError(409, "Insufficient customer advance balance for conversion");
          }
          if (newCreditPaise > 0) {
            const termsDays = parsedIssueExtras.paymentTermsDays ?? party.creditPolicy?.termsDays;
            if (termsDays) creditDueAt = new Date(issuedAt.getTime() + termsDays * 86400000);
            const hasLimit = typeof party.creditPolicy?.limitPaise === "number";
            const projectedExposure = ledger.creditSummary.orgOutstandingPaise + newCreditPaise;
            const limitExceeded = hasLimit && projectedExposure > party.creditPolicy!.limitPaise!;
            const overdueBlocked = Boolean(party.creditPolicy?.blockOverdue && ledger.creditSummary.orgOverdueCount > 0);
            if ((limitExceeded || overdueBlocked) && !parsedIssueExtras.creditOverrideReference) {
              throw new CommandError(409, "Buyer credit limit or overdue block prevents challan-to-invoice credit conversion without override approval");
            }
            if (parsedIssueExtras.creditOverrideReference) {
              creditOverrideSnapshot = {
                reference: parsedIssueExtras.creditOverrideReference,
                ...(parsedIssueExtras.creditOverrideReason ? { reason: parsedIssueExtras.creditOverrideReason } : {}),
                approvedBy: scope.actorId,
                approvedAt: issuedAt,
                ...(hasLimit ? { limitPaise: party.creditPolicy!.limitPaise! } : {}),
                outstandingBeforePaise: ledger.creditSummary.orgOutstandingPaise,
                overdueCountAtIssue: ledger.creditSummary.orgOverdueCount,
              };
            }
          }
        }

        // Reuse already-deducted batches into PharmacyDispense WITHOUT calling dispenseMedicineFEFO or touching stock again!
        const invoiceId = new mongoose.Types.ObjectId();
        const dispenseId = new mongoose.Types.ObjectId();
        const capturedLines = convSlices.map(({ line, takeQty, billedQuantity, freeQuantity, lineDiscountPaise, lotSlices }) => {
          const calcLine = calculation.lines.find(c => c.lineId === line.lineId)!;
          const upp = line.unitSnapshot?.unitsPerPack || 1;
          return {
            _id: new mongoose.Types.ObjectId(),
            calculationLineId: line.lineId,
            medicineId: line.medicineId,
            description: line.description,
            ...(line.manufacturer ? { manufacturer: line.manufacturer } : {}),
            wholesalePriceBasis: line.priceBasis,
            tradeDiscountBps: line.tradeDiscountBps || 0,
            lineDiscountPaise,
            packs: Math.floor(billedQuantity / upp),
            looseUnits: billedQuantity % upp,
            billedQuantity,
            freePacks: Math.floor(freeQuantity / upp),
            freeLooseUnits: freeQuantity % upp,
            freeQuantity,
            ...(line.scheme ? { scheme: line.scheme } : {}),
            billedRateNumeratorPaise: line.billedRateNumeratorPaise,
            billedRateDenominatorUnits: line.billedRateDenominatorUnits,
            quantity: takeQty,
            unitSnapshot: line.unitSnapshot,
            hsnSacCode: line.hsnCode,
            gstRate: line.gstRate,
            unitCode: line.unitCode,
            taxTreatment: line.taxTreatment,
            baseAmountPaise: calcLine.baseAmountPaise,
            cgstPaise: calcLine.cgstPaise,
            sgstPaise: calcLine.sgstPaise,
            utgstPaise: calcLine.utgstPaise,
            igstPaise: calcLine.igstPaise,
            grossAmountPaise: calcLine.grossAmountPaise,
            amount: calcLine.baseAmountPaise / takeQty / 100,
            lineAmount: calcLine.grossAmountPaise / 100,
            prescriptions: [],
            batches: challan.inventoryMode === "tracked"
              ? lotSlices.map(s => ({ batchId: s.lot.batchId, batchNumber: s.lot.batchNumber, quantity: s.takeQty }))
              : [],
            pricingAllocations: lotSlices.map(s => ({
              ...(s.lot.batchId ? { batchId: s.lot.batchId } : {}),
              batchNumber: s.lot.batchNumber,
              expiryDate: s.lot.expiryDate,
              expiryPrecision: s.lot.expiryPrecision,
              expiryValue: s.lot.expiryValue,
              mrpPaise: s.lot.mrpPaise,
              unitRatePaise: s.lot.unitRatePaise,
              billedQuantity: s.billedQty,
              freeQuantity: s.freeQty,
              quantity: s.takeQty,
              unitPrice: s.lot.unitRatePaise / 100,
              hsnCode: line.hsnCode,
              gstRate: line.gstRate,
            })),
          };
        });

        const numbering = await allocatePharmacyInvoiceNumber(scope.locationId, issuedAt);
        const documentKind = resolvePharmacyDocumentKind(
          issuer.registration,
          convSlices.map(s => s.line.taxTreatment),
        );
        const totalTaxPaise = totals.cgstPaise + totals.sgstPaise + totals.utgstPaise + totals.igstPaise;

        const compliancePolicy = evaluateCompliancePolicy({
          sellerProfile: issuer,
          documentKind,
          invoiceType: "B2B",
          buyerGstRegistration: party.gstRegistration,
          buyerGstin: party.gstin ?? undefined,
          isInterstate: challan.isInterstate,
          lines: capturedLines.map((l: any) => ({ gstRate: l.gstRate, taxTreatment: l.taxTreatment, grossAmountPaise: l.grossAmountPaise })),
          roundOffPaise: effectiveRoundOff,
        });
        if (compliancePolicy.eInvoiceApplicable && compliancePolicy.eInvoiceMode === "blocked") {
          throw new CommandError(
            409,
            "Live B2B invoice issuance is restricted because mandatory GST e-Invoicing / electronic reporting integration is not yet connected or set to manual portal workflow.",
          );
        }
        if (compliancePolicy.eInvoiceApplicable || compliancePolicy.eWayBillApplicable) {
          assertMandatoryRegistrationForCompliance({
            sellerProfile: issuer,
            buyerSnapshot: {
              name: party.name,
              address: party.address,
              city: party.city ?? undefined,
              pincode: party.pincode ?? undefined,
              stateCode: challan.buyerSnapshot.stateCode ?? undefined,
              gstin: party.gstin ?? undefined,
              gstRegistration: party.gstRegistration,
              shippingAddress: (challan.dispatch?.shippingAddress || challan.buyerSnapshot.shippingAddress) ?? undefined,
              shippingCity: (challan.dispatch?.shippingCity || challan.buyerSnapshot.shippingCity) ?? undefined,
              shippingPinCode: (challan.dispatch?.shippingPinCode || challan.buyerSnapshot.shippingPincode) ?? undefined,
              shippingStateCode: challanShipState,
            },
            documentNumber: numbering.invoiceNumber,
            requireEinvoiceFields: compliancePolicy.eInvoiceApplicable,
            requireEwbPinFields: compliancePolicy.eWayBillApplicable,
          });
        }
        if (compliancePolicy.eInvoiceApplicable && compliancePolicy.eInvoiceMode === "gsp_api") {
          const gatewayExists = await PharmacyComplianceGateway.exists({
            organizationId: scope.organizationId,
            locationId: scope.locationId,
            enabled: true,
          }).session(session);
          if (!gatewayExists) {
            throw new CommandError(
              409,
              "Configure and enable GSP / IRP API credentials in Pharmacy Tax Settings before converting challans into e-Invoices under gsp_api mode.",
            );
          }
        }

        const taxDocument = {
          version: 4,
          kind: documentKind,
          pricingPolicy: PHARMACY_CALCULATION_POLICY,
          supplyMode: "wholesale_b2b",
          signatureMode: "manual_on_print",
          supplyType: challan.taxMode === "igst" ? "inter_state" : challan.taxMode === "utgst" || UTGST_STATE_CODES.has(issuer.stateCode) ? "intra_ut" : "intra_state",
          supplyNature: challanSupplyNature,
          ...(challan.placeOfSupplyRule ? { placeOfSupplyRule: challan.placeOfSupplyRule } : {}),
          supplyBasis: challan.supplyBasis,
          ...(challanThirdPartyShipTo ? { thirdPartyShipTo: challanThirdPartyShipTo } : {}),
          ewayBillAdvisory: compliancePolicy.eWayBillApplicable || totals.payablePaise > 5_000_000,
          issuer: {
            legalName: issuer.legalName,
            address: issuer.address,
            ...(issuer.city ? { city: issuer.city } : {}),
            ...(issuer.pincode ? { pincode: issuer.pincode } : {}),
            stateCode: issuer.stateCode,
            gstin: issuer.gstin,
            registration: issuer.registration,
            drugLicenceNumbers: resolveSellerDrugLicenceNumbers(issuer),
            wholesaleDrugLicenceNumbers: resolveSellerWholesaleLicenceNumbers(issuer),
            authorisedSignatory: issuer.wholesaleAuthorisedSignatory || issuer.authorisedSignatory,
          },
          recipient: {
            name: party.name,
            address: party.address,
            ...(party.city ? { city: party.city } : {}),
            ...(party.pincode ? { pincode: party.pincode } : {}),
            stateCode: challan.buyerSnapshot.stateCode,
            deliveryAddress: challan.dispatch?.shippingAddress || challan.buyerSnapshot.shippingAddress,
            ...(challan.dispatch?.shippingCity ? { shippingCity: challan.dispatch.shippingCity } : {}),
            ...(challan.dispatch?.shippingPinCode ? { shippingPincode: challan.dispatch.shippingPinCode } : {}),
            shippingStateCode: challanShipState,
            ...(party.gstin ? { gstin: party.gstin } : {}),
            gstRegistration: party.gstRegistration,
            customerType: party.customerType,
            ...(party.licence?.number ? { licenceNumber: party.licence.number } : {}),
            ...(party.licence?.formType ? { licenceFormType: party.licence.formType } : {}),
            ...(party.licence?.validUntil ? { licenceValidUntil: party.licence.validUntil } : {}),
          },
          placeOfSupply: challan.placeOfSupply,
          reverseCharge: false,
          profileRevision: issuer.revision,
          reviewReference: issuer.reviewReference,
          issuedBy: scope.actorId,
          issuedAt,
          notice: `Converted from Delivery Challan ${challan.challanNumber} (stock deducted at challan issue).`,
        };

        const eInvoiceState = {
          applicable: compliancePolicy.eInvoiceApplicable,
          status: !compliancePolicy.eInvoiceApplicable
            ? ("not_applicable" as const)
            : compliancePolicy.eInvoiceMode === "gsp_api"
              ? ("pending_irp" as const)
              : ("pending_manual" as const),
          providerMode: compliancePolicy.eInvoiceMode,
          retryCount: 0,
        };

        const challanMovementDispatched = ["dispatched", "in_transit", "delivered"].includes(challan.dispatch?.status || "");
        const challanHasActiveEwb = Boolean(
          challan.eWayBill?.ewbNo && ["generated", "part_b_pending"].includes(challan.eWayBill.status),
        );
        const movementCoveredByChallanEwb =
          challanHasActiveEwb && (challanMovementDispatched || challan.status === "dispatched" || Boolean(challan.eWayBill?.ewbNo));

        // Do not copy an already-issued Challan EWB as an independent active EWB onto multiple split/post-movement invoices.
        const eWayBillState = movementCoveredByChallanEwb
          ? {
              applicable: false,
              status: "not_applicable" as const,
              providerMode: "none" as const,
              mandatoryReason: `Goods movement covered under Delivery Challan ${challan.challanNumber} E-Way Bill ${challan.eWayBill?.ewbNo || ""}.`,
              coveredByChallanNumber: challan.challanNumber,
              ...(challan.eWayBill?.ewbNo ? { coveredByChallanEwbNo: challan.eWayBill.ewbNo } : {}),
              ...(compliancePolicy.eWayBillThresholdPaise ?? challan.eWayBill?.thresholdPaise
                ? { thresholdPaise: compliancePolicy.eWayBillThresholdPaise ?? challan.eWayBill?.thresholdPaise }
                : {}),
            }
          : {
              applicable: compliancePolicy.eWayBillApplicable,
              ...(compliancePolicy.eWayBillReason ? { mandatoryReason: compliancePolicy.eWayBillReason } : {}),
              thresholdPaise: compliancePolicy.eWayBillThresholdPaise,
              status: compliancePolicy.eWayBillApplicable ? ("pending" as const) : ("not_applicable" as const),
              providerMode: compliancePolicy.eWayBillApplicable ? compliancePolicy.eWayBillMode : ("none" as const),
            };

        const invoice = new Invoice({
          _id: invoiceId,
          kind: "pharmacy",
          createdBy: scope.actorId,
          deliveryChallanId: challan._id,
          deliveryChallanNumber: challan.challanNumber,
          customerSnapshot: {
            anonymous: false,
            partyId: party._id,
            revision: party.revision,
            name: party.name,
            address: party.address,
            phone: party.phone || undefined,
          },
          calculation,
          creditAtIssuePaise: newCreditPaise,
          ...(creditDueAt ? { creditDueAt } : {}),
          ...(creditOverrideSnapshot ? { creditOverride: creditOverrideSnapshot } : {}),
          organizationId: scope.organizationId,
          locationId: scope.locationId,
          currency: "INR",
          documentVersion: 4,
          issuedAt,
          ...numbering,
          taxDocument,
          eInvoice: eInvoiceState,
          eWayBill: eWayBillState,
          ...(challan.dispatch ? { dispatch: { ...challan.dispatch, revision: 0 } } : {}),
          items: capturedLines.map(line => ({
            pharmacyDispenseId: dispenseId,
            pharmacyDispenseLineId: line._id,
            calculationLineId: line.calculationLineId,
            description: line.description,
            ...(line.manufacturer ? { manufacturer: line.manufacturer } : {}),
            priceBasis: line.wholesalePriceBasis,
            tradeDiscountBps: line.tradeDiscountBps,
            lineDiscountPaise: line.lineDiscountPaise,
            packs: line.packs,
            looseUnits: line.looseUnits,
            billedQuantity: line.billedQuantity,
            freePacks: line.freePacks,
            freeLooseUnits: line.freeLooseUnits,
            freeQuantity: line.freeQuantity,
            ...(line.scheme ? { scheme: line.scheme } : {}),
            billedRateNumeratorPaise: line.billedRateNumeratorPaise,
            billedRateDenominatorUnits: line.billedRateDenominatorUnits,
            quantity: line.quantity,
            amount: line.amount,
            totalItemAmount: line.lineAmount,
            hsnSacCode: line.hsnSacCode,
            gstRate: line.gstRate,
            unitCode: line.unitCode,
            taxTreatment: line.taxTreatment,
            baseAmountPaise: line.baseAmountPaise,
            cgstPaise: line.cgstPaise,
            sgstPaise: line.sgstPaise,
            utgstPaise: line.utgstPaise,
            igstPaise: line.igstPaise,
            grossAmountPaise: line.grossAmountPaise,
            cgstAmount: line.cgstPaise / 100,
            sgstAmount: line.sgstPaise / 100,
            utgstAmount: line.utgstPaise / 100,
            igstAmount: line.igstPaise / 100,
          })),
          subtotal: totals.baseAmountPaise / 100,
          taxableAmount: totals.baseAmountPaise / 100,
          tax: totalTaxPaise / 100,
          cgstTotal: totals.cgstPaise / 100,
          sgstTotal: totals.sgstPaise / 100,
          utgstTotal: totals.utgstPaise / 100,
          igstTotal: totals.igstPaise / 100,
          discount: invoiceDiscountPaise / 100,
          totalAmount: totals.payablePaise / 100,
          status: totals.payablePaise === 0 ? "paid" : "unpaid",
          amountPaid: 0,
          balanceDue: totals.payablePaise / 100,
          invoiceType: "B2B",
          supplierGstin: issuer.gstin,
          ...(party.gstin ? { customerGstin: party.gstin } : {}),
          placeOfSupply: challan.placeOfSupply,
          isInterstate: challan.isInterstate,
        });

        if (!paymentObj) await invoice.save({ session });
        await createWithSession(
          PharmacyDispense,
          {
            _id: dispenseId,
            kind: "pharmacy",
            inventoryMode: challan.inventoryMode,
            organizationId: scope.organizationId,
            locationId: scope.locationId,
            invoiceId,
            actorId: scope.actorId,
            operationKey: `challan-conv:${key}`,
            prescriptionIds: [],
            lines: capturedLines,
          },
          session,
        );

        const collection = paymentObj
          ? await recordPharmacyCollection(scope, String(invoiceId), paymentObj, key, session, false, invoice)
          : undefined;

        if (advanceAppliedPaise > 0) {
          const advEventId = new mongoose.Types.ObjectId();
          const advRef = `ADV-${numbering.invoiceNumber}`;
          appendInvoiceCollection(
            invoice,
            [{ componentId: `${key}_adv`, amountPaise: advanceAppliedPaise, paymentMethod: "advance", referenceNumber: advRef, notes: "Challan invoice advance adjusted" }],
            { key: `${key}:adv`, actorId: scope.actorId, cashEventId: advEventId, paidAt: issuedAt, strictLedger: true },
          );
          invoice.paymentRevision = (invoice.paymentRevision ?? 0) + 1;
          await invoice.save({ session });
          await createWithSession(
            PharmacyCashEvent,
            {
              _id: advEventId,
              organizationId: scope.organizationId,
              locationId: scope.locationId,
              partyId: party._id,
              invoiceId,
              actorId: scope.actorId,
              kind: "customer_advance_adjustment",
              direction: "none",
              amountPaise: advanceAppliedPaise,
              unallocatedAmountPaise: 0,
              paymentMethod: "advance",
              currency: "INR",
              referenceNumber: advRef,
              normalizedReference: advRef.toUpperCase(),
              financialYear: indiaFinancialYear(issuedAt).label,
              reviewReference: `Challan conversion ${numbering.invoiceNumber}`,
              evidenceMode: "staff_confirmed_manual",
              operationKey: `${key}:adv`,
              recordedAt: issuedAt,
              allocations: [{ invoiceId, amountPaise: advanceAppliedPaise }],
            },
            session,
          );
        }

        if (parsedIssueExtras.postDatedCheque) {
          const pdcId = new mongoose.Types.ObjectId();
          const normalizedPdcRef = parsedIssueExtras.postDatedCheque.referenceNumber.trim().replace(/\s+/g, " ").toUpperCase();
          await createWithSession(
            PharmacyCashEvent,
            {
              _id: pdcId,
              organizationId: scope.organizationId,
              locationId: scope.locationId,
              partyId: party._id,
              invoiceId,
              actorId: scope.actorId,
              kind: "customer_pdc",
              direction: "none",
              amountPaise: parsedIssueExtras.postDatedCheque.amountPaise,
              unallocatedAmountPaise: 0,
              paymentMethod: "cheque",
              instrumentStatus: "pending_clearance",
              chequeDate: parsedIssueExtras.postDatedCheque.chequeDate,
              ...(parsedIssueExtras.postDatedCheque.bankName ? { bankName: parsedIssueExtras.postDatedCheque.bankName } : {}),
              currency: "INR",
              referenceNumber: parsedIssueExtras.postDatedCheque.referenceNumber,
              normalizedReference: normalizedPdcRef,
              financialYear: indiaFinancialYear(issuedAt).label,
              reviewReference: `PDC against converted challan invoice ${numbering.invoiceNumber}`,
              evidenceMode: "staff_confirmed_manual",
              operationKey: `${key}:pdc`,
              recordedAt: issuedAt,
              allocations: [{ invoiceId, amountPaise: parsedIssueExtras.postDatedCheque.amountPaise }],
            },
            session,
          );
        }

        if (eInvoiceState.applicable && compliancePolicy.eInvoiceMode === "gsp_api") {
          await enqueueEinvoiceOutboxJob({
            organizationId: scope.organizationId,
            locationId: scope.locationId,
            targetKind: "invoice",
            targetId: String(invoiceId),
            actorId: scope.actorId,
            requestKey: key,
            session,
          });
        }

        for (const slice of convSlices) {
          slice.line.convertedQuantity = Number(slice.line.convertedQuantity || 0) + slice.takeQty;
          for (const ls of slice.lotSlices) {
            ls.lot.convertedQuantity = Number(ls.lot.convertedQuantity || 0) + ls.takeQty;
          }
        }
        const totalRemainingAfterConvert = challan.lines.reduce((s: number, l: any) => s + remLineQty(l), 0);
        const nextChallanStatus = totalRemainingAfterConvert > 0 ? "partial" : "converted";
        const convertedUnits = convSlices.reduce((s, slice) => s + slice.takeQty, 0);

        await PharmacyDeliveryChallan.updateOne(
          { _id: challan._id },
          {
            $set: {
              status: nextChallanStatus,
              lines: challan.lines,
              convertedInvoiceId: invoiceId,
              convertedInvoiceNumber: numbering.invoiceNumber,
              convertedAt: issuedAt,
              convertedBy: scope.actorId,
              revision: challan.revision + 1,
            },
            $push: {
              conversions: {
                invoiceId,
                invoiceNumber: numbering.invoiceNumber,
                convertedAt: issuedAt,
                convertedBy: scope.actorId,
                totalPaise: totals.payablePaise,
                units: convertedUnits,
              },
            },
          },
        ).session(session);

        await createWithSession(
          AuditLog,
          {
            organizationId: scope.organizationId,
            userId: scope.actorId,
            action: "PHARMACY_CHALLAN_CONVERTED",
            category: "BILLING",
            targetModel: "PharmacyDeliveryChallan",
            targetId: challan._id,
            details: {
              challanNumber: challan.challanNumber,
              invoiceId: String(invoiceId),
              invoiceNumber: numbering.invoiceNumber,
              totalPaise: totals.payablePaise,
            },
          },
          session,
        );

        const finalBal = invoiceBalancePaise(invoice, true);
        committedDto = {
          id: String(challan._id),
          challanId: String(challan._id),
          challanNumber: challan.challanNumber,
          deliveryChallanId: String(challan._id),
          deliveryChallanNumber: challan.challanNumber,
          channel: "wholesale" as const,
          invoiceId: String(invoiceId),
          invoiceNumber: numbering.invoiceNumber,
          totalPaise: totals.payablePaise,
          paidPaise: finalBal.paidPaise,
          balanceDuePaise: finalBal.balancePaise,
          status: invoice.status,
          challanStatus: nextChallanStatus,
          challanRevision: challan.revision + 1,
          remainingQuantity: totalRemainingAfterConvert,
          eInvoice: invoice.eInvoice,
          eWayBill: invoice.eWayBill,
          collection,
          requestKey: key,
          ...(body.includeDocument ? { document: counterInvoiceDocument(invoice.toObject(), { lines: capturedLines }) } : {}),
        };
        await OperationReceipt.updateOne(
          { scope: challanConvertScope(scope.organizationId, scope.locationId), key },
          { $set: { responseCiphertext: JSON.stringify({ version: 1, actorId: scope.actorId, data: committedDto }) } },
        ).session(session);
        return String(invoiceId);
      }),
    { writeConcern: { w: "majority" } },
  );

  if (!cmd.replayed && committedDto) return { ...committedDto, replayed: false };
  const rec = await OperationReceipt.findOne({ scope: challanConvertScope(scope.organizationId, scope.locationId), key })
    .select("+responseCiphertext")
    .lean();
  const parsed = rec?.responseCiphertext ? JSON.parse(decryptField(rec.responseCiphertext)) : null;
  if (!parsed?.data) throw new CommandError(409, "Challan conversion receipt needs review");
  return { ...parsed.data, replayed: true };
}

export async function returnDeliveryChallan(req: FastifyRequest, rawId: string) {
  const scope = await purchaseScope(req, (req.body as any)?.locationId || (req.query as any)?.locationId);
  const challanId = identifier(rawId);
  const body = object(req.body, ["locationId", "expectedChallanRevision", "reason", "lines", "returnEwbNo", "organizationId", "organization_id"]);
  const expectedRevision = whole(body.expectedChallanRevision ?? 0, "challan revision", Number.MAX_SAFE_INTEGER - 1);
  const reason = text(body.reason, "challan return reason", 3, 250);
  const requestedLines = parseChallanLineSubset(body.lines);
  const returnEwbNo = typeof body.returnEwbNo === "string" && body.returnEwbNo.trim() ? body.returnEwbNo.trim() : undefined;
  if (returnEwbNo && !/^[0-9]{12}$/.test(returnEwbNo)) {
    throw new CommandError(400, "Return E-Way Bill number must be a valid 12-digit NIC EWB number");
  }
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) {
    throw new CommandError(428, "A stable Idempotency-Key is required to return a Delivery Challan");
  }

  let committedDto: Record<string, any> | undefined;
  const cmd = await executeRecordedCommand(
    challanReturnScope(scope.organizationId, scope.locationId),
    key,
    { actorId: scope.actorId, challanId, expectedRevision, reason, ...(requestedLines ? { lines: requestedLines } : {}), ...(returnEwbNo ? { returnEwbNo } : {}) },
    () =>
      withTransaction(async session => {
        requireStockTransaction(session);
        const challan = await PharmacyDeliveryChallan.findOneAndUpdate(
          {
            _id: challanId,
            organizationId: scope.organizationId,
            locationId: scope.locationId,
            status: { $in: ["open", "dispatched", "partial"] },
            revision: expectedRevision,
          },
          { $inc: { __v: 1 } },
          { session, returnDocument: "after" },
        );
        if (!challan) {
          throw new CommandError(409, "Delivery challan cannot be returned (already converted, returned, or stale revision)");
        }
        if (challan.transferId) throw new CommandError(409, "Receive or return transfer stock through Transfers to preserve custody");

        const { slices: retSlices } = selectChallanSlices(challan.lines, requestedLines);

        if (challan.stockDeducted && challan.inventoryMode === "tracked") {
          for (const slice of retSlices) {
            const medicine = await Medicine.findOne({ _id: slice.line.medicineId, locationId: scope.locationId, deletedAt: null }).session(session);
            if (!medicine) throw new CommandError(409, `Product ${slice.line.description} missing when restocking challan`);
            const allocs = [];
            const now = new Date();
            for (const ls of slice.lotSlices) {
              const batch = await MedicineBatch.findOne({ _id: ls.lot.batchId, locationId: scope.locationId, organizationId: scope.organizationId }).session(session);
              if (!batch) throw new CommandError(409, `Batch ${ls.lot.batchNumber} missing when restocking challan`);
              const beforeQty = batch.quantity;
              const nextStatus =
                batch.expiryDate <= now
                  ? "expired"
                  : batch.status === "depleted"
                    ? "active"
                    : batch.status;
              const updatedBatch = await MedicineBatch.findOneAndUpdate(
                { _id: batch._id, locationId: scope.locationId, organizationId: scope.organizationId, quantity: beforeQty },
                { $inc: { quantity: ls.takeQty }, $set: { status: nextStatus } },
                { session, returnDocument: "after" },
              );
              if (!updatedBatch) throw new CommandError(409, `Concurrent stock update on batch ${ls.lot.batchNumber}; retry challan return`);
              allocs.push({
                batchId: batch._id,
                beforeQuantity: beforeQty,
                afterQuantity: updatedBatch.quantity,
                quantityDelta: ls.takeQty,
              });
            }
            const rev = medicine.stockRevision ?? 0;
            const updatedMed = await Medicine.findOneAndUpdate(
              { _id: medicine._id, locationId: scope.locationId, stockRevision: rev },
              { $inc: { stockQuantity: slice.takeQty, stockRevision: 1 } },
              { session, returnDocument: "after" },
            );
            if (!updatedMed) throw new CommandError(409, `Concurrent stock change on ${medicine.name}`);
            await appendStockMovement(
              medicine,
              "challan_return",
              updatedMed.stockQuantity,
              allocs,
              session,
              {
                reason: "challan_return",
                disposition: "challan_return",
                actorId: scope.actorId,
                clientRequestId: `${key}:${slice.line.lineId}`,
                notes: `Returned delivery challan ${challan.challanNumber} (${slice.takeQty} units): ${reason}`,
              },
            );
          }
        }

        for (const slice of retSlices) {
          slice.line.returnedQuantity = Number(slice.line.returnedQuantity || 0) + slice.takeQty;
          for (const ls of slice.lotSlices) {
            ls.lot.returnedQuantity = Number(ls.lot.returnedQuantity || 0) + ls.takeQty;
          }
        }
        const remainingAfterReturn = challan.lines.reduce((s: number, l: any) => s + remLineQty(l), 0);
        const anyConverted = challan.lines.some((l: any) => Number(l.convertedQuantity || 0) > 0);
        const nextStatus = remainingAfterReturn > 0 ? "partial" : anyConverted ? "converted" : "returned";
        const returnedUnits = retSlices.reduce((s, slice) => s + slice.takeQty, 0);

        const returnedAt = new Date();
        await PharmacyDeliveryChallan.updateOne(
          { _id: challan._id },
          {
            $set: {
              status: nextStatus,
              lines: challan.lines,
              returnedAt,
              returnedBy: scope.actorId,
              returnReason: reason,
              revision: challan.revision + 1,
            },
            $push: {
              partialReturns: {
                returnedAt,
                returnedBy: scope.actorId,
                reason,
                units: returnedUnits,
                ...(returnEwbNo ? { returnEwbNo } : {}),
              },
            },
          },
        ).session(session);

        await createWithSession(
          AuditLog,
          {
            organizationId: scope.organizationId,
            userId: scope.actorId,
            action: "PHARMACY_CHALLAN_RETURNED",
            category: "BILLING",
            targetModel: "PharmacyDeliveryChallan",
            targetId: challan._id,
            details: { challanNumber: challan.challanNumber, reason, returnedUnits, remainingAfterReturn, restocked: challan.stockDeducted },
          },
          session,
        );

        committedDto = {
          id: String(challan._id),
          challanId: String(challan._id),
          challanNumber: challan.challanNumber,
          status: nextStatus,
          revision: challan.revision + 1,
          returnedUnits,
          remainingQuantity: remainingAfterReturn,
          ...(returnEwbNo ? { returnEwbNo } : {}),
          returnedAt: returnedAt.toISOString(),
          requestKey: key,
        };
        await OperationReceipt.updateOne(
          { scope: challanReturnScope(scope.organizationId, scope.locationId), key },
          { $set: { responseCiphertext: JSON.stringify({ version: 1, actorId: scope.actorId, data: committedDto }) } },
        ).session(session);
        return String(challan._id);
      }),
    { writeConcern: { w: "majority" } },
  );

  if (!cmd.replayed && committedDto) return { ...committedDto, replayed: false };
  const rec = await OperationReceipt.findOne({ scope: challanReturnScope(scope.organizationId, scope.locationId), key })
    .select("+responseCiphertext")
    .lean();
  const parsed = rec?.responseCiphertext ? JSON.parse(decryptField(rec.responseCiphertext)) : null;
  if (!parsed?.data) throw new CommandError(409, "Challan return receipt needs review");
  return { ...parsed.data, replayed: true };
}

export async function listDeliveryChallans(req: FastifyRequest) {
  const query = object(req.query, ["locationId", "status", "buyerId", "cursor", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, query.locationId);
  const filter: Record<string, any> = {
    organizationId: scope.organizationId,
    locationId: scope.locationId,
  };
  if (query.status && ["open", "dispatched", "partial", "converted", "returned"].includes(String(query.status))) {
    filter.status = query.status;
  }
  if (query.buyerId) filter.buyerId = identifier(query.buyerId);
  if (query.cursor) filter._id = { $lt: identifier(query.cursor) };

  const rows = await PharmacyDeliveryChallan.find(filter)
    .sort({ _id: -1 })
    .limit(26)
    .lean();
  const page = rows.slice(0, 25);
  const buyerIds = Array.from(new Set(page.filter(row => row.buyerId).map(row => String(row.buyerId))));
  const liveBuyers = buyerIds.length
    ? await PharmacyParty.find({ _id: { $in: buyerIds }, organizationId: scope.organizationId }).select("revision").lean()
    : [];
  const revByBuyer = new Map(liveBuyers.map(b => [String(b._id), b.revision]));
  return {
    items: page.map(({ _id, ...row }) => ({
      ...row,
      id: String(_id),
      buyerRevision: revByBuyer.get(String(row.buyerId)) ?? row.buyerSnapshot?.revision ?? 0,
      convertible: CONVERTIBLE_CHALLAN_REASONS.has(row.movementReason as ChallanMovementReason),
      ...summarizeChallanRemaining(row),
    })),
    nextCursor: rows.length > 25 ? String(page.at(-1)!._id) : null,
  };
}

export async function getDeliveryChallan(req: FastifyRequest, rawId: string) {
  const scope = await purchaseScope(req, (req.query as { locationId?: string }).locationId);
  const id = identifier(rawId);
  const row = await PharmacyDeliveryChallan.findOne({ _id: id, organizationId: scope.organizationId, locationId: scope.locationId }).lean();
  if (!row) throw new CommandError(404, "Delivery challan not found");
  const { _id, ...rest } = row;
  return {
    ...rest,
    id: String(_id),
    convertible: CONVERTIBLE_CHALLAN_REASONS.has(row.movementReason as ChallanMovementReason),
    ...summarizeChallanRemaining(row),
  };
}

export async function getDeliveryChallanPdfData(req: FastifyRequest, rawId: string) {
  const challan = await getDeliveryChallan(req, rawId);
  const safeName = String(challan.challanNumber || "CHALLAN").replace(/[^A-Za-z0-9._-]+/g, "_");
  return {
    filename: `${safeName}.pdf`,
    buffer: buildDeliveryChallanPdf(challan),
  };
}
