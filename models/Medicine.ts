import mongoose, { Schema } from "mongoose";
import { auditPlugin } from "../utilities/auditPlugin.ts";
import { MEDICINE_BASE_UNITS, MEDICINE_PACK_UNITS } from "../utilities/medicineCatalogue.ts";
import { installMedicineSearchIndex, medicineSearchFields } from "../utilities/medicineSearchIndex.ts";
import { pharmacySaleControlSchema } from "../utilities/pharmacySaleControl.ts";
import { MEDICINE_SCHEDULE_TYPES } from "../utilities/pharmacyControlledPolicy.ts";

const MedicineSchema = new Schema({
  locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true, index: true },
  globalProductId: { type: Schema.Types.ObjectId, ref: "PharmacyGlobalProduct" },
  globalProductRevision: { type: Number, min: 1, validate: Number.isSafeInteger },
  catalogueSource: {
    provider: String,
    sourceId: String,
    release: String,
    reference: String,
    licenceSha256: String,
    snomedAffiliateReference: String,
    sourceUpdatedOn: String,
    rowSha256: String,
  },
  saleControl: { type: pharmacySaleControlSchema, default: undefined },
  name: { type: String, required: true, index: true, maxlength: 200 },
  genericName: { type: String, required: true, maxlength: 500 },
  composition: { type: String, trim: true, maxlength: 500 },
  searchIndex: { type: new Schema(Object.fromEntries(medicineSearchFields.map(field => [field, { value: String, grams: [String] }])), { _id: false }), select: false },
  stockQuantity: { type: Number, required: true, default: 0, min: 0,
    validate: { validator: Number.isSafeInteger, message: "Stock must be a safe integer" } },
  stockRevision: { type: Number, required: true, default: 0, min: 0, validate: Number.isSafeInteger },
  stockLedgerStartedAt: { type: Date, default: null },
  price: { type: Number, required: true, min: 0, validate: Number.isFinite }, // retail selling price
  costPrice: { type: Number, min: 0, validate: Number.isFinite }, // absent on a zero-stock catalogue item with no acquisition cost
  wholesalePricing: {
    type: new Schema({
      defaultRatePaise: { type: Number, min: 0, max: 100_000_000_000, validate: Number.isSafeInteger },
      ptrPaise: { type: Number, min: 0, max: 100_000_000_000, validate: Number.isSafeInteger },
      ptsPaise: { type: Number, min: 0, max: 100_000_000_000, validate: Number.isSafeInteger },
      schemes: {
        type: [new Schema({
          label: { type: String, required: true, trim: true, maxlength: 40 },
          buyQuantity: { type: Number, required: true, min: 1, max: 1_000_000, validate: Number.isSafeInteger },
          freeQuantity: { type: Number, required: true, min: 1, max: 1_000_000, validate: Number.isSafeInteger },
          unit: { type: String, enum: ["base", "pack"], required: true, default: "base" },
          active: { type: Boolean, required: true, default: true },
        }, { _id: false })],
        default: undefined,
      },
    }, { _id: false }),
    default: undefined,
  },
  expiryDate: { type: Date },
  batchNumber: { type: String },
  retailNonLot: { type: Boolean },
  billingSupply: { type: new Schema({ batchNumber: { type: String, required: true, maxlength: 100 },
    expiry: { precision: { type: String, enum: ["day", "month"], required: true }, value: { type: String, required: true } },
    mrpPaise: { type: Number, required: true, min: 0, max: 100_000_000_000, validate: Number.isSafeInteger },
  }, { _id: false }), default: undefined },
  manufacturer: { type: String, trim: true, maxlength: 200 },
  marketer: { type: String, trim: true, maxlength: 200 },
  supplierName: { type: String, trim: true, maxlength: 200 },
  dosageFormText: { type: String, trim: true, maxlength: 100 },
  packSizeText: { type: String, trim: true, maxlength: 200 },
  strength: { type: String, trim: true, maxlength: 80 },
  rackLocation: { type: String, trim: true, maxlength: 60 },
  barcodes: { type: [String], default: undefined },
  packBarcodes: {
    type: new Schema({
      baseBarcode: { type: String, trim: true, maxlength: 64 },
      packBarcode: { type: String, trim: true, maxlength: 64 },
      outerPackBarcode: { type: String, trim: true, maxlength: 64 },
    }, { _id: false }),
    default: undefined,
  },
  unitDefinition: { type: new Schema({ version: { type: Number, min: 1, required: true, validate: Number.isSafeInteger },
    baseUnit: { type: String, enum: MEDICINE_BASE_UNITS, required: true }, packUnit: { type: String, enum: MEDICINE_PACK_UNITS, required: true },
    unitsPerPack: { type: Number, min: 1, max: 1_000_000, required: true, validate: Number.isSafeInteger },
    outerPackUnit: { type: String, enum: MEDICINE_PACK_UNITS }, packsPerOuter: { type: Number, min: 2, max: 1_000_000, validate: Number.isSafeInteger } }, { _id: false }), default: undefined },
  category: {
    type: String,
    enum: ["tablet", "capsule", "syrup", "injection", "ointment", "drops", "inhaler", "other"],
    default: "tablet"
  },
  scheduleType: {
    type: String,
    enum: MEDICINE_SCHEDULE_TYPES,
    default: "general"
  },
  requiresScheduleC: { type: Boolean, default: false },
  reorderLevel: { type: Number, default: 20, min: 0, validate: Number.isSafeInteger },
  binLocation: { type: String, trim: true, maxlength: 40 },
  dispensingRevision: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
  dispensingReview: { scheduleType: String, requiresScheduleC: Boolean, reviewReference: String, confirmedBy: { type: Schema.Types.ObjectId, ref: "User" }, confirmedAt: Date },
  hsnCode: { type: String, default: "3004" },
  gstRate: { type: Number, default: 5 },
  taxRevision: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
  taxClassification: {
    hsnCode: String, unitCode: String, gstRate: Number, treatment: { type: String, enum: ["taxable", "exempt", "nil_rated", "zero_rated", "non_gst"] },
    effectiveFrom: String,
    taxRateHistory: [{
      _id: false,
      hsnCode: { type: String, required: true },
      unitCode: { type: String, required: true },
      gstRate: { type: Number, required: true },
      treatment: { type: String, enum: ["taxable", "exempt", "nil_rated", "zero_rated", "non_gst"], required: true },
      effectiveFrom: { type: String, required: true },
      reviewReference: String,
      confirmedBy: { type: Schema.Types.ObjectId, ref: "User" },
      confirmedAt: Date,
    }],
    reviewReference: String, confirmedBy: { type: Schema.Types.ObjectId, ref: "User" }, confirmedAt: Date,
  },
  specialtyProfile: {
    mode: { type: String, enum: ["standard", "compounding", "ltc_blister", "veterinary", "ayush", "radiopharmacy"], default: "standard" },
    beyondUseHours: { type: Number, min: 1 },
    blisterCycleDays: { type: Number, min: 1 },
    withdrawalPeriodDays: { type: Number, min: 0 },
    species: { type: String, trim: true, maxlength: 80 },
    ayushSystem: { type: String, enum: ["ayurveda", "unani", "siddha", "homeopathy"] },
    isotopeHalfLifeHours: { type: Number, min: 0.01 },
    initialActivityMbq: { type: Number, min: 0 },
    professionalValidation: {
      validated: { type: Boolean, default: false },
      validatedByRef: { type: String, trim: true, maxlength: 120 },
      validatedAt: { type: Date },
    },
  },
  deletedAt: { type: Date, default: null, index: true },
  createdAt: { type: Date, default: Date.now }
}, { timestamps: true });

MedicineSchema.index({ locationId: 1, name: 1 });
MedicineSchema.index({ locationId: 1, globalProductId: 1 }, { unique: true, name: "pharmacy_branch_global_product", partialFilterExpression: { globalProductId: { $type: "objectId" }, deletedAt: null } });
for (const field of medicineSearchFields) MedicineSchema.index({ locationId: 1, deletedAt: 1, [`searchIndex.${field}.grams`]: 1, _id: 1 }, { name: `pharmacy_search_${field}` });
installMedicineSearchIndex(MedicineSchema);
// Bound cursor-ordered multi-field search to the selected branch's active catalogue.
MedicineSchema.index({ locationId: 1, deletedAt: 1, _id: 1 }, { name: "pharmacy_counter_catalogue_page" });
MedicineSchema.index({ locationId: 1, barcodes: 1 }, { unique: true, partialFilterExpression: { barcodes: { $type: "string" }, deletedAt: null } });

MedicineSchema.virtual("id").get(function() {
  return this._id.toHexString();
});

MedicineSchema.set("toJSON", {
  virtuals: true,
  transform: (doc, ret: any) => {
    ret.id = ret._id.toString();
    delete ret._id;
    delete ret.__v;
    delete ret.searchIndex;
    return ret;
  }
});

MedicineSchema.plugin(auditPlugin);

export const Medicine = mongoose.model("Medicine", MedicineSchema);
