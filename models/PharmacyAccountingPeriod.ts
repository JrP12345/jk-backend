import mongoose, { Schema } from "mongoose";

const whole = { type: Number, min: 0, default: 0, validate: Number.isSafeInteger };

const taxHeadBreakdown = new Schema(
  {
    igstPaise: whole,
    cgstPaise: whole,
    sgstPaise: whole,
    utgstPaise: whole,
    totalPaise: whole,
  },
  { _id: false },
);

const fyPartyOpeningSchema = new Schema(
  {
    partyId: { type: Schema.Types.ObjectId, ref: "PharmacyParty", required: true },
    partyName: { type: String, required: true, trim: true, maxlength: 200 },
    gstin: { type: String, trim: true, uppercase: true, maxlength: 15 },
    duePaise: whole,
    advancePaise: whole,
    unabsorbedCreditPaise: whole,
    pendingCreditPaise: whole,
  },
  { _id: false },
);

const reopenEntrySchema = new Schema(
  {
    reopenedAt: { type: Date, required: true },
    reopenedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    reopenedByName: { type: String, required: true, trim: true, maxlength: 120 },
    authorizedBy: { type: String, required: true, trim: true, maxlength: 120 },
    authorizationReference: { type: String, required: true, trim: true, maxlength: 120 },
    reason: { type: String, required: true, trim: true, maxlength: 500 },
    relockedAt: { type: Date },
    postCloseAdjustmentsCount: { type: Number, min: 0, default: 0, validate: Number.isSafeInteger },
  },
  { _id: false },
);

const schema = new Schema(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
    locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
    periodType: { type: String, enum: ["gst_month", "financial_year"], required: true },
    periodKey: { type: String, required: true, trim: true, maxlength: 16 },
    financialYear: { type: String, required: true, trim: true, maxlength: 16 },
    startDate: { type: String, required: true, trim: true, maxlength: 10 },
    endDate: { type: String, required: true, trim: true, maxlength: 10 },
    status: { type: String, enum: ["open", "closed", "reopened"], default: "open", required: true },
    revision: { type: Number, min: 0, default: 0, validate: Number.isSafeInteger },
    statutoryFilingStatus: {
      type: String,
      enum: ["preparation_only", "acknowledgement_recorded"],
      default: "preparation_only",
      required: true,
    },
    filingAckNo: { type: String, trim: true, maxlength: 80 },
    filedAt: { type: String, trim: true, maxlength: 30 },
    filedBy: { type: Schema.Types.ObjectId, ref: "User" },
    filingNotes: { type: String, trim: true, maxlength: 300 },
    closedAt: { type: Date },
    closedBy: { type: Schema.Types.ObjectId, ref: "User" },
    closedByName: { type: String, trim: true, maxlength: 120 },
    digests: {
      type: new Schema(
        {
          gstr1PreparedDigest: { type: String, trim: true, maxlength: 80 },
          gstr3bPreparedDigest: { type: String, trim: true, maxlength: 80 },
          reconciliationDigest: { type: String, trim: true, maxlength: 80 },
        },
        { _id: false },
      ),
      default: undefined,
    },
    closingSnapshot: {
      type: new Schema(
        {
          outwardTaxablePaise: { type: Number, validate: Number.isSafeInteger },
          outwardTaxPaise: { type: Number, validate: Number.isSafeInteger },
          outwardZeroRatedPaise: whole,
          outwardNilExemptPaise: whole,
          rcmTaxPaise: whole,
          itcEligiblePaise: whole,
          itcReversedPermanentPaise: whole,
          itcReversedTemporaryPaise: whole,
          itcReclaimedPaise: whole,
          netItcPaise: { type: Number, validate: Number.isSafeInteger },
          taxOffsetItc: taxHeadBreakdown,
          netCashTaxPayable: taxHeadBreakdown,
          closingCreditLedger: taxHeadBreakdown,
          customerReceivablesPaise: whole,
          customerAdvancesPaise: whole,
          unabsorbedCreditsPaise: whole,
          supplierPayablesPaise: whole,
          supplierPendingCreditsPaise: whole,
          closingDrawerCashPaise: whole,
          stockValuationPaise: whole,
          postCloseAdjustmentsCount: whole,
          carriedForwardToFy: { type: String, trim: true, maxlength: 16 },
          carryForwardExecutedAt: { type: Date },
        },
        { _id: false },
      ),
      default: undefined,
    },
    fyOpeningLedger: {
      type: new Schema(
        {
          broughtForwardFromFy: { type: String, required: true, trim: true, maxlength: 16 },
          openingDate: { type: String, required: true, trim: true, maxlength: 10 },
          openingCreditLedger: taxHeadBreakdown,
          customerReceivablesPaise: whole,
          customerAdvancesPaise: whole,
          unabsorbedCreditsPaise: whole,
          supplierPayablesPaise: whole,
          closingDrawerCashPaise: whole,
          stockValuationPaise: whole,
          customerBalances: { type: [fyPartyOpeningSchema], default: [] },
          supplierBalances: { type: [fyPartyOpeningSchema], default: [] },
          carriedForwardAt: { type: Date, required: true },
          carriedForwardBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
        },
        { _id: false },
      ),
      default: undefined,
    },
    reopenHistory: { type: [reopenEntrySchema], default: [] },
  },
  { timestamps: true },
);

schema.index({ organizationId: 1, locationId: 1, periodType: 1, periodKey: 1 }, { unique: true });
schema.index({ organizationId: 1, locationId: 1, periodType: 1, startDate: 1, endDate: 1 });

export const PharmacyAccountingPeriod =
  mongoose.models.PharmacyAccountingPeriod || mongoose.model("PharmacyAccountingPeriod", schema);
