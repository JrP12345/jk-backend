import mongoose, { Schema } from "mongoose";

export const RECALL_SEVERITIES = ["class_i", "class_ii", "class_iii"] as const;
export const RECALL_STATUSES = ["holds_applied", "notified", "recovering", "closed"] as const;

const whole = { type: Number, min: 0, validate: Number.isSafeInteger, default: 0, required: true };

const branchScopeSchema = new Schema(
  {
    locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
    branchName: { type: String, required: true, maxlength: 200 },
    medicineId: { type: Schema.Types.ObjectId, ref: "Medicine", required: true },
    batchIds: { type: [Schema.Types.ObjectId], default: [] },
    physicalUnitsAtStart: whole,
    quarantinedUnits: whole,
    disposedUnits: whole,
    supplierReturnedUnits: whole,
    customerReturnedUnits: whole,
    holdApplied: { type: Boolean, required: true },
    offlineNotice: { type: String, maxlength: 500 },
  },
  { _id: false },
);

const affectedSupplySchema = new Schema(
  {
    supplyType: {
      type: String,
      enum: ["retail", "clinical", "wholesale_invoice", "challan", "transfer", "pickup"],
      required: true,
    },
    documentId: { type: Schema.Types.ObjectId, required: true },
    documentNumber: { type: String, required: true, maxlength: 120 },
    locationId: { type: Schema.Types.ObjectId, required: true },
    branchName: { type: String, maxlength: 200 },
    suppliedAt: { type: Date, required: true },
    quantity: { type: Number, min: 1, validate: Number.isSafeInteger, required: true },
    returnedQuantity: whole,
    recipientName: { type: String, maxlength: 200 },
    recipientPhoneMasked: { type: String, maxlength: 40 },
    recipientEmail: { type: String, maxlength: 200 },
    partyId: { type: Schema.Types.ObjectId },
    patientId: { type: Schema.Types.ObjectId },
    notificationStatus: {
      type: String,
      enum: ["not_sent", "queued", "acknowledged", "no_contact", "suppressed"],
      default: "not_sent",
      required: true,
    },
    notifiedAt: { type: Date },
    outboundMessageId: { type: Schema.Types.ObjectId },
    customerOutcomeNote: { type: String, maxlength: 500 },
  },
  { _id: true },
);

const recallSchema = new Schema(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true, index: true },
    initiatedLocationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
    recallNumber: { type: String, required: true, maxlength: 60 },
    normalizedRecallNumber: { type: String, required: true, maxlength: 60 },
    medicineId: { type: Schema.Types.ObjectId, ref: "Medicine", required: true },
    globalProductId: { type: Schema.Types.ObjectId, default: undefined },
    productName: { type: String, required: true, maxlength: 200 },
    batchNumber: { type: String, trim: true, maxlength: 100 },
    severity: { type: String, enum: RECALL_SEVERITIES, default: "class_ii", required: true },
    reason: { type: String, required: true, maxlength: 500 },
    noticeReference: { type: String, required: true, maxlength: 200 },
    status: { type: String, enum: RECALL_STATUSES, default: "holds_applied", required: true },
    revision: whole,
    branchScopes: { type: [branchScopeSchema], default: [] },
    affectedSupplies: { type: [affectedSupplySchema], default: [] },
    summary: {
      totalStockUnits: whole,
      quarantinedUnits: whole,
      disposedUnits: whole,
      supplierReturnedUnits: whole,
      customerReturnedUnits: whole,
      notifiedCount: whole,
    },
    closure: {
      type: new Schema(
        {
          closedAt: { type: Date, required: true },
          closedBy: { type: Schema.Types.ObjectId, required: true },
          closureReference: { type: String, required: true, maxlength: 200 },
          dispositionSummary: { type: String, required: true, maxlength: 500 },
        },
        { _id: false },
      ),
      default: undefined,
    },
    createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    updatedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true },
);

recallSchema.index({ organizationId: 1, normalizedRecallNumber: 1 }, { unique: true });
recallSchema.index({ organizationId: 1, status: 1, _id: -1 });

export const PharmacyRecall = mongoose.model("PharmacyRecall", recallSchema);
