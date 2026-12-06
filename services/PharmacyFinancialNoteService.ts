import type { FastifyRequest } from "fastify";
import mongoose from "mongoose";
import { AuditLog } from "../models/AuditLog.ts";
import { Invoice } from "../models/Invoice.ts";
import { PharmacyCashEvent } from "../models/PharmacyCashEvent.ts";
import {
  FINANCIAL_NOTE_KINDS,
  FINANCIAL_NOTE_PARTY_ROLES,
  FINANCIAL_NOTE_REASONS,
  FINANCIAL_NOTE_TAX_TREATMENTS,
  PharmacyFinancialNote,
  type FinancialNoteKind,
  type FinancialNotePartyRole,
  type FinancialNoteReasonCategory,
  type FinancialNoteTaxTreatment,
} from "../models/PharmacyFinancialNote.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyFinancialNoteCompliance } from "../models/PharmacyFinancialNoteCompliance.ts";
import { PharmacyPurchase } from "../models/PharmacyPurchase.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { calendarDate, identifier, object, text, whole } from "../schemas/pharmacyPurchases.ts";
import { pinPharmacyContinuityLocation } from "../utilities/pharmacyCapability.ts";
import { allocateFinancialNoteNumber, indiaFinancialYear, sec34CreditNoteDeadline } from "../utilities/invoiceNumber.ts";
import { assertMandatoryRegistrationForCompliance, evaluateCompliancePolicy } from "../utilities/pharmacyCompliance.ts";
import { requireStockTransaction } from "../utilities/pharmacyInventory.ts";
import { getLocationTimezone, locationDateKey } from "../utilities/locationTime.ts";
import { resolveWholesaleTaxContext } from "../utilities/pharmacyWholesaleGst.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { CommandError, executeRecordedCommand } from "./CommandReceiptService.ts";
import { invoiceBalancePaise } from "./InvoicePaymentService.ts";
import { pharmacyRequestAllows } from "./PharmacyCapabilityService.ts";
import { enqueueEinvoiceOutboxJob } from "./PharmacyComplianceService.ts";
import { loadPharmacyIssuer } from "./PharmacyDocumentService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import { supplierPurchaseBalance } from "./PharmacySettlementService.ts";
import { assertAccountingDateOpen } from "./PharmacyAccountingPeriodService.ts";
import { recordSupplierNoteItcAdjustmentInTransaction } from "./PharmacyItcService.ts";

type Scope = Awaited<ReturnType<typeof purchaseScope>>;
const commandScope = (scope: Scope) => `pharmacy-financial-note:${scope.organizationId}:${scope.locationId}`;
const SUPPORTED_GST_RATES = new Set([0, 5, 12, 18, 28]);

function serializeFinancialNote(doc: any, compliance?: any) {
  return {
    id: String(doc._id),
    locationId: String(doc.locationId),
    partyId: String(doc.partyId),
    partyRole: doc.partyRole as FinancialNotePartyRole,
    noteKind: doc.noteKind as FinancialNoteKind,
    taxTreatment: doc.taxTreatment as FinancialNoteTaxTreatment,
    reasonCategory: doc.reasonCategory as FinancialNoteReasonCategory,
    noteNumber: doc.noteNumber,
    financialYear: doc.financialYear,
    issuedAt: new Date(doc.issuedAt).toISOString(),
    sourceDate: doc.sourceDate,
    currency: doc.currency || "INR",
    ...(doc.sourceInvoiceId ? { sourceInvoiceId: String(doc.sourceInvoiceId), sourceInvoiceNumber: doc.sourceInvoiceNumber } : {}),
    ...(doc.sourcePurchaseId ? { sourcePurchaseId: String(doc.sourcePurchaseId), sourceSupplierInvoiceNumber: doc.sourceSupplierInvoiceNumber } : {}),
    ...(doc.receivableInvoiceId ? { receivableInvoiceId: String(doc.receivableInvoiceId) } : {}),
    ...(doc.cashEventId ? { cashEventId: String(doc.cashEventId) } : {}),
    appliedPaise: doc.appliedPaise ?? 0,
    unallocatedPaise: doc.unallocatedPaise ?? 0,
    taxMode: doc.taxMode,
    gstRate: doc.gstRate,
    baseAmountPaise: doc.baseAmountPaise,
    cgstPaise: doc.cgstPaise ?? 0,
    sgstPaise: doc.sgstPaise ?? 0,
    utgstPaise: doc.utgstPaise ?? 0,
    igstPaise: doc.igstPaise ?? 0,
    totalPaise: doc.totalPaise,
    partyName: doc.partySnapshot?.name || "",
    reason: doc.reason,
    ...(doc.referenceNumber ? { referenceNumber: doc.referenceNumber } : {}),
    reviewReference: doc.reviewReference,
    ...(compliance
      ? {
          eInvoice: {
            applicable: Boolean(compliance.applicable),
            status: compliance.status,
            providerMode: compliance.providerMode,
            docType: compliance.docType,
            irn: compliance.irn,
            ackNo: compliance.ackNo,
            ackDt: compliance.ackDt,
            signedQrCode: compliance.signedQrCode,
            verificationStatus: compliance.verificationStatus,
            verificationMethod: compliance.verificationMethod,
            verifiedAt: compliance.verifiedAt,
            outcomeUncertain: Boolean(compliance.outcomeUncertain),
            errorMessage: compliance.errorMessage,
            cancelledAt: compliance.cancelledAt,
          },
        }
      : {}),
  };
}

export async function listFinancialNotes(req: FastifyRequest) {
  const query = object(req.query, ["locationId", "partyId", "partyRole", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, query.locationId);
  const partyRole = query.partyRole ? (String(query.partyRole) as FinancialNotePartyRole) : undefined;
  if (partyRole && !(FINANCIAL_NOTE_PARTY_ROLES as readonly string[]).includes(partyRole)) {
    throw new CommandError(400, "Invalid financial note party role");
  }
  if (partyRole === "supplier") {
    if (!(await pharmacyRequestAllows(req, "viewPurchases"))) {
      throw new CommandError(403, "Supplier financial access is required");
    }
  } else {
    const allowed =
      (await pharmacyRequestAllows(req, "viewSettlements")) ||
      (await pharmacyRequestAllows(req, "viewReturns")) ||
      (await pharmacyRequestAllows(req, "viewWholesale")) ||
      (await pharmacyRequestAllows(req, "sellWholesale")) ||
      (await pharmacyRequestAllows(req, "viewPurchases"));
    if (!allowed) throw new CommandError(403, "Financial ledger access is required");
  }

  const partyId = query.partyId ? identifier(query.partyId) : undefined;
  const rows = await PharmacyFinancialNote.find({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
    ...(partyId ? { partyId } : {}),
    ...(partyRole ? { partyRole } : {}),
  })
    .sort({ issuedAt: -1, _id: -1 })
    .limit(100)
    .lean();

  const noteIds = rows.map(r => r._id);
  const complianceRows = noteIds.length
    ? await PharmacyFinancialNoteCompliance.find({
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        financialNoteId: { $in: noteIds },
      }).lean()
    : [];
  const complianceByNoteId = new Map(complianceRows.map(c => [String(c.financialNoteId), c]));

  return {
    locationId: scope.locationId,
    items: rows.map(r => serializeFinancialNote(r, complianceByNoteId.get(String(r._id)))),
  };
}

export async function issueFinancialNote(req: FastifyRequest) {
  const body = object(req.body, [
    "locationId",
    "partyId",
    "partyRole",
    "noteKind",
    "taxTreatment",
    "reasonCategory",
    "sourceDate",
    "baseAmountPaise",
    "gstRate",
    "taxMode",
    "sourceInvoiceId",
    "sourcePurchaseId",
    "applyToSource",
    "referenceNumber",
    "reason",
    "reviewReference",
    "expectedPartyRevision",
    "expectedSourceRevision",
    "organizationId",
    "organization_id",
  ]);

  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) {
    throw new CommandError(428, "A stable Idempotency-Key is required to issue a financial debit/credit note");
  }

  const scope = await purchaseScope(req, body.locationId);
  const partyRole = String(body.partyRole || "") as FinancialNotePartyRole;
  const noteKind = String(body.noteKind || "") as FinancialNoteKind;
  const taxTreatment = String(body.taxTreatment || "commercial_no_gst") as FinancialNoteTaxTreatment;
  const reasonCategory = String(body.reasonCategory || "") as FinancialNoteReasonCategory;

  if (!(FINANCIAL_NOTE_PARTY_ROLES as readonly string[]).includes(partyRole)) {
    throw new CommandError(400, "Select customer or supplier party role");
  }
  if (!(FINANCIAL_NOTE_KINDS as readonly string[]).includes(noteKind)) {
    throw new CommandError(400, "Select credit_note or debit_note");
  }
  if (!(FINANCIAL_NOTE_TAX_TREATMENTS as readonly string[]).includes(taxTreatment)) {
    throw new CommandError(400, "Select commercial_no_gst or gst_adjusted tax treatment");
  }
  if (!(FINANCIAL_NOTE_REASONS as readonly string[]).includes(reasonCategory)) {
    throw new CommandError(400, "Select a valid reason category for this financial note");
  }

  if (partyRole === "supplier") {
    if (!(await pharmacyRequestAllows(req, "settle")) || !(await pharmacyRequestAllows(req, "viewPurchases"))) {
      throw new CommandError(403, "Settlement and supplier financial permissions are required");
    }
  } else {
    if (!(await pharmacyRequestAllows(req, "settle"))) {
      throw new CommandError(403, "Settlement permission is required to issue customer financial debit/credit notes");
    }
  }

  const partyId = identifier(body.partyId);
  const sourceDate = calendarDate(body.sourceDate);
  const baseAmountPaise = whole(body.baseAmountPaise, "base amount (paise)", Number.MAX_SAFE_INTEGER);
  if (baseAmountPaise < 1) {
    throw new CommandError(400, "Enter a positive base amount for the financial note");
  }
  const gstRateRaw = body.gstRate === undefined ? 0 : Number(body.gstRate);
  if (!Number.isFinite(gstRateRaw) || !SUPPORTED_GST_RATES.has(gstRateRaw)) {
    throw new CommandError(400, "GST slab must be 0, 5, 12, 18, or 28");
  }
  if (taxTreatment === "gst_adjusted" && gstRateRaw <= 0) {
    throw new CommandError(400, "GST-adjusted debit/credit notes require a positive GST rate (5%, 12%, 18%, or 28%)");
  }
  const sourceInvoiceId = body.sourceInvoiceId ? identifier(body.sourceInvoiceId) : undefined;
  const sourcePurchaseId = body.sourcePurchaseId ? identifier(body.sourcePurchaseId) : undefined;
  if (partyRole === "customer" && sourcePurchaseId) {
    throw new CommandError(400, "Customer financial notes cannot reference supplier purchases");
  }
  if (partyRole === "supplier" && sourceInvoiceId) {
    throw new CommandError(400, "Supplier financial notes cannot reference customer invoices");
  }
  if (partyRole === "customer" && taxTreatment === "gst_adjusted" && !sourceInvoiceId) {
    throw new CommandError(400, "GST Section 34 credit/debit notes require a linked customer tax invoice");
  }

  const applyToSource = body.applyToSource !== false;
  const reason = text(body.reason, "financial note reason", 3, 400).normalize("NFKC");
  const reviewReference = text(body.reviewReference, "review reference", 3, 200).normalize("NFKC");
  const referenceNumber =
    typeof body.referenceNumber === "string" && body.referenceNumber.trim()
      ? text(body.referenceNumber, "external document reference", 2, 120).normalize("NFKC")
      : undefined;
  const expectedPartyRevision =
    body.expectedPartyRevision === undefined ? undefined : whole(body.expectedPartyRevision, "party revision", Number.MAX_SAFE_INTEGER - 1);
  const expectedSourceRevision =
    body.expectedSourceRevision === undefined ? undefined : whole(body.expectedSourceRevision, "source revision", Number.MAX_SAFE_INTEGER - 1);

  const command = await executeRecordedCommand(
    commandScope(scope),
    key,
    {
      actorId: scope.actorId,
      partyId,
      partyRole,
      noteKind,
      taxTreatment,
      reasonCategory,
      sourceDate,
      baseAmountPaise,
      gstRate: gstRateRaw,
      sourceInvoiceId,
      sourcePurchaseId,
      applyToSource,
      referenceNumber,
      reason,
      reviewReference,
    },
    () =>
      withTransaction(async session => {
        requireStockTransaction(session);
        const issuedAt = new Date();
        const timezone = await getLocationTimezone(scope.locationId);
        const todayKey = locationDateKey(issuedAt, timezone);
        if (sourceDate > todayKey) {
          throw new CommandError(400, "Note source date cannot be in the future");
        }
        await assertAccountingDateOpen({ organizationId: scope.organizationId, locationId: scope.locationId, date: issuedAt, session, actorId: scope.actorId, reference: "financial_note_issue" });
        await assertAccountingDateOpen({ organizationId: scope.organizationId, locationId: scope.locationId, date: new Date(`${sourceDate}T12:00:00Z`), session, actorId: scope.actorId, reference: sourceDate });
        if (sourceDate > todayKey) {
          throw new CommandError(400, "Financial note date cannot be in the future");
        }

        const party = await PharmacyParty.findOneAndUpdate(
          {
            _id: partyId,
            organizationId: scope.organizationId,
            locationIds: scope.locationId,
            kinds: partyRole,
            archived: false,
            ...(expectedPartyRevision !== undefined ? { revision: expectedPartyRevision } : {}),
          },
          { $inc: { __v: 1 } },
          { session, returnDocument: "after", timestamps: false },
        );
        if (!party) {
          throw new CommandError(409, `Target ${partyRole} changed or was not found at this branch`);
        }

        const issuer = await loadPharmacyIssuer(scope.organizationId, scope.locationId, false, false);
        let preloadedSourceInvoice: any = null;
        if (partyRole === "customer" && sourceInvoiceId) {
          preloadedSourceInvoice = await Invoice.findOne({
            _id: sourceInvoiceId,
            kind: "pharmacy",
            organizationId: scope.organizationId,
            locationId: scope.locationId,
            "customerSnapshot.partyId": party._id,
            documentVersion: { $in: [2, 4, 5] },
            deletedAt: null,
          }).session(session);
          if (!preloadedSourceInvoice || preloadedSourceInvoice.currency !== "INR" || preloadedSourceInvoice.status === "cancelled") {
            throw new CommandError(404, "Linked customer invoice was not found or is cancelled");
          }
          if (expectedSourceRevision !== undefined && (preloadedSourceInvoice.paymentRevision ?? 0) !== expectedSourceRevision) {
            throw new CommandError(409, `Invoice ${preloadedSourceInvoice.invoiceNumber} changed; refresh customer ledger before issuing note`);
          }
        }
        if (taxTreatment === "gst_adjusted" && issuer.registration !== "regular") {
          throw new CommandError(409, `${issuer.registration === "composition" ? "Composition" : "Unregistered"} suppliers cannot issue GST-adjusted credit/debit notes; select Commercial (Non-GST)`);
        }
        if (taxTreatment === "gst_adjusted" && preloadedSourceInvoice?.taxDocument?.kind &&
            !["tax_invoice", "invoice_cum_bill_of_supply"].includes(preloadedSourceInvoice.taxDocument.kind)) {
          throw new CommandError(409, `Cannot issue a GST-adjusted note against non-tax document ${preloadedSourceInvoice.invoiceNumber} (${preloadedSourceInvoice.taxDocument.kind})`);
        }
        const partyState = preloadedSourceInvoice?.placeOfSupply || party.stateCode || issuer.stateCode || "27";
        const sourceCalcMode = preloadedSourceInvoice?.calculation?.taxMode;
        const authoritativeDefaultMode =
          sourceCalcMode === "igst"
            ? "igst"
            : sourceCalcMode === "utgst"
              ? "utgst"
              : sourceCalcMode === "sgst"
                ? "sgst"
                : issuer.stateCode && partyState
                  ? resolveWholesaleTaxContext({
                      sellerStateCode: issuer.stateCode,
                      sellerRegistration: issuer.registration,
                      buyerBillingStateCode: partyState,
                    }).taxMode
                  : "sgst";
        const requestedTaxMode = typeof body.taxMode === "string" ? body.taxMode : "";
        let taxMode: "cgst_sgst" | "cgst_utgst" | "igst" | "exempt" = "exempt";
        let gstRate = 0;
        let cgstPaise = 0;
        let sgstPaise = 0;
        let utgstPaise = 0;
        let igstPaise = 0;

        if (taxTreatment === "gst_adjusted") {
          gstRate = gstRateRaw;
          const authoritativeNoteMode = authoritativeDefaultMode === "igst" ? "igst" : authoritativeDefaultMode === "utgst" ? "cgst_utgst" : "cgst_sgst";
          if (preloadedSourceInvoice && requestedTaxMode && ["igst", "cgst_utgst", "cgst_sgst"].includes(requestedTaxMode) && requestedTaxMode !== authoritativeNoteMode) {
            throw new CommandError(409, `GST tax mode (${requestedTaxMode}) does not match linked invoice ${preloadedSourceInvoice.invoiceNumber} (${authoritativeNoteMode})`);
          }
          if (requestedTaxMode === "igst" || requestedTaxMode === "cgst_utgst" || requestedTaxMode === "cgst_sgst") {
            taxMode = requestedTaxMode;
          } else {
            taxMode = authoritativeNoteMode;
          }
          const rateBps = Math.round(gstRate * 100);
          if (taxMode === "igst") {
            igstPaise = Number((BigInt(baseAmountPaise) * BigInt(rateBps) + 5000n) / 10000n);
          } else {
            const half = Number((BigInt(baseAmountPaise) * BigInt(rateBps) + 10000n) / 20000n);
            cgstPaise = half;
            if (taxMode === "cgst_utgst") utgstPaise = half;
            else sgstPaise = half;
          }
        }
        const totalPaise = baseAmountPaise + cgstPaise + sgstPaise + utgstPaise + igstPaise;

        const numbering = await allocateFinancialNoteNumber(scope.locationId, noteKind, issuedAt);
        const noteId = new mongoose.Types.ObjectId();
        let sourceInvoiceNumber: string | undefined;
        let sourceSupplierInvoiceNumber: string | undefined;
        let receivableInvoiceId: mongoose.Types.ObjectId | undefined;
        let cashEventId: mongoose.Types.ObjectId | undefined;
        let appliedPaise = 0;
        let unallocatedPaise = totalPaise;

        if (partyRole === "customer") {
          const sourceInvoice: any = preloadedSourceInvoice;
          if (sourceInvoice) {
            if (noteKind === "credit_note" && taxTreatment === "gst_adjusted") {
              const sec34 = sec34CreditNoteDeadline(sourceInvoice.issuedAt);
              if (sec34.expired) {
                throw new CommandError(
                  409,
                  `Section 34(2) GST credit note deadline (${sec34.deadlineDate}) has passed for ${sourceInvoice.invoiceNumber}; select Commercial Credit Note (No GST adjustment) per Circular 92/11/2019.`,
                );
              }
            }
            sourceInvoiceNumber = sourceInvoice.invoiceNumber;
          }

          if (noteKind === "credit_note") {
            const allocRows: Array<{ invoiceId: string; amountPaise: number }> = [];
            if (sourceInvoice && applyToSource) {
              const srcBal = invoiceBalancePaise(sourceInvoice, true);
              appliedPaise = Math.min(totalPaise, srcBal.balancePaise);
              if (appliedPaise > 0) {
                sourceInvoice.creditAdjustedInPaise = (sourceInvoice.creditAdjustedInPaise ?? 0) + appliedPaise;
                sourceInvoice.paymentRevision = (sourceInvoice.paymentRevision ?? 0) + 1;
                const nextBal = srcBal.balancePaise - appliedPaise;
                sourceInvoice.balanceDue = nextBal / 100;
                sourceInvoice.status = nextBal === 0 ? "paid" : sourceInvoice.amountPaid > 0 ? "partially_paid" : "unpaid";
                await sourceInvoice.save({ session });
                allocRows.push({ invoiceId: String(sourceInvoice._id), amountPaise: appliedPaise });
              }
            }
            unallocatedPaise = totalPaise - appliedPaise;
            cashEventId = new mongoose.Types.ObjectId();
            const refText = referenceNumber || numbering.noteNumber;
            await createWithSession(
              PharmacyCashEvent,
              {
                _id: cashEventId,
                organizationId: scope.organizationId,
                locationId: scope.locationId,
                partyId: party._id,
                sourceInvoiceId: sourceInvoice?._id,
                financialNoteId: noteId,
                actorId: scope.actorId,
                kind: "customer_financial_credit",
                direction: "none",
                amountPaise: totalPaise,
                unallocatedAmountPaise: unallocatedPaise,
                paymentMethod: "credit_note",
                currency: "INR",
                referenceNumber: refText,
                normalizedReference: refText.toUpperCase().replace(/\s+/g, ""),
                financialYear: indiaFinancialYear(issuedAt).label,
                sourceDate,
                reviewReference,
                evidenceMode: "staff_confirmed_manual",
                operationKey: `${key}:fin-cr`,
                recordedAt: issuedAt,
                notes: reason,
                allocations: allocRows,
              },
              session,
            );
          } else {
            // Customer Debit Note creates a collectible receivable (Invoice documentVersion: 5)
            receivableInvoiceId = new mongoose.Types.ObjectId();
            appliedPaise = 0;
            unallocatedPaise = totalPaise;
            const termsDays = party.creditPolicy?.termsDays ?? null;
            const creditDueAt =
              typeof termsDays === "number" && termsDays > 0
                ? new Date(issuedAt.getTime() + termsDays * 86400000)
                : undefined;
            await createWithSession(
              Invoice,
              {
                _id: receivableInvoiceId,
                kind: "pharmacy",
                documentVersion: 5,
                financialNoteId: noteId,
                createdBy: scope.actorId,
                organizationId: scope.organizationId,
                locationId: scope.locationId,
                currency: "INR",
                customerSnapshot: {
                  anonymous: false,
                  partyId: party._id,
                  revision: party.revision,
                  name: party.name,
                  address: party.address,
                  phone: party.phone,
                },
                invoiceNumber: numbering.noteNumber,
                numberingVersion: 1,
                financialYear: numbering.financialYear,
                invoiceSeries: numbering.noteSeries,
                issuedAt,
                ...(creditDueAt ? { creditDueAt } : {}),
                items: [],
                subtotal: baseAmountPaise / 100,
                taxableAmount: taxTreatment === "gst_adjusted" ? baseAmountPaise / 100 : 0,
                tax: (totalPaise - baseAmountPaise) / 100,
                discount: 0,
                totalAmount: totalPaise / 100,
                cgstTotal: cgstPaise / 100,
                sgstTotal: sgstPaise / 100,
                utgstTotal: utgstPaise / 100,
                igstTotal: igstPaise / 100,
                amountPaid: 0,
                balanceDue: totalPaise / 100,
                status: "unpaid",
                supplierGstin: issuer.gstin,
                customerGstin: party.gstin,
                placeOfSupply: sourceInvoice?.placeOfSupply || party.stateCode || issuer.stateCode,
                isInterstate: taxMode === "igst",
                notes: `Financial debit note (${reasonCategory}): ${reason}`,
              },
              session,
            );
          }
        } else {
          // Supplier financial credit / debit note
          let purchase: any = null;
          if (sourcePurchaseId) {
            purchase = await PharmacyPurchase.findOne({
              _id: sourcePurchaseId,
              organizationId: scope.organizationId,
              locationId: scope.locationId,
              supplierId: party._id,
              status: "posted",
            }).session(session);
            if (!purchase) {
              throw new CommandError(404, "Linked supplier purchase bill was not found at this branch");
            }
            if (expectedSourceRevision !== undefined && purchase.settlementRevision !== expectedSourceRevision) {
              throw new CommandError(409, `Supplier bill ${purchase.supplierInvoiceNumber} changed; refresh supplier statement before recording note`);
            }
            sourceSupplierInvoiceNumber = purchase.supplierInvoiceNumber;
          }

          if (noteKind === "credit_note" && purchase && applyToSource) {
            const currentBal = await supplierPurchaseBalance(purchase, scope, session);
            appliedPaise = Math.min(totalPaise, currentBal.duePaise);
            unallocatedPaise = totalPaise - appliedPaise;
            if (appliedPaise > 0) {
              purchase.settlementRevision += 1;
              await purchase.save({ session });
              cashEventId = new mongoose.Types.ObjectId();
              const refText = referenceNumber || numbering.noteNumber;
              await createWithSession(
                PharmacyCashEvent,
                {
                  _id: cashEventId,
                  organizationId: scope.organizationId,
                  locationId: scope.locationId,
                  partyId: party._id,
                  financialNoteId: noteId,
                  actorId: scope.actorId,
                  kind: "supplier_credit",
                  direction: "none",
                  amountPaise: appliedPaise,
                  unallocatedAmountPaise: 0,
                  paymentMethod: "none",
                  currency: "INR",
                  referenceNumber: refText,
                  normalizedReference: refText.toUpperCase().replace(/\s+/g, ""),
                  financialYear: indiaFinancialYear(issuedAt).label,
                  sourceDate,
                  reviewReference,
                  evidenceMode: "staff_confirmed_manual",
                  operationKey: `${key}:sup-fin-cr`,
                  recordedAt: issuedAt,
                  notes: reason,
                  allocations: [{ purchaseId: purchase._id, financialNoteId: noteId, amountPaise: appliedPaise }],
                },
                session,
              );
            }
          }
          if (taxTreatment === "gst_adjusted" && issuer.registration === "regular" && (cgstPaise + sgstPaise + utgstPaise + igstPaise) > 0) {
            await recordSupplierNoteItcAdjustmentInTransaction(
              {
                organizationId: scope.organizationId,
                locationId: scope.locationId,
                actorId: scope.actorId,
                financialNoteId: noteId,
                noteKind,
                supplierId: party._id,
                supplierGstin: party.gstin || undefined,
                noteNumber: numbering.noteNumber,
                invoiceDate: sourceDate,
                relatedPurchaseId: purchase?._id,
                taxablePaise: baseAmountPaise,
                cgstPaise,
                sgstPaise,
                utgstPaise,
                igstPaise,
                reason,
              },
              session,
            );
          }
        }

        await createWithSession(
          PharmacyFinancialNote,
          {
            _id: noteId,
            organizationId: scope.organizationId,
            locationId: scope.locationId,
            partyId: party._id,
            actorId: scope.actorId,
            partyRole,
            noteKind,
            taxTreatment,
            reasonCategory,
            noteNumber: numbering.noteNumber,
            financialYear: numbering.financialYear,
            noteSeries: numbering.noteSeries,
            issuedAt,
            sourceDate,
            currency: "INR",
            ...(sourceInvoiceId ? { sourceInvoiceId, sourceInvoiceNumber } : {}),
            ...(sourcePurchaseId ? { sourcePurchaseId, sourceSupplierInvoiceNumber } : {}),
            ...(receivableInvoiceId ? { receivableInvoiceId } : {}),
            ...(cashEventId ? { cashEventId } : {}),
            appliedPaise,
            unallocatedPaise,
            taxMode,
            gstRate,
            baseAmountPaise,
            cgstPaise,
            sgstPaise,
            utgstPaise,
            igstPaise,
            totalPaise,
            partySnapshot: {
              name: party.name,
              ...(party.gstin ? { gstin: party.gstin } : {}),
              ...(party.stateCode ? { stateCode: party.stateCode } : {}),
            },
            reason,
            ...(referenceNumber ? { referenceNumber } : {}),
            reviewReference,
            operationKey: key,
          },
          session,
        );

        if (partyRole === "customer" && taxTreatment === "gst_adjusted") {
          const sellerProfile = await PharmacyTaxProfile.findOne({ organizationId: scope.organizationId, locationId: scope.locationId })
            .session(session)
            .lean();
          const fnCompliancePolicy = sellerProfile
            ? evaluateCompliancePolicy({
                sellerProfile,
                documentKind: noteKind,
                invoiceType: preloadedSourceInvoice?.invoiceType || "B2B",
                buyerGstRegistration: party.gstRegistration,
                buyerGstin: party.gstin || undefined,
                isInterstate: taxMode === "igst",
                isCommercialNote: false,
                lines: [{ gstRate, taxTreatment: "taxable", grossAmountPaise: totalPaise }],
              })
            : null;
          if (fnCompliancePolicy?.eInvoiceApplicable && fnCompliancePolicy.eInvoiceMode === "blocked") {
            throw new CommandError(
              409,
              "GST-adjusted financial credit/debit note issuance is blocked because mandatory e-Invoicing is enabled without a connected GSP gateway or manual portal mode.",
            );
          }
          const fnApplicable = Boolean(fnCompliancePolicy?.eInvoiceApplicable);
          if (fnApplicable && sellerProfile) {
            assertMandatoryRegistrationForCompliance({
              sellerProfile,
              buyerSnapshot: {
                name: party.name,
                address: preloadedSourceInvoice?.taxDocument?.recipient?.address || party.address,
                pincode: preloadedSourceInvoice?.taxDocument?.recipient?.pincode || party.pincode || undefined,
                stateCode: preloadedSourceInvoice?.taxDocument?.recipient?.stateCode || party.stateCode || undefined,
                gstin: preloadedSourceInvoice?.customerGstin || party.gstin || undefined,
              },
              documentNumber: numbering.noteNumber,
              invoiceType: preloadedSourceInvoice?.invoiceType || "B2B",
              requireEinvoiceFields: true,
              requireEwbPinFields: false,
            });
          }
          const fnMode = fnCompliancePolicy?.eInvoiceMode === "gsp_api" ? "gsp_api" : "manual_portal";
          await createWithSession(
            PharmacyFinancialNoteCompliance,
            {
              organizationId: scope.organizationId,
              locationId: scope.locationId,
              financialNoteId: noteId,
              ...(sourceInvoiceId ? { sourceInvoiceId } : {}),
              noteNumber: numbering.noteNumber,
              docType: noteKind === "debit_note" ? "DBN" : "CRN",
              applicable: fnApplicable,
              status: !fnApplicable ? "not_applicable" : fnMode === "gsp_api" ? "pending_irp" : "pending_manual",
              ...(fnApplicable ? { providerMode: fnMode } : {}),
              updatedBy: scope.actorId,
            },
            session,
          );
          if (fnApplicable && fnMode === "gsp_api") {
            await enqueueEinvoiceOutboxJob({
              organizationId: scope.organizationId,
              locationId: scope.locationId,
              targetKind: "financial_note",
              targetId: String(noteId),
              actorId: scope.actorId,
              requestKey: key,
              session,
            });
          }
        }

        await createWithSession(
          AuditLog,
          {
            organizationId: scope.organizationId,
            userId: scope.actorId,
            action: "PHARMACY_FINANCIAL_NOTE_ISSUED",
            category: "BILLING",
            targetModel: "PharmacyFinancialNote",
            targetId: noteId,
            details: {
              noteNumber: numbering.noteNumber,
              partyRole,
              noteKind,
              taxTreatment,
              reasonCategory,
              baseAmountPaise,
              totalPaise,
              appliedPaise,
              unallocatedPaise,
              sourceInvoiceId,
              sourcePurchaseId,
              receivableInvoiceId,
            },
          },
          session,
        );
        await pinPharmacyContinuityLocation(scope.locationId, session);
        return String(noteId);
      }),
    { writeConcern: { w: "majority" } },
  );

  const [saved, savedCompliance] = await Promise.all([
    PharmacyFinancialNote.findOne({
      _id: command.resultId,
      organizationId: scope.organizationId,
      locationId: scope.locationId,
    }).lean(),
    PharmacyFinancialNoteCompliance.findOne({
      financialNoteId: command.resultId,
      organizationId: scope.organizationId,
      locationId: scope.locationId,
    }).lean(),
  ]);
  if (!saved) {
    throw new CommandError(409, "Committed financial note is not visible; refresh before retrying");
  }
  return { ...serializeFinancialNote(saved, savedCompliance), replayed: command.replayed };
}
