import mongoose, { Schema, type Document } from "mongoose";

export interface IPharmacyB2bExchangeMessage extends Document {
  organizationId: mongoose.Types.ObjectId;
  locationId: mongoose.Types.ObjectId;
  provider: "generic_json" | "generic_csv" | "edi_x12_850_810" | "pharmarack" | "retailio";
  direction: "inbound" | "outbound";
  messageType: "order" | "ack" | "invoice" | "dispatch" | "grn";
  externalMessageId: string;
  idempotencyKey: string;
  partnerName?: string;
  productMappings: Array<{ externalCode: string; medicineId?: mongoose.Types.ObjectId; quantity: number }>;
  linkedPartnerOrderId?: mongoose.Types.ObjectId;
  status: "processed" | "reconciled" | "failed";
  payloadSummary: string;
  actorId: mongoose.Types.ObjectId;
  createdAt: Date;
}

const schema = new Schema<IPharmacyB2bExchangeMessage>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
    locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
    provider: {
      type: String,
      enum: ["generic_json", "generic_csv", "edi_x12_850_810", "pharmarack", "retailio"],
      required: true,
    },
    direction: { type: String, enum: ["inbound", "outbound"], default: "inbound", required: true },
    messageType: {
      type: String,
      enum: ["order", "ack", "invoice", "dispatch", "grn"],
      required: true,
    },
    externalMessageId: { type: String, required: true, trim: true, maxlength: 120 },
    idempotencyKey: { type: String, required: true, trim: true, maxlength: 120 },
    partnerName: { type: String, trim: true, maxlength: 160 },
    productMappings: {
      type: [
        new Schema(
          {
            externalCode: { type: String, required: true, trim: true, maxlength: 80 },
            medicineId: { type: Schema.Types.ObjectId, ref: "Medicine" },
            quantity: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    linkedPartnerOrderId: { type: Schema.Types.ObjectId, ref: "PharmacyPartnerOrder" },
    status: { type: String, enum: ["processed", "reconciled", "failed"], default: "processed", required: true },
    payloadSummary: { type: String, required: true, trim: true, maxlength: 500 },
    actorId: { type: Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true },
);

schema.index({ organizationId: 1, locationId: 1, idempotencyKey: 1 }, { unique: true });
schema.index({ organizationId: 1, locationId: 1, createdAt: -1 });

export const PharmacyB2bExchangeMessage = mongoose.model<IPharmacyB2bExchangeMessage>(
  "PharmacyB2bExchangeMessage",
  schema,
);
