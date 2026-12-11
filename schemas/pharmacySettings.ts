export const pharmacySettingsSchema = { body: {
  type: "object", additionalProperties: false, required: ["enabled", "expectedRevision"],
  properties: {
    enabled: { type: "boolean" },
    retailEnabled: { type: "boolean" },
    wholesaleEnabled: { type: "boolean" },
    scheduleXEnabled: { type: "boolean" },
    ndpsEnabled: { type: "boolean" },
    stockOnly: { type: "boolean" },
    inventoryMode: { type: "string", enum: ["tracked", "billing_only"] },
    generalMerchandiseWithoutBatch: { type: "boolean" },
    expectedRevision: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER - 1 },
    reviewReference: { type: "string", maxLength: 500 },
  },
} };
