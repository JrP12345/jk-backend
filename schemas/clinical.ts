const objectIdPattern = "^[0-9a-fA-F]{24}$";

export const objectIdParamSchema = {
  params: {
    type: "object",
    required: ["id"],
    properties: {
      id: { type: "string", pattern: objectIdPattern }
    },
    additionalProperties: false
  }
};

export const createMedicineSchema = {
  body: {
    type: "object",
    required: ["locationId", "name", "price"],
    properties: {
      locationId: { type: "string", pattern: objectIdPattern },
      organizationId: { type: "string", pattern: objectIdPattern },
      organization_id: { type: "string", pattern: objectIdPattern },
      name: { type: "string", minLength: 1 },
      genericName: { type: "string", minLength: 1 },
      stockQuantity: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      price: { type: "number", minimum: 0 },
      costPrice: { type: "number", minimum: 0 },
      wholesalePricing: { type: "object", additionalProperties: false, properties: {
        defaultRatePaise: { type: "integer", minimum: 0, maximum: 100_000_000_000 },
        ptrPaise: { type: "integer", minimum: 0, maximum: 100_000_000_000 },
        ptsPaise: { type: "integer", minimum: 0, maximum: 100_000_000_000 },
        schemes: {
          type: "array",
          maxItems: 10,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["label", "buyQuantity", "freeQuantity", "unit"],
            properties: {
              label: { type: "string", minLength: 1, maxLength: 40 },
              buyQuantity: { type: "integer", minimum: 1, maximum: 1_000_000 },
              freeQuantity: { type: "integer", minimum: 1, maximum: 1_000_000 },
              unit: { type: "string", enum: ["base", "pack"] },
              active: { type: "boolean" },
            },
          },
        },
      } },
      expiryDate: { type: "string", minLength: 1 },
      batchNumber: { type: "string", minLength: 1 },
      retailNonLot: { type: "boolean" },
      billingSupply: { type: "object", additionalProperties: false, required: ["batchNumber", "expiry", "mrpPaise"], properties: {
        batchNumber: { type: "string", minLength: 1, maxLength: 100 }, mrpPaise: { type: "integer", minimum: 0, maximum: 100_000_000_000 },
        expiry: { type: "object", additionalProperties: false, required: ["precision", "value"], properties: { precision: { type: "string", enum: ["day", "month"] }, value: { type: "string", minLength: 7, maxLength: 10 } } },
      } },
      manufacturer: { type: "string", maxLength: 200 },
      marketer: { type: "string", maxLength: 200 },
      composition: { type: "string", maxLength: 500 },
      supplierName: { type: "string", maxLength: 200 },
      dosageFormText: { type: "string", maxLength: 100 },
      packSizeText: { type: "string", maxLength: 200 },
      strength: { type: "string", maxLength: 80 },
      category: { type: "string", enum: ["tablet", "capsule", "syrup", "injection", "ointment", "drops", "inhaler", "other"] },
      scheduleType: { type: "string", enum: ["general", "otc", "schedule_g", "schedule_h", "schedule_h1", "schedule_x", "narcotic"] },
      reorderLevel: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      rackLocation: { type: "string", maxLength: 60 },
      hsnCode: { type: "string", pattern: "^\\d{4}(\\d{2})?(\\d{2})?$" }, gstRate: { type: "number", minimum: 0, maximum: 100 },
      barcodes: { type: "array", maxItems: 20, items: { type: "string", minLength: 1, maxLength: 64 } },
      packBarcodes: { type: "object", additionalProperties: false, properties: {
        baseBarcode: { type: "string", maxLength: 64 },
        packBarcode: { type: "string", maxLength: 64 },
        outerPackBarcode: { type: "string", maxLength: 64 },
      } },
      unitDefinition: { type: "object", additionalProperties: false, required: ["baseUnit", "packUnit", "unitsPerPack"], properties: {
        baseUnit: { type: "string", enum: ["tablet", "capsule", "ml", "g", "piece", "dose"] }, packUnit: { type: "string", enum: ["strip", "box", "bottle", "vial", "tube", "ampoule", "sachet", "pack", "piece"] },
        unitsPerPack: { type: "integer", minimum: 1, maximum: 1000000 },
        outerPackUnit: { type: "string", enum: ["strip", "box", "bottle", "vial", "tube", "ampoule", "sachet", "pack", "piece"] }, packsPerOuter: { type: "integer", minimum: 2, maximum: 1000000 } } },
    },
    additionalProperties: false
  }
};
export const updateMedicineSchema = { body: { ...createMedicineSchema.body, required: [], properties: {
  ...createMedicineSchema.body.properties, expectedUnitVersion: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER - 1 },
  expectedCatalogueUpdatedAt: { type: "string", format: "date-time" },
} } };
export const medicineListSchema = { querystring: { type: "object", additionalProperties: false, properties: {
  locationId: { type: "string", pattern: objectIdPattern }, organizationId: { type: "string", pattern: objectIdPattern }, organization_id: { type: "string", pattern: objectIdPattern },
  search: { type: "string", maxLength: 100 }, barcode: { type: "string", minLength: 1, maxLength: 64 },
  barcodes: { type: "array", minItems: 1, maxItems: 100, uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 64 } },
  medicineIds: { type: "string", pattern: "^[a-fA-F0-9]{24}(,[a-fA-F0-9]{24}){0,99}$", maxLength: 2499 },
  page: { type: "integer", minimum: 1, maximum: 100000 }, limit: { type: "integer", minimum: 1, maximum: 100 },
  stockFilter: { type: "string", enum: ["all", "low", "out", "expired"] },
  barcodeFilter: { type: "string", enum: ["all", "assigned", "missing"] },
  reviewStatus: { type: "string", enum: ["all", "pending_any", "pending_tax", "pending_dispensing", "missing_units", "reference_drift"] },
} } };

export const stockAdjustmentSchema = {
  body: {
    type: "object", additionalProperties: false, required: ["medicineId", "newQuantity", "reason"],
    properties: {
      medicineId: { type: "string", pattern: objectIdPattern },
      batchId: { type: "string", pattern: objectIdPattern },
      newQuantity: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      expectedQuantity: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      expectedRevision: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER - 1 },
      clientRequestId: { type: "string", pattern: "^[a-zA-Z0-9_-]{8,100}$" },
      reason: { type: "string", enum: ["physical_audit", "damaged", "expired", "recall_disposal", "restock", "other"] },
      notes: { type: "string", maxLength: 500 },
    },
  },
};

export const dispensePrescriptionSchema = {
  body: {
    type: "object",
    required: ["patientId", "locationId", "items"],
    properties: {
      patientId: { type: "string", pattern: objectIdPattern },
      locationId: { type: "string", pattern: objectIdPattern },
      doctorId: { type: "string", pattern: objectIdPattern },
      encounterId: { type: "string", pattern: objectIdPattern },
      appointmentId: { type: "string", pattern: objectIdPattern },
      vaultCustodyVerified: { type: "boolean" },
      scheduleXControl: {
        type: "object",
        additionalProperties: false,
        properties: {
          vaultCustodyVerified: { type: "boolean" },
        },
      },
      prescriptionIds: {
        type: "array",
        maxItems: 200,
        items: { type: "string", pattern: objectIdPattern },
      },
      prescriptionAllocations: {
        type: "array", minItems: 1, maxItems: 200,
        items: {
          type: "object", required: ["prescriptionId", "medicineId", "quantity"], additionalProperties: false,
          properties: {
            prescriptionId: { type: "string", pattern: objectIdPattern },
            medicineId: { type: "string", pattern: objectIdPattern },
            quantity: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
            expectedFulfillmentRevision: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER - 1 },
            expectedRemainingQuantity: { type: "integer", minimum: 0, maximum: 1_000_000 },
          },
        },
      },
      items: {
        type: "array",
        minItems: 1,
        maxItems: 100,
        items: {
          type: "object",
          required: ["medicineId", "quantity"],
          properties: {
            medicineId: { type: "string", pattern: objectIdPattern },
            quantity: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER }
          },
          additionalProperties: false
        }
      }
    },
    additionalProperties: false
  }
};

export const createLabTestSchema = {
  body: {
    type: "object",
    required: ["locationId", "name", "code", "department", "sampleType", "price", "normalRange"],
    properties: {
      locationId: { type: "string", pattern: objectIdPattern },
      name: { type: "string", minLength: 1 },
      code: { type: "string", minLength: 1 },
      department: { type: "string", minLength: 1 },
      sampleType: { type: "string", minLength: 1 },
      price: { type: "number", minimum: 0 },
      normalRange: { type: "string", minLength: 1 }
    },
    additionalProperties: false
  }
};

export const createLabOrderSchema = {
  body: {
    type: "object",
    required: ["locationId", "patientId", "doctorId", "testId"],
    properties: {
      locationId: { type: "string", pattern: objectIdPattern },
      patientId: { type: "string", pattern: objectIdPattern },
      doctorId: { type: "string", pattern: objectIdPattern },
      testId: { type: "string", pattern: objectIdPattern }
    },
    additionalProperties: false
  }
};

export const uploadLabResultSchema = {
  params: {
    type: "object",
    required: ["id"],
    properties: {
      id: { type: "string", pattern: objectIdPattern }
    },
    additionalProperties: false
  },
  body: {
    type: "object",
    required: ["value"],
    properties: {
      value: { type: "string", minLength: 1 },
      notes: { type: "string" },
      attachmentUrl: { type: "string" }
    },
    additionalProperties: false
  }
};

export const updateLabOrderStatusSchema = {
  params: objectIdParamSchema.params,
  body: {
    type: "object",
    required: ["status"],
    properties: {
      status: {
        type: "string",
        enum: ["ordered", "sample-collected", "processing", "result-uploaded", "cancelled"]
      },
      cancellationReason: { type: "string", minLength: 1 }
    },
    additionalProperties: false,
    allOf: [
      {
        if: {
          properties: { status: { const: "cancelled" } },
          required: ["status"]
        },
        then: { required: ["cancellationReason"] }
      }
    ]
  }
};

export const collectLabSampleSchema = objectIdParamSchema;

export const labOrdersQuerySchema = {
  querystring: {
    type: "object",
    properties: {
      orderId: { type: "string", pattern: objectIdPattern },
      locationId: { type: "string", pattern: objectIdPattern },
      patientId: { type: "string", pattern: objectIdPattern },
      status: {
        type: "string",
        enum: ["ordered", "sample-collected", "processing", "result-uploaded", "cancelled"]
      },
      page: { type: "string", pattern: "^[0-9]{1,6}$" },
      limit: { type: "string", pattern: "^[0-9]{1,3}$" }
    },
    additionalProperties: false
  }
};

export const labTestsQuerySchema = {
  querystring: {
    type: "object",
    properties: {
      locationId: { type: "string", pattern: objectIdPattern },
      page: { type: "string", pattern: "^[0-9]{1,6}$" },
      limit: { type: "string", pattern: "^[0-9]{1,3}$" }
    },
    additionalProperties: false
  }
};

export const patientLabComparisonSchema = {
  params: {
    type: "object",
    required: ["patientId"],
    properties: {
      patientId: { type: "string", pattern: objectIdPattern }
    },
    additionalProperties: false
  }
};

export const labTatMetricsSchema = {
  querystring: {
    type: "object",
    properties: {
      locationId: { type: "string", pattern: objectIdPattern }
    },
    additionalProperties: false
  }
};

export const createImagingStudySchema = {
  body: {
    type: "object",
    required: ["patientId", "locationId", "modality", "studyDescription"],
    properties: {
      patientId: { type: "string", pattern: objectIdPattern },
      locationId: { type: "string", pattern: objectIdPattern },
      modality: { type: "string", enum: ["CR", "DX", "CT", "MR", "US", "MG"] },
      studyDescription: { type: "string", minLength: 1 },
      dicomWebUrl: { type: "string" }
    },
    additionalProperties: false
  }
};

export const imagingStudiesQuerySchema = {
  querystring: {
    type: "object",
    properties: {
      locationId: { type: "string", pattern: objectIdPattern },
      patientId: { type: "string", pattern: objectIdPattern },
      modality: { type: "string", enum: ["CR", "DX", "CT", "MR", "US", "MG"] },
      page: { type: "string", pattern: "^[0-9]{1,6}$" },
      limit: { type: "string", pattern: "^[0-9]{1,3}$" }
    },
    additionalProperties: false
  }
};

export const updateImagingStudyStatusSchema = {
  params: objectIdParamSchema.params,
  body: {
    type: "object",
    required: ["status"],
    properties: {
      status: { type: "string", enum: ["requested", "in_progress", "completed", "reported", "cancelled"] }
    },
    additionalProperties: false
  }
};

export const signRadiologyReportSchema = {
  params: objectIdParamSchema.params,
  body: {
    type: "object",
    required: ["radiologyReport"],
    properties: {
      radiologyReport: { type: "string", minLength: 1 }
    },
    additionalProperties: false
  }
};

export const createTeleSessionSchema = {
  body: {
    type: "object",
    required: ["appointmentId"],
    properties: {
      appointmentId: { type: "string", pattern: objectIdPattern }
    },
    additionalProperties: false
  }
};

export const teleSessionAppointmentParamSchema = {
  params: {
    type: "object",
    required: ["appointmentId"],
    properties: {
      appointmentId: { type: "string", pattern: objectIdPattern }
    },
    additionalProperties: false
  }
};

export const teleSessionIdParamSchema = objectIdParamSchema;

export const teleSessionsQuerySchema = {
  querystring: {
    type: "object",
    properties: {
      locationId: { type: "string", pattern: objectIdPattern },
      status: { type: "string", enum: ["scheduled", "active", "ended", "missed"] },
      page: { type: "string", pattern: "^[0-9]{1,6}$" },
      limit: { type: "string", pattern: "^[0-9]{1,3}$" }
    },
    additionalProperties: false
  }
};

export const updateTeleSessionNotesSchema = {
  params: objectIdParamSchema.params,
  body: {
    type: "object",
    minProperties: 1,
    properties: {
      clinicalNotes: { type: "string" },
      vitalsRecorded: {
        type: "object",
        properties: {
          bp: { type: "string" },
          pulse: { type: "string" },
          temp: { type: "string" },
          spo2: { type: "string" }
        },
        additionalProperties: false
      }
    },
    additionalProperties: false
  }
};

export const teleSessionSignalSchema = {
  params: objectIdParamSchema.params,
  body: {
    type: "object",
    required: ["signalType", "payload"],
    properties: {
      signalType: { type: "string", minLength: 1, maxLength: 100 },
      payload: { type: "object" }
    },
    additionalProperties: false
  }
};

export const shiftsQuerySchema = {
  querystring: {
    type: "object",
    properties: {
      locationId: { type: "string", pattern: objectIdPattern },
      date: { type: "string", minLength: 1 },
      ward: { type: "string" },
      staffRole: { type: "string", enum: ["ALL", "Nurse", "Doctor", "Technician", "Admin", "Pharmacist"] },
      status: { type: "string", enum: ["ALL", "scheduled", "checked_in", "checked_out", "absent", "swapped"] }
    },
    additionalProperties: false
  }
};

export const createShiftSchema = {
  body: {
    type: "object",
    required: ["locationId", "staffName", "shiftDate", "shiftType"],
    properties: {
      locationId: { type: "string", pattern: objectIdPattern },
      departmentId: { type: "string", pattern: objectIdPattern },
      staffId: { type: "string", pattern: objectIdPattern },
      staffName: { type: "string", minLength: 1 },
      staffRole: { type: "string", enum: ["Nurse", "Doctor", "Technician", "Admin", "Pharmacist"] },
      shiftDate: { type: "string", minLength: 1 },
      shiftType: { type: "string", enum: ["morning", "evening", "night", "general", "on_call"] },
      startTime: { type: "string", minLength: 1 },
      endTime: { type: "string", minLength: 1 },
      ward: { type: "string" },
      assignedPatientsCount: { type: "number", minimum: 0 }
    },
    additionalProperties: false
  }
};

export const updateShiftStatusSchema = {
  params: objectIdParamSchema.params,
  body: {
    type: "object",
    required: ["status"],
    properties: {
      status: { type: "string", enum: ["scheduled", "checked_in", "checked_out", "absent", "swapped"] },
      overtimeHours: { type: "number", minimum: 0 }
    },
    additionalProperties: false
  }
};

export const updateShiftHandoverSchema = {
  params: objectIdParamSchema.params,
  body: {
    type: "object",
    required: ["handoverNotes"],
    properties: {
      handoverNotes: { type: "string" }
    },
    additionalProperties: false
  }
};

export const deleteShiftSchema = objectIdParamSchema;
