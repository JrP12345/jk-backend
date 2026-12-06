import mongoose from "mongoose";
import type { FastifyRequest } from "fastify";
import { AuditLog } from "../models/AuditLog.ts";
import { Invoice } from "../models/Invoice.ts";
import { Location } from "../models/Location.ts";
import { OperationReceipt } from "../models/OperationReceipt.ts";
import { Organization } from "../models/Organization.ts";
import { PharmacyDispense } from "../models/PharmacyDispense.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { wholesaleIssueInput } from "../schemas/pharmacyWholesale.ts";
import { CommandError, executeRecordedCommand } from "./CommandReceiptService.ts";
import { PHARMACY_CALCULATION_POLICY } from "./InvoiceCalculationService.ts";
import { invoiceBalancePaise } from "./InvoicePaymentService.ts";
import { pharmacyRequestAllows } from "./PharmacyCapabilityService.ts";
import { recordPharmacyCollection } from "./PharmacyCollectionService.ts";
import { enqueueEinvoiceOutboxJob } from "./PharmacyComplianceService.ts";
import { requireReadyPharmacyDispenseIndexes } from "./PharmacyDispenseIndexes.ts";
import { dispenseMedicineFEFO } from "./PharmacyInventoryService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { prepareRestrictedSupply, recordRestrictedSupply } from "./PharmacyRestrictedSupply.ts";
import { PharmacySaveTimings } from "./PharmacySaveTimings.ts";
import { prepareWholesaleSale } from "./PharmacyWholesaleQuoteService.ts";
import { identifier } from "../schemas/pharmacyPurchases.ts";
import { buildB2bInvoicePdf } from "../utilities/b2bInvoicePdf.ts";
import { resolveSellerDrugLicenceNumbers, resolveSellerWholesaleLicenceNumbers } from "../utilities/pharmacyLicences.ts";
import { decryptField } from "../utilities/cryptoEnvelope.ts";
import { getLocationTimezone, locationDateKey } from "../utilities/locationTime.ts";
import {
  buildWholesaleControlledContext,
  validateBuyerWholesaleEligibility,
} from "../utilities/pharmacyWholesaleEligibility.ts";
import { resolvePharmacyDocumentKind } from "../utilities/pharmacyTax.ts";
import { allocatePharmacyInvoiceNumber, indiaFinancialYear } from "../utilities/invoiceNumber.ts";
import { pinActivePharmacyLocation } from "../utilities/pharmacyCapability.ts";
import { PharmacyCashEvent } from "../models/PharmacyCashEvent.ts";
import { PharmacyComplianceGateway } from "../models/PharmacyComplianceGateway.ts";
import { loadCustomerLedgerSnapshot } from "../utilities/pharmacyCustomerLedger.ts";
import {
  assertMandatoryRegistrationForCompliance,
  evaluateCompliancePolicy,
  validateDispatchPartBCompleteness,
} from "../utilities/pharmacyCompliance.ts";
import { appendInvoiceCollection } from "./InvoicePaymentService.ts";
import { requireStockTransaction } from "../utilities/pharmacyInventory.ts";
import { counterInvoiceDocument } from "../utilities/pharmacyInvoiceDocument.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { assertAccountingDateOpen } from "./PharmacyAccountingPeriodService.ts";

const operationScope = (organizationId: string, locationId: string) =>
  `pharmacy-wholesale-sale:${organizationId}:${locationId}`;

export async function recoverWholesaleSale(req: FastifyRequest, locationId: unknown, key: string) {
  const scope = await purchaseScope(req, locationId);
  if (!/^[a-zA-Z0-9_-]{8,100}$/.test(key)) throw new CommandError(400, "Invalid wholesale invoice reference");
  const record = await OperationReceipt.findOne({ scope: operationScope(scope.organizationId, scope.locationId), key })
    .select("+responseCiphertext")
    .lean();
  if (!record?.resultId || !record.responseCiphertext) {
    throw new CommandError(404, "No committed wholesale invoice is visible. Keep the same reference and check again.");
  }
  let snapshot: any;
  try {
    snapshot = JSON.parse(decryptField(record.responseCiphertext));
  } catch {
    throw new CommandError(409, "Wholesale sale result needs review");
  }
  if (snapshot.actorId !== scope.actorId) {
    throw new CommandError(404, "No committed wholesale invoice is visible for this operator");
  }
  if (snapshot.version !== 1 || snapshot.data?.invoiceId !== String(record.resultId)) {
    throw new CommandError(409, "Wholesale sale result needs review");
  }
  return snapshot.data;
}

export interface WholesaleIssueInternalOptions {
  excludeReservationSourceId?: string;
  bodyOverride?: unknown;
  idempotencyKeyOverride?: string;
  afterCommitInSession?: (
    session: mongoose.ClientSession,
    result: { invoiceId: string; invoiceNumber: string },
  ) => Promise<void>;
}

export async function issueWholesaleSale(
  req: FastifyRequest,
  timings = new PharmacySaveTimings(),
  internalOptions?: WholesaleIssueInternalOptions,
) {
  const input = wholesaleIssueInput(internalOptions?.bodyOverride ?? req.body);
  const key = internalOptions?.idempotencyKeyOverride ?? req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) {
    throw new CommandError(428, "A stable Idempotency-Key is required for wholesale invoice issuance");
  }

  const scope = await timings.measure("authority", async () => {
    const scope = await purchaseScope(req, input.locationId);
    if (input.payment && !(await pharmacyRequestAllows(req, "collect"))) {
      throw new CommandError(403, "Pharmacy collection permission is required to record payment with a B2B invoice");
    }
    if (input.lines.some(line => line.priceBasis === "manual") && !(await pharmacyRequestAllows(req, "overrideWholesalePrice"))) {
      throw new CommandError(403, "Authorised wholesale price override permission is required for manual unit rates");
    }
    if (
      input.creditOverrideReference &&
      !(await pharmacyRequestAllows(req, "overrideCreditPolicy"))
    ) {
      throw new CommandError(403, "Authorised commercial credit override permission is required");
    }
    if (
      input.scheduleXControl?.vaultCustodyVerified === true &&
      req.user?.role !== "root" &&
      !(await pharmacyRequestAllows(req, "dispense"))
    ) {
      throw new CommandError(403, "Controlled medicine permission (PHARMACY_DISPENSE_RESTRICTED) is required");
    }
    return scope;
  });

  await timings.measure("readiness", async () => {
    try {
      await requireReadyPharmacyDispenseIndexes();
    } catch (failure) {
      if (!(await OperationReceipt.exists({ scope: operationScope(scope.organizationId, scope.locationId), key }))) {
        throw failure;
      }
    }
  });

  let committed: Record<string, unknown> | undefined;
  let finishFinalization: (() => void) | undefined;

  const command = await timings.measure("command", () =>
    executeRecordedCommand(
      operationScope(scope.organizationId, scope.locationId),
      key,
      { actorId: scope.actorId, ...input },
      () =>
        withTransaction(async session => {
          requireStockTransaction(session);

          const organization = await Organization.findById(scope.organizationId).select("countryCode currency").session(session).lean();
          if (organization?.countryCode !== "IN" || organization.currency !== "INR") {
            throw new CommandError(409, "Wholesale B2B invoicing requires an India/INR organization profile");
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
          if (!issuer) throw new CommandError(409, "Configure and review the branch tax profile before wholesale billing");
          const configuredEinvoiceMode = issuer.complianceConfig?.eInvoiceMode || "blocked";
          if (issuer.electronicReportingRequired && configuredEinvoiceMode === "blocked") {
            throw new CommandError(
              409,
              "Live B2B invoice issuance is restricted because mandatory GST e-Invoicing / electronic reporting integration is not yet connected for this branch.",
            );
          }
          if (issuer.revision !== input.expectedProfileRevision) {
            throw new CommandError(409, "Issuer profile changed; refresh the wholesale screen before issuing");
          }

          // Serialize concurrent credit draws on the same business buyer across branches.
          const party = await PharmacyParty.findOneAndUpdate(
            {
              _id: input.customerId,
              organizationId: scope.organizationId,
              locationIds: scope.locationId,
              kinds: "customer",
              archived: false,
              revision: input.expectedCustomerRevision,
            },
            { $inc: { __v: 1 } },
            { session, returnDocument: "after", timestamps: false },
          );
          if (!party) throw new CommandError(409, "Business customer changed or is unavailable at this branch");

          const collectedPaise = input.payment?.entries.reduce((sum, entry) => sum + entry.amountPaise, 0) || 0;
          const advanceAppliedPaise = input.advanceAppliedPaise || 0;
          const newCreditPaise = input.expectedTotalPaise - collectedPaise - advanceAppliedPaise;
          if (newCreditPaise < 0) {
            throw new CommandError(400, "Payment plus advance applied exceeds confirmed B2B invoice total");
          }
          if (input.postDatedCheque && input.postDatedCheque.amountPaise > newCreditPaise) {
            throw new CommandError(400, "Post-dated cheque amount exceeds remaining unpaid invoice balance");
          }

          const issuedAt = new Date();
          await assertAccountingDateOpen({
            organizationId: scope.organizationId,
            locationId: scope.locationId,
            date: issuedAt,
            session,
            actorId: scope.actorId,
            reference: String(party._id),
          });
          let creditDueAt: Date | undefined;
          const ownerOverride = Boolean(input.creditOverrideReference);
          let creditOverrideSnapshot: {
            reference: string;
            reason?: string;
            approvedBy: mongoose.Types.ObjectId;
            approvedAt: Date;
            limitPaise?: number;
            outstandingBeforePaise: number;
            overdueCountAtIssue: number;
          } | undefined;

          const ledgerSnap = (advanceAppliedPaise > 0 || newCreditPaise > 0)
            ? await loadCustomerLedgerSnapshot({
                organizationId: scope.organizationId,
                locationId: scope.locationId,
                customerId: String(party._id),
                creditPolicy: party.creditPolicy,
                session,
                asOf: issuedAt,
              })
            : null;

          if (advanceAppliedPaise > 0 && advanceAppliedPaise > (ledgerSnap?.creditSummary.advanceBalancePaise ?? 0)) {
            throw new CommandError(409, "Customer advance balance is insufficient for the requested deduction");
          }

          const policyTerms = party.creditPolicy?.termsDays;
          const effectiveTermsDays = input.paymentTermsDays ?? policyTerms;
          if (newCreditPaise > 0 && policyTerms && input.paymentTermsDays && input.paymentTermsDays > policyTerms && !ownerOverride) {
            throw new CommandError(
              409,
              "Selected payment terms exceed customer policy. Reduce credit days or record an authorised credit override.",
              { code: "CUSTOMER_CREDIT_POLICY" },
            );
          }
          if (newCreditPaise > 0 && effectiveTermsDays) {
            creditDueAt = new Date(issuedAt.getTime() + effectiveTermsDays * 86400000);
          }
          if (newCreditPaise > 0 && party.creditPolicy && (party.creditPolicy.limitPaise != null || party.creditPolicy.blockOverdue)) {
            const outstanding = BigInt(ledgerSnap!.creditSummary.orgOutstandingPaise);
            const overdue = ledgerSnap!.creditSummary.orgOverdueCount > 0;
            if (
              !ownerOverride &&
              ((party.creditPolicy.limitPaise != null && outstanding + BigInt(newCreditPaise) > BigInt(party.creditPolicy.limitPaise)) ||
                (party.creditPolicy.blockOverdue && overdue))
            ) {
              throw new CommandError(
                409,
                "Customer credit limit or overdue policy blocks this unpaid receivable. Record payment or ask an authorised approver for a credit override.",
                { code: "CUSTOMER_CREDIT_POLICY" },
              );
            }
          }
          if (ownerOverride) {
            creditOverrideSnapshot = {
              reference: input.creditOverrideReference!,
              ...(input.creditOverrideReason ? { reason: input.creditOverrideReason } : {}),
              approvedBy: new mongoose.Types.ObjectId(scope.actorId),
              approvedAt: issuedAt,
              ...(party.creditPolicy?.limitPaise != null ? { limitPaise: party.creditPolicy.limitPaise } : {}),
              outstandingBeforePaise: ledgerSnap?.creditSummary.orgOutstandingPaise ?? 0,
              overdueCountAtIssue: ledgerSnap?.creditSummary.orgOverdueCount ?? 0,
            };
          }

          const prepared = await timings.measure("prepare", () =>
            prepareWholesaleSale({
              input,
              scope,
              issuer,
              location,
              party,
              session,
              canViewCost: false,
              retainStock: true,
              enforceStockRevision: true,
              ...(internalOptions?.excludeReservationSourceId
                ? { excludeReservationSourceId: internalOptions.excludeReservationSourceId }
                : {}),
            }),
          );

          if (input.expectedQuoteHash && input.expectedQuoteHash !== prepared.quoteHash) {
            throw new CommandError(409, "Wholesale quotation changed; review updated GST/batch totals before issuing");
          }
          if (prepared.calculation.totals.payablePaise !== input.expectedTotalPaise) {
            throw new CommandError(409, "Calculated B2B total differs from confirmed amounts; review updated totals before issuing", {
              code: "WHOLESALE_TOTAL_CHANGED",
            });
          }
          for (const wantedLine of input.lines) {
            if (wantedLine.expectedLineTotalPaise !== undefined) {
              const calcLine = prepared.calculation.lines.find(r => r.lineId === wantedLine.lineId);
              if (!calcLine || calcLine.grossAmountPaise !== wantedLine.expectedLineTotalPaise) {
                throw new CommandError(409, "Calculated wholesale line total differs from confirmed amount", {
                  code: "WHOLESALE_TOTAL_CHANGED",
                });
              }
            }
          }

          const invoiceId = new mongoose.Types.ObjectId();
          const dispenseId = new mongoose.Types.ObjectId();
          const calculation = prepared.calculation;
          const totals = calculation.totals;
          const documentKind = resolvePharmacyDocumentKind(
            issuer.registration,
            prepared.preparedLines.map(l => l.taxTreatment),
          );
          const compliancePolicy = evaluateCompliancePolicy({
            sellerProfile: issuer,
            buyerGstRegistration: party.gstRegistration,
            buyerGstin: party.gstin ?? undefined,
            documentKind,
            invoiceType: "B2B",
            isInterstate: prepared.taxContext.taxMode === "igst",
            lines: prepared.preparedLines.map((l, idx) => ({
              gstRate: l.gstRate,
              taxTreatment: l.taxTreatment,
              grossAmountPaise: calculation.lines[idx].grossAmountPaise,
            })),
            roundOffPaise: input.roundOffPaise,
          });
          if (compliancePolicy.eInvoiceApplicable && compliancePolicy.eInvoiceMode === "blocked") {
            throw new CommandError(
              409,
              "Live B2B invoice issuance is restricted because mandatory GST e-Invoicing / electronic reporting integration is not yet connected for this branch.",
            );
          }
          const finalShippingStateCode = input.dispatch?.shippingStateCode || prepared.effectiveShippingStateCode;
          if (input.dispatch?.shippingStateCode) {
            const dispatchTodayKey = locationDateKey(issuedAt, await getLocationTimezone(scope.locationId));
            const dispatchBuyerCheck = validateBuyerWholesaleEligibility(party, dispatchTodayKey, {
              shippingStateCode: input.dispatch.shippingStateCode,
              supplyNature: input.supplyNature,
              thirdPartyShipTo: input.thirdPartyShipTo,
            });
            if (!dispatchBuyerCheck.eligible) {
              throw new CommandError(409, dispatchBuyerCheck.reasons[0]);
            }
          }
          if (compliancePolicy.eInvoiceApplicable || compliancePolicy.eWayBillApplicable) {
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
                shippingAddress: input.dispatch?.shippingAddress || prepared.effectiveShippingAddress,
                shippingCity: (input.dispatch?.shippingCity || prepared.effectiveShippingCity) ?? undefined,
                shippingPinCode: (input.dispatch?.shippingPinCode || prepared.effectiveShippingPinCode) ?? undefined,
                shippingStateCode: finalShippingStateCode,
              },
              documentNumber: "PRECHECK",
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
                "Configure and enable GSP / IRP API credentials in Pharmacy Tax Settings before issuing e-Invoices under gsp_api mode.",
              );
            }
          }
          if (compliancePolicy.requireDispatchComplianceOnIssue && input.dispatch?.mode === "delivery" && compliancePolicy.eWayBillApplicable) {
            const partBErrs = validateDispatchPartBCompleteness(input.dispatch);
            if (partBErrs.length) {
              throw new CommandError(409, `Dispatch compliance required on issue: ${partBErrs[0]}`);
            }
          }

          const capturedLines = await timings.measure("stock", async () => {
            const out: any[] = [];
            for (let i = 0; i < prepared.preparedLines.length; i++) {
              const line = prepared.preparedLines[i];
              const calcLine = calculation.lines[i];
              const dispenseLineId = new mongoose.Types.ObjectId();

              const sxFields = buildWholesaleControlledContext(party, input.scheduleXControl);
              if (prepared.billingOnly) {
                const reviewed = await prepareRestrictedSupply(line.medicineId, scope.locationId, line.quantity, {
                  organizationId: scope.organizationId,
                  invoiceId,
                  dispenseId,
                  dispensedBy: scope.actorId,
                  dispensedAt: issuedAt,
                  wholesaleSale: true,
                  channel: "wholesale",
                  ...sxFields,
                });
                await recordRestrictedSupply(
                  reviewed,
                  line.batches.map(lot => ({ batchNumber: lot.batchNumber, expiryDate: lot.expiryDate, quantity: lot.quantity })),
                );
              } else {
                const supplyNotes = line.freeQuantity > 0
                  ? `Wholesale ${line.scheme?.label || "scheme"}: ${line.billedQuantity} billed + ${line.freeQuantity} free = ${line.quantity} supplied`
                  : `Wholesale B2B: ${line.billedQuantity} billed`;
                const result = await dispenseMedicineFEFO(
                  line.medicineId,
                  scope.locationId,
                  line.quantity,
                  session,
                  {
                    organizationId: scope.organizationId,
                    invoiceId,
                    dispenseId,
                    dispensedBy: scope.actorId,
                    dispensedAt: issuedAt,
                    wholesaleSale: true,
                    channel: "wholesale",
                    notes: supplyNotes,
                    ...sxFields,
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
                  throw new CommandError(409, "Eligible batch stock changed; refresh the wholesale bill before issuing");
                }
              }

              out.push({
                _id: dispenseLineId,
                calculationLineId: line.lineId,
                medicineId: new mongoose.Types.ObjectId(line.medicineId),
                description: line.description,
                ...(line.manufacturer ? { manufacturer: line.manufacturer } : {}),
                wholesalePriceBasis: line.priceBasis,
                tradeDiscountBps: line.tradeDiscountBps,
                lineDiscountPaise: line.lineDiscountPaise,
                packs: line.packs,
                looseUnits: line.looseUnits,
                billedQuantity: line.billedQuantity,
                freePacks: line.freePacks,
                freeLooseUnits: line.freeLooseUnits,
                freeQuantity: line.freeQuantity,
                billedRateNumeratorPaise: line.billedRateNumeratorPaise,
                billedRateDenominatorUnits: line.billedRateDenominatorUnits,
                ...(line.scheme ? { scheme: line.scheme } : {}),
                quantity: line.quantity,
                unitSnapshot: line.unitSnapshot,
                hsnSacCode: line.hsnCode,
                gstRate: line.gstRate,
                unitCode: line.unitCode,
                taxTreatment: line.taxTreatment,
                taxReviewReference: line.taxReviewReference,
                baseAmountPaise: calcLine.baseAmountPaise,
                cgstPaise: calcLine.cgstPaise,
                sgstPaise: calcLine.sgstPaise,
                utgstPaise: calcLine.utgstPaise,
                igstPaise: calcLine.igstPaise,
                grossAmountPaise: calcLine.grossAmountPaise,
                amount: calcLine.baseAmountPaise / line.quantity / 100,
                lineAmount: calcLine.grossAmountPaise / 100,
                prescriptions: [],
                batches: prepared.billingOnly
                  ? []
                  : line.batches.map(b => ({ batchId: b.batchId, batchNumber: b.batchNumber, quantity: b.quantity })),
                pricingAllocations: line.batches.map(lot => ({
                  ...(lot.batchId ? { batchId: lot.batchId } : {}),
                  batchNumber: lot.batchNumber,
                  expiryDate: lot.expiryDate,
                  expiryPrecision: lot.expiryPrecision,
                  expiryValue: lot.expiryValue,
                  mrpPaise: lot.mrpPaise,
                  unitRatePaise: lot.unitRatePaise,
                  billedQuantity: lot.billedQuantity,
                  freeQuantity: lot.freeQuantity,
                  quantity: lot.quantity,
                  unitPrice: lot.unitRatePaise / 100,
                  hsnCode: line.hsnCode,
                  gstRate: line.gstRate,
                })),
              });
            }
            await prepared.commitStockBatches?.();
            const contractUsage = new Map<string, { quantity: number; medicineName: string }>();
            for (const line of prepared.preparedLines) {
              if (!line.contractId) continue;
              const prev = contractUsage.get(line.contractId);
              if (prev) prev.quantity += line.quantity;
              else contractUsage.set(line.contractId, { quantity: line.quantity, medicineName: line.description });
            }
            if (contractUsage.size > 0) {
              const { PharmacyRateContract } = await import("../models/PharmacyRateContract.ts");
              for (const [contractId, usage] of contractUsage.entries()) {
                const updatedContract = await PharmacyRateContract.findOneAndUpdate(
                  {
                    _id: contractId,
                    organizationId: scope.organizationId,
                    locationId: scope.locationId,
                    active: true,
                    $expr: {
                      $or: [
                        { $eq: [{ $ifNull: ["$maxBaseUnits", -1] }, -1] },
                        { $lte: [{ $add: ["$suppliedBaseUnits", usage.quantity] }, "$maxBaseUnits"] },
                      ],
                    },
                  },
                  { $inc: { suppliedBaseUnits: usage.quantity } },
                  { session, returnDocument: "after" },
                );
                if (!updatedContract) {
                  throw new CommandError(
                    409,
                    `Rate contract cap or active status changed for ${usage.medicineName}; refresh wholesale quote before issuing`,
                  );
                }
              }
            }
            return out;
          });

          const finishDocuments = timings.start("documents");
          const numbering = await allocatePharmacyInvoiceNumber(scope.locationId, issuedAt);
          if (input.dispatch?.shippingStateCode) {
            const dispatchTodayKey = locationDateKey(issuedAt, await getLocationTimezone(scope.locationId));
            const dispatchBuyerCheck = validateBuyerWholesaleEligibility(party, dispatchTodayKey, {
              shippingStateCode: input.dispatch.shippingStateCode,
              supplyNature: input.supplyNature,
              thirdPartyShipTo: input.thirdPartyShipTo,
            });
            if (!dispatchBuyerCheck.eligible) {
              throw new CommandError(409, dispatchBuyerCheck.reasons[0]);
            }
          }
          if (compliancePolicy.eInvoiceApplicable || compliancePolicy.eWayBillApplicable) {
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
                shippingAddress: input.dispatch?.shippingAddress || prepared.effectiveShippingAddress,
                shippingCity: (input.dispatch?.shippingCity || prepared.effectiveShippingCity) ?? undefined,
                shippingPinCode: (input.dispatch?.shippingPinCode || prepared.effectiveShippingPinCode) ?? undefined,
                shippingStateCode: finalShippingStateCode,
              },
              documentNumber: numbering.invoiceNumber,
              requireEinvoiceFields: compliancePolicy.eInvoiceApplicable,
              requireEwbPinFields: compliancePolicy.eWayBillApplicable,
            });
          }
          const totalTaxPaise = totals.cgstPaise + totals.sgstPaise + totals.utgstPaise + totals.igstPaise;

          const taxDocument = {
            version: 4,
            kind: documentKind,
            pricingPolicy: PHARMACY_CALCULATION_POLICY,
            supplyMode: "wholesale_b2b",
            signatureMode: "manual_on_print",
            supplyType: prepared.taxContext.supplyType,
            supplyNature: prepared.taxContext.supplyNature,
            placeOfSupplyRule: prepared.taxContext.placeOfSupplyRule,
            supplyBasis: prepared.taxContext.supplyBasis,
            ...(input.thirdPartyShipTo ? { thirdPartyShipTo: input.thirdPartyShipTo } : {}),
            ewayBillAdvisory: totals.payablePaise > 5_000_000 || compliancePolicy.eWayBillApplicable,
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
              stateCode: prepared.taxContext.buyerBillingStateCode,
              deliveryAddress: input.dispatch?.shippingAddress || prepared.effectiveShippingAddress,
              ...(input.dispatch?.shippingCity || prepared.effectiveShippingCity
                ? { shippingCity: input.dispatch?.shippingCity || prepared.effectiveShippingCity }
                : {}),
              ...(input.dispatch?.shippingPinCode || prepared.effectiveShippingPinCode
                ? { shippingPincode: input.dispatch?.shippingPinCode || prepared.effectiveShippingPinCode }
                : {}),
              shippingStateCode: finalShippingStateCode,
              ...(party.gstin ? { gstin: party.gstin } : {}),
              gstRegistration: party.gstRegistration,
              customerType: party.customerType,
              ...(party.licence?.number ? { licenceNumber: party.licence.number } : {}),
              ...(party.licence?.formType ? { licenceFormType: party.licence.formType } : {}),
              ...(party.licence?.validUntil ? { licenceValidUntil: party.licence.validUntil } : {}),
            },
            placeOfSupply: prepared.taxContext.placeOfSupplyStateCode,
            reverseCharge: false,
            profileRevision: issuer.revision,
            reviewReference: issuer.reviewReference,
            issuedBy: scope.actorId,
            issuedAt,
            notice:
              totals.payablePaise > 5_000_000 || compliancePolicy.eWayBillApplicable
                ? "Consignment exceeds E-Way Bill threshold or Rule 138 triggers apply: verify GST E-Way Bill before dispatch."
                : "",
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

          const eWayBillState = {
            applicable: compliancePolicy.eWayBillApplicable,
            status: compliancePolicy.eWayBillApplicable ? ("pending" as const) : ("not_applicable" as const),
            providerMode: compliancePolicy.eWayBillApplicable ? compliancePolicy.eWayBillMode : ("none" as const),
            thresholdPaise: compliancePolicy.eWayBillThresholdPaise,
            ...(compliancePolicy.eWayBillReason ? { mandatoryReason: compliancePolicy.eWayBillReason } : {}),
          };

          const dispatchState = {
            mode: input.dispatch?.mode || ("counter_pickup" as const),
            status: input.dispatch?.mode === "delivery" && input.dispatch.packageCount ? ("packed" as const) : ("not_dispatched" as const),
            revision: 0,
            shippingAddress: input.dispatch?.shippingAddress || prepared.effectiveShippingAddress,
            ...(input.dispatch?.shippingCity || prepared.effectiveShippingCity
              ? { shippingCity: input.dispatch?.shippingCity || prepared.effectiveShippingCity }
              : {}),
            shippingStateCode: finalShippingStateCode,
            ...(input.dispatch?.shippingPinCode || prepared.effectiveShippingPinCode
              ? { shippingPinCode: input.dispatch?.shippingPinCode || prepared.effectiveShippingPinCode }
              : {}),
            ...(input.dispatch?.transporterName ? { transporterName: input.dispatch.transporterName } : {}),
            ...(input.dispatch?.transporterId ? { transporterId: input.dispatch.transporterId } : {}),
            ...(input.dispatch?.transportMode ? { transportMode: input.dispatch.transportMode } : {}),
            ...(input.dispatch?.vehicleNo ? { vehicleNo: input.dispatch.vehicleNo } : {}),
            ...(input.dispatch?.vehicleType ? { vehicleType: input.dispatch.vehicleType } : {}),
            ...(input.dispatch?.consignmentRef ? { consignmentRef: input.dispatch.consignmentRef } : {}),
            ...(input.dispatch?.consignmentDate ? { consignmentDate: input.dispatch.consignmentDate } : {}),
            ...(input.dispatch?.distanceKm !== undefined ? { distanceKm: input.dispatch.distanceKm } : {}),
            ...(input.dispatch?.packageCount !== undefined ? { packageCount: input.dispatch.packageCount } : {}),
            ...(input.dispatch?.grossWeightKg !== undefined ? { grossWeightKg: input.dispatch.grossWeightKg } : {}),
            ...(input.dispatch?.packingNotes ? { packingNotes: input.dispatch.packingNotes } : {}),
            ...(input.dispatch?.mode === "delivery" && input.dispatch.packageCount ? { packedAt: issuedAt } : {}),
            updatedBy: scope.actorId,
          };

          const invoice = new Invoice({
            _id: invoiceId,
            kind: "pharmacy",
            createdBy: scope.actorId,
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
            dispatch: dispatchState,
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
              billedRateNumeratorPaise: line.billedRateNumeratorPaise,
              billedRateDenominatorUnits: line.billedRateDenominatorUnits,
              ...(line.scheme ? { scheme: line.scheme } : {}),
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
            discount: (totals.lineDiscountPaise + totals.invoiceDiscountPaise) / 100,
            totalAmount: totals.payablePaise / 100,
            status: totals.payablePaise === 0 ? "paid" : "unpaid",
            amountPaid: 0,
            balanceDue: totals.payablePaise / 100,
            invoiceType: "B2B",
            supplierGstin: issuer.gstin,
            ...(party.gstin ? { customerGstin: party.gstin } : {}),
            placeOfSupply: prepared.taxContext.placeOfSupplyStateCode,
            isInterstate: prepared.taxContext.taxMode === "igst",
          });

          if (!input.payment) await invoice.save({ session });
          await createWithSession(
            PharmacyDispense,
            {
              _id: dispenseId,
              kind: "pharmacy",
              inventoryMode: prepared.inventoryMode,
              organizationId: scope.organizationId,
              locationId: scope.locationId,
              invoiceId,
              actorId: scope.actorId,
              operationKey: key,
              prescriptionIds: [],
              lines: capturedLines,
            },
            session,
          );
          finishDocuments();

          const collection = input.payment
            ? await timings.measure("payment", () =>
                recordPharmacyCollection(scope, String(invoiceId), input.payment!, key, session, false, invoice),
              )
            : undefined;

          if (compliancePolicy.eInvoiceApplicable && compliancePolicy.eInvoiceMode === "gsp_api") {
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

          if (advanceAppliedPaise > 0) {
            const advEventId = new mongoose.Types.ObjectId();
            const advReference = `ADV-${numbering.invoiceNumber}`;
            appendInvoiceCollection(
              invoice,
              [
                {
                  componentId: `${key}_adv`,
                  amountPaise: advanceAppliedPaise,
                  paymentMethod: "advance",
                  referenceNumber: advReference,
                  notes: input.creditOverrideReference || "Wholesale customer advance adjusted",
                },
              ],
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
                referenceNumber: advReference,
                normalizedReference: advReference.toUpperCase(),
                financialYear: indiaFinancialYear(issuedAt).label,
                reviewReference: input.creditOverrideReference || `Wholesale invoice ${numbering.invoiceNumber}`,
                evidenceMode: "staff_confirmed_manual",
                operationKey: `${key}:adv`,
                recordedAt: issuedAt,
                allocations: [{ invoiceId, amountPaise: advanceAppliedPaise }],
              },
              session,
            );
          }

          let pdcEventId: string | undefined;
          if (input.postDatedCheque) {
            const pdcId = new mongoose.Types.ObjectId();
            pdcEventId = String(pdcId);
            const normalizedPdcRef = input.postDatedCheque.referenceNumber.trim().replace(/\s+/g, " ").toUpperCase();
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
                amountPaise: input.postDatedCheque.amountPaise,
                unallocatedAmountPaise: 0,
                paymentMethod: "cheque",
                instrumentStatus: "pending_clearance",
                chequeDate: input.postDatedCheque.chequeDate,
                ...(input.postDatedCheque.bankName ? { bankName: input.postDatedCheque.bankName } : {}),
                currency: "INR",
                referenceNumber: input.postDatedCheque.referenceNumber,
                normalizedReference: normalizedPdcRef,
                financialYear: indiaFinancialYear(issuedAt).label,
                reviewReference: `PDC against wholesale invoice ${numbering.invoiceNumber}`,
                evidenceMode: "staff_confirmed_manual",
                operationKey: `${key}:pdc`,
                recordedAt: issuedAt,
                allocations: [{ invoiceId, amountPaise: input.postDatedCheque.amountPaise }],
              },
              session,
            );
          }

          await createWithSession(
            AuditLog,
            {
              userId: scope.actorId,
              organizationId: scope.organizationId,
              action: "PHARMACY_WHOLESALE_INVOICE_ISSUED",
              category: "BILLING",
              targetModel: "Invoice",
              targetId: invoiceId,
              details: {
                dispenseId,
                invoiceNumber: numbering.invoiceNumber,
                customerId: String(party._id),
                placeOfSupply: prepared.taxContext.placeOfSupplyStateCode,
                taxMode: prepared.taxContext.taxMode,
                totalPaise: totals.payablePaise,
                creditAtIssuePaise: newCreditPaise,
                advanceAppliedPaise,
                ...(pdcEventId ? { pdcEventId, pdcAmountPaise: input.postDatedCheque!.amountPaise } : {}),
                paymentCollected: Boolean(collection),
                ...(input.creditOverrideReference
                  ? {
                      creditOverrideReference: input.creditOverrideReference,
                      ...(input.creditOverrideReason ? { creditOverrideReason: input.creditOverrideReason } : {}),
                      approvedBy: scope.actorId,
                    }
                  : {}),
              },
            },
            session,
          );

          if (internalOptions?.afterCommitInSession) {
            await internalOptions.afterCommitInSession(session, {
              invoiceId: String(invoiceId),
              invoiceNumber: numbering.invoiceNumber,
            });
          }

          await pinActivePharmacyLocation(scope.locationId, session, true, false, "wholesale");

          const finalBalances = invoiceBalancePaise(invoice, true);
          const data = {
            channel: "wholesale" as const,
            invoiceId: String(invoiceId),
            dispenseId: String(dispenseId),
            invoiceNumber: numbering.invoiceNumber,
            totalPaise: totals.payablePaise,
            paidPaise: finalBalances.paidPaise,
            advanceAppliedPaise,
            balanceDuePaise: finalBalances.balancePaise,
            ...(creditDueAt ? { creditDueAt: creditDueAt.toISOString() } : {}),
            ...(creditOverrideSnapshot
              ? { creditOverride: { reference: creditOverrideSnapshot.reference, reason: creditOverrideSnapshot.reason } }
              : {}),
            ...(pdcEventId ? { pdcEventId } : {}),
            status: invoice.status as "paid" | "partially_paid" | "unpaid",
            eInvoice: eInvoiceState,
            eWayBill: eWayBillState,
            dispatch: dispatchState,
            requestKey: key,
            ...(collection ? { collection } : {}),
            ...(input.includeDocument ? { document: counterInvoiceDocument(invoice.toObject(), { lines: capturedLines }) } : {}),
          };

          const saved = await OperationReceipt.updateOne(
            { scope: operationScope(scope.organizationId, scope.locationId), key },
            { $set: { responseCiphertext: JSON.stringify({ version: 1, actorId: scope.actorId, data }) } },
          ).session(session);
          if (saved.matchedCount !== 1) throw new CommandError(409, "Wholesale sale reservation changed; keep the same reference");

          committed = data;
          finishFinalization = timings.start("finalize");
          return String(invoiceId);
        }),
      { writeConcern: { w: "majority" } },
    ),
  );

  finishFinalization?.();
  return {
    ...(!command.replayed && committed ? committed : await recoverWholesaleSale(req, scope.locationId, key)),
    replayed: command.replayed,
  };
}

export async function getWholesaleInvoicePdfData(req: FastifyRequest, rawId: string) {
  const scope = await purchaseScope(req, (req.query as { locationId?: string }).locationId);
  const id = identifier(rawId);
  const invoice = await Invoice.findOne({
    _id: id,
    kind: "pharmacy",
    documentVersion: 4,
    invoiceType: "B2B",
    organizationId: scope.organizationId,
    locationId: scope.locationId,
    deletedAt: null,
  }).lean();
  if (!invoice) throw new CommandError(404, "Wholesale B2B invoice not found");

  const source = await PharmacyDispense.findOne({
    invoiceId: id,
    kind: "pharmacy",
    organizationId: scope.organizationId,
    locationId: scope.locationId,
  }).lean();
  if (!source || source.lines.length !== invoice.items.length) {
    throw new CommandError(409, "Wholesale B2B invoice source evidence needs review");
  }

  const document = counterInvoiceDocument(invoice, source);
  const safeName = String(invoice.invoiceNumber || "B2B-INVOICE").replace(/[^A-Za-z0-9._-]+/g, "_");
  return {
    filename: `${safeName}.pdf`,
    buffer: buildB2bInvoicePdf(document),
  };
}
