import mongoose, { Schema } from "mongoose";

const complianceConfigSchema = new Schema({
  eInvoiceMode: { type: String, enum: ["blocked", "manual_portal", "gsp_api"], default: "blocked" },
  turnoverTier: { type: String, enum: ["under_5cr", "5cr_to_10cr", "10cr_and_above"], default: "under_5cr" },
  enforceIrnBeforeDispatch: { type: Boolean, default: true },
  eWayBillEnabled: { type: Boolean, default: false },
  eWayBillMode: { type: String, enum: ["none", "irp_integrated", "gsp_api", "manual_portal"], default: "none" },
  eWayInterstateThresholdPaise: { type: Number, min: 0, default: 5_000_000, validate: Number.isSafeInteger },
  eWayIntrastateThresholdPaise: { type: Number, min: 0, default: 5_000_000, validate: Number.isSafeInteger },
  enforceEwbBeforeDispatch: { type: Boolean, default: true },
  requireDispatchComplianceOnIssue: { type: Boolean, default: false },
}, { _id: false });

const schema = new Schema({
  organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
  locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true, unique: true },
  revision: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
  registration: { type: String, enum: ["regular", "composition", "unregistered"], required: true },
  legalName: { type: String, required: true },
  address: { type: String, required: true },
  city: { type: String, default: undefined },
  pincode: { type: String, default: undefined },
  stateCode: { type: String, required: true },
  gstin: { type: String },
  dispensaryMode: { type: String, enum: ["licensed_pharmacy", "schedule_k_practitioner"], default: "licensed_pharmacy" },
  medicalPractitionerRegNo: { type: String, default: undefined },
  drugLicenceNumbers: { type: [String], required: true },
  wholesaleDrugLicenceNumbers: { type: [String], default: undefined },
  drugLicences: {
    type: [
      new Schema(
        {
          formType: {
            type: String,
            enum: ["20", "21", "20B", "21B", "20A", "21A", "20F", "20G", "other"],
            required: true,
          },
          number: { type: String, required: true, trim: true, maxlength: 80 },
          validUntil: { type: String, trim: true, maxlength: 20 },
          stateCode: { type: String, trim: true, maxlength: 4 },
        },
        { _id: false },
      ),
    ],
    default: undefined,
  },
  authorisedSignatory: { type: String, required: true },
  wholesaleAuthorisedSignatory: { type: String, default: undefined },
  reviewReference: { type: String, required: true },
  pricesIncludeTax: { type: Boolean, required: true },
  electronicReportingRequired: { type: Boolean, required: true },
  minimumHsnDigits: { type: Number, enum: [4, 6, 8], required: true },
  countryCode: { type: String, default: "IN", uppercase: true, maxlength: 4 },
  currency: { type: String, default: "INR", uppercase: true, maxlength: 6 },
  internationalTaxId: { type: String, trim: true, maxlength: 80 },
  internationalValidated: { type: Boolean, default: false },
  complianceConfig: { type: complianceConfigSchema, default: undefined },
  registrationHistory: {
    type: [
      new Schema(
        {
          previousRegistration: { type: String, enum: ["regular", "composition", "unregistered"], required: true },
          newRegistration: { type: String, enum: ["regular", "composition", "unregistered"], required: true },
          effectiveFrom: { type: String, required: true },
          itc01ClaimReference: { type: String },
          openingStockValuePaise: { type: Number, min: 0, validate: Number.isSafeInteger },
          recordedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
          recordedAt: { type: Date, required: true },
        },
        { _id: false },
      ),
    ],
    default: undefined,
  },
  confirmedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  confirmedAt: { type: Date, required: true },
});
export const PharmacyTaxProfile = mongoose.model("PharmacyTaxProfile", schema);
