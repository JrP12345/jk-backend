import { object, identifier, text, whole, calendarDate } from "./pharmacyPurchases.ts";
import { CommandError } from "../services/CommandReceiptService.ts";

export type SettlementKind =
  | "supplier_credit"
  | "supplier_payment"
  | "supplier_refund"
  | "customer_refund"
  | "customer_receipt"
  | "customer_advance"
  | "customer_advance_adjustment"
  | "customer_credit_allocation"
  | "customer_pdc";

export const CUSTOMER_MONEY_METHODS = ["cash", "upi", "card", "bank", "neft_rtgs", "cheque"] as const;
export type CustomerMoneyMethod = (typeof CUSTOMER_MONEY_METHODS)[number];

export interface SettlementInput {
  locationId: string;
  amountPaise: number;
  paymentMethod: "none" | CustomerMoneyMethod | "advance" | "credit_note";
  referenceNumber: string;
  normalizedReference: string;
  reviewReference: string;
  manualConfirmed: boolean;
  invoiceId?: string;
  expectedPaymentRevision?: number;
  expectedRefundPayablePaise?: number;
  supplierId?: string;
  customerId?: string;
  creditNoteId?: string;
  financialNoteId?: string;
  sourceDate?: string;
  chequeDate?: string;
  bankName?: string;
  saveRemainderAsAdvance?: boolean;
  allocations: Array<{
    purchaseId?: string;
    purchaseReturnId?: string;
    financialNoteId?: string;
    openingBalanceId?: string;
    invoiceId?: string;
    amountPaise: number;
    expectedSettlementRevision: number;
  }>;
}

export function settlementInput(raw: unknown, kind: SettlementKind): SettlementInput {
  const isRefund = kind === "customer_refund";
  const isSupplierCredit = kind === "supplier_credit";
  const isSupplier = isSupplierCredit || kind === "supplier_payment" || kind === "supplier_refund";
  const isCustomerLedger = !isRefund && !isSupplier;

  const allowedKeys = [
    "locationId",
    "amountPaise",
    "paymentMethod",
    "referenceNumber",
    "reviewReference",
    "manualConfirmed",
    "allocations",
    "organizationId",
    "organization_id",
    ...(isRefund ? ["invoiceId", "expectedPaymentRevision", "expectedRefundPayablePaise"] : []),
    ...(isSupplier ? ["supplierId", ...(isSupplierCredit ? ["sourceDate"] : [])] : []),
    ...(isCustomerLedger
      ? [
          "customerId",
          ...(kind === "customer_receipt" || kind === "customer_pdc" ? ["chequeDate", "bankName", "saveRemainderAsAdvance"] : []),
          ...(kind === "customer_advance" ? ["chequeDate", "bankName"] : []),
          ...(kind === "customer_credit_allocation" ? ["creditNoteId", "financialNoteId"] : []),
        ]
      : []),
  ];

  const body = object(raw, allowedKeys);
  const amountPaise = whole(body.amountPaise, "confirmed amount");
  if (!amountPaise || body.manualConfirmed !== true) {
    throw new CommandError(400, "Confirm actual settlement amount and manual verification");
  }

  let paymentMethod: SettlementInput["paymentMethod"];
  if (isSupplierCredit) {
    if (body.paymentMethod !== undefined && body.paymentMethod !== "none") {
      throw new CommandError(400, "Supplier credit evidence does not use a payment method");
    }
    paymentMethod = "none";
  } else if (kind === "customer_advance_adjustment") {
    if (body.paymentMethod !== undefined && body.paymentMethod !== "advance") {
      throw new CommandError(400, "Advance adjustments use advance payment method");
    }
    paymentMethod = "advance";
  } else if (kind === "customer_credit_allocation") {
    if (body.paymentMethod !== undefined && body.paymentMethod !== "credit_note") {
      throw new CommandError(400, "Credit note allocations use credit_note method");
    }
    paymentMethod = "credit_note";
  } else if (kind === "customer_pdc") {
    if (body.paymentMethod !== undefined && body.paymentMethod !== "cheque") {
      throw new CommandError(400, "Post-dated cheques must use cheque payment method");
    }
    paymentMethod = "cheque";
  } else if (isCustomerLedger) {
    if (!(CUSTOMER_MONEY_METHODS as readonly string[]).includes(body.paymentMethod)) {
      throw new CommandError(400, "Select cash, UPI, card, bank, NEFT/RTGS, or cheque payment method");
    }
    paymentMethod = body.paymentMethod as CustomerMoneyMethod;
  } else {
    if (!["cash", "upi", "card", "bank"].includes(body.paymentMethod)) {
      throw new CommandError(400, "Confirm actual money movement method");
    }
    paymentMethod = body.paymentMethod as "cash" | "upi" | "card" | "bank";
  }

  const rawRef =
    paymentMethod === "cash" && (body.referenceNumber === undefined || !String(body.referenceNumber).trim()) && isCustomerLedger
      ? `CASH-${Date.now()}`
      : body.referenceNumber;
  const referenceNumber = text(rawRef, "actual document/payment reference", 3, 200).normalize("NFKC");
  const normalizedReference = referenceNumber.toUpperCase().replace(/\s+/g, "");
  if (/[\p{Cc}\p{Cf}]/u.test(referenceNumber)) {
    throw new CommandError(400, "Reference cannot contain hidden format/control characters");
  }

  const common = {
    locationId: identifier(body.locationId),
    amountPaise,
    paymentMethod,
    referenceNumber,
    normalizedReference,
    reviewReference: text(body.reviewReference, "actual settlement review", 3, 200),
    manualConfirmed: true,
  };

  if (isRefund) {
    if (body.allocations !== undefined) throw new CommandError(400, "Customer refund source is its exact invoice");
    return {
      ...common,
      invoiceId: identifier(body.invoiceId),
      expectedPaymentRevision: whole(body.expectedPaymentRevision, "payment revision", Number.MAX_SAFE_INTEGER - 1),
      expectedRefundPayablePaise: whole(body.expectedRefundPayablePaise, "refund payable"),
      allocations: [],
    };
  }

  if (isSupplier) {
    if (!Array.isArray(body.allocations) || !body.allocations.length || body.allocations.length > 100) {
      throw new CommandError(400, "Allocate the actual amount to 1 to 100 supplier sources");
    }
    const seenKeys = new Set<string>();
    const allocations = body.allocations.map((rawLine: unknown) => {
      const line = object(rawLine, [
        ...(isSupplierCredit ? ["purchaseReturnId", "financialNoteId", "purchaseId", "openingBalanceId"] : ["purchaseId", "openingBalanceId"]),
        "amountPaise",
        "expectedSettlementRevision",
      ]);
      const targetKey = line.openingBalanceId !== undefined
        ? "openingBalanceId"
        : line.purchaseId !== undefined
          ? "purchaseId"
          : null;
      const creditDocKey = isSupplierCredit
        ? line.purchaseReturnId !== undefined
          ? "purchaseReturnId"
          : line.financialNoteId !== undefined
            ? "financialNoteId"
            : null
        : null;
      if (isSupplierCredit) {
        if (!creditDocKey && targetKey !== "openingBalanceId") {
          throw new CommandError(400, "Select a supplier return, financial note, or opening balance source");
        }
        if (creditDocKey && line.openingBalanceId !== undefined) {
          throw new CommandError(400, "Specify a target supplier bill (purchaseId), not openingBalanceId, for return/financial note claims");
        }
      } else {
        const chosenCount = (line.openingBalanceId !== undefined ? 1 : 0) + (line.purchaseId !== undefined ? 1 : 0);
        if (chosenCount !== 1) {
          throw new CommandError(400, "Select exactly one purchase or opening balance source");
        }
      }
      const primaryId = identifier(line.purchaseReturnId ?? line.financialNoteId ?? line.openingBalanceId ?? line.purchaseId);
      const targetPurchaseId = isSupplierCredit && line.purchaseId !== undefined ? identifier(line.purchaseId) : undefined;
      const dedupeKey = `${primaryId}:${targetPurchaseId || ""}`;
      const lineAmount = whole(line.amountPaise, "allocated amount");
      if (!lineAmount || seenKeys.has(dedupeKey)) throw new CommandError(400, "Use distinct source allocations and positive amounts");
      seenKeys.add(dedupeKey);
      return {
        ...(line.openingBalanceId !== undefined
          ? { openingBalanceId: primaryId }
          : isSupplierCredit && line.financialNoteId !== undefined
            ? { financialNoteId: primaryId, ...(targetPurchaseId ? { purchaseId: targetPurchaseId } : {}) }
            : isSupplierCredit && line.purchaseReturnId !== undefined
              ? { purchaseReturnId: primaryId, ...(targetPurchaseId ? { purchaseId: targetPurchaseId } : {}) }
              : { purchaseId: primaryId }),
        amountPaise: lineAmount,
        expectedSettlementRevision: whole(line.expectedSettlementRevision, "settlement revision", Number.MAX_SAFE_INTEGER - 1),
      };
    });
    if (allocations.reduce((sum: bigint, row: { amountPaise: number }) => sum + BigInt(row.amountPaise), 0n) !== BigInt(amountPaise)) {
      throw new CommandError(400, "Supplier allocations must sum to the actual amount");
    }
    return { ...common, supplierId: identifier(body.supplierId), allocations, ...(isSupplierCredit ? { sourceDate: calendarDate(body.sourceDate) } : {}) };
  }

  // Wholesale / Customer ledger settlements (receipts, advances, advance adjustments, credit-note allocations, PDCs)
  const customerId = identifier(body.customerId);
  const chequeDate =
    body.chequeDate !== undefined && String(body.chequeDate).trim()
      ? calendarDate(body.chequeDate)
      : undefined;
  if ((paymentMethod === "cheque" || kind === "customer_pdc") && !chequeDate) {
    throw new CommandError(400, "Cheque / post-dated cheque settlements require a valid cheque date (YYYY-MM-DD)");
  }
  const bankName =
    body.bankName !== undefined && String(body.bankName).trim()
      ? text(body.bankName, "bank name", 2, 120)
      : undefined;
  const saveRemainderAsAdvance = Boolean(body.saveRemainderAsAdvance);
  const rawAllocations = body.allocations === undefined ? [] : body.allocations;
  if (!Array.isArray(rawAllocations) || rawAllocations.length > 100) {
    throw new CommandError(400, "Allocate to up to 100 distinct invoices");
  }

  if (kind === "customer_advance") {
    if (rawAllocations.length > 0) throw new CommandError(400, "Customer advances cannot include invoice allocations");
    return {
      ...common,
      customerId,
      ...(chequeDate ? { chequeDate } : {}),
      ...(bankName ? { bankName } : {}),
      allocations: [],
    };
  }

  const seenInvoices = new Set<string>();
  const allocations = rawAllocations.map((rawLine: unknown) => {
    const line = object(rawLine, ["invoiceId", "amountPaise", "expectedPaymentRevision"]);
    const invoiceId = identifier(line.invoiceId);
    const lineAmount = whole(line.amountPaise, "allocated invoice amount");
    if (!lineAmount || seenInvoices.has(invoiceId)) {
      throw new CommandError(400, "Invoice allocations require distinct invoices and positive whole amounts");
    }
    seenInvoices.add(invoiceId);
    return {
      invoiceId,
      amountPaise: lineAmount,
      expectedSettlementRevision:
        kind === "customer_pdc" && line.expectedPaymentRevision === undefined
          ? 0
          : whole(line.expectedPaymentRevision, "invoice payment revision", Number.MAX_SAFE_INTEGER - 1),
    };
  });

  const allocatedSum = allocations.reduce((sum: bigint, row) => sum + BigInt(row.amountPaise), 0n);
  if (kind === "customer_advance_adjustment" || kind === "customer_credit_allocation") {
    if (!allocations.length || allocatedSum !== BigInt(amountPaise)) {
      throw new CommandError(400, "Adjustments and credit-note allocations must match the exact sum allocated across invoices");
    }
  } else if (kind === "customer_receipt") {
    if (allocatedSum > BigInt(amountPaise)) {
      throw new CommandError(400, "Allocated invoice amounts exceed total receipt amount");
    }
    if (!allocations.length && !saveRemainderAsAdvance) {
      throw new CommandError(400, "Select at least one invoice allocation or enable saving remainder as advance");
    }
    if (allocatedSum < BigInt(amountPaise) && !saveRemainderAsAdvance) {
      throw new CommandError(400, "Allocated invoice amounts must match receipt total unless saving excess as customer advance");
    }
  } else if (kind === "customer_pdc") {
    if (allocatedSum > BigInt(amountPaise)) {
      throw new CommandError(400, "Intended PDC invoice allocations exceed cheque amount");
    }
  }

  let creditNoteId: string | undefined;
  let financialNoteId: string | undefined;
  if (kind === "customer_credit_allocation") {
    const hasCn = body.creditNoteId !== undefined;
    const hasFn = body.financialNoteId !== undefined;
    if (hasCn === hasFn) {
      throw new CommandError(400, "Select either a return credit note or a financial credit note to allocate");
    }
    creditNoteId = hasCn ? identifier(body.creditNoteId) : undefined;
    financialNoteId = hasFn ? identifier(body.financialNoteId) : undefined;
  }

  return {
    ...common,
    customerId,
    ...(creditNoteId ? { creditNoteId } : {}),
    ...(financialNoteId ? { financialNoteId } : {}),
    ...(chequeDate ? { chequeDate } : {}),
    ...(bankName ? { bankName } : {}),
    ...(saveRemainderAsAdvance ? { saveRemainderAsAdvance: true } : {}),
    allocations,
  };
}

export function pdcResolutionInput(raw: unknown, action: "clear" | "bounce") {
  const body = object(raw, [
    "locationId",
    "manualConfirmed",
    "reviewReference",
    ...(action === "clear" ? ["clearanceReference", "allocations", "excessToAdvance"] : ["bounceReason"]),
    "organizationId",
    "organization_id",
  ]);
  if (body.manualConfirmed !== true) {
    throw new CommandError(400, "Explicit manual confirmation is required to update cheque status");
  }
  const locationId = identifier(body.locationId);
  const reviewReference = text(body.reviewReference, "review reference", 3, 200);
  if (action === "bounce") {
    return {
      locationId,
      reviewReference,
      bounceReason: text(body.bounceReason, "cheque bounce reason", 3, 300),
    };
  }
  const clearanceReference = text(body.clearanceReference, "bank clearance reference", 3, 200).normalize("NFKC");
  let allocations: Array<{ invoiceId: string; amountPaise: number; expectedPaymentRevision?: number }> | undefined;
  if (body.allocations !== undefined) {
    if (!Array.isArray(body.allocations) || body.allocations.length > 100) {
      throw new CommandError(400, "Provide valid invoice allocations for PDC clearance");
    }
    const seen = new Set<string>();
    allocations = body.allocations.map((rawLine: unknown) => {
      const row = object(rawLine, ["invoiceId", "amountPaise", "expectedPaymentRevision"]);
      const invoiceId = identifier(row.invoiceId);
      const amountPaise = whole(row.amountPaise, "allocated amount");
      if (!amountPaise || seen.has(invoiceId)) {
        throw new CommandError(400, "Cleared PDC allocations require distinct invoices and positive amounts");
      }
      seen.add(invoiceId);
      return {
        invoiceId,
        amountPaise,
        ...(row.expectedPaymentRevision !== undefined
          ? { expectedPaymentRevision: whole(row.expectedPaymentRevision, "payment revision", Number.MAX_SAFE_INTEGER - 1) }
          : {}),
      };
    });
  }
  return {
    locationId,
    reviewReference,
    clearanceReference,
    excessToAdvance: Boolean(body.excessToAdvance),
    ...(allocations ? { allocations } : {}),
  };
}
