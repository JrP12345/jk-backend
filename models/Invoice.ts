import mongoose, { Schema } from "mongoose";
import { documentBudget } from "../utilities/documentBudget.ts";
import { auditPlugin } from "../utilities/auditPlugin.ts";
import { tenantPlugin } from "../utilities/tenantPlugin.ts";
import { Organization } from "./Organization.ts";
import { Location } from "./Location.ts";
import { pharmacyDocumentSchema, pharmacyTaxAmounts } from "./pharmacyDocumentSchema.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { pharmacyCalculationSchema } from "./pharmacyCalculationSchema.ts";
import { validateRetailInvoice } from "../utilities/pharmacyInvoice.ts";
import { validPharmacyInvoiceNumber } from "../utilities/pharmacyInvoiceNumberFormat.ts";

const InvoiceItemSchema = new Schema({
  ...pharmacyTaxAmounts,
  taxTreatment: String,
  unitCode: String,
  manufacturer: String,
  priceBasis: String,
  tradeDiscountBps: { type: Number, default: 0 },
  lineDiscountPaise: { type: Number, default: 0 },
  packs: { type: Number, min: 0, validate: Number.isSafeInteger },
  looseUnits: { type: Number, min: 0, validate: Number.isSafeInteger },
  billedQuantity: { type: Number, min: 1, validate: Number.isSafeInteger },
  freePacks: { type: Number, min: 0, validate: Number.isSafeInteger },
  freeLooseUnits: { type: Number, min: 0, validate: Number.isSafeInteger },
  freeQuantity: { type: Number, min: 0, validate: Number.isSafeInteger },
  billedRateNumeratorPaise: { type: Number, min: 0, validate: Number.isSafeInteger },
  billedRateDenominatorUnits: { type: Number, min: 1, validate: Number.isSafeInteger },
  scheme: {
    type: new Schema({
      mode: { type: String, enum: ["none", "manual", "preset", "configured"], required: true },
      label: { type: String, maxlength: 40 },
      buyQuantity: { type: Number, min: 1, validate: Number.isSafeInteger },
      freeQuantity: { type: Number, min: 1, validate: Number.isSafeInteger },
      unit: { type: String, enum: ["base", "pack"] },
    }, { _id: false }),
    default: undefined,
  },
  pharmacyDispenseId: { type: Schema.Types.ObjectId, ref: "PharmacyDispense" },
  pharmacyDispenseLineId: { type: Schema.Types.ObjectId },
  calculationLineId: String,
  serviceCatalogId: { type: Schema.Types.ObjectId, ref: "ServiceCatalog" },
  description: { type: String, required: true },
  amount: { type: Number, required: true }, // Base unit price
  quantity: { type: Number, required: true, default: 1 },
  hsnSacCode: { type: String, default: "999312" },
  gstRate: { type: Number, default: 0 },
  cgstAmount: { type: Number, default: 0 },
  sgstAmount: { type: Number, default: 0 },
  utgstAmount: { type: Number, default: 0 },
  igstAmount: { type: Number, default: 0 },
  totalItemAmount: { type: Number }
});

const InvoiceSchema = new Schema({
  kind: { type: String, enum: ["clinical", "pharmacy"], default: "clinical", required: true },
  createdBy: { type: Schema.Types.ObjectId, ref: "User" },
  creditAtIssuePaise: { type: Number, min: 0, validate: Number.isSafeInteger },
  creditOverride: {
    type: new Schema({
      reference: { type: String, required: true, maxlength: 200 },
      reason: { type: String, maxlength: 500 },
      approvedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
      approvedAt: { type: Date, required: true },
      limitPaise: { type: Number, min: 0, validate: Number.isSafeInteger },
      outstandingBeforePaise: { type: Number, min: 0, validate: Number.isSafeInteger },
      overdueCountAtIssue: { type: Number, min: 0, validate: Number.isSafeInteger },
    }, { _id: false }),
    default: undefined,
  },
  customerSnapshot: { type: new Schema({ anonymous: { type: Boolean, required: true }, partyId: Schema.Types.ObjectId, revision: Number, name: String, address: String, phone: String }, { _id: false }), default: undefined },
  openingBalanceId: { type: Schema.Types.ObjectId },
  openingBalanceSnapshot: { type: new Schema({ amountPaise: { type: Number, min: 1, required: true, validate: Number.isSafeInteger }, sourceDate: { type: String, required: true }, sourceReference: { type: String, required: true }, reviewReference: { type: String, required: true },
    issuer: { legalName: { type: String, required: true }, address: { type: String, required: true }, drugLicenceNumbers: [String] },
  }, { _id: false }), default: undefined },
  financialNoteId: { type: Schema.Types.ObjectId, ref: "PharmacyFinancialNote" },
  calculation: { type: pharmacyCalculationSchema },
  invoiceNumber: { type: String, required: true },
  generationKey: { type: String },
  clinicalChargeVersion: { type: Number },
  supplementForInvoiceId: { type: Schema.Types.ObjectId, ref: "Invoice" },
  issuedAt: { type: Date },
  documentVersion: { type: Number },
  numberingVersion: { type: Number },
  financialYear: { type: String },
  invoiceSeries: { type: String },
  numberingSnapshot: { type: new Schema({ version: { type: Number, enum: [1], required: true }, prefixTemplate: { type: String, required: true }, prefix: { type: String, required: true },
    digits: { type: Number, required: true }, sequence: { type: Number, required: true }, resetPolicy: { type: String, enum: ["continuous", "financial_year"], required: true }, configurationRevision: { type: Number, required: true } }, { _id: false }), default: undefined },
  taxDocument: { type: pharmacyDocumentSchema },
  internationalTaxSnapshot: {
    type: new Schema(
      {
        countryCode: { type: String, required: true },
        currency: { type: String, required: true },
        minorUnitExponent: { type: Number, required: true },
        regime: { type: String, required: true },
        taxRegistrationId: { type: String },
        netMinorUnits: { type: Number, required: true },
        taxMinorUnits: { type: Number, required: true },
        roundingAdjustmentMinor: { type: Number, default: 0 },
        grossMinorUnits: { type: Number, required: true },
        breakdown: {
          type: [new Schema({ label: String, amountMinorUnits: Number }, { _id: false })],
          default: [],
        },
      },
      { _id: false },
    ),
    default: undefined,
  },
  organizationId: { type: Schema.Types.ObjectId, ref: "Organization" },
  currency: { type: String, enum: ["INR", "USD", "CAD", "GBP", "AED", "EUR"] },
  patientId: { type: Schema.Types.ObjectId, ref: "Patient", required: function (this: { kind?: string }): boolean { return this.kind !== "pharmacy"; }, index: true },
  appointmentId: { type: Schema.Types.ObjectId, ref: "Appointment", index: true },
  encounterId: { type: Schema.Types.ObjectId, ref: "Encounter", index: true },
  locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
  doctorId: { type: Schema.Types.ObjectId, ref: "User", required: function (this: { kind?: string }): boolean { return this.kind !== "pharmacy"; }, index: true },

  items: [InvoiceItemSchema],
  pharmacyDispenseLineIds: { type: [Schema.Types.ObjectId], default: undefined },
  subtotal: { type: Number, required: true },
  taxableAmount: { type: Number, default: 0 },
  tax: { type: Number, default: 0 }, // Combined tax total
  discount: { type: Number, default: 0 },
  totalAmount: { type: Number, required: true },

  // GST Compliance Fields
  supplierGstin: { type: String, trim: true },
  customerGstin: { type: String, trim: true },
  invoiceType: {
    type: String,
    enum: ["B2C", "B2B", "SEZ", "EXPORT"],
    default: "B2C"
  },
  placeOfSupply: { type: String, trim: true },
  isInterstate: { type: Boolean, default: false },
  cgstTotal: { type: Number, default: 0 },
  sgstTotal: { type: Number, default: 0 },
  utgstTotal: { type: Number, default: 0 },
  igstTotal: { type: Number, default: 0 },

  // Phase 3 e-Invoice, E-Way Bill, and Dispatch Compliance fields
  deliveryChallanId: { type: Schema.Types.ObjectId, ref: "PharmacyDeliveryChallan", default: undefined },
  isInterBranchTransfer: { type: Boolean, default: undefined },
  transferId: { type: Schema.Types.ObjectId, ref: "PharmacyTransfer", default: undefined },
  deliveryChallanNumber: { type: String, trim: true },
  eInvoiceIrn: { type: String, trim: true },
  eInvoiceQrCode: { type: String, trim: true },
  eInvoice: {
    type: new Schema({
      applicable: { type: Boolean, default: false },
      status: {
        type: String,
        enum: ["not_applicable", "pending_irp", "pending_manual", "reconciliation_required", "irn_generated", "failed", "cancelled"],
        default: "not_applicable",
      },
      providerMode: { type: String, enum: ["blocked", "manual_portal", "gsp_api"] },
      gatewayEnvironment: { type: String, enum: ["sandbox", "production"] },
      irn: { type: String, trim: true },
      ackNo: { type: String, trim: true },
      ackDt: { type: String, trim: true },
      signedQrCode: { type: String, trim: true },
      signedInvoice: { type: String, trim: true },
      verificationStatus: { type: String, enum: ["unverified", "verified"], default: "unverified" },
      verificationMethod: { type: String, enum: ["nic_qr_signature", "provider_reconciliation"] },
      verifiedAt: { type: Date },
      verifiedBy: { type: Schema.Types.ObjectId, ref: "User" },
      outcomeUncertain: { type: Boolean, default: false },
      processingUntil: { type: Date },
      processingKey: { type: String, trim: true },
      requestKey: { type: String, trim: true },
      retryCount: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
      lastAttemptAt: { type: Date },
      nextRetryAt: { type: Date },
      errorMessage: { type: String, maxlength: 500 },
      cancelReasonCode: { type: String, enum: ["1", "2", "3", "4"] },
      cancelRemarks: { type: String, maxlength: 200 },
      cancelledAt: { type: Date },
      updatedBy: { type: Schema.Types.ObjectId, ref: "User" },
    }, { _id: false }),
    default: undefined,
  },
  eWayBill: {
    type: new Schema({
      applicable: { type: Boolean, default: false },
      mandatoryReason: { type: String, maxlength: 200 },
      thresholdPaise: { type: Number, min: 0, validate: Number.isSafeInteger },
      status: {
        type: String,
        enum: ["not_applicable", "pending", "reconciliation_required", "part_b_pending", "generated", "failed", "cancelled"],
        default: "not_applicable",
      },
      providerMode: { type: String, enum: ["none", "irp_integrated", "gsp_api", "manual_portal"] },
      gatewayEnvironment: { type: String, enum: ["sandbox", "production"] },
      ewbNo: { type: String, trim: true },
      ewbDate: { type: String, trim: true },
      validUntil: { type: String, trim: true },
      transMode: { type: String, enum: ["road", "rail", "air", "ship"] },
      transporterId: { type: String, trim: true },
      transporterName: { type: String, trim: true },
      transDocNo: { type: String, trim: true },
      transDocDate: { type: String, trim: true },
      vehicleNo: { type: String, trim: true },
      vehicleType: { type: String, enum: ["regular", "over_dimensional"] },
      distanceKm: { type: Number, min: 0, validate: Number.isSafeInteger },
      coveredByChallanNumber: { type: String, trim: true },
      coveredByChallanEwbNo: { type: String, trim: true },
      outcomeUncertain: { type: Boolean, default: false },
      processingUntil: { type: Date },
      processingKey: { type: String, trim: true },
      requestKey: { type: String, trim: true },
      retryCount: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
      lastAttemptAt: { type: Date },
      lastExtendedAt: { type: Date },
      extensionCount: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
      errorMessage: { type: String, maxlength: 500 },
      cancelReason: { type: String, maxlength: 200 },
      cancelledAt: { type: Date },
      updatedBy: { type: Schema.Types.ObjectId, ref: "User" },
    }, { _id: false }),
    default: undefined,
  },
  dispatch: {
    type: new Schema({
      mode: { type: String, enum: ["counter_pickup", "delivery"], default: "counter_pickup" },
      status: { type: String, enum: ["not_dispatched", "packed", "dispatched", "in_transit", "delivered"], default: "not_dispatched" },
      revision: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
      shippingAddress: { type: String, maxlength: 500 },
      shippingCity: { type: String, maxlength: 100 },
      shippingStateCode: { type: String, maxlength: 2 },
      shippingPinCode: { type: String, maxlength: 6 },
      transporterName: { type: String, maxlength: 120 },
      transporterId: { type: String, maxlength: 15 },
      transportMode: { type: String, enum: ["road", "rail", "air", "ship"] },
      vehicleNo: { type: String, maxlength: 20 },
      vehicleType: { type: String, enum: ["regular", "over_dimensional"] },
      consignmentRef: { type: String, maxlength: 60 },
      consignmentDate: { type: String, maxlength: 10 },
      distanceKm: { type: Number, min: 0, max: 10000, validate: Number.isSafeInteger },
      packageCount: { type: Number, min: 1, max: 100000, validate: Number.isSafeInteger },
      grossWeightKg: { type: Number, min: 0 },
      packingNotes: { type: String, maxlength: 500 },
      packedAt: { type: Date },
      dispatchedAt: { type: Date },
      deliveredAt: { type: Date },
      updatedBy: { type: Schema.Types.ObjectId, ref: "User" },
    }, { _id: false }),
    default: undefined,
  },

  status: {
    type: String,
    enum: ["unpaid", "partially_paid", "paid", "refunded", "cancelled"],
    default: "unpaid",
    index: true
  },
  creditDueAt: { type: Date },
  amountPaid: { type: Number, default: 0 },
  balanceDue: { type: Number },
  paymentRevision: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
  creditedPaise: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
  creditAdjustedInPaise: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
  creditAdjustedOutPaise: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
  refundedPaise: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
  returnRevision: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
  payments: [
    {
      amount: { type: Number, required: true },
      operationKey: { type: String },
      receiptId: { type: Schema.Types.ObjectId }, cashEventId: { type: Schema.Types.ObjectId }, componentId: String,
      actorId: { type: Schema.Types.ObjectId, ref: "User" }, shiftId: { type: Schema.Types.ObjectId, ref: "CashierShift" },
      paymentMethod: { type: String, required: true },
      referenceNumber: { type: String, trim: true },
      paidAt: { type: Date, default: Date.now },
      notes: { type: String, trim: true },
    },
  ],
  dueDate: { type: Date, index: true },
  paymentMethod: {
    type: String,
    enum: ["cash", "card", "upi", "bank", "neft_rtgs", "cheque", "advance", "net-banking", "insurance", "online", "courtesy_waiver", "other"]
  },
  paymentDate: { type: Date },
  notes: { type: String, trim: true },
  deletedAt: { type: Date, default: null, index: true },
  createdAt: { type: Date, default: Date.now }
}, { timestamps: true });

InvoiceSchema.index({ locationId: 1, status: 1 });
InvoiceSchema.index({ organizationId: 1, invoiceNumber: 1 }, { unique: true, name: "invoice_organization_number_v1" });
// A separate array contains only real source IDs. Indexing mixed clinical items
// would also index missing pharmacy IDs as null, conflicting across normal bills.
InvoiceSchema.index({ pharmacyDispenseLineIds: 1 }, { unique: true,
  partialFilterExpression: { pharmacyDispenseLineIds: { $type: "objectId" } } });
InvoiceSchema.index({ generationKey: 1 }, { unique: true, partialFilterExpression: { generationKey: { $type: "string" } } });
InvoiceSchema.index({ organizationId: 1, createdAt: -1 });
InvoiceSchema.index({ organizationId: 1, patientId: 1, createdAt: -1 });
InvoiceSchema.index({ organizationId: 1, locationId: 1, kind: 1, "customerSnapshot.partyId": 1, _id: -1 });
InvoiceSchema.index({ organizationId: 1, "customerSnapshot.partyId": 1, status: 1 }, { name: "pharmacy_customer_credit", partialFilterExpression: { kind: "pharmacy" } });
InvoiceSchema.index({ organizationId: 1, locationId: 1, kind: 1, deletedAt: 1, _id: -1 }, { name: "pharmacy_branch_sales_history_v1" });
InvoiceSchema.index({ organizationId: 1, locationId: 1, kind: 1, issuedAt: -1, _id: -1 });

InvoiceSchema.pre("validate", function () {
  validateRetailInvoice(this);
  if (this.creditAtIssuePaise !== undefined && (typeof this.creditAtIssuePaise !== "number" || this.kind !== "pharmacy" || ![2, 4].includes(this.documentVersion!) || !Number.isSafeInteger(this.creditAtIssuePaise) || this.creditAtIssuePaise < 0 || !Number.isSafeInteger(this.calculation?.totals.payablePaise) || this.creditAtIssuePaise > this.calculation!.totals.payablePaise)) throw new CommandError(409, "Original pharmacy issue credit requires a captured pharmacy bill and bounded amount");
  const lines = this.items.filter(item => item.pharmacyDispenseLineId);
  const ids = lines.map(item => item.pharmacyDispenseLineId!);
  if (this.items.some(item => Boolean(item.pharmacyDispenseId) !== Boolean(item.pharmacyDispenseLineId)) ||
      new Set(ids.map(String)).size !== ids.length) throw new CommandError(409, "Invoice pharmacy source references must be complete and unique");
  if (JSON.stringify((this.pharmacyDispenseLineIds || []).map(String)) !== JSON.stringify(ids.map(String))) {
    this.pharmacyDispenseLineIds = ids.length ? ids : undefined;
  }
  if (this.documentVersion === 1) {
    const document = this.taxDocument;
    const validNumber = validPharmacyInvoiceNumber(this);
    const sum = (key: "baseAmountPaise" | "cgstPaise" | "sgstPaise" | "grossAmountPaise") => this.items.reduce((total, item) => total + (item[key] ?? NaN), 0);
    if (!this.issuedAt || !document || document.version !== 1 || !validNumber || this.currency !== "INR" ||
        !document.issuer?.legalName || !document.issuer.address || !document.issuer.stateCode || !document.issuer.authorisedSignatory ||
        !document.issuer.drugLicenceNumbers?.length || !document.recipient?.name || !document.issuedBy || document.signatureMode !== "manual_on_print" ||
        document.issuedAt?.getTime() !== this.issuedAt.getTime() ||
        !this.financialYear || !this.invoiceSeries || !this.items.length || this.items.some(item =>
          !/^\d{4}(\d{2})?(\d{2})?$/.test(item.hsnSacCode) || !/^[A-Z]{3}$/.test(item.unitCode || "") ||
          ![item.baseAmountPaise, item.cgstPaise, item.sgstPaise, item.grossAmountPaise].every(value => Number.isSafeInteger(value) && value! >= 0) ||
          item.baseAmountPaise! + item.cgstPaise! + item.sgstPaise! !== item.grossAmountPaise ||
          Math.abs(item.amount * item.quantity - item.baseAmountPaise! / 100) > 0.000001 || item.totalItemAmount !== item.grossAmountPaise! / 100) ||
        this.subtotal !== sum("baseAmountPaise") / 100 || this.totalAmount !== sum("grossAmountPaise") / 100 ||
        this.tax !== (sum("cgstPaise") + sum("sgstPaise")) / 100 || this.cgstTotal !== sum("cgstPaise") / 100 ||
        this.sgstTotal !== sum("sgstPaise") / 100 || this.igstTotal !== 0 || this.discount !== 0 ||
        (!['tax_invoice', 'invoice_cum_bill_of_supply'].includes(document.kind) && this.tax !== 0)) {
      throw new CommandError(409, "Issued pharmacy document does not reconcile with its captured tax lines");
    }
  }
});

const protectedIssuePaths = ["creditAtIssuePaise", "creditDueAt", "creditOverride", "openingBalanceId", "openingBalanceSnapshot", "financialNoteId", "deliveryChallanId", "deliveryChallanNumber", "kind", "createdBy", "customerSnapshot", "calculation", "items", "pharmacyDispenseLineIds", "invoiceNumber", "documentVersion", "numberingVersion", "numberingSnapshot", "financialYear", "invoiceSeries", "taxDocument", "internationalTaxSnapshot", "issuedAt", "currency", "organizationId", "locationId", "patientId", "doctorId", "encounterId", "appointmentId", "supplementForInvoiceId", "subtotal", "taxableAmount", "tax", "discount", "totalAmount", "cgstTotal", "sgstTotal", "utgstTotal", "igstTotal", "supplierGstin", "customerGstin", "invoiceType", "placeOfSupply", "isInterstate", "deletedAt"];
InvoiceSchema.pre("save", async function () {
  if (this.isNew) return;
  const issued = await Invoice.findOne({ _id: this._id, documentVersion: { $in: [1, 2, 3, 4, 5, 6] }, issuedAt: { $ne: null } }).select("documentVersion").lean();
  if (issued && (protectedIssuePaths.some(path => this.isModified(path)) || (issued.documentVersion !== 6 && this.isModified("status") && ["cancelled", "refunded"].includes(this.status)))) {
    throw new CommandError(409, "Issued pharmacy documents are immutable; use a linked supplement or reviewed credit workflow");
  }
});
for (const operation of ["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "findOneAndReplace", "deleteOne", "deleteMany", "findOneAndDelete"] as const) {
  InvoiceSchema.pre(operation, async function () {
    const update = this.getUpdate?.() as any;
    const paths = update ? Object.entries(update).flatMap(([key, value]) => key.startsWith("$") && value && typeof value === "object"
      ? [...Object.keys(value), ...(key === "$rename" ? Object.values(value) as string[] : [])] : [key]) : [];
    const destructive = operation.includes("delete") || operation.includes("Delete") || operation.includes("replace") || operation.includes("Replace");
    if ((destructive || Array.isArray(update) || paths.some(path => protectedIssuePaths.includes(path.split(".")[0])) ||
        ["cancelled", "refunded"].includes(update?.$set?.status || update?.status)) &&
        await this.model.exists({ $and: [this.getFilter(), { documentVersion: { $in: [1, 2, 3, 4, 5] }, issuedAt: { $ne: null } }] })) {
      throw new CommandError(409, "Issued pharmacy document fields cannot be rewritten or deleted");
    }
  });
}
InvoiceSchema.pre("bulkWrite", function () { throw new CommandError(409, "Use guarded invoice mutations; bulk writes bypass issued-document validation"); });
InvoiceSchema.pre("deleteOne", { document: true, query: false }, function () {
  if ([1, 2, 3, 4, 5].includes(this.documentVersion!) && this.issuedAt) throw new CommandError(409, "Issued pharmacy documents cannot be deleted");
});

// Snapshot the business currency when an invoice is issued. Existing invoices
// without this field retain their historical INR interpretation.
InvoiceSchema.pre("validate", async function () {
  if (!this.isNew || this.currency) return;
  let organizationId = this.organizationId;
  if (!organizationId && this.locationId) {
    const location = await Location.findById(this.locationId).select("organizationId").lean();
    organizationId = location?.organizationId;
  }
  if (organizationId) {
    const organization = await Organization.findById(organizationId).select("currency").lean();
    this.currency = organization?.currency || "INR";
  } else {
    this.currency = "INR";
  }
});

InvoiceSchema.virtual("id").get(function() {
  return this._id.toHexString();
});

InvoiceSchema.set("toJSON", {
  virtuals: true,
  transform: (doc, ret: any) => {
    ret.id = ret._id.toString();
    delete ret._id;
    delete ret.__v;
    return ret;
  }
});

InvoiceSchema.plugin(auditPlugin);
InvoiceSchema.plugin(tenantPlugin);
InvoiceSchema.plugin(documentBudget, { payments: 500, items: 1000 });

export const Invoice = mongoose.models.Invoice || mongoose.model("Invoice", InvoiceSchema);
