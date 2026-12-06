import mongoose, { Schema } from "mongoose";

export const pharmacyPartySnapshotSchema = new Schema({
  partyId: { type: Schema.Types.ObjectId, required: true }, revision: { type: Number, required: true },
  name: { type: String, required: true }, address: { type: String, required: true }, city: String, pincode: String, stateCode: String,
  shippingAddress: String, shippingCity: String, shippingPincode: String, shippingStateCode: String,
  phone: String, email: String,
  customerType: { type: String, enum: ["retail", "distributor", "stockist", "chemist", "institution"], default: undefined },
  gstRegistration: { type: String, enum: ["registered", "composition", "unregistered"], required: true }, gstin: String,
  licence: { type: new Schema({
    number: String,
    validUntil: String,
    retentionPaidAt: String,
    retentionReceiptRef: String,
    nextRetentionDue: String,
    continuationKind: { type: String, enum: ["retention_pending", "renewal_pending"] },
    continuationRef: String,
    continuationSubmittedOn: String,
    stateCode: String,
    status: { type: String, enum: ["active", "suspended", "cancelled"] },
    formType: {
      type: String,
      enum: ["20", "21", "20B", "21B", "20A", "21A", "20F", "20G", "ndps_chemist", "ndps_dealer", "ndps_rmi", "20B_21B", "20_21", "institutional", "other"],
    },
  }, { _id: false }), default: undefined },
}, { _id: false });
const schema = new Schema({
  organizationId: { type: Schema.Types.ObjectId, required: true, index: true },
  locationIds: { type: [Schema.Types.ObjectId], required: true },
  name: { type: String, required: true }, normalizedName: { type: String, required: true },
  kinds: { type: [String], required: true, enum: ["supplier", "customer"] },
  customerType: { type: String, enum: ["retail", "distributor", "stockist", "chemist", "institution"], default: "retail" },
  address: { type: String, required: true }, city: String, pincode: String, stateCode: String,
  shippingAddress: String, shippingCity: String, shippingPincode: String, shippingStateCode: String,
  phone: String, email: String, gstRegistration: { type: String, enum: ["registered", "composition", "unregistered"], required: true }, gstin: String,
  licence: { type: new Schema({
    number: String,
    validUntil: String,
    retentionPaidAt: String,
    retentionReceiptRef: String,
    nextRetentionDue: String,
    continuationKind: { type: String, enum: ["retention_pending", "renewal_pending"] },
    continuationRef: String,
    continuationSubmittedOn: String,
    stateCode: String,
    status: { type: String, enum: ["active", "suspended", "cancelled"], default: "active" },
    formType: {
      type: String,
      enum: ["20", "21", "20B", "21B", "20A", "21A", "20F", "20G", "ndps_chemist", "ndps_dealer", "ndps_rmi", "20B_21B", "20_21", "institutional", "other"],
    },
  }, { _id: false }), default: undefined },
  creditPolicy: { type: new Schema({ limitPaise: { type: Number, min: 0, validate: Number.isSafeInteger }, termsDays: { type: Number, min: 1, max: 365, validate: Number.isSafeInteger }, blockOverdue: { type: Boolean, required: true } }, { _id: false }), default: undefined },
  archived: { type: Boolean, default: false }, revision: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
  routeBeat: { type: String, trim: true, maxlength: 100 },
  memberDiscountBps: { type: Number, min: 0, max: 10000, validate: Number.isSafeInteger },
  linkedOrganizationId: { type: Schema.Types.ObjectId, ref: "Organization", default: undefined },
  linkedLocationId: { type: Schema.Types.ObjectId, ref: "Location", default: undefined },
  partnerLinkStatus: { type: String, enum: ["pending", "active", "revoked"], default: undefined },
  communicationConsent: {
    type: new Schema({
      whatsappOptIn: { type: Boolean, default: false },
      whatsappOptInAt: Date,
      whatsappOptInRef: String,
      whatsappOptOut: { type: Boolean, default: false },
      whatsappOptOutAt: Date,
      phoneHash: String,
    }, { _id: false }),
    default: undefined,
  },
  createdBy: { type: Schema.Types.ObjectId, required: true }, updatedBy: { type: Schema.Types.ObjectId, required: true },
}, { timestamps: true });
schema.index({ organizationId: 1, locationIds: 1, archived: 1, _id: 1 });
schema.index({ organizationId: 1, customerType: 1, archived: 1, _id: 1 });
schema.index({ "communicationConsent.phoneHash": 1 }, { sparse: true });
// Retain GST identity after archive; one party can carry both business roles.
schema.index({ organizationId: 1, gstin: 1 }, { unique: true, partialFilterExpression: { gstin: { $type: "string" } } });
export const PharmacyParty = mongoose.model("PharmacyParty", schema);
