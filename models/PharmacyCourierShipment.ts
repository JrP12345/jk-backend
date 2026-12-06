import mongoose, { Schema, type Document } from "mongoose";

export interface IPharmacyCourierShipment extends Document {
  organizationId: mongoose.Types.ObjectId;
  locationId: mongoose.Types.ObjectId;
  invoiceId?: mongoose.Types.ObjectId;
  challanId?: mongoose.Types.ObjectId;
  externalPrescriptionId?: mongoose.Types.ObjectId;
  provider: "shiprocket" | "delhivery" | "dunzo" | "manual";
  awbNumber: string;
  waveCode?: string;
  recipientName: string;
  recipientPincode: string;
  pharmacistApprovedBy?: mongoose.Types.ObjectId;
  pharmacistApprovedAt?: Date;
  packVerifiedBy?: mongoose.Types.ObjectId;
  packVerifiedAt?: Date;
  riderHandoverRef?: string;
  stockDeducted?: boolean;
  paymentReconciled?: boolean;
  returnRestocked?: boolean;
  pickLines: Array<{
    medicineId: mongoose.Types.ObjectId;
    medicineName: string;
    binLocation: string;
    quantity: number;
    picked: boolean;
    batchAllocations?: Array<{ batchId?: mongoose.Types.ObjectId; batchNumber: string; quantity: number }>;
  }>;
  status:
    | "picking"
    | "packed"
    | "handover_ready"
    | "booked"
    | "picked_up"
    | "in_transit"
    | "delivered"
    | "failed"
    | "cancelled"
    | "rto";
  trackingEvents: Array<{ status: string; timestamp: Date; remarks?: string }>;
  createdBy: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IPharmacyCourierShipment>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
    locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
    invoiceId: { type: Schema.Types.ObjectId, ref: "Invoice" },
    challanId: { type: Schema.Types.ObjectId, ref: "PharmacyDeliveryChallan" },
    externalPrescriptionId: { type: Schema.Types.ObjectId, ref: "PharmacyExternalPrescription" },
    provider: { type: String, enum: ["shiprocket", "delhivery", "dunzo", "manual"], required: true },
    awbNumber: { type: String, required: true, trim: true, maxlength: 100 },
    waveCode: { type: String, trim: true, maxlength: 60 },
    recipientName: { type: String, required: true, trim: true, maxlength: 160 },
    recipientPincode: { type: String, required: true, trim: true, maxlength: 20 },
    pharmacistApprovedBy: { type: Schema.Types.ObjectId, ref: "User" },
    pharmacistApprovedAt: { type: Date },
    packVerifiedBy: { type: Schema.Types.ObjectId, ref: "User" },
    packVerifiedAt: { type: Date },
    riderHandoverRef: { type: String, trim: true, maxlength: 120 },
    stockDeducted: { type: Boolean, default: false },
    paymentReconciled: { type: Boolean, default: false },
    returnRestocked: { type: Boolean, default: false },
    pickLines: {
      type: [
        new Schema(
          {
            medicineId: { type: Schema.Types.ObjectId, ref: "Medicine", required: true },
            medicineName: { type: String, required: true, trim: true, maxlength: 200 },
            binLocation: { type: String, default: "UNASSIGNED", trim: true, maxlength: 40 },
            quantity: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
            picked: { type: Boolean, default: false },
            batchAllocations: {
              type: [
                new Schema(
                  {
                    batchId: { type: Schema.Types.ObjectId, ref: "MedicineBatch" },
                    batchNumber: { type: String, default: "" },
                    quantity: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
                  },
                  { _id: false },
                ),
              ],
              default: [],
            },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    status: {
      type: String,
      enum: ["picking", "packed", "handover_ready", "booked", "picked_up", "in_transit", "delivered", "failed", "cancelled", "rto"],
      default: "booked",
      required: true,
    },
    trackingEvents: {
      type: [new Schema({ status: { type: String, required: true }, timestamp: { type: Date, required: true }, remarks: String }, { _id: false })],
      default: [],
    },
    createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true },
);

schema.index({ organizationId: 1, locationId: 1, createdAt: -1 });
schema.index({ provider: 1, awbNumber: 1 }, { unique: true, sparse: true });

export const PharmacyCourierShipment = mongoose.model<IPharmacyCourierShipment>(
  "PharmacyCourierShipment",
  schema,
);
