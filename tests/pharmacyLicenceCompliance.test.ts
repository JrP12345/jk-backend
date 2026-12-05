import { describe, expect, it } from "vitest";
import { CommandError } from "../services/CommandReceiptService.ts";
import {
  evaluateLicenceDateStatus,
  validateSellerLicences,
  type SellerLicenceRecord,
} from "../utilities/pharmacyLicences.ts";
import {
  validateBuyerWholesaleEligibility,
  validateSellerWholesaleAuthorisation,
} from "../utilities/pharmacyWholesaleEligibility.ts";

const activeLicence = (overrides: Partial<SellerLicenceRecord> = {}): SellerLicenceRecord => ({
  formType: "20",
  number: "GJ-20-1001",
  validUntil: "2030-12-31",
  stateCode: "24",
  status: "active",
  ...overrides,
});

describe("Pharmacy drug-licence & wholesale eligibility rules", () => {
  it("never treats empty licences, missing validUntil, or 'other' formType as active", () => {
    expect(() =>
      validateSellerLicences(
        { dispensaryMode: "licensed_pharmacy", stateCode: "24", drugLicences: [] },
        "2026-12-04",
        { channel: "retail", scheduleType: "general" },
      ),
    ).toThrow(CommandError);

    expect(() =>
      validateSellerLicences(
        {
          dispensaryMode: "licensed_pharmacy",
          stateCode: "24",
          drugLicences: [activeLicence({ validUntil: null })],
        },
        "2026-12-04",
        { channel: "retail", scheduleType: "general" },
      ),
    ).toThrow(CommandError);

    expect(() =>
      validateSellerLicences(
        {
          dispensaryMode: "licensed_pharmacy",
          stateCode: "24",
          drugLicences: [activeLicence({ formType: "other", number: "MISC-001" })],
        },
        "2026-12-04",
        { channel: "retail", scheduleType: "general" },
      ),
    ).toThrow(CommandError);
  });

  it("enforces Rule 63 5-year retention extension and 6-month grace continuation, blocking post-grace expiry and suspended status", () => {
    const expiredWithoutGrace = evaluateLicenceDateStatus(
      activeLicence({ validUntil: "2026-06-01" }),
      "2026-06-02",
    );
    expect(expiredWithoutGrace.valid).toBe(false);

    const paidRetention = evaluateLicenceDateStatus(
      activeLicence({
        validUntil: "2026-06-01",
        retentionPaidAt: "2026-05-20",
        retentionReceiptRef: "CHALLAN-63-2026-001",
        nextRetentionDue: "2031-06-01",
      }),
      "2026-12-04",
    );
    expect(paidRetention.valid).toBe(true);
    expect(paidRetention.inGracePeriod).toBe(false);
    expect(paidRetention.effectiveValidUntil).toBe("2031-06-01");

    const within6MonthGrace = evaluateLicenceDateStatus(
      activeLicence({
        validUntil: "2026-06-01",
        continuationKind: "retention_pending",
        continuationRef: "RET-APP-2026-09",
        continuationSubmittedOn: "2026-06-15",
      }),
      "2026-12-01",
    );
    expect(within6MonthGrace.valid).toBe(true);
    expect(within6MonthGrace.inGracePeriod).toBe(true);

    const past6MonthGrace = evaluateLicenceDateStatus(
      activeLicence({
        validUntil: "2026-06-01",
        continuationKind: "retention_pending",
        continuationRef: "RET-APP-2026-09",
        continuationSubmittedOn: "2026-06-15",
      }),
      "2026-12-02",
    );
    expect(past6MonthGrace.valid).toBe(false);

    const suspended = evaluateLicenceDateStatus(
      activeLicence({ status: "suspended" }),
      "2026-12-04",
    );
    expect(suspended.valid).toBe(false);
  });

  it("enforces premises stateCode, locationId, channel separation, Schedule C/C1, Rule 62A, and Schedule X vs NDPS", () => {
    // State mismatch rejected
    expect(() =>
      validateSellerLicences(
        { dispensaryMode: "licensed_pharmacy", stateCode: "24", drugLicences: [activeLicence({ stateCode: "27" })] },
        "2026-12-04",
        { channel: "retail", scheduleType: "general" },
      ),
    ).toThrow(CommandError);

    // Location mismatch rejected
    expect(() =>
      validateSellerLicences(
        {
          dispensaryMode: "licensed_pharmacy",
          stateCode: "24",
          locationId: "loc-1",
          drugLicences: [activeLicence({ locationId: "loc-2" })],
        },
        "2026-12-04",
        { channel: "retail", scheduleType: "general", locationId: "loc-1" },
      ),
    ).toThrow(CommandError);

    // Form 20 cannot wholesale, Form 20B cannot retail
    expect(() =>
      validateSellerLicences(
        { dispensaryMode: "licensed_pharmacy", stateCode: "24", drugLicences: [activeLicence({ formType: "20" })] },
        "2026-12-04",
        { channel: "wholesale", scheduleType: "general" },
      ),
    ).toThrow(CommandError);
    expect(() =>
      validateSellerLicences(
        { dispensaryMode: "licensed_pharmacy", stateCode: "24", drugLicences: [activeLicence({ formType: "20B" })] },
        "2026-12-04",
        { channel: "retail", scheduleType: "general" },
      ),
    ).toThrow(CommandError);

    // Schedule C/C1 requires 21 / 21B
    expect(() =>
      validateSellerLicences(
        { dispensaryMode: "licensed_pharmacy", stateCode: "24", drugLicences: [activeLicence({ formType: "20" })] },
        "2026-12-04",
        { channel: "retail", scheduleType: "general", requiresScheduleC: true },
      ),
    ).toThrow(CommandError);
    expect(
      validateSellerLicences(
        { dispensaryMode: "licensed_pharmacy", stateCode: "24", drugLicences: [activeLicence({ formType: "21" })] },
        "2026-12-04",
        { channel: "retail", scheduleType: "schedule_h1", requiresScheduleC: true },
      ).matchedLicence?.formType,
    ).toBe("21");

    // Rule 62A 20A/21A allowed on general retail only, blocked on H/H1/wholesale
    expect(
      validateSellerLicences(
        { dispensaryMode: "licensed_pharmacy", stateCode: "24", drugLicences: [activeLicence({ formType: "20A" })] },
        "2026-12-04",
        { channel: "retail", scheduleType: "general" },
      ).matchedLicence?.formType,
    ).toBe("20A");
    expect(() =>
      validateSellerLicences(
        { dispensaryMode: "licensed_pharmacy", stateCode: "24", drugLicences: [activeLicence({ formType: "20A" })] },
        "2026-12-04",
        { channel: "retail", scheduleType: "schedule_h" },
      ),
    ).toThrow(CommandError);

    // Schedule X (20F/20G) vs NDPS (ndps_chemist/ndps_dealer/ndps_rmi) strictly separated
    expect(() =>
      validateSellerLicences(
        { dispensaryMode: "licensed_pharmacy", stateCode: "24", drugLicences: [activeLicence({ formType: "20F" })] },
        "2026-12-04",
        { channel: "retail", scheduleType: "narcotic" },
      ),
    ).toThrow(CommandError);
    expect(
      validateSellerLicences(
        { dispensaryMode: "licensed_pharmacy", stateCode: "24", drugLicences: [activeLicence({ formType: "ndps_chemist" })] },
        "2026-12-04",
        { channel: "retail", scheduleType: "narcotic" },
      ).matchedLicence?.formType,
    ).toBe("ndps_chemist");
    expect(
      validateSellerLicences(
        { dispensaryMode: "licensed_pharmacy", stateCode: "24", drugLicences: [activeLicence({ formType: "ndps_rmi" })] },
        "2026-12-04",
        { channel: "hospital_ipd", scheduleType: "narcotic" },
      ).matchedLicence?.formType,
    ).toBe("ndps_rmi");
    expect(() =>
      validateSellerLicences(
        { dispensaryMode: "licensed_pharmacy", stateCode: "24", drugLicences: [activeLicence({ formType: "ndps_rmi" })] },
        "2026-12-04",
        { channel: "retail", scheduleType: "narcotic" },
      ),
    ).toThrow(CommandError);
  });

  it("restricts Schedule K Item 5 practitioner mode to clinic own-patient clinical/IPD only", () => {
    const clinicProfile = {
      dispensaryMode: "schedule_k_practitioner",
      medicalPractitionerRegNo: "KMC-98765",
      stateCode: "29",
      drugLicences: [],
    };
    expect(
      validateSellerLicences(clinicProfile, "2026-12-04", {
        channel: "clinical",
        scheduleType: "schedule_h",
        workspaceProfile: "clinic",
      }).scheduleKExempt,
    ).toBe(true);

    for (const channel of ["retail", "wholesale", "offline", "transfer"] as const) {
      expect(() =>
        validateSellerLicences(clinicProfile, "2026-12-04", {
          channel,
          scheduleType: "general",
          workspaceProfile: "clinic",
        }),
      ).toThrow(CommandError);
    }

    expect(() =>
      validateSellerLicences(clinicProfile, "2026-12-04", {
        channel: "clinical",
        scheduleType: "schedule_x",
        workspaceProfile: "clinic",
      }),
    ).toThrow(CommandError);
  });

  it("enforces seller wholesale form 20B/21B and strict buyer licence form, expiry, state, and schedule eligibility", () => {
    const sellerRetailOnly = validateSellerWholesaleAuthorisation(
      {
        stateCode: "24",
        dispensaryMode: "licensed_pharmacy",
        drugLicences: [activeLicence({ formType: "20" })],
      },
      { enabled: true, wholesaleEnabled: true },
      "2026-12-04",
    );
    expect(sellerRetailOnly.eligible).toBe(false);

    const sellerWholesale = validateSellerWholesaleAuthorisation(
      {
        stateCode: "24",
        dispensaryMode: "licensed_pharmacy",
        drugLicences: [activeLicence({ formType: "20B", number: "GJ-20B-10" })],
      },
      { enabled: true, wholesaleEnabled: true },
      "2026-12-04",
    );
    expect(sellerWholesale.eligible).toBe(true);

    // Buyer missing validUntil or formType or state mismatch fails
    expect(
      validateBuyerWholesaleEligibility(
        {
          customerType: "chemist",
          stateCode: "24",
          licence: { number: "GJ-20-1", formType: "20_21", stateCode: "24" },
        },
        "2026-12-04",
      ).eligible,
    ).toBe(false);

    expect(
      validateBuyerWholesaleEligibility(
        {
          customerType: "chemist",
          stateCode: "24",
          licence: { number: "GJ-20-1", validUntil: "2030-12-31", stateCode: "24" },
        },
        "2026-12-04",
      ).eligible,
    ).toBe(false);

    expect(
      validateBuyerWholesaleEligibility(
        {
          customerType: "chemist",
          stateCode: "24",
          licence: { number: "MH-20-1", formType: "20_21", validUntil: "2030-12-31", stateCode: "27" },
        },
        "2026-12-04",
      ).eligible,
    ).toBe(false);

    // Valid buyer fails if distributor uses retail form 20 or Form 20 fails on Schedule C
    expect(
      validateBuyerWholesaleEligibility(
        {
          customerType: "distributor",
          stateCode: "27",
          licence: { number: "MH-20-1", formType: "20", validUntil: "2030-12-31", stateCode: "27" },
        },
        "2026-12-04",
      ).eligible,
    ).toBe(false);

    expect(
      validateBuyerWholesaleEligibility(
        {
          customerType: "chemist",
          stateCode: "24",
          licence: { number: "GJ-20-1", formType: "20", validUntil: "2030-12-31", stateCode: "24" },
        },
        "2026-12-04",
        { scheduleType: "schedule_h", requiresScheduleC: true },
      ).eligible,
    ).toBe(false);

    expect(
      validateBuyerWholesaleEligibility(
        {
          customerType: "chemist",
          stateCode: "24",
          licence: { number: "GJ-21-1", formType: "21", validUntil: "2030-12-31", stateCode: "24" },
        },
        "2026-12-04",
        { scheduleType: "schedule_h", requiresScheduleC: true },
      ).eligible,
    ).toBe(true);
  });
});
