const text = { type: "string", minLength: 3, maxLength: 500 };
const complianceConfigSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    eInvoiceMode: { type: "string", enum: ["blocked", "manual_portal", "gsp_api"] },
    turnoverTier: { type: "string", enum: ["under_5cr", "5cr_to_10cr", "10cr_and_above"] },
    enforceIrnBeforeDispatch: { type: "boolean" },
    eWayBillEnabled: { type: "boolean" },
    eWayBillMode: { type: "string", enum: ["none", "irp_integrated", "gsp_api", "manual_portal"] },
    eWayInterstateThresholdPaise: { type: "integer", minimum: 0, maximum: 100_000_000_00 },
    eWayIntrastateThresholdPaise: { type: "integer", minimum: 0, maximum: 100_000_000_00 },
    enforceEwbBeforeDispatch: { type: "boolean" },
    requireDispatchComplianceOnIssue: { type: "boolean" },
  },
};
export const pharmacyTaxProfileSchema = { body: {
  type: "object", additionalProperties: false,
  required: ["expectedRevision", "registration", "legalName", "address", "stateCode", "drugLicenceNumbers", "authorisedSignatory", "reviewReference", "pricesIncludeTax", "electronicReportingRequired", "minimumHsnDigits"],
  properties: { expectedRevision: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER - 1 },
    registration: { type: "string", enum: ["regular", "composition", "unregistered"] }, legalName: text, address: text,
    city: { type: "string", maxLength: 100 }, pincode: { type: "string", pattern: "^([0-9]{6})?$" },
    stateCode: { type: "string", pattern: "^[0-9]{2}$" }, gstin: { type: "string", maxLength: 15 },
    dispensaryMode: { type: "string", enum: ["licensed_pharmacy", "schedule_k_practitioner"] },
    medicalPractitionerRegNo: { type: "string", maxLength: 100 },
    drugLicenceNumbers: { type: "array", minItems: 0, maxItems: 10, items: text },
    wholesaleDrugLicenceNumbers: { type: "array", minItems: 0, maxItems: 10, items: text },
    drugLicences: {
      type: "array",
      minItems: 0,
      maxItems: 10,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["formType", "number"],
        properties: {
          formType: { type: "string", enum: ["20", "21", "20B", "21B", "20A", "21A", "20F", "20G", "other"] },
          number: { type: "string", minLength: 2, maxLength: 80 },
          validUntil: { type: "string", maxLength: 20 },
          stateCode: { type: "string", maxLength: 4 },
        },
      },
    },
    authorisedSignatory: text,
    wholesaleAuthorisedSignatory: { type: "string", maxLength: 500 },
    reviewReference: text,
    pricesIncludeTax: { type: "boolean" }, electronicReportingRequired: { type: "boolean" }, minimumHsnDigits: { type: "integer", enum: [4, 6, 8] },
    effectiveFrom: { type: "string", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" },
    itc01ClaimReference: { type: "string", maxLength: 100 },
    openingStockValuePaise: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    complianceConfig: complianceConfigSchema },
} };
export const medicineTaxReviewSchema = { body: {
  type: "object", additionalProperties: false, required: ["expectedRevision", "hsnCode", "unitCode", "gstRate", "treatment", "reviewReference"],
  properties: { expectedRevision: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER - 1 },
    hsnCode: { type: "string", pattern: "^[0-9]{4}([0-9]{2})?([0-9]{2})?$" }, gstRate: { type: "number", minimum: 0, maximum: 100 },
    unitCode: { type: "string", pattern: "^[A-Z]{3}$" },
    treatment: { type: "string", enum: ["taxable", "exempt", "nil_rated"] }, reviewReference: text },
} };
