import { afterEach, describe, expect, it } from "vitest";
import { CommandError } from "../services/CommandReceiptService.ts";
import {
  assertEwbCancelWindow,
  assertEwbExtensionWindow,
  assertMandatoryRegistrationForCompliance,
  buildNicEinvoiceJson,
  buildNicEwbJson,
  computeEstimatedEwbValidUntil,
  computeNicExpectedIrn,
  defaultIntrastateEwbThresholdPaise,
  documentAgeCalendarDays,
  evaluateCompliancePolicy,
  ewayConsignmentValuePaise,
  formatEwbTimestampIst,
  mapComplianceErrorRemediation,
  normalizePinCode,
  normalizeTransporterId,
  normalizeVehicleNumber,
  resolveNicAuthPublicKeyPem,
  setIrpQrVerificationPublicKeysForTesting,
  validateDispatchPartBCompleteness,
  validateGenuineEwbBundle,
  validateGenuineIrnBundle,
  verifyAndBindIrnEvidence,
} from "../utilities/pharmacyCompliance.ts";
import {
  assertPublicEgressHost,
  getApprovedProviderHosts,
  isPrivateOrReservedIp,
  scrubGatewaySecrets,
  setGatewayDnsResolverForTesting,
  validateApprovedGatewayUrl,
} from "../utilities/pharmacyGatewaySecurity.ts";
import { createTestIrpKeypair, signTestNicIrnEvidence } from "./helpers/eInvoiceTestSigner.ts";

describe("Pharmacy B2B GST Compliance Rules & NIC Payloads", () => {
  it("normalizes Indian vehicle numbers, transporter IDs, and 6-digit PIN codes while rejecting invalid values", () => {
    expect(normalizeVehicleNumber(" gj-01-ab 1234 ")).toBe("GJ01AB1234");
    expect(() => normalizeVehicleNumber("INVALID-1")).toThrow(CommandError);

    expect(normalizeTransporterId("24aaace1234f1z5")).toBe("24AAACE1234F1Z5");
    expect(() => normalizeTransporterId("BADGSTIN")).toThrow(CommandError);

    expect(normalizePinCode(" 380015 ")).toBe("380015");
    expect(() => normalizePinCode("080015")).toThrow(CommandError);
    expect(() => normalizePinCode("12345")).toThrow(CommandError);
  });

  it("validates authentic IRP IRN & EWB bundles and strictly rejects fake or synthetic values", () => {
    const validIrn = "a".repeat(64);
    const validQr = "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJkYXRhIjoiZ2VudWluZSJ9.sig123456";
    expect(
      validateGenuineIrnBundle({
        irn: validIrn,
        ackNo: "112400123456",
        ackDt: "2026-11-29 10:15:00",
        signedQrCode: validQr,
      }),
    ).toEqual({
      irn: validIrn,
      ackNo: "112400123456",
      ackDt: "2026-11-29 10:15:00",
      signedQrCode: validQr,
    });

    expect(() =>
      validateGenuineIrnBundle({
        irn: "not-64-hex",
        ackNo: "112400123456",
        ackDt: "2026-11-29 10:15:00",
        signedQrCode: validQr,
      }),
    ).toThrow(CommandError);

    expect(() =>
      validateGenuineIrnBundle({
        irn: validIrn,
        ackNo: "112400123456",
        ackDt: "2026-11-29 10:15:00",
        signedQrCode: "FAKE-QR-CODE-FOR-TESTING-12345",
      }),
    ).toThrow(CommandError);

    expect(
      validateGenuineEwbBundle({
        ewbNo: "141001234567",
        ewbDate: "29/11/2026 10:20:00",
        validUntil: "30/11/2026 23:59:00",
      }).ewbNo,
    ).toBe("141001234567");
    expect(() => validateGenuineEwbBundle({ ewbNo: "12345", ewbDate: "29/11/2026" })).toThrow(CommandError);
  });

  it("evaluates E-Invoice turnover tiers, E-Way Bill exempt exclusion, and inter-state job work mandatory rule", () => {
    // Mixed consignment: ₹40,000 taxable + ₹30,000 exempt = ₹70,000 invoice total, but Rule 138 consignment value is ₹40,000 (< ₹50k)
    const mixedLines = [
      { gstRate: 12, grossAmountPaise: 4_000_000 },
      { gstRate: 0, grossAmountPaise: 3_000_000 },
    ];
    expect(ewayConsignmentValuePaise(mixedLines, 0)).toBe(4_000_000);

    const mixedPolicy = evaluateCompliancePolicy({
      sellerProfile: {
        registration: "regular",
        electronicReportingRequired: false,
        complianceConfig: {
          turnoverTier: "10cr_and_above",
          eInvoiceMode: "gsp_api",
          eWayBillEnabled: true,
          eWayBillMode: "irp_integrated",
          eWayInterstateThresholdPaise: 5_000_000,
        },
      },
      buyerGstRegistration: "registered",
      buyerGstin: "27AAACD1111F1Z5",
      documentKind: "tax_invoice",
      invoiceType: "B2B",
      isInterstate: true,
      lines: mixedLines,
    });
    expect(mixedPolicy.eInvoiceApplicable).toBe(true);
    expect(mixedPolicy.eWayBillApplicable).toBe(false);

    // Inter-state Job Work Delivery Challan: mandatory E-Way Bill EVEN BELOW ₹50,000
    const jobWorkPolicy = evaluateCompliancePolicy({
      sellerProfile: {
        registration: "regular",
        complianceConfig: {
          turnoverTier: "10cr_and_above",
          eInvoiceMode: "gsp_api",
          eWayBillEnabled: true,
          eWayBillMode: "gsp_api",
          eWayInterstateThresholdPaise: 5_000_000,
        },
      },
      documentKind: "delivery_challan",
      movementReason: "job_work",
      isInterstate: true,
      lines: [{ gstRate: 12, grossAmountPaise: 1_200_000 }],
    });
    expect(jobWorkPolicy.eInvoiceApplicable).toBe(false);
    expect(jobWorkPolicy.eWayBillApplicable).toBe(true);
    expect(jobWorkPolicy.eWayBillReason).toMatch(/Rule 138\(3\)/);
  });

  it("enforces mandatory PIN/GSTIN/docNo checks and builds NIC v1.1 INV & CRN payloads", () => {
    expect(() =>
      assertMandatoryRegistrationForCompliance({
        sellerProfile: { gstin: "24AAACE1234F1Z5", stateCode: "24", pincode: "" },
        buyerSnapshot: { gstin: "27AAACD1111F1Z5", stateCode: "27", pincode: "400001" },
        documentNumber: "B2B/26-27/0001",
        requireEinvoiceFields: true,
        requireEwbPinFields: false,
      }),
    ).toThrow(/PIN code/);

    const irpJson = buildNicEinvoiceJson({
      docType: "INV",
      docNo: "B2B/26-27/0001",
      issuedAt: new Date("2026-11-29T06:00:00.000Z"),
      seller: { gstin: "24AAACE1234F1Z5", legalName: "Ekavyu Depot", address: "Sanand", city: "Ahmedabad", pincode: "380015", stateCode: "24" },
      buyer: { gstin: "27AAACD1111F1Z5", legalName: "Mumbai Chemist", pos: "27", address: "Andheri", city: "Mumbai", pincode: "400053", stateCode: "27" },
      lines: [{
        slNo: 1,
        description: "Amoxicillin 500mg",
        hsnCode: "3004",
        quantity: 12,
        freeQuantity: 2,
        unitCode: "STRIP",
        unitRatePaise: 10000,
        totAmtPaise: 100000,
        discountPaise: 0,
        assAmtPaise: 100000,
        gstRate: 12,
        igstPaise: 12000,
        cgstPaise: 0,
        sgstPaise: 0,
        totItemValPaise: 112000,
      }],
      totals: {
        assValPaise: 1000,
        cgstValPaise: 0,
        sgstValPaise: 0,
        igstValPaise: 12000,
        discountPaise: 0,
        roundOffPaise: 0,
        totInvValPaise: 112000,
      },
      ewbDetails: { transMode: "road", vehicleNo: "GJ01AB1234", distanceKm: 520 },
    });
    expect(irpJson.Version).toBe("1.1");
    expect(irpJson.DocDtls).toEqual({ Typ: "INV", No: "B2B/26-27/0001", Dt: "29/11/2026" });
    expect(irpJson.ItemList[0].FreeQty).toBe(2);
    expect(irpJson.EwbDtls?.VehNo).toBe("GJ01AB1234");

    const ewbJson = buildNicEwbJson({
      userGstin: "24AAACE1234F1Z5",
      docType: "CHL",
      subSupplyType: "4",
      docNo: "DC2627/00001",
      docDate: new Date("2026-11-29T06:00:00.000Z"),
      seller: { gstin: "24AAACE1234F1Z5", legalName: "Ekavyu Depot", address: "Sanand", pincode: "380015", stateCode: "24" },
      buyer: { gstin: "27AAACD1111F1Z5", legalName: "Job Worker", address: "Pune", pincode: "411001", stateCode: "27", pos: "27" },
      totals: { totalValuePaise: 100000, cgstPaise: 0, sgstPaise: 0, igstPaise: 12000, totInvValuePaise: 112000 },
      dispatch: { transportMode: "rail", consignmentRef: "RR-8822", consignmentDate: "2026-11-29", distanceKm: 610 },
      items: [{ description: "Blister Pack Batch", hsnCode: "3004", quantity: 100, unitCode: "TAB", taxablePaise: 100000, cgstRate: 0, sgstRate: 0, igstRate: 12 }],
    });
    expect(ewbJson.docType).toBe("CHL");
    expect(ewbJson.subSupplyType).toBe("4");
    expect(ewbJson.transMode).toBe("2");
    expect(ewbJson.transDocNo).toBe("RR-8822");

    expect(validateDispatchPartBCompleteness({ transportMode: "road", vehicleNo: "GJ01AB1234" })).toEqual([]);
    expect(validateDispatchPartBCompleteness({ transportMode: "road" }).length).toBeGreaterThan(0);
    expect(documentAgeCalendarDays(new Date("2026-10-01T00:00:00Z"), new Date("2026-11-29T00:00:00Z"))).toBeGreaterThan(30);
  });

  afterEach(() => {
    setIrpQrVerificationPublicKeysForTesting(null);
    setGatewayDnsResolverForTesting(null);
  });

  it("verifies RS256 signed QR claims, deterministic IRN digest, composition/debit-note/DE applicability, PrecDocDtls, and Error 2323 ShipDtls omission", () => {
    const kp = createTestIrpKeypair();
    setIrpQrVerificationPublicKeysForTesting([kp.publicKeyPem]);
    const issuedAt = new Date("2026-06-15T06:30:00.000Z");

    const signed = signTestNicIrnEvidence({
      privateKeyPem: kp.privateKeyPem,
      sellerGstin: "24AAACE1234F1Z5",
      buyerGstin: "27AAACD1111F1Z5",
      docType: "INV",
      docNo: "B2B/26-27/0001",
      issuedAt,
      totalValuePaise: 112000,
    });

    const verified = verifyAndBindIrnEvidence({
      ...signed,
      expected: {
        sellerGstin: "24AAACE1234F1Z5",
        buyerGstin: "27AAACD1111F1Z5",
        docType: "INV",
        docNo: "B2B/26-27/0001",
        issuedAt,
        totalValuePaise: 112000,
      },
      verificationMode: "qr_signature",
    });
    expect(verified.verificationMethod).toBe("nic_qr_signature");
    expect(verified.irn).toBe(
      computeNicExpectedIrn({
        sellerGstin: "24AAACE1234F1Z5",
        issuedAt,
        docType: "INV",
        docNo: "B2B/26-27/0001",
      }),
    );

    // Rejects wrong amount, wrong GSTIN, wrong FY, alg=none JWT, or unsigned payload
    expect(() =>
      verifyAndBindIrnEvidence({
        ...signed,
        expected: {
          sellerGstin: "24AAACE1234F1Z5",
          buyerGstin: "27AAACD1111F1Z5",
          docType: "INV",
          docNo: "B2B/26-27/0001",
          issuedAt,
          totalValuePaise: 112500,
        },
        verificationMode: "qr_signature",
      }),
    ).toThrow(CommandError);

    expect(() =>
      verifyAndBindIrnEvidence({
        ...signed,
        expected: {
          sellerGstin: "24AAACE1234F1Z5",
          buyerGstin: "27AAACD1111F1Z5",
          docType: "INV",
          docNo: "B2B/26-27/0001",
          issuedAt: new Date("2025-06-15T06:30:00.000Z"),
          totalValuePaise: 112000,
        },
        verificationMode: "qr_signature",
      }),
    ).toThrow(CommandError);

    const [, payloadB64] = signed.signedQrCode.split(".");
    const algNoneHeader = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    expect(() =>
      verifyAndBindIrnEvidence({
        ...signed,
        signedQrCode: `${algNoneHeader}.${payloadB64}.fakeSig`,
        expected: {
          sellerGstin: "24AAACE1234F1Z5",
          buyerGstin: "27AAACD1111F1Z5",
          docType: "INV",
          docNo: "B2B/26-27/0001",
          issuedAt,
          totalValuePaise: 112000,
        },
        verificationMode: "qr_signature",
      }),
    ).toThrow(CommandError);

    // Composition buyer GSTIN, GST Debit Note (DBN), and Deemed Export (DE) applicability
    const compPolicy = evaluateCompliancePolicy({
      sellerProfile: { registration: "regular", complianceConfig: { turnoverTier: "5cr_to_10cr", eInvoiceMode: "manual_portal" } },
      buyerGstRegistration: "composition",
      buyerGstin: "27AAACD1111F1Z5",
      documentKind: "debit_note",
      invoiceType: "B2B",
      isInterstate: true,
      lines: [{ gstRate: 12, grossAmountPaise: 10000 }],
    });
    expect(compPolicy.eInvoiceApplicable).toBe(true);

    // Commercial notes are NOT e-Invoice applicable
    const commPolicy = evaluateCompliancePolicy({
      sellerProfile: { registration: "regular", complianceConfig: { turnoverTier: "10cr_and_above", eInvoiceMode: "gsp_api" } },
      buyerGstRegistration: "registered",
      buyerGstin: "27AAACD1111F1Z5",
      documentKind: "credit_note",
      invoiceType: "B2B",
      isInterstate: true,
      isCommercialNote: true,
      lines: [{ gstRate: 0, grossAmountPaise: 10000 }],
    });
    expect(commPolicy.eInvoiceApplicable).toBe(false);

    // NIC JSON omits ShipDtls.Gstin when identical to BuyerDtls.Gstin (NIC error 2323) & supports PrecDocDtls
    const nicCrn = buildNicEinvoiceJson({
      docType: "CRN",
      docNo: "CRN/26-27/0001",
      issuedAt,
      seller: { gstin: "24AAACE1234F1Z5", legalName: "Ekavyu Depot", address: "Sanand", pincode: "380015", stateCode: "24" },
      buyer: { gstin: "27AAACD1111F1Z5", legalName: "MedBuy", pos: "27", address: "Pune", pincode: "411001", stateCode: "27" },
      shipTo: { gstin: "27AAACD1111F1Z5", legalName: "MedBuy Warehouse", address: "Bhiwandi", pincode: "421302", stateCode: "27" },
      lines: [{ slNo: 1, description: "Return item", hsnCode: "3004", quantity: 1, unitCode: "BOX", unitRatePaise: 10000, totAmtPaise: 10000, discountPaise: 0, assAmtPaise: 10000, gstRate: 12, igstPaise: 1200, cgstPaise: 0, sgstPaise: 0, totItemValPaise: 11200 }],
      totals: { assValPaise: 10000, cgstValPaise: 0, sgstValPaise: 0, igstValPaise: 1200, discountPaise: 0, roundOffPaise: 0, totInvValPaise: 11200 },
      precedingDocs: [{ invNo: "B2B/26-27/0001", invDt: issuedAt }],
    });
    expect((nicCrn as any).ShipDtls?.Gstin).toBeUndefined();
    expect((nicCrn as any).ShipDtls?.Pin).toBe(421302);
    expect((nicCrn as any).RefDtls?.PrecDocDtls).toEqual([{ InvNo: "B2B/26-27/0001", InvDt: "15/06/2026" }]);
  });

  it("enforces approved gateway allowlists, SSRF IP/DNS protections, and secret scrubbing", async () => {
    expect(validateApprovedGatewayUrl("https://einvoice1.gst.gov.in/", "nic_irp_v1", "production")).toBe("https://einvoice1.gst.gov.in");
    expect(() => validateApprovedGatewayUrl("http://einvoice1.gst.gov.in", "nic_irp_v1", "production")).toThrow(CommandError);
    expect(() => validateApprovedGatewayUrl("https://einv-apisandbox.nic.in", "nic_irp_v1", "production")).toThrow(CommandError);
    expect(() => validateApprovedGatewayUrl("https://169.254.169.254", "generic_gsp_rest", "sandbox")).toThrow(CommandError);
    expect(() => validateApprovedGatewayUrl("https://user:pass@einvoice1.gst.gov.in", "nic_irp_v1", "production")).toThrow(CommandError);
    expect(() => validateApprovedGatewayUrl("https://evil.attacker.test", "generic_gsp_rest", "sandbox")).toThrow(CommandError);

    expect(isPrivateOrReservedIp("127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("169.254.169.254")).toBe(true);
    expect(isPrivateOrReservedIp("::ffff:10.0.0.5")).toBe(true);
    expect(isPrivateOrReservedIp("8.8.8.8")).toBe(false);

    setGatewayDnsResolverForTesting(async () => [{ address: "10.0.0.12", family: 4 }]);
    await expect(assertPublicEgressHost("gstsandbox.charteredinfo.com")).rejects.toThrow(CommandError);

    expect(scrubGatewaySecrets("Error token=my-secret pwd=topsecret123", ["my-secret", "topsecret123"])).not.toContain("topsecret123");
    expect(scrubGatewaySecrets("Error token=my-secret pwd=topsecret123", ["my-secret", "topsecret123"])).not.toContain("my-secret");
  });

  it("keeps statutory Rule 138 applicability active when API integration is disabled and enforces extension/cancel windows", () => {
    const manualFallback = evaluateCompliancePolicy({
      sellerProfile: {
        registration: "regular",
        stateCode: "24",
        complianceConfig: {
          eWayBillEnabled: false,
          eWayBillMode: "none",
          enforceEwbBeforeDispatch: true,
        },
      },
      documentKind: "tax_invoice",
      invoiceType: "B2B",
      buyerGstRegistration: "registered",
      buyerGstin: "27AAACD1111F1Z5",
      isInterstate: true,
      lines: [{ gstRate: 12, taxTreatment: "taxable", grossAmountPaise: 6_000_000 }],
    });
    expect(manualFallback.eWayBillApplicable).toBe(true);
    expect(manualFallback.eWayBillMode).toBe("manual_portal");
    expect(manualFallback.eWayBillApiEnabled).toBe(false);
    expect(manualFallback.enforceEwbBeforeDispatch).toBe(true);

    // State-wise intra-state default threshold: Maharashtra (27) defaults to Rs 1,00,000 unless overridden
    expect(defaultIntrastateEwbThresholdPaise("27")).toBe(10_000_000);
    expect(defaultIntrastateEwbThresholdPaise("24")).toBe(5_000_000);
    const mhIntra = evaluateCompliancePolicy({
      sellerProfile: { registration: "regular", stateCode: "27", complianceConfig: { eWayBillEnabled: false, eWayBillMode: "none" } },
      documentKind: "tax_invoice",
      buyerGstRegistration: "registered",
      buyerGstin: "27AAACD1111F1Z5",
      isInterstate: false,
      lines: [{ gstRate: 12, taxTreatment: "taxable", grossAmountPaise: 8_000_000 }],
    });
    expect(mhIntra.eWayBillThresholdPaise).toBe(10_000_000);
    expect(mhIntra.eWayBillApplicable).toBe(false);

    // Extension window (-8h to +8h around validUntil & 360-day cumulative cap)
    const now = new Date();
    expect(() =>
      assertEwbExtensionWindow({
        ewbDate: formatEwbTimestampIst(now.getTime() - 2 * 86400_000),
        validUntil: formatEwbTimestampIst(now.getTime() + 12 * 3600_000),
        now,
      }),
    ).toThrow(CommandError);
    expect(() =>
      assertEwbExtensionWindow({
        ewbDate: formatEwbTimestampIst(now.getTime() - 2 * 86400_000),
        validUntil: formatEwbTimestampIst(now.getTime() + 4 * 3600_000),
        now,
      }),
    ).not.toThrow();
    expect(() =>
      assertEwbExtensionWindow({
        ewbDate: formatEwbTimestampIst(now.getTime() - 361 * 86400_000),
        validUntil: formatEwbTimestampIst(now.getTime() + 2 * 3600_000),
        now,
      }),
    ).toThrow(/360-day/);

    // Cancellation window: >24h or post-dispatch blocked
    expect(() =>
      assertEwbCancelWindow({
        ewbDate: formatEwbTimestampIst(now.getTime() - 25 * 3600_000),
        dispatchStatus: "packed",
        now,
      }),
    ).toThrow(/24 hours/);
    expect(() =>
      assertEwbCancelWindow({
        ewbDate: formatEwbTimestampIst(now.getTime() - 1 * 3600_000),
        dispatchStatus: "dispatched",
        now,
      }),
    ).toThrow(/physical dispatch/);

    // Estimated validity (1 day/200 km regular vs 1 day/20 km ODC)
    const regValid = computeEstimatedEwbValidUntil({ generatedAt: "2026-12-06T09:00:00+05:30", distanceKm: 350, vehicleType: "regular" });
    const odcValid = computeEstimatedEwbValidUntil({ generatedAt: "2026-12-06T09:00:00+05:30", distanceKm: 350, vehicleType: "over_dimensional" });
    expect(regValid).not.toBe(odcValid);

    // NIC EWB JSON supports Purchase Return ("3"), Others subSupplyDesc, and separate dispatchFrom (transactionType 4)
    const retEwbJson = buildNicEwbJson({
      userGstin: "24AAACE1234F1Z5",
      docType: "CHL",
      subSupplyType: "3",
      docNo: "PR-RET00001",
      docDate: now,
      seller: {
        gstin: "24AAACE1234F1Z5",
        legalName: "Ekavyu Depot",
        address: "Reg Office",
        pincode: "380015",
        stateCode: "24",
        dispatchFrom: { address: "Godown 2", pincode: "395001", stateCode: "24" },
      },
      buyer: {
        gstin: "27AAACD1111F1Z5",
        legalName: "Supplier Co",
        address: "Mumbai",
        pincode: "400001",
        stateCode: "27",
        pos: "27",
        shipTo: { gstin: "27AAACD1111F1Z5", legalName: "Supplier Returns", address: "Bhiwandi", pincode: "421302", stateCode: "27" },
      },
      totals: { totalValuePaise: 6_000_000, cgstPaise: 0, sgstPaise: 0, igstPaise: 720_000, totInvValuePaise: 6_720_000 },
      dispatch: { transportMode: "road", distanceKm: 250, vehicleNo: "GJ01AB1234", vehicleType: "over_dimensional" },
      items: [{ description: "Returned Batch", hsnCode: "3004", quantity: 10, unitCode: "BOX", taxablePaise: 6_000_000, cgstRate: 0, sgstRate: 0, igstRate: 12 }],
    });
    expect(retEwbJson.subSupplyType).toBe("3");
    expect(retEwbJson.transactionType).toBe(4);
    expect(retEwbJson.fromPincode).toBe(395001);
    expect((retEwbJson as any).shipToGSTIN).toBeUndefined();
    expect(retEwbJson.vehicleType).toBe("O");
  });

  it("separates NIC RSA public keys per environment, maps error remediations, and isolates provider host allowlists", () => {
    const prevSandboxKey = process.env.NIC_IRP_SANDBOX_PUBLIC_KEY_PEM;
    const prevProdKey = process.env.NIC_IRP_PRODUCTION_PUBLIC_KEY_PEM;
    try {
      const sbxKp = createTestIrpKeypair();
      const prodKp = createTestIrpKeypair();
      process.env.NIC_IRP_SANDBOX_PUBLIC_KEY_PEM = sbxKp.publicKeyPem;
      process.env.NIC_IRP_PRODUCTION_PUBLIC_KEY_PEM = prodKp.publicKeyPem;

      const sbxResolved = resolveNicAuthPublicKeyPem("sandbox");
      const prodResolved = resolveNicAuthPublicKeyPem("production");
      expect(sbxResolved.source).toBe("env_sandbox");
      expect(prodResolved.source).toBe("env_production");
      expect(sbxResolved.pem).not.toBe(prodResolved.pem);

      expect(mapComplianceErrorRemediation("2150").requiresReconcile).toBe(true);
      expect(mapComplianceErrorRemediation("1005").category).toBe("token");
      expect(mapComplianceErrorRemediation("1001").category).toBe("auth");
      expect(mapComplianceErrorRemediation("429").category).toBe("rate_limit");

      expect(getApprovedProviderHosts("taxpro_gsp", "sandbox")).toContain("gstsandbox.charteredinfo.com");
      expect(getApprovedProviderHosts("sandbox_co_in", "sandbox")).toContain("test-api.sandbox.co.in");
      expect(validateApprovedGatewayUrl("https://gstsandbox.charteredinfo.com", "taxpro_gsp", "sandbox")).toBe("https://gstsandbox.charteredinfo.com");
      expect(() => validateApprovedGatewayUrl("https://gstsandbox.charteredinfo.com", "taxpro_gsp", "production")).toThrow(CommandError);
      expect(() => validateApprovedGatewayUrl("https://api.sandbox.co.in", "sandbox_co_in", "sandbox")).toThrow(CommandError);

      const redacted = scrubGatewaySecrets(
        'GET /auth?aspid=ASP123&ewbpwd=SuperSecret9 x-api-key="KEY999" x-api-secret="SEC888" x-access-token="TOK777"',
        ["ASP123", "SuperSecret9", "KEY999", "SEC888", "TOK777"],
      );
      expect(redacted).not.toContain("ASP123");
      expect(redacted).not.toContain("SuperSecret9");
      expect(redacted).not.toContain("KEY999");
      expect(redacted).not.toContain("SEC888");
      expect(redacted).not.toContain("TOK777");
    } finally {
      if (prevSandboxKey === undefined) delete process.env.NIC_IRP_SANDBOX_PUBLIC_KEY_PEM;
      else process.env.NIC_IRP_SANDBOX_PUBLIC_KEY_PEM = prevSandboxKey;
      if (prevProdKey === undefined) delete process.env.NIC_IRP_PRODUCTION_PUBLIC_KEY_PEM;
      else process.env.NIC_IRP_PRODUCTION_PUBLIC_KEY_PEM = prevProdKey;
    }
  });
});
