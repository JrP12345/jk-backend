import crypto from "node:crypto";
import type { FastifyRequest } from "fastify";
import mongoose from "mongoose";
import { eventBus } from "../events/eventBus.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { DomainEventOutbox } from "../models/DomainEventOutbox.ts";
import { Invoice } from "../models/Invoice.ts";
import { InvoiceCreditNote } from "../models/InvoiceCreditNote.ts";
import { Medicine } from "../models/Medicine.ts";
import { PharmacyComplianceCallLog } from "../models/PharmacyComplianceCallLog.ts";
import { PharmacyComplianceGateway } from "../models/PharmacyComplianceGateway.ts";
import { PharmacyCreditNoteCompliance } from "../models/PharmacyCreditNoteCompliance.ts";
import { PharmacyDeliveryChallan } from "../models/PharmacyDeliveryChallan.ts";
import { PharmacyDispense } from "../models/PharmacyDispense.ts";
import { PharmacyFinancialNote } from "../models/PharmacyFinancialNote.ts";
import { PharmacyFinancialNoteCompliance } from "../models/PharmacyFinancialNoteCompliance.ts";
import { PharmacyParty } from "../models/PharmacyParty.ts";
import { PharmacyPurchase } from "../models/PharmacyPurchase.ts";
import { PharmacyPurchaseReturn } from "../models/PharmacyPurchaseReturn.ts";
import { PharmacyPurchaseReturnCompliance } from "../models/PharmacyPurchaseReturnCompliance.ts";
import { PharmacyReturn } from "../models/PharmacyReturn.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { identifier, object, text, whole } from "../schemas/pharmacyPurchases.ts";
import { requestContextStore, runWithContext } from "../utilities/context.ts";
import { decryptField, encryptField } from "../utilities/cryptoEnvelope.ts";
import { getLocationTimezone } from "../utilities/locationTime.ts";
import {
  assertEwbCancelWindow,
  assertEwbExtensionWindow,
  assertMandatoryRegistrationForCompliance,
  buildNicEinvoiceJson,
  buildNicEwbJson,
  documentAgeCalendarDays,
  EINVOICE_30_DAY_LIMIT_DAYS,
  EWB_180_DAY_LIMIT_DAYS,
  EWB_CANCEL_REASON_CODES,
  EWB_DEFAULT_THRESHOLD_PAISE,
  EWB_EXTEND_REASON_CODES,
  EWB_PARTB_REASON_CODES,
  formatSlashDate,
  GSTIN_REGEX,
  IRN_CANCEL_REASON_CODES,
  mapComplianceErrorRemediation,
  normalizePinCode,
  normalizeTransporterId,
  normalizeVehicleNumber,
  PIN_CODE_REGEX,
  resolveNicAuthPublicKeyPem,
  STATE_CODE_REGEX,
  TRANSPORT_MODES,
  validateDispatchPartBCompleteness,
  validateGenuineEwbBundle,
  validateGenuineIrnBundle,
  verifyAndBindIrnEvidence,
  type VerifyIrnEvidenceResult,
  type TransportMode,
} from "../utilities/pharmacyCompliance.ts";
import { scrubGatewaySecrets, validateApprovedGatewayUrl } from "../utilities/pharmacyGatewaySecurity.ts";
import {
  clearGatewayThrottleCooldown,
  consumeGatewayRateLimit,
  getGatewayThrottleSnapshot,
  recordGatewayThrottleOutcome,
} from "../utilities/pharmacyGatewayThrottle.ts";
import { getEffectivePermissions } from "../utilities/permissions.ts";
import { resilientHttpClient } from "../utilities/resilientHttpClient.ts";
import { createWithSession, withTransaction } from "../utilities/transaction.ts";
import { CommandError, executeRecordedCommand } from "./CommandReceiptService.ts";
import { purchaseScope } from "./PharmacyPurchaseDraftService.ts";
import {
  getGatewaySessionCacheStatus,
  getIrpGspAdapter,
  getProviderCapabilityMatrix,
  invalidateGatewaySessionCache,
  IrpUpstreamError,
  runWithProviderTrace,
  type IrpGatewayCredentials,
  type IrpGspAdapter,
} from "./providers/IrpGspProvider.ts";

export const GATEWAY_SECRET_FIELDS = "+clientSecretCiphertext +passwordCiphertext";
export type IrnTargetKind = "invoice" | "credit_note" | "financial_note";
const LEASE_DURATION_MS = 45_000;

function parseAckDtMs(ackDt?: string | null, fallback?: Date | null): number | undefined {
  if (typeof ackDt === "string" && ackDt.trim()) {
    const clean = ackDt.trim().replace(" ", "T");
    const withTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(clean) ? clean : `${clean}+05:30`;
    const parsed = Date.parse(withTz);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback?.getTime();
}

async function requireOwner(req: FastifyRequest) {
  if (
    !req.user ||
    (req.user.role !== "root" &&
      !(await getEffectivePermissions(req.user.role, req.user.organization_id, req.user.authVersion, true)).has("MANAGE_ORGANIZATION"))
  ) {
    throw new CommandError(403, "Only an organization administrator can configure GSP / IRP compliance credentials");
  }
}

const SUPPORTED_GATEWAY_PROVIDERS: ReadonlySet<string> = new Set([
  "generic_gsp_rest",
  "nic_irp_v1",
  "taxpro_gsp",
  "cleartax_compatible",
  "sandbox_co_in",
]);

function safeGatewayDto(row: any, locationId: string) {
  return {
    locationId,
    configured: Boolean(row),
    providerType: row?.providerType || "taxpro_gsp",
    environment: row?.environment || "sandbox",
    baseUrl: row?.baseUrl || "",
    ewbBaseUrl: row?.ewbBaseUrl || "",
    irpPreference: row?.irpPreference || "auto",
    gstin: row?.gstin || "",
    clientId: row?.clientId || "",
    username: row?.username || "",
    enabled: row?.enabled || false,
    revision: row?.revision || 0,
    lastVerifiedAt: row?.lastVerifiedAt || null,
    lastAuthError: row?.lastAuthError || null,
    lastAuthFailedAt: row?.lastAuthFailedAt || null,
    authFailureCount: row?.authFailureCount || 0,
    lastConnectionTest: row?.lastConnectionTest || null,
  };
}

export async function complianceGatewaySettings(req: FastifyRequest, write = false) {
  await requireOwner(req);
  const input = object(
    write ? req.body : req.query,
    write
      ? [
          "locationId",
          "expectedRevision",
          "providerType",
          "environment",
          "baseUrl",
          "ewbBaseUrl",
          "irpPreference",
          "gstin",
          "clientId",
          "username",
          "clientSecret",
          "password",
          "enabled",
          "confirmed",
          "organizationId",
          "organization_id",
        ]
      : ["locationId", "organizationId", "organization_id"],
  );
  const scope = await purchaseScope(req, input.locationId);

  if (!write) {
    const row = await PharmacyComplianceGateway.findOne({ organizationId: scope.organizationId, locationId: scope.locationId }).lean();
    return safeGatewayDto(row, scope.locationId);
  }

  if (input.confirmed !== true || typeof input.enabled !== "boolean") {
    throw new CommandError(400, "Confirm compliance gateway ownership, mode, and active status");
  }
  if (!SUPPORTED_GATEWAY_PROVIDERS.has(String(input.providerType))) {
    throw new CommandError(400, "Unsupported IRP / GSP provider adapter");
  }
  if (!["sandbox", "production"].includes(String(input.environment))) {
    throw new CommandError(400, "Select sandbox or production gateway environment");
  }
  const providerType = String(input.providerType) as IrpGatewayCredentials["providerType"];
  const environment = String(input.environment) as IrpGatewayCredentials["environment"];
  const normalizedBaseUrl = validateApprovedGatewayUrl(String(input.baseUrl || ""), providerType, environment);
  const normalizedEwbBaseUrl =
    typeof input.ewbBaseUrl === "string" && input.ewbBaseUrl.trim()
      ? validateApprovedGatewayUrl(input.ewbBaseUrl.trim(), providerType, environment)
      : undefined;
  const irpPreferenceRaw = input.irpPreference === undefined ? "auto" : String(input.irpPreference);
  if (!["auto", "1", "2"].includes(irpPreferenceRaw)) {
    throw new CommandError(400, "IRP preference must be auto, 1, or 2");
  }
  const irpPreference = irpPreferenceRaw as "auto" | "1" | "2";
  const gstin = text(input.gstin, "branch GSTIN", 15, 15).toUpperCase();
  if (!GSTIN_REGEX.test(gstin)) {
    throw new CommandError(400, "Gateway GSTIN must be a valid 15-character GSTIN");
  }
  const profile = await PharmacyTaxProfile.findOne({ organizationId: scope.organizationId, locationId: scope.locationId }).lean();
  if (!profile || profile.registration !== "regular") {
    throw new CommandError(409, "GSP / IRP compliance gateway requires a Regular GST Pharmacy Tax Profile at this branch");
  }
  if (!profile.gstin || profile.gstin.trim().toUpperCase() !== gstin) {
    throw new CommandError(
      409,
      `Gateway GSTIN (${gstin}) must match the branch Pharmacy Tax Profile GSTIN (${profile.gstin || "unconfigured"})`,
    );
  }
  const clientId = text(input.clientId, "GSP client ID", 2, 120);
  const username = text(input.username, "IRP/GSP API username", 2, 120);
  const expectedRevision = whole(input.expectedRevision, "compliance gateway revision", Number.MAX_SAFE_INTEGER - 1);

  return withTransaction(async session => {
    if (!session) throw new CommandError(503, "Compliance configuration requires transaction support");
    const existing = await PharmacyComplianceGateway.findOne({
      organizationId: scope.organizationId,
      locationId: scope.locationId,
    })
      .select(GATEWAY_SECRET_FIELDS)
      .session(session);
    if ((existing?.revision || 0) !== expectedRevision) {
      throw new CommandError(409, "Compliance gateway settings changed; reload before saving");
    }
    const rawSecret = typeof input.clientSecret === "string" && input.clientSecret.trim() ? input.clientSecret.trim() : undefined;
    const rawPassword = typeof input.password === "string" && input.password.trim() ? input.password.trim() : undefined;
    if (!existing && (!rawSecret || !rawPassword)) {
      throw new CommandError(400, "Enter initial GSP client secret and IRP API password");
    }
    const fields = {
      organizationId: scope.organizationId,
      locationId: scope.locationId,
      providerType,
      environment,
      baseUrl: normalizedBaseUrl,
      ...(normalizedEwbBaseUrl ? { ewbBaseUrl: normalizedEwbBaseUrl } : {}),
      irpPreference,
      gstin,
      clientId,
      username,
      clientSecretCiphertext: rawSecret ? encryptField(rawSecret) : existing!.clientSecretCiphertext,
      passwordCiphertext: rawPassword ? encryptField(rawPassword) : existing!.passwordCiphertext,
      enabled: input.enabled,
      revision: expectedRevision + 1,
      confirmedBy: scope.actorId,
      authFailureCount: 0,
    };
    const unsetFields: Record<string, 1> = { lastAuthError: 1, lastAuthFailedAt: 1 };
    if (!normalizedEwbBaseUrl) unsetFields.ewbBaseUrl = 1;
    const saved = existing
      ? await PharmacyComplianceGateway.findOneAndUpdate(
          { _id: existing._id, revision: expectedRevision },
          { $set: fields, $unset: unsetFields },
          { session, returnDocument: "after", runValidators: true },
        )
      : await createWithSession(PharmacyComplianceGateway, fields, session);
    if (!saved) throw new CommandError(409, "Compliance gateway changed; reload before saving");

    invalidateGatewaySessionCache({
      providerType: saved.providerType,
      environment: saved.environment,
      baseUrl: saved.baseUrl,
      ewbBaseUrl: saved.ewbBaseUrl || undefined,
      gstin: saved.gstin,
      username: saved.username,
      clientId: saved.clientId,
    });
    if (existing) {
      invalidateGatewaySessionCache({
        providerType: existing.providerType,
        environment: existing.environment,
        baseUrl: existing.baseUrl,
        ewbBaseUrl: existing.ewbBaseUrl || undefined,
        gstin: existing.gstin,
        username: existing.username,
        clientId: existing.clientId,
      });
    }
    await clearGatewayThrottleCooldown({
      organizationId: scope.organizationId,
      locationId: scope.locationId,
      gstin: saved.gstin,
      providerType: saved.providerType,
      environment: saved.environment,
    }).catch(() => {});

    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_COMPLIANCE_GATEWAY_CONFIGURED",
        category: "ADMIN",
        targetModel: "PharmacyComplianceGateway",
        targetId: saved._id,
        details: {
          locationId: scope.locationId,
          providerType: saved.providerType,
          environment: saved.environment,
          irpPreference: saved.irpPreference,
          hasEwbBaseUrl: Boolean(saved.ewbBaseUrl),
          enabled: saved.enabled,
          revision: saved.revision,
        },
      },
      session,
    );

    return safeGatewayDto(saved.toObject(), scope.locationId);
  });
}

export async function loadGatewayCredentials(
  organizationId: string,
  locationId: string,
  opts?: { allowDisabled?: boolean },
): Promise<IrpGatewayCredentials> {
  const [row, profile] = await Promise.all([
    PharmacyComplianceGateway.findOne({ organizationId, locationId }).select(GATEWAY_SECRET_FIELDS).lean(),
    PharmacyTaxProfile.findOne({ organizationId, locationId }).lean(),
  ]);
  if (!row || (!opts?.allowDisabled && !row.enabled)) {
    throw new CommandError(
      409,
      "GSP / IRP API credentials are not configured or enabled for this branch. Configure credentials in Tax Settings or use the permitted manual GST portal JSON workflow.",
    );
  }
  if (!profile || profile.registration !== "regular" || !profile.gstin || profile.gstin.trim().toUpperCase() !== row.gstin.trim().toUpperCase()) {
    throw new CommandError(
      409,
      "Branch tax profile registration or GSTIN does not match the configured compliance gateway. Update Compliance Gateway Settings first.",
    );
  }
  const verifiedUrl = validateApprovedGatewayUrl(row.baseUrl, row.providerType, row.environment);
  const verifiedEwbUrl = row.ewbBaseUrl
    ? validateApprovedGatewayUrl(row.ewbBaseUrl, row.providerType, row.environment)
    : undefined;
  let clientSecret: string;
  let password: string;
  try {
    clientSecret = decryptField(row.clientSecretCiphertext);
    password = decryptField(row.passwordCiphertext);
  } catch {
    throw new CommandError(409, "Stored IRP/GSP credentials could not be decrypted; re-enter credentials in Tax Settings.");
  }
  return {
    providerType: row.providerType,
    environment: row.environment,
    baseUrl: verifiedUrl,
    ...(verifiedEwbUrl ? { ewbBaseUrl: verifiedEwbUrl } : {}),
    irpPreference: row.irpPreference || "auto",
    gstin: row.gstin.trim().toUpperCase(),
    clientId: row.clientId,
    username: row.username,
    clientSecret,
    password,
  };
}

type ComplianceOperationName =
  | "connection_test"
  | "irn_generate"
  | "irn_lookup"
  | "irn_cancel"
  | "ewb_generate"
  | "ewb_by_irn"
  | "ewb_lookup"
  | "ewb_part_b"
  | "ewb_extend"
  | "ewb_cancel";

type ComplianceTargetKindName =
  | "gateway"
  | "invoice"
  | "credit_note"
  | "financial_note"
  | "challan"
  | "purchase_return";

async function persistCallLog(entry: Record<string, any>) {
  await PharmacyComplianceCallLog.create(entry).catch(() => {});
}

async function executeInstrumentedGatewayCall<T>(params: {
  organizationId: string;
  locationId: string;
  creds: IrpGatewayCredentials;
  operation: ComplianceOperationName;
  targetKind: ComplianceTargetKindName;
  targetId?: string;
  documentNumber?: string;
  requestKey?: string;
  treatNullAsNotFound?: boolean;
  updateGatewayHealthOnResult?: boolean;
  fn: (adapter: IrpGspAdapter, correlationId: string) => Promise<T>;
}): Promise<{ data: T; correlationId: string; latencyMs: number }> {
  const existingCtx = requestContextStore.getStore();
  const correlationId = existingCtx?.correlationId || crypto.randomUUID();
  const throttleScope = {
    organizationId: params.organizationId,
    locationId: params.locationId,
    gstin: params.creds.gstin,
    providerType: params.creds.providerType,
    environment: params.creds.environment,
  };

  try {
    await consumeGatewayRateLimit(throttleScope);
  } catch (rateErr: any) {
    const remediation = mapComplianceErrorRemediation("429", rateErr?.message);
    await persistCallLog({
      organizationId: params.organizationId,
      locationId: params.locationId,
      gstin: params.creds.gstin,
      providerType: params.creds.providerType,
      environment: params.creds.environment,
      operation: params.operation,
      targetKind: params.targetKind,
      ...(params.targetId ? { targetId: params.targetId } : {}),
      ...(params.documentNumber ? { documentNumber: params.documentNumber.slice(0, 60) } : {}),
      correlationId,
      ...(params.requestKey ? { requestKey: params.requestKey } : {}),
      httpStatus: 429,
      outcome: "rate_limited",
      errorCode: "429",
      remediationHint: remediation.remediationHint,
      sanitizedMessage: scrubGatewaySecrets(rateErr?.message || "Gateway rate limit reached", [params.creds.clientSecret, params.creds.password]),
      latencyMs: 0,
      tokenRefreshed: false,
    });
    throw rateErr;
  }

  const startedAt = Date.now();
  const adapter = getIrpGspAdapter(params.creds.providerType);
  const execResult = await runWithContext(
    { ...(existingCtx || {}), organizationId: params.organizationId, correlationId },
    () => runWithProviderTrace(() => params.fn(adapter, correlationId)),
  );
  const latencyMs = Math.max(0, Date.now() - startedAt);
  const { trace } = execResult;

  if (!execResult.error) {
    const data = execResult.result as T;
    await recordGatewayThrottleOutcome(throttleScope, "success");
    if (params.updateGatewayHealthOnResult !== false) {
      await recordGatewayAuthOutcome(params.organizationId, params.locationId, true);
    }
    const outcome = data === null && params.treatNullAsNotFound ? "not_found" : "success";
    await persistCallLog({
      organizationId: params.organizationId,
      locationId: params.locationId,
      gstin: params.creds.gstin,
      providerType: params.creds.providerType,
      environment: params.creds.environment,
      operation: params.operation,
      targetKind: params.targetKind,
      ...(params.targetId ? { targetId: params.targetId } : {}),
      ...(params.documentNumber ? { documentNumber: params.documentNumber.slice(0, 60) } : {}),
      correlationId,
      ...(params.requestKey ? { requestKey: params.requestKey } : {}),
      ...(trace.httpMethod ? { httpMethod: trace.httpMethod } : {}),
      ...(trace.endpointHost ? { endpointHost: trace.endpointHost } : {}),
      ...(trace.endpointPath ? { endpointPath: scrubGatewaySecrets(trace.endpointPath, [params.creds.clientSecret, params.creds.password]).slice(0, 200) } : {}),
      httpStatus: trace.httpStatus ?? 200,
      outcome,
      latencyMs,
      tokenRefreshed: Boolean(trace.tokenRefreshed),
    });
    return { data, correlationId, latencyMs };
  }

  const err: any = execResult.error;
  const safeMsg = scrubGatewaySecrets(err?.message || "GSP / IRP request failed", [params.creds.clientSecret, params.creds.password]);
  const errorCode = err instanceof IrpUpstreamError ? err.errorCode : undefined;
  const statusCode = Number(err?.statusCode || err?.status || trace.httpStatus || 503);
  const isAuth = Boolean(err instanceof IrpUpstreamError && err.authFailure);
  const isAmbiguous = Boolean(err instanceof IrpUpstreamError && err.ambiguityDetected);
  const isDup = Boolean(err instanceof IrpUpstreamError && (err.duplicateIrnConflict || err.duplicateEwbConflict));
  const remediation = mapComplianceErrorRemediation(errorCode || (statusCode === 429 ? "429" : undefined), safeMsg);

  if (statusCode === 429) {
    await recordGatewayThrottleOutcome(throttleScope, "rate_limited");
  } else if (isAuth || statusCode === 400 || statusCode === 422) {
    await recordGatewayThrottleOutcome(throttleScope, "validation_or_auth_error");
  } else {
    await recordGatewayThrottleOutcome(throttleScope, "transient_error");
  }

  if (isAuth && params.updateGatewayHealthOnResult !== false) {
    await recordGatewayAuthOutcome(params.organizationId, params.locationId, false, safeMsg);
  }

  const outcome = isAuth
    ? "auth_failed"
    : statusCode === 429
      ? "rate_limited"
      : isAmbiguous
        ? "reconciliation_required"
        : isDup
          ? "duplicate_recovered"
          : statusCode === 400 || statusCode === 422
            ? "validation_failed"
            : "upstream_error";

  await persistCallLog({
    organizationId: params.organizationId,
    locationId: params.locationId,
    gstin: params.creds.gstin,
    providerType: params.creds.providerType,
    environment: params.creds.environment,
    operation: params.operation,
    targetKind: params.targetKind,
    ...(params.targetId ? { targetId: params.targetId } : {}),
    ...(params.documentNumber ? { documentNumber: params.documentNumber.slice(0, 60) } : {}),
    correlationId,
    ...(params.requestKey ? { requestKey: params.requestKey } : {}),
    ...(trace.httpMethod ? { httpMethod: trace.httpMethod } : {}),
    ...(trace.endpointHost ? { endpointHost: trace.endpointHost } : {}),
    ...(trace.endpointPath ? { endpointPath: scrubGatewaySecrets(trace.endpointPath, [params.creds.clientSecret, params.creds.password]).slice(0, 200) } : {}),
    httpStatus: statusCode,
    outcome,
    ...(errorCode ? { errorCode } : {}),
    remediationHint: remediation.remediationHint,
    sanitizedMessage: safeMsg,
    latencyMs,
    tokenRefreshed: Boolean(trace.tokenRefreshed),
  });

  throw err;
}

async function recordGatewayAuthOutcome(organizationId: string, locationId: string, ok: boolean, errorMessage?: string) {
  if (ok) {
    await PharmacyComplianceGateway.updateOne(
      { organizationId, locationId },
      { $set: { lastVerifiedAt: new Date(), authFailureCount: 0 }, $unset: { lastAuthError: 1, lastAuthFailedAt: 1 } },
    ).catch(() => {});
  } else {
    await PharmacyComplianceGateway.updateOne(
      { organizationId, locationId },
      {
        $set: {
          lastAuthFailedAt: new Date(),
          lastAuthError: String(errorMessage || "IRP/GSP authentication failed").slice(0, 500),
        },
        $inc: { authFailureCount: 1 },
      },
    ).catch(() => {});
  }
}

function buildSellerDtls(profile: any, docIssuer?: any) {
  const src = docIssuer || profile;
  return {
    gstin: String(src.gstin || profile?.gstin || "").trim().toUpperCase(),
    legalName: String(src.legalName || profile?.legalName || ""),
    address: String(src.address || profile?.address || ""),
    city: src.city || profile?.city,
    pincode: String(src.pincode || profile?.pincode || ""),
    stateCode: String(src.stateCode || profile?.stateCode || ""),
  };
}

function buildInvoicePayloadData(invoice: any, dispense: any | null, profile: any, timezone: string) {
  const doc = invoice.taxDocument || {};
  const rec = doc.recipient || {};
  const disp = invoice.dispatch;
  const tpShip = doc.thirdPartyShipTo;
  const seller = buildSellerDtls(profile, doc.issuer);
  const buyerPin = rec.pincode || disp?.shippingPinCode || "";
  const sellerPin = seller.pincode;
  const buyerAddress = rec.address || invoice.customerSnapshot?.address || "";
  const buyerState = String(rec.stateCode || "");
  const shipLegalName = String(tpShip?.legalName || rec.name || invoice.customerSnapshot?.name || "");
  const shipAddress = String(disp?.shippingAddress || rec.deliveryAddress || tpShip?.address || "");
  const shipPin = disp?.shippingPinCode || rec.shippingPincode || tpShip?.pincode || buyerPin;
  const shipCity = disp?.shippingCity || rec.shippingCity || tpShip?.city;
  const shipState = String(disp?.shippingStateCode || rec.shippingStateCode || tpShip?.stateCode || buyerState);
  const isShipSame =
    doc.supplyNature !== "third_party_bill_to_ship_to" &&
    !tpShip &&
    ((!shipAddress && shipPin === buyerPin && shipState === buyerState) ||
      (shipAddress === buyerAddress && shipPin === buyerPin && shipState === buyerState));

  assertMandatoryRegistrationForCompliance({
    sellerProfile: seller,
    buyerSnapshot: {
      name: rec.name || invoice.customerSnapshot?.name,
      address: buyerAddress,
      pincode: buyerPin,
      stateCode: rec.stateCode,
      gstin: invoice.customerGstin || rec.gstin,
      shippingPinCode: shipPin,
    },
    documentNumber: invoice.invoiceNumber,
    invoiceType: invoice.invoiceType || "B2B",
    requireEinvoiceFields: true,
    requireEwbPinFields: false,
  });

  if (profile?.complianceConfig?.turnoverTier === "10cr_and_above") {
    const age = documentAgeCalendarDays(invoice.issuedAt, new Date(), timezone);
    if (age > EINVOICE_30_DAY_LIMIT_DAYS) {
      throw new CommandError(
        409,
        `GST IRP 30-day reporting deadline exceeded (${age} days old for Rs. 10 Cr+ AATO taxpayer); NIC IRP rejects backdated e-Invoices older than 30 days.`,
      );
    }
  }

  const dispenseById = new Map<string, any>((dispense?.lines || []).map((l: any) => [String(l._id), l]));
  const calc = invoice.calculation || {};
  const calcLines: any[] = Array.isArray(calc.lines) ? calc.lines : [];
  const totals = calc.totals || {};

  const ewb = invoice.eWayBill;
  const includeEwb = Boolean(
    ewb?.applicable &&
      !ewb?.ewbNo &&
      !ewb?.coveredByChallanEwbNo &&
      profile?.complianceConfig?.eWayBillEnabled &&
      profile?.complianceConfig?.eWayBillMode === "irp_integrated" &&
      disp?.transportMode &&
      (disp.vehicleNo || disp.transporterId),
  );

  return buildNicEinvoiceJson({
    docType: "INV",
    docNo: invoice.invoiceNumber,
    issuedAt: invoice.issuedAt,
    timezone,
    invoiceType: invoice.invoiceType || "B2B",
    reverseCharge: Boolean(doc.reverseCharge),
    seller: {
      gstin: seller.gstin,
      legalName: seller.legalName,
      address: seller.address,
      city: seller.city,
      pincode: sellerPin,
      stateCode: seller.stateCode,
    },
    buyer: {
      gstin: String(invoice.customerGstin || rec.gstin || "").toUpperCase(),
      legalName: String(rec.name || invoice.customerSnapshot?.name || ""),
      pos: String(invoice.placeOfSupply || doc.placeOfSupply || rec.stateCode || ""),
      address: buyerAddress,
      city: rec.city,
      pincode: buyerPin,
      stateCode: String(rec.stateCode || ""),
    },
    ...(!isShipSame
      ? {
          shipTo: {
            ...(tpShip?.gstin ? { gstin: String(tpShip.gstin).toUpperCase() } : {}),
            legalName: shipLegalName,
            address: shipAddress || buyerAddress,
            city: shipCity,
            pincode: shipPin,
            stateCode: shipState,
          },
        }
      : {}),
    lines: (invoice.items || []).map((item: any, index: number) => {
      const dispLine = dispenseById.get(String(item.pharmacyDispenseLineId));
      const calcLine = calcLines.find(c => c.lineId === item.calculationLineId) || calcLines[index];
      const firstBatch = dispLine?.pricingAllocations?.[0];
      const billedQty = Number(item.billedQuantity ?? item.quantity ?? 1);
      const lineDiscPaise = Number(item.lineDiscountPaise ?? calcLine?.lineDiscountPaise ?? 0);
      const invDiscSharePaise = Number(calcLine?.invoiceDiscountPaise ?? 0);
      const discPaise = lineDiscPaise + invDiscSharePaise;
      const basePaise = Number(item.baseAmountPaise ?? calcLine?.baseAmountPaise ?? Math.round((item.amount || 0) * billedQty * 100));
      const grossBeforeDisc = basePaise + discPaise;
      const unitRatePaise =
        item.billedRateNumeratorPaise !== undefined && item.billedRateDenominatorUnits
          ? Math.round(item.billedRateNumeratorPaise / item.billedRateDenominatorUnits)
          : billedQty > 0
            ? Math.round(grossBeforeDisc / billedQty)
            : 0;
      const sgstCombined = (item.sgstPaise || 0) + (item.utgstPaise || 0);
      return {
        slNo: index + 1,
        description: String(item.description || "Pharmaceutical goods"),
        hsnCode: String(item.hsnSacCode || "3004"),
        quantity: billedQty,
        freeQuantity: item.freeQuantity ?? 0,
        unitCode: String(item.unitCode || "OTH"),
        unitRatePaise,
        totAmtPaise: grossBeforeDisc,
        discountPaise: discPaise,
        assAmtPaise: basePaise,
        gstRate: Number(item.gstRate ?? 0),
        igstPaise: Number(item.igstPaise ?? 0),
        cgstPaise: Number(item.cgstPaise ?? 0),
        sgstPaise: sgstCombined,
        totItemValPaise: Number(item.grossAmountPaise ?? basePaise),
        ...(firstBatch?.batchNumber
          ? { batchName: firstBatch.batchNumber, expiryDate: firstBatch.expiryDate }
          : {}),
      };
    }),
    totals: {
      assValPaise: Number(totals.baseAmountPaise ?? Math.round((invoice.subtotal || 0) * 100)),
      cgstValPaise: Number(totals.cgstPaise ?? Math.round((invoice.cgstTotal || 0) * 100)),
      sgstValPaise: Number((totals.sgstPaise ?? 0) + (totals.utgstPaise ?? 0)) || Math.round(((invoice.sgstTotal || 0) + (invoice.utgstTotal || 0)) * 100),
      igstValPaise: Number(totals.igstPaise ?? Math.round((invoice.igstTotal || 0) * 100)),
      // Document invoiceDiscountPaise is already prorated into each ItemList AssAmt / Discount above.
      discountPaise: 0,
      roundOffPaise: Number(totals.roundOffPaise ?? 0),
      totInvValPaise: Number(totals.payablePaise ?? Math.round((invoice.totalAmount || 0) * 100)),
    },
    ...(includeEwb
      ? {
          ewbDetails: {
            transporterId: disp.transporterId,
            transporterName: disp.transporterName,
            transMode: disp.transportMode,
            distanceKm: disp.distanceKm ?? 0,
            transDocNo: disp.consignmentRef,
            transDocDate: disp.consignmentDate
              ? `${disp.consignmentDate.slice(8, 10)}/${disp.consignmentDate.slice(5, 7)}/${disp.consignmentDate.slice(0, 4)}`
              : undefined,
            vehicleNo: disp.vehicleNo,
            vehicleType: disp.vehicleType,
          },
        }
      : {}),
  });
}

function buildCreditNotePayloadData(note: any, sourceInvoice: any, profile: any, timezone: string, returnDoc?: any) {
  if (note.noteKind === "commercial_credit_note") {
    throw new CommandError(409, "Commercial credit notes do not carry GST output adjustments and do not require an IRN");
  }
  const doc = note.issuerSnapshot || sourceInvoice.taxDocument || {};
  const rec = doc.recipient || {};
  const seller = buildSellerDtls(profile, doc.issuer);
  const buyerPin = rec.pincode || sourceInvoice.dispatch?.shippingPinCode || "";

  assertMandatoryRegistrationForCompliance({
    sellerProfile: seller,
    buyerSnapshot: {
      name: rec.name || sourceInvoice.customerSnapshot?.name,
      address: rec.address || sourceInvoice.customerSnapshot?.address,
      pincode: buyerPin,
      stateCode: rec.stateCode,
      gstin: sourceInvoice.customerGstin || rec.gstin,
    },
    documentNumber: note.creditNoteNumber,
    invoiceType: sourceInvoice.invoiceType || "B2B",
    requireEinvoiceFields: true,
    requireEwbPinFields: false,
  });

  if (profile?.complianceConfig?.turnoverTier === "10cr_and_above") {
    const age = documentAgeCalendarDays(note.issuedAt, new Date(), timezone);
    if (age > EINVOICE_30_DAY_LIMIT_DAYS) {
      throw new CommandError(
        409,
        `GST IRP 30-day reporting deadline exceeded (${age} days old for Credit Note ${note.creditNoteNumber}).`,
      );
    }
  }

  const srcItems: any[] = Array.isArray(sourceInvoice.items) ? sourceInvoice.items : [];
  const returnLines: any[] = Array.isArray(returnDoc?.lines) ? returnDoc.lines : [];
  const crnLines = returnLines.length
    ? returnLines.map((rl: any, index: number) => {
        const matchedItem =
          srcItems.find(it => String(it.pharmacyDispenseLineId || "") === String(rl.sourceLineId)) ||
          srcItems.find(it => String(it.description || "") === String(rl.description || ""));
        const billedQty = Number(rl.billedQuantity ?? rl.quantity ?? 0);
        const freeQty = Number(rl.freeQuantity ?? 0);
        const basePaise = Number(rl.baseAmountPaise ?? 0);
        const unitRatePaise = billedQty > 0 ? Math.round(basePaise / billedQty) : 0;
        const hsnCode = String(matchedItem?.hsnSacCode || "3004");
        const unitCode = String(matchedItem?.unitCode || "OTH");
        const gstRate = Number(matchedItem?.gstRate ?? 0);
        return {
          slNo: index + 1,
          description: String(rl.description || matchedItem?.description || "Pharmaceutical return credit").slice(0, 300),
          hsnCode,
          quantity: billedQty,
          ...(freeQty > 0 ? { freeQuantity: freeQty } : {}),
          unitCode,
          unitRatePaise,
          totAmtPaise: basePaise,
          discountPaise: 0,
          assAmtPaise: basePaise,
          gstRate,
          igstPaise: Number(rl.igstPaise ?? 0),
          cgstPaise: Number(rl.cgstPaise ?? 0),
          sgstPaise: Number((rl.sgstPaise ?? 0) + (rl.utgstPaise ?? 0)),
          totItemValPaise: Number(rl.grossAmountPaise ?? basePaise),
          ...(rl.batchNumber ? { batchName: String(rl.batchNumber) } : {}),
        };
      })
    : [
        {
          slNo: 1,
          description: `Sales Return Credit (${note.sourceInvoiceNumber}): ${note.reason}`.slice(0, 300),
          hsnCode: String(srcItems[0]?.hsnSacCode || "3004"),
          quantity: 1,
          unitCode: String(srcItems[0]?.unitCode || "OTH"),
          unitRatePaise: note.baseAmountPaise,
          totAmtPaise: note.baseAmountPaise,
          discountPaise: 0,
          assAmtPaise: note.baseAmountPaise,
          gstRate:
            note.baseAmountPaise > 0
              ? Number((((note.cgstPaise + note.sgstPaise + note.utgstPaise + note.igstPaise) * 100) / note.baseAmountPaise).toFixed(2))
              : Number(srcItems[0]?.gstRate ?? 0),
          igstPaise: note.igstPaise,
          cgstPaise: note.cgstPaise,
          sgstPaise: note.sgstPaise + (note.utgstPaise ?? 0),
          totItemValPaise: note.grossAmountPaise,
        },
      ];

  return buildNicEinvoiceJson({
    docType: "CRN",
    docNo: note.creditNoteNumber,
    issuedAt: note.issuedAt,
    timezone,
    invoiceType: sourceInvoice.invoiceType || "B2B",
    reverseCharge: false,
    seller: {
      gstin: seller.gstin,
      legalName: seller.legalName,
      address: seller.address,
      city: seller.city,
      pincode: seller.pincode,
      stateCode: seller.stateCode,
    },
    buyer: {
      gstin: String(sourceInvoice.customerGstin || rec.gstin || "").toUpperCase(),
      legalName: String(rec.name || sourceInvoice.customerSnapshot?.name || ""),
      pos: String(sourceInvoice.placeOfSupply || doc.placeOfSupply || rec.stateCode || ""),
      address: String(rec.address || sourceInvoice.customerSnapshot?.address || ""),
      city: rec.city,
      pincode: buyerPin,
      stateCode: String(rec.stateCode || ""),
    },
    lines: crnLines,
    totals: {
      assValPaise: note.baseAmountPaise,
      cgstValPaise: note.cgstPaise,
      sgstValPaise: note.sgstPaise + (note.utgstPaise ?? 0),
      igstValPaise: note.igstPaise,
      discountPaise: 0,
      roundOffPaise: note.roundOffPaise,
      totInvValPaise: note.payablePaise,
    },
    ...(note.sourceInvoiceNumber && (sourceInvoice.issuedAt || note.sourceIssuedAt)
      ? { precedingDocs: [{ invNo: note.sourceInvoiceNumber, invDt: sourceInvoice.issuedAt || note.sourceIssuedAt }] }
      : {}),
  });
}

function resolveFinancialNoteBuyer(note: any, sourceInvoice: any | null, party: any | null, profile: any) {
  const rec = sourceInvoice?.taxDocument?.recipient || {};
  const buyerGstin = String(sourceInvoice?.customerGstin || rec.gstin || party?.gstin || note.partySnapshot?.gstin || "")
    .trim()
    .toUpperCase();
  const buyerPin = String(rec.pincode || party?.pincode || sourceInvoice?.dispatch?.shippingPinCode || "");
  const buyerStateCode = String(rec.stateCode || party?.stateCode || note.partySnapshot?.stateCode || "");
  const buyerAddress = String(rec.address || party?.address || sourceInvoice?.customerSnapshot?.address || "");
  const buyerName = String(rec.name || party?.name || note.partySnapshot?.name || sourceInvoice?.customerSnapshot?.name || "");
  const buyerCity = rec.city || party?.city;
  const pos = String(sourceInvoice?.placeOfSupply || sourceInvoice?.taxDocument?.placeOfSupply || buyerStateCode || profile?.stateCode || "");
  return { buyerGstin, buyerPin, buyerStateCode, buyerAddress, buyerName, buyerCity, pos };
}

function buildFinancialNotePayloadData(note: any, sourceInvoice: any | null, party: any | null, profile: any, timezone: string) {
  if (note.partyRole !== "customer" || note.taxTreatment !== "gst_adjusted") {
    throw new CommandError(409, "Only customer GST-adjusted financial credit and debit notes require a GST e-Invoice IRN");
  }
  const seller = buildSellerDtls(profile, sourceInvoice?.taxDocument?.issuer);
  const buyer = resolveFinancialNoteBuyer(note, sourceInvoice, party, profile);
  const invoiceType = sourceInvoice?.invoiceType || "B2B";

  assertMandatoryRegistrationForCompliance({
    sellerProfile: seller,
    buyerSnapshot: {
      name: buyer.buyerName,
      address: buyer.buyerAddress,
      pincode: buyer.buyerPin,
      stateCode: buyer.buyerStateCode,
      gstin: buyer.buyerGstin,
    },
    documentNumber: note.noteNumber,
    invoiceType,
    requireEinvoiceFields: true,
    requireEwbPinFields: false,
  });

  if (profile?.complianceConfig?.turnoverTier === "10cr_and_above") {
    const age = documentAgeCalendarDays(note.issuedAt, new Date(), timezone);
    if (age > EINVOICE_30_DAY_LIMIT_DAYS) {
      throw new CommandError(
        409,
        `GST IRP 30-day reporting deadline exceeded (${age} days old for ${note.noteKind === "debit_note" ? "Debit Note" : "Credit Note"} ${note.noteNumber}).`,
      );
    }
  }

  const firstItem = Array.isArray(sourceInvoice?.items) ? sourceInvoice.items[0] : undefined;
  const docType: "CRN" | "DBN" = note.noteKind === "debit_note" ? "DBN" : "CRN";
  return buildNicEinvoiceJson({
    docType,
    docNo: note.noteNumber,
    issuedAt: note.issuedAt,
    timezone,
    invoiceType,
    reverseCharge: Boolean(sourceInvoice?.taxDocument?.reverseCharge),
    seller: {
      gstin: seller.gstin,
      legalName: seller.legalName,
      address: seller.address,
      city: seller.city,
      pincode: seller.pincode,
      stateCode: seller.stateCode,
    },
    buyer: {
      gstin: buyer.buyerGstin,
      legalName: buyer.buyerName,
      pos: buyer.pos,
      address: buyer.buyerAddress,
      city: buyer.buyerCity,
      pincode: buyer.buyerPin,
      stateCode: buyer.buyerStateCode,
    },
    lines: [
      {
        slNo: 1,
        description: `${docType === "DBN" ? "GST Debit Note" : "GST Credit Note"} (${note.reasonCategory}): ${note.reason}`.slice(0, 300),
        hsnCode: String(firstItem?.hsnSacCode || "3004"),
        quantity: 1,
        unitCode: String(firstItem?.unitCode || "OTH"),
        unitRatePaise: note.baseAmountPaise,
        totAmtPaise: note.baseAmountPaise,
        discountPaise: 0,
        assAmtPaise: note.baseAmountPaise,
        gstRate: Number(note.gstRate ?? 0),
        igstPaise: Number(note.igstPaise ?? 0),
        cgstPaise: Number(note.cgstPaise ?? 0),
        sgstPaise: Number((note.sgstPaise ?? 0) + (note.utgstPaise ?? 0)),
        totItemValPaise: note.totalPaise,
      },
    ],
    totals: {
      assValPaise: note.baseAmountPaise,
      cgstValPaise: note.cgstPaise ?? 0,
      sgstValPaise: (note.sgstPaise ?? 0) + (note.utgstPaise ?? 0),
      igstValPaise: note.igstPaise ?? 0,
      discountPaise: 0,
      roundOffPaise: 0,
      totInvValPaise: note.totalPaise,
    },
    ...(note.sourceInvoiceNumber && sourceInvoice?.issuedAt
      ? { precedingDocs: [{ invNo: note.sourceInvoiceNumber, invDt: sourceInvoice.issuedAt }] }
      : {}),
  });
}

interface TargetContext {
  targetKind: IrnTargetKind;
  targetId: string;
  docType: "INV" | "CRN" | "DBN";
  docNo: string;
  issuedAt: Date;
  timezone: string;
  profile: any;
  compliance: any;
  expected: {
    sellerGstin: string;
    buyerGstin: string;
    docType: "INV" | "CRN" | "DBN";
    docNo: string;
    issuedAt: Date;
    timezone: string;
    totalValuePaise: number;
    invoiceType: string;
  };
  buildPayload: () => Record<string, unknown>;
  invoice?: any;
  note?: any;
  sourceInvoice?: any;
}

async function loadIrnTargetContext(
  organizationId: string,
  locationId: string,
  targetKind: IrnTargetKind,
  targetId: string,
): Promise<TargetContext> {
  const [profile, timezone] = await Promise.all([
    PharmacyTaxProfile.findOne({ organizationId, locationId }).lean(),
    getLocationTimezone(locationId),
  ]);
  if (!profile) throw new CommandError(409, "Branch tax profile missing for GST e-Invoice workflow");

  if (targetKind === "invoice") {
    const invoice = await Invoice.findOne({
      _id: targetId,
      organizationId,
      locationId,
      kind: "pharmacy",
      deletedAt: null,
    }).lean();
    if (!invoice) throw new CommandError(404, "Wholesale invoice not found for IRP workflow");
    if (invoice.documentVersion !== 4) {
      throw new CommandError(409, "Only B2B wholesale invoices participate in e-Invoice IRP submission");
    }
    const dispense = await PharmacyDispense.findOne({
      invoiceId: invoice._id,
      organizationId,
      locationId,
    }).lean();
    const doc = invoice.taxDocument || {};
    const seller = buildSellerDtls(profile, doc.issuer);
    const buyerGstin = String(invoice.customerGstin || doc.recipient?.gstin || "").trim().toUpperCase();
    const totalValuePaise = Number(invoice.calculation?.totals?.payablePaise ?? Math.round((invoice.totalAmount || 0) * 100));
    const issuedAt = new Date(invoice.issuedAt || invoice.createdAt || Date.now());
    return {
      targetKind,
      targetId: String(invoice._id),
      docType: "INV",
      docNo: invoice.invoiceNumber,
      issuedAt,
      timezone,
      profile,
      compliance: invoice.eInvoice || {},
      invoice,
      expected: {
        sellerGstin: seller.gstin,
        buyerGstin,
        docType: "INV",
        docNo: invoice.invoiceNumber,
        issuedAt,
        timezone,
        totalValuePaise,
        invoiceType: invoice.invoiceType || "B2B",
      },
      buildPayload: () => buildInvoicePayloadData(invoice, dispense, profile, timezone),
    };
  }

  if (targetKind === "credit_note") {
    const note = await InvoiceCreditNote.findOne({ _id: targetId, organizationId, locationId }).lean();
    if (!note) throw new CommandError(404, "Credit note not found for IRP workflow");
    if (note.noteKind === "commercial_credit_note") {
      throw new CommandError(409, "Commercial credit notes do not carry GST output adjustments and do not require an IRN");
    }
    const [sourceInv, returnDoc, existingComp] = await Promise.all([
      Invoice.findOne({ _id: note.invoiceId, organizationId, locationId }).lean(),
      PharmacyReturn.findOne({ _id: note.returnId, organizationId, locationId }).lean(),
      PharmacyCreditNoteCompliance.findOne({ creditNoteId: note._id, organizationId, locationId }).lean(),
    ]);
    if (!sourceInv) throw new CommandError(404, "Source invoice missing for credit note IRP workflow");
    const doc = note.issuerSnapshot || sourceInv.taxDocument || {};
    const seller = buildSellerDtls(profile, doc.issuer);
    const buyerGstin = String(sourceInv.customerGstin || doc.recipient?.gstin || "").trim().toUpperCase();
    const issuedAt = new Date(note.issuedAt);
    return {
      targetKind,
      targetId: String(note._id),
      docType: "CRN",
      docNo: note.creditNoteNumber,
      issuedAt,
      timezone,
      profile,
      compliance: existingComp || {},
      note,
      sourceInvoice: sourceInv,
      expected: {
        sellerGstin: seller.gstin,
        buyerGstin,
        docType: "CRN",
        docNo: note.creditNoteNumber,
        issuedAt,
        timezone,
        totalValuePaise: note.payablePaise,
        invoiceType: sourceInv.invoiceType || "B2B",
      },
      buildPayload: () => buildCreditNotePayloadData(note, sourceInv, profile, timezone, returnDoc),
    };
  }

  const fnote = await PharmacyFinancialNote.findOne({ _id: targetId, organizationId, locationId }).lean();
  if (!fnote) throw new CommandError(404, "Financial note not found for IRP workflow");
  if (fnote.partyRole !== "customer" || fnote.taxTreatment !== "gst_adjusted") {
    throw new CommandError(409, "Only customer GST-adjusted credit/debit notes participate in e-Invoice IRP reporting");
  }
  const [sourceInv, party, existingComp] = await Promise.all([
    fnote.sourceInvoiceId
      ? Invoice.findOne({ _id: fnote.sourceInvoiceId, organizationId, locationId }).lean()
      : Promise.resolve(null),
    PharmacyParty.findOne({ _id: fnote.partyId, organizationId, locationIds: locationId }).lean(),
    PharmacyFinancialNoteCompliance.findOne({ financialNoteId: fnote._id, organizationId, locationId }).lean(),
  ]);
  const seller = buildSellerDtls(profile, sourceInv?.taxDocument?.issuer);
  const buyer = resolveFinancialNoteBuyer(fnote, sourceInv, party, profile);
  const docType: "CRN" | "DBN" = fnote.noteKind === "debit_note" ? "DBN" : "CRN";
  const issuedAt = new Date(fnote.issuedAt);
  return {
    targetKind,
    targetId: String(fnote._id),
    docType,
    docNo: fnote.noteNumber,
    issuedAt,
    timezone,
    profile,
    compliance: existingComp || {},
    note: fnote,
    sourceInvoice: sourceInv,
    expected: {
      sellerGstin: seller.gstin,
      buyerGstin: buyer.buyerGstin,
      docType,
      docNo: fnote.noteNumber,
      issuedAt,
      timezone,
      totalValuePaise: fnote.totalPaise,
      invoiceType: sourceInv?.invoiceType || "B2B",
    },
    buildPayload: () => buildFinancialNotePayloadData(fnote, sourceInv, party, profile, timezone),
  };
}

async function claimProcessingLease(ctx: TargetContext, organizationId: string, locationId: string, leaseKey: string): Promise<boolean> {
  const now = new Date();
  const until = new Date(now.getTime() + LEASE_DURATION_MS);
  if (ctx.targetKind === "invoice") {
    const claimed = await Invoice.findOneAndUpdate(
      {
        _id: ctx.targetId,
        organizationId,
        locationId,
        kind: "pharmacy",
        deletedAt: null,
        "eInvoice.status": { $nin: ["irn_generated", "cancelled"] },
        $or: [
          { "eInvoice.processingUntil": { $exists: false } },
          { "eInvoice.processingUntil": null },
          { "eInvoice.processingUntil": { $lt: now } },
        ],
      },
      { $set: { "eInvoice.processingUntil": until, "eInvoice.processingKey": leaseKey } },
      { returnDocument: "after" },
    );
    return Boolean(claimed);
  }
  if (ctx.targetKind === "credit_note") {
    await PharmacyCreditNoteCompliance.updateOne(
      { creditNoteId: ctx.targetId },
      {
        $setOnInsert: {
          organizationId,
          locationId,
          creditNoteId: ctx.targetId,
          invoiceId: ctx.note.invoiceId,
          creditNoteNumber: ctx.docNo,
          applicable: true,
          status: "pending_irp",
          providerMode: "gsp_api",
        },
      },
      { upsert: true },
    );
    const claimed = await PharmacyCreditNoteCompliance.findOneAndUpdate(
      {
        creditNoteId: ctx.targetId,
        organizationId,
        locationId,
        status: { $nin: ["irn_generated", "cancelled"] },
        $or: [{ processingUntil: { $exists: false } }, { processingUntil: null }, { processingUntil: { $lt: now } }],
      },
      { $set: { processingUntil: until, processingKey: leaseKey } },
      { returnDocument: "after" },
    );
    return Boolean(claimed);
  }
  await PharmacyFinancialNoteCompliance.updateOne(
    { financialNoteId: ctx.targetId },
    {
      $setOnInsert: {
        organizationId,
        locationId,
        financialNoteId: ctx.targetId,
        ...(ctx.note.sourceInvoiceId ? { sourceInvoiceId: ctx.note.sourceInvoiceId } : {}),
        noteNumber: ctx.docNo,
        docType: ctx.docType,
        applicable: true,
        status: "pending_irp",
        providerMode: "gsp_api",
      },
    },
    { upsert: true },
  );
  const claimed = await PharmacyFinancialNoteCompliance.findOneAndUpdate(
    {
      financialNoteId: ctx.targetId,
      organizationId,
      locationId,
      status: { $nin: ["irn_generated", "cancelled"] },
      $or: [{ processingUntil: { $exists: false } }, { processingUntil: null }, { processingUntil: { $lt: now } }],
    },
    { $set: { processingUntil: until, processingKey: leaseKey } },
    { returnDocument: "after" },
  );
  return Boolean(claimed);
}

async function releaseProcessingLease(ctx: TargetContext, organizationId: string, locationId: string, leaseKey: string) {
  if (ctx.targetKind === "invoice") {
    await Invoice.updateOne(
      { _id: ctx.targetId, organizationId, locationId, "eInvoice.processingKey": leaseKey },
      { $unset: { "eInvoice.processingUntil": 1, "eInvoice.processingKey": 1 } },
    ).catch(() => {});
  } else if (ctx.targetKind === "credit_note") {
    await PharmacyCreditNoteCompliance.updateOne(
      { creditNoteId: ctx.targetId, organizationId, locationId, processingKey: leaseKey },
      { $unset: { processingUntil: 1, processingKey: 1 } },
    ).catch(() => {});
  } else {
    await PharmacyFinancialNoteCompliance.updateOne(
      { financialNoteId: ctx.targetId, organizationId, locationId, processingKey: leaseKey },
      { $unset: { processingUntil: 1, processingKey: 1 } },
    ).catch(() => {});
  }
}

async function recordTargetIrnFailure(
  ctx: TargetContext,
  organizationId: string,
  locationId: string,
  err: any,
  uncertain: boolean,
  secretHints: Array<string | undefined> = [],
) {
  const safeError = scrubGatewaySecrets(err?.message || "IRP API failure", secretHints).slice(0, 500);
  const nextStatus = uncertain ? "reconciliation_required" : "failed";
  const nextRetryAt = uncertain ? new Date(Date.now() + 60_000) : undefined;
  if (ctx.targetKind === "invoice") {
    await Invoice.updateOne(
      { _id: ctx.targetId, organizationId, locationId },
      {
        $set: {
          "eInvoice.status": nextStatus,
          "eInvoice.providerMode": "gsp_api",
          "eInvoice.outcomeUncertain": uncertain,
          "eInvoice.lastAttemptAt": new Date(),
          ...(nextRetryAt ? { "eInvoice.nextRetryAt": nextRetryAt } : {}),
          "eInvoice.errorMessage": safeError,
        },
        $inc: { "eInvoice.retryCount": 1 },
      },
    );
  } else if (ctx.targetKind === "credit_note") {
    await PharmacyCreditNoteCompliance.updateOne(
      { creditNoteId: ctx.targetId },
      {
        $setOnInsert: {
          organizationId,
          locationId,
          creditNoteId: ctx.targetId,
          invoiceId: ctx.note.invoiceId,
          creditNoteNumber: ctx.docNo,
          applicable: true,
        },
        $set: {
          status: nextStatus,
          providerMode: "gsp_api",
          outcomeUncertain: uncertain,
          lastAttemptAt: new Date(),
          ...(nextRetryAt ? { nextRetryAt } : {}),
          errorMessage: safeError,
        },
        $inc: { retryCount: 1 },
      },
      { upsert: true },
    );
  } else {
    await PharmacyFinancialNoteCompliance.updateOne(
      { financialNoteId: ctx.targetId },
      {
        $setOnInsert: {
          organizationId,
          locationId,
          financialNoteId: ctx.targetId,
          ...(ctx.note.sourceInvoiceId ? { sourceInvoiceId: ctx.note.sourceInvoiceId } : {}),
          noteNumber: ctx.docNo,
          docType: ctx.docType,
          applicable: true,
        },
        $set: {
          status: nextStatus,
          providerMode: "gsp_api",
          outcomeUncertain: uncertain,
          lastAttemptAt: new Date(),
          ...(nextRetryAt ? { nextRetryAt } : {}),
          errorMessage: safeError,
        },
        $inc: { retryCount: 1 },
      },
      { upsert: true },
    );
  }
}

export async function processQueuedEinvoiceJob(params: {
  organizationId: string;
  locationId: string;
  targetKind: IrnTargetKind;
  targetId: string;
  actorId?: string;
  requestKey: string;
}) {
  const ctx = await loadIrnTargetContext(params.organizationId, params.locationId, params.targetKind, params.targetId);
  if (ctx.compliance?.status === "cancelled") {
    throw new CommandError(409, "Cannot generate IRN for an already cancelled e-Invoice document");
  }
  if (ctx.compliance?.status === "irn_generated" && ctx.compliance?.irn && ctx.compliance?.verificationStatus === "verified") {
    return ctx.targetKind === "invoice"
      ? { invoiceId: ctx.targetId, invoiceNumber: ctx.docNo, eInvoice: ctx.invoice.eInvoice, eWayBill: ctx.invoice.eWayBill, reconciled: false }
      : { ...ctx.compliance, reconciled: false };
  }

  const leaseKey = `${params.requestKey}:${crypto.randomUUID()}`;
  const claimed = await claimProcessingLease(ctx, params.organizationId, params.locationId, leaseKey);
  if (!claimed) {
    const refreshed = await loadIrnTargetContext(params.organizationId, params.locationId, params.targetKind, params.targetId);
    if (refreshed.compliance?.status === "irn_generated" && refreshed.compliance?.irn && refreshed.compliance?.verificationStatus === "verified") {
      return ctx.targetKind === "invoice"
        ? { invoiceId: ctx.targetId, invoiceNumber: ctx.docNo, eInvoice: refreshed.invoice.eInvoice, eWayBill: refreshed.invoice.eWayBill, reconciled: false }
        : { ...refreshed.compliance, reconciled: false };
    }
    throw new CommandError(409, "IRP submission is already in progress for this document; retry shortly");
  }

  let creds: IrpGatewayCredentials | null = null;
  try {
    const payload = ctx.buildPayload();
    const resolvedCreds = await loadGatewayCredentials(params.organizationId, params.locationId);
    creds = resolvedCreds;
    const adapter = getIrpGspAdapter(resolvedCreds.providerType);
    const actor = params.actorId || String(ctx.invoice?.createdBy || ctx.note?.actorId || "");

    const mustReconcileFirst =
      Number(ctx.compliance?.retryCount || 0) > 0 ||
      Boolean(ctx.compliance?.outcomeUncertain) ||
      ctx.compliance?.status === "reconciliation_required";

    if (mustReconcileFirst) {
      const { data: existingOnIrp } = await executeInstrumentedGatewayCall({
        organizationId: params.organizationId,
        locationId: params.locationId,
        creds: resolvedCreds,
        operation: "irn_lookup",
        targetKind: ctx.targetKind,
        targetId: ctx.targetId,
        documentNumber: ctx.docNo,
        requestKey: params.requestKey,
        treatNullAsNotFound: true,
        fn: activeAdapter =>
          activeAdapter.getIrnByDoc(resolvedCreds, {
            docType: ctx.docType,
            docNo: ctx.docNo,
            docDateSlash: formatSlashDate(ctx.issuedAt, ctx.timezone),
          }),
      });
      if (existingOnIrp) {
        const verified = verifyAndBindIrnEvidence({
          ...existingOnIrp,
          expected: ctx.expected,
          verificationMode: "provider_api",
        });
        return await persistVerifiedTargetIrn(
          ctx,
          params.organizationId,
          params.locationId,
          actor,
          verified,
          existingOnIrp,
          "gsp_api",
          params.requestKey,
          true,
          resolvedCreds.environment,
        );
      }
    }

    try {
      const { data: irpRes } = await executeInstrumentedGatewayCall({
        organizationId: params.organizationId,
        locationId: params.locationId,
        creds: resolvedCreds,
        operation: "irn_generate",
        targetKind: ctx.targetKind,
        targetId: ctx.targetId,
        documentNumber: ctx.docNo,
        requestKey: params.requestKey,
        fn: activeAdapter => activeAdapter.generateIrn(resolvedCreds, payload, params.requestKey),
      });
      const verified = verifyAndBindIrnEvidence({
        ...irpRes,
        expected: ctx.expected,
        verificationMode: "provider_api",
      });
      return await persistVerifiedTargetIrn(
        ctx,
        params.organizationId,
        params.locationId,
        actor,
        verified,
        irpRes,
        "gsp_api",
        params.requestKey,
        false,
        resolvedCreds.environment,
      );
    } catch (err: any) {
      if (err instanceof IrpUpstreamError) {
        if (err.authFailure) {
          await recordTargetIrnFailure(ctx, params.organizationId, params.locationId, err, false, [resolvedCreds.clientSecret, resolvedCreds.password]);
          throw err;
        }
        if (err.duplicateIrnConflict || err.ambiguityDetected || err.retryable) {
          try {
            const { data: reconciled } = await executeInstrumentedGatewayCall({
              organizationId: params.organizationId,
              locationId: params.locationId,
              creds: resolvedCreds,
              operation: "irn_lookup",
              targetKind: ctx.targetKind,
              targetId: ctx.targetId,
              documentNumber: ctx.docNo,
              requestKey: params.requestKey,
              treatNullAsNotFound: true,
              fn: activeAdapter =>
                activeAdapter.getIrnByDoc(resolvedCreds, {
                  docType: ctx.docType,
                  docNo: ctx.docNo,
                  docDateSlash: formatSlashDate(ctx.issuedAt, ctx.timezone),
                }),
            });
            if (reconciled) {
              const verified = verifyAndBindIrnEvidence({
                ...reconciled,
                expected: ctx.expected,
                verificationMode: "provider_api",
              });
              return await persistVerifiedTargetIrn(
                ctx,
                params.organizationId,
                params.locationId,
                actor,
                verified,
                reconciled,
                "gsp_api",
                params.requestKey,
                true,
                creds.environment,
              );
            }
          } catch {
            // Reconcile failure logged inside executeInstrumentedGatewayCall
          }
          if (err.ambiguityDetected) {
            await recordTargetIrnFailure(ctx, params.organizationId, params.locationId, err, true, [creds.clientSecret, creds.password]);
            throw err;
          }
        }
      }
      await recordTargetIrnFailure(ctx, params.organizationId, params.locationId, err, false, creds ? [creds.clientSecret, creds.password] : []);
      throw err;
    }
  } finally {
    await releaseProcessingLease(ctx, params.organizationId, params.locationId, leaseKey);
  }
}

async function persistVerifiedTargetIrn(
  ctx: TargetContext,
  organizationId: string,
  locationId: string,
  actorId: string,
  verified: VerifyIrnEvidenceResult,
  rawExtra: { ewbNo?: string; ewbDate?: string; validUntil?: string },
  providerMode: "gsp_api" | "manual_portal",
  requestKey: string,
  reconciled = false,
  gatewayEnvironment?: "sandbox" | "production",
) {
  return withTransaction(async session => {
    const now = new Date();
    if (ctx.targetKind === "invoice") {
      const update: Record<string, any> = {
        eInvoiceIrn: verified.irn,
        eInvoiceQrCode: verified.signedQrCode,
        "eInvoice.applicable": true,
        "eInvoice.status": "irn_generated",
        "eInvoice.providerMode": providerMode,
        ...(gatewayEnvironment ? { "eInvoice.gatewayEnvironment": gatewayEnvironment } : {}),
        "eInvoice.irn": verified.irn,
        "eInvoice.ackNo": verified.ackNo,
        "eInvoice.ackDt": verified.ackDt,
        "eInvoice.signedQrCode": verified.signedQrCode,
        ...(verified.signedInvoice ? { "eInvoice.signedInvoice": verified.signedInvoice } : {}),
        "eInvoice.verificationStatus": "verified",
        "eInvoice.verificationMethod": verified.verificationMethod,
        "eInvoice.verifiedAt": now,
        "eInvoice.outcomeUncertain": false,
        "eInvoice.requestKey": requestKey,
        "eInvoice.lastAttemptAt": now,
        ...(mongoose.isValidObjectId(actorId) ? { "eInvoice.verifiedBy": actorId, "eInvoice.updatedBy": actorId } : {}),
      };
      if (rawExtra.ewbNo) {
        const partBReady = validateDispatchPartBCompleteness(ctx.invoice?.dispatch || {}).length === 0;
        update["eWayBill.applicable"] = true;
        update["eWayBill.status"] = partBReady ? "generated" : "part_b_pending";
        update["eWayBill.providerMode"] = "irp_integrated";
        if (gatewayEnvironment) update["eWayBill.gatewayEnvironment"] = gatewayEnvironment;
        update["eWayBill.ewbNo"] = rawExtra.ewbNo;
        update["eWayBill.ewbDate"] = rawExtra.ewbDate;
        if (rawExtra.validUntil) update["eWayBill.validUntil"] = rawExtra.validUntil;
        update["eWayBill.outcomeUncertain"] = false;
      }
      const updated = await Invoice.findOneAndUpdate(
        { _id: ctx.targetId, organizationId, locationId, kind: "pharmacy", deletedAt: null },
        {
          $set: update,
          $unset: { "eInvoice.errorMessage": 1, "eInvoice.processingUntil": 1, "eInvoice.processingKey": 1 },
        },
        { session, returnDocument: "after" },
      );
      if (!updated) throw new CommandError(404, "Wholesale invoice not found");

      await createWithSession(
        AuditLog,
        {
          organizationId,
          ...(mongoose.isValidObjectId(actorId) ? { userId: actorId } : {}),
          action: providerMode === "manual_portal" ? "PHARMACY_EINVOICE_MANUAL_RECORDED" : "PHARMACY_EINVOICE_GENERATED",
          category: "BILLING",
          targetModel: "Invoice",
          targetId: updated._id,
          details: {
            invoiceNumber: updated.invoiceNumber,
            irn: verified.irn,
            ackNo: verified.ackNo,
            ackDt: verified.ackDt,
            verificationMethod: verified.verificationMethod,
            ewbNo: rawExtra.ewbNo || null,
            providerMode,
            ...(gatewayEnvironment ? { gatewayEnvironment } : {}),
            reconciled,
          },
        },
        session,
      );
      return {
        invoiceId: String(updated._id),
        invoiceNumber: updated.invoiceNumber,
        eInvoice: updated.eInvoice,
        eWayBill: updated.eWayBill,
        reconciled,
      };
    }

    if (ctx.targetKind === "credit_note") {
      const saved = await PharmacyCreditNoteCompliance.findOneAndUpdate(
        { creditNoteId: ctx.targetId },
        {
          $setOnInsert: {
            organizationId,
            locationId,
            creditNoteId: ctx.targetId,
            invoiceId: ctx.note.invoiceId,
            creditNoteNumber: ctx.docNo,
          },
          $set: {
            applicable: true,
            status: "irn_generated",
            providerMode,
            ...(gatewayEnvironment ? { gatewayEnvironment } : {}),
            irn: verified.irn,
            ackNo: verified.ackNo,
            ackDt: verified.ackDt,
            signedQrCode: verified.signedQrCode,
            ...(verified.signedInvoice ? { signedInvoice: verified.signedInvoice } : {}),
            verificationStatus: "verified",
            verificationMethod: verified.verificationMethod,
            verifiedAt: now,
            outcomeUncertain: false,
            requestKey,
            lastAttemptAt: now,
            ...(mongoose.isValidObjectId(actorId) ? { verifiedBy: actorId, updatedBy: actorId } : {}),
          },
          $unset: { errorMessage: 1, processingUntil: 1, processingKey: 1 },
        },
        { upsert: true, session, returnDocument: "after" },
      );

      await createWithSession(
        AuditLog,
        {
          organizationId,
          ...(mongoose.isValidObjectId(actorId) ? { userId: actorId } : {}),
          action: providerMode === "manual_portal" ? "PHARMACY_CREDIT_NOTE_IRN_MANUAL_RECORDED" : "PHARMACY_CREDIT_NOTE_IRN_GENERATED",
          category: "BILLING",
          targetModel: "InvoiceCreditNote",
          targetId: ctx.targetId,
          details: {
            creditNoteNumber: ctx.docNo,
            irn: verified.irn,
            ackNo: verified.ackNo,
            verificationMethod: verified.verificationMethod,
            providerMode,
            ...(gatewayEnvironment ? { gatewayEnvironment } : {}),
            reconciled,
          },
        },
        session,
      );

      return { ...saved.toObject(), reconciled };
    }

    const savedFin = await PharmacyFinancialNoteCompliance.findOneAndUpdate(
      { financialNoteId: ctx.targetId },
      {
        $setOnInsert: {
          organizationId,
          locationId,
          financialNoteId: ctx.targetId,
          ...(ctx.note.sourceInvoiceId ? { sourceInvoiceId: ctx.note.sourceInvoiceId } : {}),
          noteNumber: ctx.docNo,
          docType: ctx.docType,
        },
        $set: {
          applicable: true,
          status: "irn_generated",
          providerMode,
          ...(gatewayEnvironment ? { gatewayEnvironment } : {}),
          irn: verified.irn,
          ackNo: verified.ackNo,
          ackDt: verified.ackDt,
          signedQrCode: verified.signedQrCode,
          ...(verified.signedInvoice ? { signedInvoice: verified.signedInvoice } : {}),
          verificationStatus: "verified",
          verificationMethod: verified.verificationMethod,
          verifiedAt: now,
          outcomeUncertain: false,
          requestKey,
          lastAttemptAt: now,
          ...(mongoose.isValidObjectId(actorId) ? { verifiedBy: actorId, updatedBy: actorId } : {}),
        },
        $unset: { errorMessage: 1, processingUntil: 1, processingKey: 1 },
      },
      { upsert: true, session, returnDocument: "after" },
    );

    await createWithSession(
      AuditLog,
      {
        organizationId,
        ...(mongoose.isValidObjectId(actorId) ? { userId: actorId } : {}),
        action: providerMode === "manual_portal" ? "PHARMACY_FINANCIAL_NOTE_IRN_MANUAL_RECORDED" : "PHARMACY_FINANCIAL_NOTE_IRN_GENERATED",
        category: "BILLING",
        targetModel: "PharmacyFinancialNote",
        targetId: ctx.targetId,
        details: {
          noteNumber: ctx.docNo,
          docType: ctx.docType,
          irn: verified.irn,
          ackNo: verified.ackNo,
          verificationMethod: verified.verificationMethod,
          providerMode,
          ...(gatewayEnvironment ? { gatewayEnvironment } : {}),
          reconciled,
        },
      },
      session,
    );

    return { ...savedFin.toObject(), reconciled };
  });
}

export async function enqueueEinvoiceOutboxJob(params: {
  organizationId: string;
  locationId: string;
  targetKind: IrnTargetKind;
  targetId: string;
  actorId: string;
  requestKey: string;
  session: mongoose.ClientSession;
}) {
  await eventBus.publishDurable(
    {
      eventId: `einvoice:${params.organizationId}:${params.targetKind}:${params.targetId}:${params.requestKey}`,
      eventType: "pharmacy.einvoice.generate",
      category: "billing",
      organizationId: params.organizationId,
      createdBy: params.actorId,
      metadata: {
        organizationId: params.organizationId,
        locationId: params.locationId,
        targetKind: params.targetKind,
        targetId: params.targetId,
        actorId: params.actorId,
        requestKey: params.requestKey,
      },
    },
    params.session,
  );
}

export async function getWholesaleInvoiceNicEinvoiceJson(req: FastifyRequest, rawId: string) {
  const scope = await purchaseScope(req, (req.query as { locationId?: string }).locationId);
  const id = identifier(rawId);
  const ctx = await loadIrnTargetContext(scope.organizationId, scope.locationId, "invoice", id);
  return {
    filename: `NIC_EINV_${String(ctx.docNo).replace(/[^A-Za-z0-9_-]+/g, "_")}.json`,
    payload: ctx.buildPayload(),
  };
}

export async function getCreditNoteNicEinvoiceJson(req: FastifyRequest, rawId: string) {
  const scope = await purchaseScope(req, (req.query as { locationId?: string }).locationId);
  const id = identifier(rawId);
  const ctx = await loadIrnTargetContext(scope.organizationId, scope.locationId, "credit_note", id);
  return {
    filename: `NIC_CRN_${String(ctx.docNo).replace(/[^A-Za-z0-9_-]+/g, "_")}.json`,
    payload: ctx.buildPayload(),
  };
}

export async function getFinancialNoteNicEinvoiceJson(req: FastifyRequest, rawId: string) {
  const scope = await purchaseScope(req, (req.query as { locationId?: string }).locationId);
  const id = identifier(rawId);
  const ctx = await loadIrnTargetContext(scope.organizationId, scope.locationId, "financial_note", id);
  return {
    filename: `NIC_${ctx.docType}_${String(ctx.docNo).replace(/[^A-Za-z0-9_-]+/g, "_")}.json`,
    payload: ctx.buildPayload(),
  };
}

async function reconcileTargetIrn(organizationId: string, locationId: string, actorId: string, targetKind: IrnTargetKind, targetId: string) {
  const ctx = await loadIrnTargetContext(organizationId, locationId, targetKind, targetId);
  if (ctx.compliance?.status === "irn_generated" && ctx.compliance?.irn && ctx.compliance?.verificationStatus === "verified") {
    return ctx.targetKind === "invoice"
      ? { invoiceId: ctx.targetId, invoiceNumber: ctx.docNo, eInvoice: ctx.invoice.eInvoice, reconciled: false }
      : { ...ctx.compliance, reconciled: false };
  }
  const creds = await loadGatewayCredentials(organizationId, locationId);
  const { data: irp } = await executeInstrumentedGatewayCall({
    organizationId,
    locationId,
    creds,
    operation: "irn_lookup",
    targetKind: ctx.targetKind,
    targetId: ctx.targetId,
    documentNumber: ctx.docNo,
    treatNullAsNotFound: true,
    fn: activeAdapter =>
      activeAdapter.getIrnByDoc(creds, {
        docType: ctx.docType,
        docNo: ctx.docNo,
        docDateSlash: formatSlashDate(ctx.issuedAt, ctx.timezone),
      }),
  });
  if (!irp) {
    return ctx.targetKind === "invoice"
      ? { invoiceId: ctx.targetId, invoiceNumber: ctx.docNo, eInvoice: ctx.invoice.eInvoice, reconciled: false }
      : { ...ctx.compliance, reconciled: false };
  }
  const verified = verifyAndBindIrnEvidence({
    ...irp,
    expected: ctx.expected,
    verificationMode: "provider_api",
  });
  return persistVerifiedTargetIrn(
    ctx,
    organizationId,
    locationId,
    actorId,
    verified,
    irp,
    "gsp_api",
    `reconcile-${crypto.randomUUID()}`,
    true,
    creds.environment,
  );
}

async function recordManualTargetIrn(
  organizationId: string,
  locationId: string,
  actorId: string,
  targetKind: IrnTargetKind,
  targetId: string,
  key: string,
  rawBody: unknown,
) {
  const body = object(rawBody, [
    "locationId",
    "irn",
    "ackNo",
    "ackDt",
    "signedQrCode",
    "signedInvoice",
    "reconcileWithProvider",
    "organizationId",
    "organization_id",
  ]);
  const ctx = await loadIrnTargetContext(organizationId, locationId, targetKind, targetId);
  if (ctx.compliance?.status === "cancelled") {
    throw new CommandError(409, "Cannot record IRN details on an already cancelled document");
  }

  let verified: VerifyIrnEvidenceResult;
  let extraMeta: { ewbNo?: string; ewbDate?: string; validUntil?: string } = {};
  let mode: "gsp_api" | "manual_portal" = "manual_portal";

  let resolvedEnv: "sandbox" | "production" | undefined;
  if (body.reconcileWithProvider === true) {
    const creds = await loadGatewayCredentials(organizationId, locationId);
    const { data: irp } = await executeInstrumentedGatewayCall({
      organizationId,
      locationId,
      creds,
      operation: "irn_lookup",
      targetKind: ctx.targetKind,
      targetId: ctx.targetId,
      documentNumber: ctx.docNo,
      requestKey: key,
      treatNullAsNotFound: true,
      fn: activeAdapter =>
        activeAdapter.getIrnByDoc(creds, {
          docType: ctx.docType,
          docNo: ctx.docNo,
          docDateSlash: formatSlashDate(ctx.issuedAt, ctx.timezone),
        }),
    });
    if (!irp) {
      throw new CommandError(422, "Authorized IRP/GSP gateway did not find an active IRN for this document number, type, and date");
    }
    if (typeof body.irn === "string" && body.irn.trim() && body.irn.trim().toLowerCase() !== irp.irn.toLowerCase()) {
      throw new CommandError(422, "Submitted manual IRN does not match the authoritative IRN returned by the IRP/GSP gateway");
    }
    verified = verifyAndBindIrnEvidence({
      ...irp,
      expected: ctx.expected,
      verificationMode: "provider_api",
    });
    extraMeta = irp;
    mode = "gsp_api";
    resolvedEnv = creds.environment;
  } else {
    verified = verifyAndBindIrnEvidence({
      irn: body.irn,
      ackNo: body.ackNo,
      ackDt: body.ackDt,
      signedQrCode: body.signedQrCode,
      signedInvoice: body.signedInvoice,
      expected: ctx.expected,
      verificationMode: "qr_signature",
    });
  }

  const cmd = await executeRecordedCommand(
    `pharmacy-manual-irn:${targetKind}:${organizationId}:${locationId}`,
    key,
    { actorId, targetKind, targetId, irn: verified.irn, ackNo: verified.ackNo, ackDt: verified.ackDt },
    async () => {
      const latest = await loadIrnTargetContext(organizationId, locationId, targetKind, targetId);
      if (
        latest.compliance?.status === "irn_generated" &&
        latest.compliance?.verificationStatus === "verified" &&
        latest.compliance?.irn &&
        latest.compliance.irn !== verified.irn
      ) {
        throw new CommandError(409, "An active verified IRN is already recorded on this document");
      }
      await persistVerifiedTargetIrn(latest, organizationId, locationId, actorId, verified, extraMeta, mode, key, mode === "gsp_api", resolvedEnv);
      return targetId;
    },
  );

  const after = await loadIrnTargetContext(organizationId, locationId, targetKind, targetId);
  if (targetKind === "invoice") {
    return {
      invoiceId: cmd.resultId,
      invoiceNumber: after.docNo,
      eInvoice: after.invoice?.eInvoice,
      eWayBill: after.invoice?.eWayBill,
      replayed: cmd.replayed,
    };
  }
  return { ...after.compliance, replayed: cmd.replayed };
}

async function cancelTargetIrn(
  req: FastifyRequest,
  targetKind: IrnTargetKind,
  rawId: string,
) {
  const body = object(req.body, ["locationId", "cancelReasonCode", "cancelRemarks", "manualPortalConfirmed", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, body.locationId);
  const id = identifier(rawId);
  const reasonCode = String(body.cancelReasonCode || "");
  if (!Object.hasOwn(IRN_CANCEL_REASON_CODES, reasonCode)) {
    throw new CommandError(400, "Cancel reason code must be NIC official code 1 (Duplicate), 2 (Data entry), 3 (Order cancelled), or 4 (Others)");
  }
  const cancelRemarks = text(body.cancelRemarks, "IRN cancellation remarks", 3, 100);

  const ctx = await loadIrnTargetContext(scope.organizationId, scope.locationId, targetKind, id);
  if (!ctx.compliance?.irn || ctx.compliance?.status !== "irn_generated") {
    throw new CommandError(409, "Only an active generated IRN can be cancelled");
  }
  if (targetKind === "invoice" && ctx.invoice?.eWayBill?.ewbNo && ["generated", "part_b_pending"].includes(ctx.invoice.eWayBill.status)) {
    throw new CommandError(409, "Cancel the active E-Way Bill linked to this invoice before cancelling the IRN");
  }
  const ackMs = parseAckDtMs(ctx.compliance.ackDt, ctx.compliance.lastAttemptAt);
  if (ackMs && Number.isFinite(ackMs) && Date.now() - ackMs > 24 * 3600 * 1000) {
    throw new CommandError(409, "NIC IRP statutory 24-hour IRN cancellation window has elapsed; issue a GST Section 34 Credit/Debit Note instead");
  }

  const mode = ctx.compliance.providerMode || ctx.profile?.complianceConfig?.eInvoiceMode || "manual_portal";
  if (mode === "gsp_api") {
    const creds = await loadGatewayCredentials(scope.organizationId, scope.locationId);
    await executeInstrumentedGatewayCall({
      organizationId: scope.organizationId,
      locationId: scope.locationId,
      creds,
      operation: "irn_cancel",
      targetKind: ctx.targetKind,
      targetId: ctx.targetId,
      documentNumber: ctx.docNo,
      fn: activeAdapter =>
        activeAdapter.cancelIrn(creds, {
          irn: ctx.compliance.irn,
          cancelReasonCode: reasonCode as "1" | "2" | "3" | "4",
          cancelRemarks,
        }),
    });
  } else if (body.manualPortalConfirmed !== true) {
    throw new CommandError(400, "Confirm IRN cancellation was completed on the NIC GST portal before recording locally");
  }

  return withTransaction(async session => {
    const now = new Date();
    if (targetKind === "invoice") {
      const updated = await Invoice.findOneAndUpdate(
        { _id: id, organizationId: scope.organizationId, locationId: scope.locationId },
        {
          $set: {
            "eInvoice.status": "cancelled",
            "eInvoice.cancelReasonCode": reasonCode,
            "eInvoice.cancelRemarks": cancelRemarks,
            "eInvoice.cancelledAt": now,
            "eInvoice.updatedBy": scope.actorId,
          },
        },
        { session, returnDocument: "after" },
      );
      await createWithSession(
        AuditLog,
        {
          organizationId: scope.organizationId,
          userId: scope.actorId,
          action: "PHARMACY_EINVOICE_CANCELLED",
          category: "BILLING",
          targetModel: "Invoice",
          targetId: updated!._id,
          details: { invoiceNumber: updated!.invoiceNumber, irn: ctx.compliance.irn, reasonCode, cancelRemarks, mode },
        },
        session,
      );
      return { invoiceId: String(updated!._id), eInvoice: updated!.eInvoice };
    }

    if (targetKind === "credit_note") {
      const updated = await PharmacyCreditNoteCompliance.findOneAndUpdate(
        { creditNoteId: id, organizationId: scope.organizationId, locationId: scope.locationId },
        {
          $set: {
            status: "cancelled",
            cancelReasonCode: reasonCode,
            cancelRemarks,
            cancelledAt: now,
            updatedBy: scope.actorId,
          },
        },
        { session, returnDocument: "after" },
      );
      await createWithSession(
        AuditLog,
        {
          organizationId: scope.organizationId,
          userId: scope.actorId,
          action: "PHARMACY_CREDIT_NOTE_IRN_CANCELLED",
          category: "BILLING",
          targetModel: "InvoiceCreditNote",
          targetId: id,
          details: { creditNoteNumber: ctx.docNo, irn: ctx.compliance.irn, reasonCode, cancelRemarks, mode },
        },
        session,
      );
      return updated!.toObject();
    }

    const updatedFin = await PharmacyFinancialNoteCompliance.findOneAndUpdate(
      { financialNoteId: id, organizationId: scope.organizationId, locationId: scope.locationId },
      {
        $set: {
          status: "cancelled",
          cancelReasonCode: reasonCode,
          cancelRemarks,
          cancelledAt: now,
          updatedBy: scope.actorId,
        },
      },
      { session, returnDocument: "after" },
    );
    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_FINANCIAL_NOTE_IRN_CANCELLED",
        category: "BILLING",
        targetModel: "PharmacyFinancialNote",
        targetId: id,
        details: { noteNumber: ctx.docNo, docType: ctx.docType, irn: ctx.compliance.irn, reasonCode, cancelRemarks, mode },
      },
      session,
    );
    return updatedFin!.toObject();
  });
}

export async function generateOrRetryWholesaleIrn(req: FastifyRequest, rawId: string) {
  const scope = await purchaseScope(req, (req.query as { locationId?: string }).locationId || (req.body as any)?.locationId);
  const id = identifier(rawId);
  const body = object(req.body ?? {}, ["locationId", "async", "organizationId", "organization_id"]);
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) {
    throw new CommandError(428, "A stable Idempotency-Key is required for IRP submission");
  }
  if (body.async === true) {
    return withTransaction(async session => {
      const existingInv = await Invoice.findOne({
        _id: id,
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        kind: "pharmacy",
        deletedAt: null,
      }).session(session);
      if (!existingInv) throw new CommandError(404, "Wholesale invoice not found");
      if (existingInv.eInvoice?.irn && existingInv.eInvoice?.status === "irn_generated" && existingInv.eInvoice?.verificationStatus === "verified") {
        return { queued: false, invoiceId: String(existingInv._id), eInvoice: existingInv.eInvoice };
      }
      const nextStatus = existingInv.eInvoice?.outcomeUncertain ? "reconciliation_required" : "pending_irp";
      const inv = await Invoice.findOneAndUpdate(
        { _id: id, organizationId: scope.organizationId, locationId: scope.locationId, kind: "pharmacy", deletedAt: null },
        { $set: { "eInvoice.status": nextStatus, "eInvoice.providerMode": "gsp_api" } },
        { session, returnDocument: "after" },
      );
      await enqueueEinvoiceOutboxJob({
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        targetKind: "invoice",
        targetId: String(inv!._id),
        actorId: scope.actorId,
        requestKey: key,
        session: session!,
      });
      return { queued: true, invoiceId: String(inv!._id), eInvoice: inv!.eInvoice };
    });
  }
  return processQueuedEinvoiceJob({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
    targetKind: "invoice",
    targetId: id,
    actorId: scope.actorId,
    requestKey: key,
  });
}

export async function reconcileWholesaleInvoiceIrn(req: FastifyRequest, rawId: string) {
  const scope = await purchaseScope(req, (req.query as { locationId?: string }).locationId || (req.body as any)?.locationId);
  return reconcileTargetIrn(scope.organizationId, scope.locationId, scope.actorId, "invoice", identifier(rawId));
}

export async function recordManualWholesaleInvoiceIrn(req: FastifyRequest, rawId: string) {
  const body = object(req.body, ["locationId", "irn", "ackNo", "ackDt", "signedQrCode", "signedInvoice", "reconcileWithProvider", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, body.locationId);
  const id = identifier(rawId);
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) {
    throw new CommandError(428, "A stable Idempotency-Key is required to record portal IRN details");
  }
  return recordManualTargetIrn(scope.organizationId, scope.locationId, scope.actorId, "invoice", id, key, body);
}

export async function cancelWholesaleInvoiceIrn(req: FastifyRequest, rawId: string) {
  return cancelTargetIrn(req, "invoice", rawId);
}

export async function generateOrRecordCreditNoteIrn(req: FastifyRequest, rawId: string, manual = false) {
  const scope = await purchaseScope(req, (req.body as any)?.locationId || (req.query as any)?.locationId);
  const id = identifier(rawId);
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) {
    throw new CommandError(428, "A stable Idempotency-Key is required for Credit Note IRN operation");
  }
  if (manual) {
    return recordManualTargetIrn(scope.organizationId, scope.locationId, scope.actorId, "credit_note", id, key, req.body);
  }
  return processQueuedEinvoiceJob({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
    targetKind: "credit_note",
    targetId: id,
    actorId: scope.actorId,
    requestKey: key,
  });
}

export async function reconcileCreditNoteIrn(req: FastifyRequest, rawId: string) {
  const scope = await purchaseScope(req, (req.query as { locationId?: string }).locationId || (req.body as any)?.locationId);
  return reconcileTargetIrn(scope.organizationId, scope.locationId, scope.actorId, "credit_note", identifier(rawId));
}

export async function cancelCreditNoteIrn(req: FastifyRequest, rawId: string) {
  return cancelTargetIrn(req, "credit_note", rawId);
}

export async function generateOrRecordFinancialNoteIrn(req: FastifyRequest, rawId: string, manual = false) {
  const scope = await purchaseScope(req, (req.body as any)?.locationId || (req.query as any)?.locationId);
  const id = identifier(rawId);
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) {
    throw new CommandError(428, "A stable Idempotency-Key is required for Financial Note IRN operation");
  }
  if (manual) {
    return recordManualTargetIrn(scope.organizationId, scope.locationId, scope.actorId, "financial_note", id, key, req.body);
  }
  return processQueuedEinvoiceJob({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
    targetKind: "financial_note",
    targetId: id,
    actorId: scope.actorId,
    requestKey: key,
  });
}

export async function reconcileFinancialNoteIrn(req: FastifyRequest, rawId: string) {
  const scope = await purchaseScope(req, (req.query as { locationId?: string }).locationId || (req.body as any)?.locationId);
  return reconcileTargetIrn(scope.organizationId, scope.locationId, scope.actorId, "financial_note", identifier(rawId));
}

export async function cancelFinancialNoteIrn(req: FastifyRequest, rawId: string) {
  return cancelTargetIrn(req, "financial_note", rawId);
}

export type EwbTargetKind = "invoice" | "challan" | "purchase_return";

const EWB_TRANSPORT_MODE_NIC: Record<TransportMode, string> = { road: "1", rail: "2", air: "3", ship: "4" };

interface EwbTargetContext {
  targetKind: EwbTargetKind;
  targetId: string;
  complianceDocId: string;
  Model: any;
  filterBy: Record<string, unknown>;
  targetModelName: string;
  docType: "INV" | "BIL" | "CHL";
  docNo: string;
  docDate: Date;
  timezone: string;
  profile: any;
  record: any;
  irn?: string;
  dispatch: Record<string, any>;
  eWayBill: Record<string, any>;
  apiEnabled: boolean;
  configuredMode: "none" | "irp_integrated" | "gsp_api" | "manual_portal";
  buildPayload: () => Record<string, unknown>;
  buildIrnEwbPayload: () => Record<string, unknown>;
}

async function loadEwbTargetContext(
  targetKind: EwbTargetKind,
  targetId: string,
  organizationId: string,
  locationId: string,
): Promise<EwbTargetContext> {
  const [profile, timezone] = await Promise.all([
    PharmacyTaxProfile.findOne({ organizationId, locationId }).lean(),
    getLocationTimezone(locationId),
  ]);
  if (!profile) throw new CommandError(409, "Branch tax profile required for E-Way Bill workflow");

  const cfg = (profile.complianceConfig || {}) as Record<string, any>;
  const apiEnabled = Boolean(cfg.eWayBillEnabled) && ["irp_integrated", "gsp_api"].includes(cfg.eWayBillMode || "");
  const configuredMode = (cfg.eWayBillMode || "none") as "none" | "irp_integrated" | "gsp_api" | "manual_portal";

  if (targetKind === "invoice") {
    const inv: any = await Invoice.findOne({ _id: targetId, organizationId, locationId, kind: "pharmacy", deletedAt: null }).lean();
    if (!inv) throw new CommandError(404, "Wholesale invoice not found");
    const doc = inv.taxDocument || {};
    const rec = doc.recipient || {};
    const disp = inv.dispatch || {};
    const tpShip = doc.thirdPartyShipTo;
    const seller = buildSellerDtls(profile, doc.issuer);
    const buyerPin = String(disp.shippingPinCode || tpShip?.pincode || rec.shippingPincode || rec.pincode || "");
    const shipStateCode = String(disp.shippingStateCode || tpShip?.stateCode || rec.shippingStateCode || rec.stateCode || profile.stateCode);
    const buyerStateCode = String(rec.stateCode || profile.stateCode);
    const isThirdPartyBillToShipTo = doc.supplyNature === "third_party_bill_to_ship_to" || Boolean(tpShip);
    const docType: "INV" | "BIL" = doc.kind === "bill_of_supply" ? "BIL" : "INV";
    const docDate = new Date(inv.issuedAt || inv.createdAt || Date.now());
    const calcTotals = inv.calculation?.totals || {};

    const buildPayload = () => {
      assertMandatoryRegistrationForCompliance({
        sellerProfile: seller,
        buyerSnapshot: {
          name: rec.name || inv.customerSnapshot?.name,
          address: rec.address,
          pincode: rec.pincode || buyerPin,
          shippingPinCode: buyerPin,
          stateCode: rec.stateCode,
          gstin: inv.customerGstin || rec.gstin,
        },
        documentNumber: inv.invoiceNumber,
        requireEinvoiceFields: false,
        requireEwbPinFields: true,
      });

      return buildNicEwbJson({
        userGstin: seller.gstin,
        docType,
        subSupplyType: "1",
        docNo: inv.invoiceNumber,
        docDate,
        timezone,
        ...(isThirdPartyBillToShipTo ? { transactionType: 2 as const } : {}),
        seller: { ...seller },
        buyer: {
          gstin: inv.customerGstin || rec.gstin,
          legalName: String(rec.name || inv.customerSnapshot?.name || "Buyer"),
          address: String(disp.shippingAddress || tpShip?.address || rec.deliveryAddress || rec.address || ""),
          city: disp.shippingCity || tpShip?.city || rec.shippingCity || rec.city,
          pincode: buyerPin,
          stateCode: buyerStateCode,
          pos: String(inv.placeOfSupply || shipStateCode),
          ...(isThirdPartyBillToShipTo || shipStateCode !== buyerStateCode
            ? {
                shipTo: {
                  ...(tpShip?.gstin ? { gstin: tpShip.gstin } : inv.customerGstin ? { gstin: inv.customerGstin } : {}),
                  legalName: String(tpShip?.legalName || rec.name || inv.customerSnapshot?.name || "Consignee"),
                  address: String(disp.shippingAddress || tpShip?.address || rec.deliveryAddress || rec.address || ""),
                  city: disp.shippingCity || tpShip?.city || rec.shippingCity || rec.city,
                  pincode: buyerPin,
                  stateCode: shipStateCode,
                },
              }
            : {}),
        },
        totals: {
          totalValuePaise: Number(calcTotals.baseAmountPaise ?? Math.round((inv.subtotal || 0) * 100)),
          cgstPaise: Number(calcTotals.cgstPaise ?? Math.round((inv.cgstTotal || 0) * 100)),
          sgstPaise:
            Number((calcTotals.sgstPaise ?? 0) + (calcTotals.utgstPaise ?? 0)) ||
            Math.round(((inv.sgstTotal || 0) + (inv.utgstTotal || 0)) * 100),
          igstPaise: Number(calcTotals.igstPaise ?? Math.round((inv.igstTotal || 0) * 100)),
          totInvValuePaise: Number(calcTotals.payablePaise ?? Math.round((inv.totalAmount || 0) * 100)),
        },
        dispatch: {
          transporterId: disp.transporterId,
          transporterName: disp.transporterName,
          transportMode: disp.transportMode,
          distanceKm: disp.distanceKm ?? 0,
          consignmentRef: disp.consignmentRef,
          consignmentDate: disp.consignmentDate,
          vehicleNo: disp.vehicleNo,
          vehicleType: disp.vehicleType,
        },
        items: (inv.items || []).map((item: any) => {
          const billedQty = Number(item.billedQuantity ?? item.quantity ?? 1);
          const isIgst = inv.isInterstate;
          const rate = Number(item.gstRate ?? 0);
          return {
            description: String(item.description || "Product"),
            hsnCode: String(item.hsnSacCode || "3004"),
            quantity: billedQty,
            unitCode: String(item.unitCode || "OTH"),
            taxablePaise: Number(item.baseAmountPaise ?? 0),
            cgstRate: isIgst ? 0 : rate / 2,
            sgstRate: isIgst ? 0 : rate / 2,
            igstRate: isIgst ? rate : 0,
          };
        }),
      });
    };

    const buildIrnEwbPayload = () => {
      assertMandatoryRegistrationForCompliance({
        sellerProfile: seller,
        buyerSnapshot: {
          name: rec.name || inv.customerSnapshot?.name,
          address: rec.address,
          pincode: rec.pincode || buyerPin,
          shippingPinCode: buyerPin,
          stateCode: rec.stateCode,
          gstin: inv.customerGstin || rec.gstin,
        },
        documentNumber: inv.invoiceNumber,
        requireEinvoiceFields: false,
        requireEwbPinFields: true,
      });
      const irn = String(inv.eInvoice?.irn || "").trim();
      if (!irn) throw new CommandError(409, "Active IRN is required for IRP-integrated E-Way Bill generation");
      const consignDateSlash = disp.consignmentDate
        ? `${disp.consignmentDate.slice(8, 10)}/${disp.consignmentDate.slice(5, 7)}/${disp.consignmentDate.slice(0, 4)}`
        : undefined;
      return {
        Irn: irn,
        Distance: Number(disp.distanceKm ?? 0),
        ...(disp.transportMode && EWB_TRANSPORT_MODE_NIC[disp.transportMode as TransportMode]
          ? { TransMode: EWB_TRANSPORT_MODE_NIC[disp.transportMode as TransportMode] }
          : {}),
        ...(disp.transporterId ? { TransId: disp.transporterId } : {}),
        ...(disp.transporterName ? { TransName: String(disp.transporterName).slice(0, 100) } : {}),
        ...(disp.consignmentRef ? { TransDocNo: String(disp.consignmentRef).slice(0, 15) } : {}),
        ...(consignDateSlash ? { TransDocDt: consignDateSlash } : {}),
        ...(disp.vehicleNo ? { VehNo: disp.vehicleNo } : {}),
        ...(disp.vehicleType ? { VehType: disp.vehicleType === "over_dimensional" ? "O" : "R" } : {}),
      };
    };

    return {
      targetKind,
      targetId: String(inv._id),
      complianceDocId: String(inv._id),
      Model: Invoice,
      filterBy: { _id: inv._id, organizationId, locationId, kind: "pharmacy", deletedAt: null },
      targetModelName: "Invoice",
      docType,
      docNo: inv.invoiceNumber,
      docDate,
      timezone,
      profile,
      record: inv,
      irn: inv.eInvoice?.irn ? String(inv.eInvoice.irn) : undefined,
      dispatch: disp,
      eWayBill: inv.eWayBill || {},
      apiEnabled,
      configuredMode,
      buildPayload,
      buildIrnEwbPayload,
    };
  }

  if (targetKind === "challan") {
    const ch: any = await PharmacyDeliveryChallan.findOne({ _id: targetId, organizationId, locationId }).lean();
    if (!ch) throw new CommandError(404, "Delivery challan not found");
    const disp: any = ch.dispatch || {};
    const seller: any = ch.sellerSnapshot || {};
    const buyer: any = ch.buyerSnapshot || {};
    const tpShip: any = ch.thirdPartyShipTo;
    const totals: any = ch.totals || {};
    const buyerPin = String(disp.shippingPinCode || tpShip?.pincode || buyer.shippingPincode || buyer.pincode || "");
    const shipStateCode = String(disp.shippingStateCode || tpShip?.stateCode || buyer.shippingStateCode || ch.placeOfSupply || seller.stateCode);
    const buyerStateCode = String(buyer.stateCode || seller.stateCode);
    const isThirdPartyBillToShipTo = ch.supplyNature === "third_party_bill_to_ship_to" || Boolean(tpShip);
    const docDate = new Date(ch.issuedAt || ch.createdAt || Date.now());

    const subSupplyType: "4" | "5" | "8" | "10" | "12" =
      ch.movementReason === "job_work"
        ? "4"
        : ch.movementReason === "stock_transfer_same_state"
          ? "5"
          : ch.movementReason === "sale_on_approval"
            ? "10"
            : ch.movementReason === "exhibition_or_testing"
              ? "12"
              : "8";

    const buildPayload = () => {
      assertMandatoryRegistrationForCompliance({
        sellerProfile: seller,
        buyerSnapshot: {
          name: buyer.name,
          address: buyer.address,
          pincode: buyer.pincode || buyerPin,
          shippingPinCode: buyerPin,
          stateCode: buyer.stateCode || undefined,
          gstin: buyer.gstin || undefined,
        },
        documentNumber: ch.challanNumber,
        requireEinvoiceFields: false,
        requireEwbPinFields: true,
      });

      return buildNicEwbJson({
        userGstin: seller.gstin,
        docType: "CHL",
        subSupplyType,
        ...(subSupplyType === "8" ? { subSupplyDesc: String(ch.movementReason || "Other Movement") } : {}),
        docNo: ch.challanNumber,
        docDate,
        timezone,
        ...(isThirdPartyBillToShipTo ? { transactionType: 2 as const } : {}),
        seller: {
          gstin: seller.gstin,
          legalName: seller.legalName,
          address: seller.address,
          city: seller.city || undefined,
          pincode: seller.pincode || "",
          stateCode: seller.stateCode,
        },
        buyer: {
          gstin: buyer.gstin || undefined,
          legalName: buyer.name,
          address: String(disp.shippingAddress || tpShip?.address || buyer.shippingAddress || buyer.address || ""),
          city: disp.shippingCity || tpShip?.city || buyer.shippingCity || buyer.city || undefined,
          pincode: buyerPin,
          stateCode: buyerStateCode,
          pos: String(ch.placeOfSupply || seller.stateCode),
          ...(isThirdPartyBillToShipTo || shipStateCode !== buyerStateCode
            ? {
                shipTo: {
                  ...(tpShip?.gstin ? { gstin: tpShip.gstin } : buyer.gstin ? { gstin: buyer.gstin } : {}),
                  legalName: String(tpShip?.legalName || buyer.name),
                  address: String(disp.shippingAddress || tpShip?.address || buyer.shippingAddress || buyer.address || ""),
                  city: disp.shippingCity || tpShip?.city || buyer.shippingCity || buyer.city || undefined,
                  pincode: buyerPin,
                  stateCode: shipStateCode,
                },
              }
            : {}),
        },
        totals: {
          totalValuePaise: totals.taxablePaise ?? 0,
          cgstPaise: totals.cgstPaise ?? 0,
          sgstPaise: (totals.sgstPaise ?? 0) + (totals.utgstPaise ?? 0),
          igstPaise: totals.igstPaise ?? 0,
          totInvValuePaise: totals.payablePaise ?? 0,
        },
        dispatch: {
          transporterId: disp.transporterId || undefined,
          transporterName: disp.transporterName || undefined,
          transportMode: disp.transportMode as TransportMode | undefined,
          distanceKm: disp.distanceKm ?? 0,
          consignmentRef: disp.consignmentRef || undefined,
          consignmentDate: disp.consignmentDate || undefined,
          vehicleNo: disp.vehicleNo || undefined,
          vehicleType: disp.vehicleType as "regular" | "over_dimensional" | undefined,
        },
        items: ch.lines.map((line: any) => {
          const rate = Number(line.gstRate ?? 0);
          return {
            description: line.description,
            hsnCode: line.hsnCode,
            quantity: line.quantity,
            unitCode: line.unitCode,
            taxablePaise: line.taxableAmountPaise,
            cgstRate: ch.isInterstate ? 0 : rate / 2,
            sgstRate: ch.isInterstate ? 0 : rate / 2,
            igstRate: ch.isInterstate ? rate : 0,
          };
        }),
      });
    };

    return {
      targetKind,
      targetId: String(ch._id),
      complianceDocId: String(ch._id),
      Model: PharmacyDeliveryChallan,
      filterBy: { _id: ch._id, organizationId, locationId },
      targetModelName: "PharmacyDeliveryChallan",
      docType: "CHL",
      docNo: ch.challanNumber,
      docDate,
      timezone,
      profile,
      record: ch,
      dispatch: disp,
      eWayBill: ch.eWayBill || {},
      apiEnabled,
      configuredMode,
      buildPayload,
      buildIrnEwbPayload: () => {
        throw new CommandError(409, "Delivery challans use standalone NIC E-Way Bill generation, not IRN-integrated EWB");
      },
    };
  }

  // Supplier Purchase Return outward goods movement
  const pr: any = await PharmacyPurchaseReturn.findOne({ _id: targetId, organizationId, locationId }).lean();
  if (!pr) throw new CommandError(404, "Supplier purchase return not found");
  const medIds = Array.from(new Set((pr.lines || []).map((l: any) => l.medicineId).filter(Boolean)));
  const [compExisting, supplier, purchase, prMeds] = await Promise.all([
    PharmacyPurchaseReturnCompliance.findOne({ purchaseReturnId: pr._id, organizationId, locationId }).lean(),
    PharmacyParty.findOne({ _id: pr.supplierId, organizationId, locationIds: locationId }).lean(),
    pr.purchaseId ? PharmacyPurchase.findOne({ _id: pr.purchaseId, organizationId, locationId }).lean() : Promise.resolve(null),
    medIds.length ? Medicine.find({ _id: { $in: medIds }, locationId }).select("name hsnSacCode gstRate unitDefinition.baseUnitCode").lean() : Promise.resolve([]),
  ]);
  const medMap = new Map((prMeds as any[]).map(m => [String(m._id), m]));
  const comp: any = compExisting;
  if (!comp) throw new CommandError(404, "Supplier return compliance record not found");
  const seller = buildSellerDtls(profile);
  const disp = comp.dispatch || {};
  const supState = String(disp.shippingStateCode || supplier?.stateCode || supplier?.licence?.stateCode || profile.stateCode || "");
  const supPin = String(disp.shippingPinCode || supplier?.pincode || "");
  const docDate = new Date(pr.createdAt || Date.now());
  const docType: "INV" | "CHL" = pr.circularMode === "circular_72_option_a_tax_invoice" ? "INV" : "CHL";

  const buildPayload = () => {
    assertMandatoryRegistrationForCompliance({
      sellerProfile: seller,
      buyerSnapshot: {
        name: supplier?.name || purchase?.supplierSnapshot?.name || "Supplier",
        address: supplier?.address || "",
        pincode: supplier?.pincode || supPin,
        shippingPinCode: supPin,
        stateCode: supState,
        gstin: supplier?.gstin || purchase?.supplierSnapshot?.gstin || undefined,
      },
      documentNumber: comp.documentNumber,
      requireEinvoiceFields: false,
      requireEwbPinFields: true,
    });
    const isOptionA = docType === "INV" && Number.isSafeInteger(comp.taxablePaise) && comp.taxablePaise > 0;
    const isInterState = seller.stateCode !== supState;
    const taxableValPaise = isOptionA ? comp.taxablePaise : Number(pr.expectedCreditPaise || 0);
    const cgstValPaise = isOptionA ? Number(comp.cgstPaise || 0) : 0;
    const sgstValPaise = isOptionA ? Number(comp.sgstPaise || 0) + Number(comp.utgstPaise || 0) : 0;
    const igstValPaise = isOptionA ? Number(comp.igstPaise || 0) : 0;
    const totalValPaise = taxableValPaise + cgstValPaise + sgstValPaise + igstValPaise;
    const lineCount = Math.max(1, (pr.lines || []).length);
    const prLinesGross = (pr.lines || []).reduce((s: number, l: any) => s + Number(l.expectedCreditPaise || 0), 0);
    return buildNicEwbJson({
      userGstin: seller.gstin,
      docType,
      subSupplyType: "3",
      docNo: comp.documentNumber,
      docDate,
      timezone,
      seller: { ...seller },
      buyer: {
        gstin: supplier?.gstin || purchase?.supplierSnapshot?.gstin || undefined,
        legalName: String(supplier?.name || purchase?.supplierSnapshot?.name || "Supplier"),
        address: String(disp.shippingAddress || supplier?.address || ""),
        city: disp.shippingCity || supplier?.city || undefined,
        pincode: supPin,
        stateCode: supState,
        pos: supState,
      },
      totals: {
        totalValuePaise: taxableValPaise,
        cgstPaise: cgstValPaise,
        sgstPaise: sgstValPaise,
        igstPaise: igstValPaise,
        totInvValuePaise: totalValPaise,
      },
      dispatch: {
        transporterId: disp.transporterId || undefined,
        transporterName: disp.transporterName || undefined,
        transportMode: disp.transportMode as TransportMode | undefined,
        distanceKm: disp.distanceKm ?? 0,
        consignmentRef: disp.consignmentRef || undefined,
        consignmentDate: disp.consignmentDate || undefined,
        vehicleNo: disp.vehicleNo || undefined,
        vehicleType: disp.vehicleType as "regular" | "over_dimensional" | undefined,
      },
      items: (pr.lines || []).map((line: any, idx: number) => {
        const med = line.medicineId ? medMap.get(String(line.medicineId)) : undefined;
        const ratePct = isOptionA ? Number(med?.gstRate ?? comp.gstRate ?? 0) : 0;
        const grossLine = Number(line.expectedCreditPaise || 0);
        const lineTaxable = isOptionA && prLinesGross > 0
          ? Math.round((taxableValPaise * grossLine) / prLinesGross)
          : isOptionA && lineCount === 1
            ? taxableValPaise
            : grossLine;
        return {
          description: String(med?.name || `Supplier Return Batch ${line.batchNumber || ""}`).trim(),
          hsnCode: String(med?.hsnSacCode || "3004"),
          quantity: Number(line.quantity || 1),
          unitCode: String(med?.unitDefinition?.baseUnitCode || "OTH"),
          taxablePaise: lineTaxable,
          cgstRate: isOptionA && !isInterState ? ratePct / 2 : 0,
          sgstRate: isOptionA && !isInterState ? ratePct / 2 : 0,
          igstRate: isOptionA && isInterState ? ratePct : 0,
          ...(idx >= 0 ? {} : {}),
        };
      }),
    });
  };

  return {
    targetKind,
    targetId: String(pr._id),
    complianceDocId: String(comp._id),
    Model: PharmacyPurchaseReturnCompliance,
    filterBy: { _id: comp._id, organizationId, locationId },
    targetModelName: "PharmacyPurchaseReturnCompliance",
    docType,
    docNo: comp.documentNumber,
    docDate,
    timezone,
    profile,
    record: comp,
    dispatch: disp,
    eWayBill: comp.eWayBill || {},
    apiEnabled,
    configuredMode,
    buildPayload,
    buildIrnEwbPayload: () => {
      throw new CommandError(409, "Supplier purchase returns use standalone NIC E-Way Bill generation");
    },
  };
}

export async function buildEwbJsonForTarget(
  targetKind: EwbTargetKind,
  targetId: string,
  organizationId: string,
  locationId: string,
) {
  const ctx = await loadEwbTargetContext(targetKind, targetId, organizationId, locationId);
  return ctx.buildPayload();
}

export async function getDocumentNicEwbJson(req: FastifyRequest, targetKind: EwbTargetKind, rawId: string) {
  const scope = await purchaseScope(req, (req.query as { locationId?: string }).locationId);
  const id = identifier(rawId);
  const payload = await buildEwbJsonForTarget(targetKind, id, scope.organizationId, scope.locationId);
  return {
    filename: `NIC_EWB_${String(payload.docNo).replace(/[^A-Za-z0-9_-]+/g, "_")}.json`,
    payload,
  };
}

async function claimEwbLease(ctx: EwbTargetContext, leaseKey: string): Promise<boolean> {
  const now = new Date();
  const until = new Date(now.getTime() + LEASE_DURATION_MS);
  const claimed = await ctx.Model.findOneAndUpdate(
    {
      ...ctx.filterBy,
      "eWayBill.status": { $nin: ["generated", "part_b_pending", "cancelled"] },
      $or: [
        { "eWayBill.processingUntil": { $exists: false } },
        { "eWayBill.processingUntil": null },
        { "eWayBill.processingUntil": { $lt: now } },
      ],
    },
    { $set: { "eWayBill.processingUntil": until, "eWayBill.processingKey": leaseKey } },
    { returnDocument: "after" },
  );
  return Boolean(claimed);
}

async function releaseEwbLease(ctx: EwbTargetContext, leaseKey: string) {
  await ctx.Model.updateOne(
    { ...ctx.filterBy, "eWayBill.processingKey": leaseKey },
    { $unset: { "eWayBill.processingUntil": 1, "eWayBill.processingKey": 1 } },
  ).catch(() => {});
}

async function tryLookupExistingEwb(
  organizationId: string,
  locationId: string,
  creds: IrpGatewayCredentials,
  ctx: EwbTargetContext,
  requestKey?: string,
) {
  const docDateSlash = formatSlashDate(ctx.docDate, ctx.timezone);
  const adapterCheck = getIrpGspAdapter(creds.providerType);
  if (ctx.irn && adapterCheck.getEwbByIrn) {
    const { data: byIrn } = await executeInstrumentedGatewayCall({
      organizationId,
      locationId,
      creds,
      operation: "ewb_lookup",
      targetKind: ctx.targetKind,
      targetId: ctx.targetId,
      documentNumber: ctx.docNo,
      requestKey,
      treatNullAsNotFound: true,
      fn: activeAdapter => activeAdapter.getEwbByIrn!(creds, ctx.irn!),
    });
    if (byIrn) return byIrn;
  }
  if (adapterCheck.getEwbByDoc) {
    const { data: byDoc } = await executeInstrumentedGatewayCall({
      organizationId,
      locationId,
      creds,
      operation: "ewb_lookup",
      targetKind: ctx.targetKind,
      targetId: ctx.targetId,
      documentNumber: ctx.docNo,
      requestKey,
      treatNullAsNotFound: true,
      fn: activeAdapter => activeAdapter.getEwbByDoc!(creds, { docType: ctx.docType, docNo: ctx.docNo, docDateSlash }),
    });
    if (byDoc) return byDoc;
  }
  if (ctx.eWayBill?.ewbNo && adapterCheck.getEwayBill) {
    const { data: byNo } = await executeInstrumentedGatewayCall({
      organizationId,
      locationId,
      creds,
      operation: "ewb_lookup",
      targetKind: ctx.targetKind,
      targetId: ctx.targetId,
      documentNumber: ctx.docNo,
      requestKey,
      treatNullAsNotFound: true,
      fn: activeAdapter => activeAdapter.getEwayBill!(creds, ctx.eWayBill.ewbNo),
    });
    return byNo;
  }
  return null;
}

async function persistEwbOutcome(
  ctx: EwbTargetContext,
  scope: { organizationId: string; locationId: string; actorId: string },
  ewbRes: { ewbNo: string; ewbDate: string; validUntil?: string },
  providerMode: "irp_integrated" | "gsp_api" | "manual_portal",
  requestKey: string,
  reconciled = false,
  gatewayEnvironment?: "sandbox" | "production",
) {
  const disp = ctx.dispatch || {};
  const partBReady = validateDispatchPartBCompleteness(disp).length === 0;
  return withTransaction(async session => {
    const updated = await ctx.Model.findOneAndUpdate(
      ctx.filterBy,
      {
        $set: {
          "eWayBill.applicable": true,
          "eWayBill.status": partBReady ? "generated" : "part_b_pending",
          "eWayBill.providerMode": providerMode,
          ...(gatewayEnvironment ? { "eWayBill.gatewayEnvironment": gatewayEnvironment } : {}),
          "eWayBill.ewbNo": ewbRes.ewbNo,
          "eWayBill.ewbDate": ewbRes.ewbDate,
          ...(ewbRes.validUntil ? { "eWayBill.validUntil": ewbRes.validUntil } : {}),
          ...(disp.transportMode ? { "eWayBill.transMode": disp.transportMode } : {}),
          ...(disp.transporterId ? { "eWayBill.transporterId": disp.transporterId } : {}),
          ...(disp.transporterName ? { "eWayBill.transporterName": disp.transporterName } : {}),
          ...(disp.consignmentRef ? { "eWayBill.transDocNo": disp.consignmentRef } : {}),
          ...(disp.consignmentDate ? { "eWayBill.transDocDate": disp.consignmentDate } : {}),
          ...(disp.vehicleNo ? { "eWayBill.vehicleNo": disp.vehicleNo } : {}),
          ...(disp.vehicleType ? { "eWayBill.vehicleType": disp.vehicleType } : {}),
          ...(disp.distanceKm !== undefined ? { "eWayBill.distanceKm": disp.distanceKm } : {}),
          "eWayBill.outcomeUncertain": false,
          "eWayBill.requestKey": requestKey,
          "eWayBill.lastAttemptAt": new Date(),
          ...(mongoose.isValidObjectId(scope.actorId) ? { "eWayBill.updatedBy": scope.actorId } : {}),
        },
        $unset: { "eWayBill.errorMessage": 1, "eWayBill.processingUntil": 1, "eWayBill.processingKey": 1 },
      },
      { session, returnDocument: "after" },
    );
    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        ...(mongoose.isValidObjectId(scope.actorId) ? { userId: scope.actorId } : {}),
        action: providerMode === "manual_portal" ? "PHARMACY_EWB_MANUAL_RECORDED" : "PHARMACY_EWB_GENERATED",
        category: "BILLING",
        targetModel: ctx.targetModelName,
        targetId: updated._id,
        details: {
          docNo: ctx.docNo,
          ewbNo: ewbRes.ewbNo,
          validUntil: ewbRes.validUntil,
          status: updated.eWayBill.status,
          providerMode,
          ...(gatewayEnvironment ? { gatewayEnvironment } : {}),
          reconciled,
        },
      },
      session,
    );
    return { targetKind: ctx.targetKind, targetId: ctx.targetId, eWayBill: updated.eWayBill, reconciled };
  });
}

export async function generateDocumentEwayBill(req: FastifyRequest, targetKind: EwbTargetKind, rawId: string) {
  const body = object(req.body || {}, ["locationId", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, body.locationId || (req.query as any)?.locationId);
  const id = identifier(rawId);
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) {
    throw new CommandError(428, "A stable Idempotency-Key is required for E-Way Bill generation");
  }

  const ctx = await loadEwbTargetContext(targetKind, id, scope.organizationId, scope.locationId);
  if (ctx.eWayBill?.coveredByChallanEwbNo) {
    throw new CommandError(
      409,
      `Physical movement for this converted invoice is already covered by Challan E-Way Bill ${ctx.eWayBill.coveredByChallanEwbNo}.`,
    );
  }
  if (ctx.eWayBill?.ewbNo && ["generated", "part_b_pending"].includes(ctx.eWayBill.status)) {
    return { targetKind, targetId: id, eWayBill: ctx.eWayBill, alreadyGenerated: true };
  }
  if (!ctx.apiEnabled) {
    throw new CommandError(
      409,
      "Enable E-Way Bill API integration (IRP Integrated or GSP API) in Pharmacy Tax Settings, or record a manual portal E-Way Bill.",
    );
  }

  const docAgeDays = documentAgeCalendarDays(ctx.docDate, new Date(), ctx.timezone);
  if (docAgeDays > EWB_180_DAY_LIMIT_DAYS) {
    throw new CommandError(
      409,
      `Rule 138: Document ${ctx.docNo} is ${docAgeDays} days old and exceeds the 180-day statutory E-Way Bill generation limit.`,
    );
  }

  const disp = ctx.dispatch || {};
  const partBErrs = validateDispatchPartBCompleteness(disp);
  if (partBErrs.length && !disp.transporterId) {
    throw new CommandError(409, partBErrs[0]);
  }

  const useIrnRoute = ctx.targetKind === "invoice" && ctx.configuredMode === "irp_integrated";
  if (useIrnRoute && (!ctx.irn || ctx.record?.eInvoice?.status !== "irn_generated")) {
    throw new CommandError(
      409,
      "Generate and verify GST e-Invoice IRN before generating an IRP-integrated E-Way Bill.",
    );
  }

  const leaseKey = `${key}:${crypto.randomUUID()}`;
  const claimed = await claimEwbLease(ctx, leaseKey);
  if (!claimed) {
    const latest: any = await ctx.Model.findOne(ctx.filterBy).lean();
    if (latest?.eWayBill?.ewbNo && ["generated", "part_b_pending"].includes(latest.eWayBill.status)) {
      return { targetKind, targetId: id, eWayBill: latest.eWayBill, alreadyGenerated: true };
    }
    throw new CommandError(409, "E-Way Bill generation is already in progress for this document; retry shortly");
  }

  let creds: IrpGatewayCredentials | null = null;
  try {
    const resolvedCreds = await loadGatewayCredentials(scope.organizationId, scope.locationId);
    creds = resolvedCreds;
    const adapter = getIrpGspAdapter(resolvedCreds.providerType);

    const mustLookupFirst =
      Number(ctx.eWayBill?.retryCount || 0) > 0 ||
      Boolean(ctx.eWayBill?.outcomeUncertain) ||
      ctx.eWayBill?.status === "reconciliation_required";

    if (mustLookupFirst) {
      const existing = await tryLookupExistingEwb(scope.organizationId, scope.locationId, resolvedCreds, ctx, key);
      if (existing) {
        return await persistEwbOutcome(
          ctx,
          scope,
          existing,
          useIrnRoute ? "irp_integrated" : "gsp_api",
          key,
          true,
          resolvedCreds.environment,
        );
      }
    }

    const payload = useIrnRoute && adapter.generateEwayBillByIrn ? ctx.buildIrnEwbPayload() : ctx.buildPayload();
    const providerMode: "irp_integrated" | "gsp_api" = useIrnRoute ? "irp_integrated" : "gsp_api";

    try {
      const { data: ewbRes } = await executeInstrumentedGatewayCall({
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        creds: resolvedCreds,
        operation: useIrnRoute && adapter.generateEwayBillByIrn ? "ewb_by_irn" : "ewb_generate",
        targetKind: ctx.targetKind,
        targetId: ctx.targetId,
        documentNumber: ctx.docNo,
        requestKey: key,
        fn: activeAdapter =>
          useIrnRoute && activeAdapter.generateEwayBillByIrn
            ? activeAdapter.generateEwayBillByIrn(resolvedCreds, payload, key)
            : activeAdapter.generateEwayBill(resolvedCreds, payload, key),
      });
      return await persistEwbOutcome(ctx, scope, ewbRes, providerMode, key, false, resolvedCreds.environment);
    } catch (err: any) {
      if (err instanceof IrpUpstreamError) {
        if (!err.authFailure && (err.duplicateEwbConflict || err.ambiguityDetected || err.retryable)) {
          try {
            const recovered = await tryLookupExistingEwb(scope.organizationId, scope.locationId, creds, ctx, key);
            if (recovered) {
              return await persistEwbOutcome(ctx, scope, recovered, providerMode, key, true, creds.environment);
            }
          } catch {
            // Reconcile failure logged inside executeInstrumentedGatewayCall
          }
        }
        if (err.ambiguityDetected) {
          const safeMsg = scrubGatewaySecrets(err.message, [creds.clientSecret, creds.password]).slice(0, 500);
          await ctx.Model.updateOne(
            ctx.filterBy,
            {
              $set: {
                "eWayBill.status": "reconciliation_required",
                "eWayBill.outcomeUncertain": true,
                "eWayBill.requestKey": key,
                "eWayBill.lastAttemptAt": new Date(),
                "eWayBill.errorMessage": safeMsg || "Uncertain gateway response; reconcile with portal before retrying",
              },
              $inc: { "eWayBill.retryCount": 1 },
            },
          );
          throw new CommandError(
            err.statusCode || 504,
            `E-Way Bill gateway outcome was uncertain (${safeMsg}). Run EWB Reconcile before submitting again to prevent duplicates.`,
          );
        }
      }
      const safeMsg = scrubGatewaySecrets(err?.message || "EWB generation failed", [creds.clientSecret, creds.password]).slice(0, 500);
      await ctx.Model.updateOne(
        ctx.filterBy,
        {
          $set: {
            "eWayBill.status": "failed",
            "eWayBill.requestKey": key,
            "eWayBill.lastAttemptAt": new Date(),
            "eWayBill.errorMessage": safeMsg,
          },
          $inc: { "eWayBill.retryCount": 1 },
        },
      );
      throw err instanceof CommandError ? err : new CommandError(err?.statusCode || 503, safeMsg || "E-Way Bill gateway unavailable");
    }
  } finally {
    await releaseEwbLease(ctx, leaseKey);
  }
}

export async function reconcileDocumentEwayBill(req: FastifyRequest, targetKind: EwbTargetKind, rawId: string) {
  const body = object(req.body || {}, ["locationId", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, body.locationId || (req.query as any)?.locationId);
  const id = identifier(rawId);
  const ctx = await loadEwbTargetContext(targetKind, id, scope.organizationId, scope.locationId);
  if (ctx.eWayBill?.coveredByChallanEwbNo) {
    return { targetKind, targetId: id, eWayBill: ctx.eWayBill, reconciled: false };
  }
  const creds = await loadGatewayCredentials(scope.organizationId, scope.locationId);
  let remote = null;
  try {
    remote = await tryLookupExistingEwb(scope.organizationId, scope.locationId, creds, ctx);
  } catch (err: any) {
    throw err instanceof CommandError ? err : new CommandError(err?.statusCode || 503, err?.message || "Failed to reconcile E-Way Bill");
  }
  if (!remote) {
    return { targetKind, targetId: id, eWayBill: ctx.eWayBill, reconciled: false };
  }
  const providerMode: "irp_integrated" | "gsp_api" =
    ctx.targetKind === "invoice" && ctx.configuredMode === "irp_integrated" && ctx.irn ? "irp_integrated" : "gsp_api";
  return persistEwbOutcome(ctx, scope, remote, providerMode, `reconcile-${crypto.randomUUID()}`, true, creds.environment);
}

export async function recordManualDocumentEwayBill(req: FastifyRequest, targetKind: EwbTargetKind, rawId: string) {
  const body = object(req.body, [
    "locationId",
    "ewbNo",
    "ewbDate",
    "validUntil",
    "transportMode",
    "vehicleNo",
    "vehicleType",
    "transporterId",
    "transporterName",
    "consignmentRef",
    "consignmentDate",
    "distanceKm",
    "reconcileWithProvider",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, body.locationId);
  const id = identifier(rawId);
  const ctx = await loadEwbTargetContext(targetKind, id, scope.organizationId, scope.locationId);

  if (ctx.eWayBill?.coveredByChallanEwbNo) {
    throw new CommandError(
      409,
      `Movement for this converted invoice is already covered by Challan E-Way Bill ${ctx.eWayBill.coveredByChallanEwbNo}.`,
    );
  }

  let valid = body.reconcileWithProvider === true && !body.ewbNo ? null : validateGenuineEwbBundle(body);

  if (
    valid &&
    ctx.eWayBill?.ewbNo &&
    ["generated", "part_b_pending"].includes(ctx.eWayBill.status) &&
    ctx.eWayBill.ewbNo !== valid.ewbNo
  ) {
    throw new CommandError(
      409,
      `Active E-Way Bill ${ctx.eWayBill.ewbNo} is already linked; update Part B or cancel it before recording a different E-Way Bill number.`,
    );
  }

  const transMode = body.transportMode ? (String(body.transportMode) as TransportMode) : undefined;
  if (transMode && !(TRANSPORT_MODES as readonly string[]).includes(transMode)) {
    throw new CommandError(400, "Invalid transport mode");
  }
  const vehicleNo = body.vehicleNo ? normalizeVehicleNumber(String(body.vehicleNo)) : undefined;
  const transporterId = body.transporterId ? normalizeTransporterId(String(body.transporterId)) : undefined;
  const vehicleType = body.vehicleType ? String(body.vehicleType) : undefined;
  if (vehicleType && !["regular", "over_dimensional"].includes(vehicleType)) {
    throw new CommandError(400, "Vehicle type must be regular or over_dimensional");
  }
  const distanceKm = body.distanceKm !== undefined ? whole(body.distanceKm, "distanceKm", 10000) : undefined;

  let providerMode: "irp_integrated" | "gsp_api" | "manual_portal" = "manual_portal";
  let reconciled = false;
  let resolvedEnv: "sandbox" | "production" | undefined;
  if (body.reconcileWithProvider === true) {
    const creds = await loadGatewayCredentials(scope.organizationId, scope.locationId);
    const adapterCheck = getIrpGspAdapter(creds.providerType);
    let remote = null;
    try {
      remote = await tryLookupExistingEwb(scope.organizationId, scope.locationId, creds, ctx);
      if (!remote && valid?.ewbNo && adapterCheck.getEwayBill) {
        const { data } = await executeInstrumentedGatewayCall({
          organizationId: scope.organizationId,
          locationId: scope.locationId,
          creds,
          operation: "ewb_lookup",
          targetKind: ctx.targetKind,
          targetId: ctx.targetId,
          documentNumber: ctx.docNo,
          treatNullAsNotFound: true,
          fn: activeAdapter => activeAdapter.getEwayBill!(creds, valid!.ewbNo),
        });
        remote = data;
      }
    } catch (err: any) {
      throw err instanceof CommandError ? err : new CommandError(err?.statusCode || 503, err?.message || "Failed to verify E-Way Bill with gateway");
    }
    if (!remote) {
      throw new CommandError(422, "Authorized GST/IRP gateway did not find an active E-Way Bill matching this document");
    }
    if (valid?.ewbNo && valid.ewbNo !== remote.ewbNo) {
      throw new CommandError(422, "Submitted E-Way Bill number does not match the authoritative E-Way Bill on the GST portal");
    }
    valid = remote;
    providerMode = ctx.configuredMode === "irp_integrated" && ctx.irn ? "irp_integrated" : "gsp_api";
    reconciled = true;
    resolvedEnv = creds.environment;
  }

  if (!valid) {
    throw new CommandError(400, "E-Way Bill number and generation date/time are required");
  }

  const mergedDisp = {
    transportMode: transMode || ctx.dispatch?.transportMode,
    vehicleNo: vehicleNo || ctx.dispatch?.vehicleNo,
    transporterId: transporterId || ctx.dispatch?.transporterId,
    transporterName: typeof body.transporterName === "string" ? body.transporterName.trim() : ctx.dispatch?.transporterName,
    consignmentRef: body.consignmentRef ? String(body.consignmentRef).trim() : ctx.dispatch?.consignmentRef,
    consignmentDate: body.consignmentDate ? String(body.consignmentDate).trim() : ctx.dispatch?.consignmentDate,
    vehicleType: vehicleType || ctx.dispatch?.vehicleType,
    distanceKm: distanceKm ?? ctx.dispatch?.distanceKm,
  };
  const partBReady = validateDispatchPartBCompleteness(mergedDisp).length === 0;

  return withTransaction(async session => {
    const updated = await ctx.Model.findOneAndUpdate(
      ctx.filterBy,
      {
        $set: {
          "eWayBill.applicable": true,
          "eWayBill.thresholdPaise": ctx.eWayBill?.thresholdPaise ?? EWB_DEFAULT_THRESHOLD_PAISE,
          "eWayBill.status": partBReady ? "generated" : "part_b_pending",
          "eWayBill.providerMode": providerMode,
          ...(resolvedEnv ? { "eWayBill.gatewayEnvironment": resolvedEnv } : {}),
          "eWayBill.ewbNo": valid.ewbNo,
          "eWayBill.ewbDate": valid.ewbDate,
          ...(valid.validUntil ? { "eWayBill.validUntil": valid.validUntil } : {}),
          ...(mergedDisp.transportMode ? { "eWayBill.transMode": mergedDisp.transportMode } : {}),
          ...(mergedDisp.vehicleNo ? { "eWayBill.vehicleNo": mergedDisp.vehicleNo } : {}),
          ...(mergedDisp.transporterId ? { "eWayBill.transporterId": mergedDisp.transporterId } : {}),
          ...(mergedDisp.transporterName ? { "eWayBill.transporterName": mergedDisp.transporterName } : {}),
          ...(mergedDisp.consignmentRef ? { "eWayBill.transDocNo": mergedDisp.consignmentRef } : {}),
          ...(mergedDisp.consignmentDate ? { "eWayBill.transDocDate": mergedDisp.consignmentDate } : {}),
          ...(mergedDisp.vehicleType ? { "eWayBill.vehicleType": mergedDisp.vehicleType } : {}),
          ...(mergedDisp.distanceKm !== undefined ? { "eWayBill.distanceKm": mergedDisp.distanceKm } : {}),
          "eWayBill.outcomeUncertain": false,
          "eWayBill.lastAttemptAt": new Date(),
          "eWayBill.updatedBy": scope.actorId,
        },
        $unset: { "eWayBill.errorMessage": 1, "eWayBill.processingUntil": 1, "eWayBill.processingKey": 1 },
      },
      { session, returnDocument: "after" },
    );
    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_EWB_MANUAL_RECORDED",
        category: "BILLING",
        targetModel: ctx.targetModelName,
        targetId: updated._id,
        details: { docNo: ctx.docNo, ewbNo: valid.ewbNo, status: updated.eWayBill.status, reconciled },
      },
      session,
    );
    return { targetKind, targetId: id, eWayBill: updated.eWayBill, reconciled };
  });
}

export async function updateDocumentEwayBillPartB(req: FastifyRequest, targetKind: EwbTargetKind, rawId: string) {
  const body = object(req.body, [
    "locationId",
    "transportMode",
    "vehicleNo",
    "vehicleType",
    "transporterId",
    "transporterName",
    "consignmentRef",
    "consignmentDate",
    "fromPlace",
    "fromStateCode",
    "reasonCode",
    "reasonRem",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, body.locationId);
  const id = identifier(rawId);
  const transMode = String(body.transportMode || "") as TransportMode;
  const vehicleNo = body.vehicleNo ? normalizeVehicleNumber(String(body.vehicleNo)) : undefined;
  const transporterId = body.transporterId ? normalizeTransporterId(String(body.transporterId)) : undefined;
  const transporterName = typeof body.transporterName === "string" && body.transporterName.trim() ? body.transporterName.trim().slice(0, 120) : undefined;
  const consignmentRef = typeof body.consignmentRef === "string" ? body.consignmentRef.trim() : undefined;
  const consignmentDate = typeof body.consignmentDate === "string" ? body.consignmentDate.trim() : undefined;
  const vehicleType = body.vehicleType ? String(body.vehicleType) : undefined;
  if (vehicleType && !["regular", "over_dimensional"].includes(vehicleType)) {
    throw new CommandError(400, "Vehicle type must be regular or over_dimensional");
  }
  const reasonCode = body.reasonCode ? String(body.reasonCode) : "4";
  if (!Object.hasOwn(EWB_PARTB_REASON_CODES, reasonCode)) {
    throw new CommandError(400, "Part B update reason code must be 1 (Breakdown), 2 (Transshipment), 3 (Others), 4 (First Time), or 5 (Natural Calamities)");
  }
  const fromPlace = typeof body.fromPlace === "string" && body.fromPlace.trim() ? body.fromPlace.trim().slice(0, 50) : undefined;
  const fromStateRaw = body.fromStateCode ? String(body.fromStateCode).trim() : undefined;
  if (fromStateRaw && !STATE_CODE_REGEX.test(fromStateRaw)) {
    throw new CommandError(400, "From state code must be a valid 2-digit GST state code");
  }

  const errs = validateDispatchPartBCompleteness({ transportMode: transMode, vehicleNo, consignmentRef, consignmentDate });
  if (errs.length) throw new CommandError(400, errs[0]);

  const ctx = await loadEwbTargetContext(targetKind, id, scope.organizationId, scope.locationId);
  if (ctx.eWayBill?.coveredByChallanEwbNo) {
    throw new CommandError(
      409,
      `Update Part B on the original Delivery Challan (${ctx.eWayBill.coveredByChallanNumber}) holding E-Way Bill ${ctx.eWayBill.coveredByChallanEwbNo}.`,
    );
  }
  if (!ctx.eWayBill?.ewbNo || !["generated", "part_b_pending"].includes(ctx.eWayBill.status)) {
    throw new CommandError(409, "An active E-Way Bill Part A number is required before updating Part B");
  }

  let validUntil = ctx.eWayBill.validUntil;
  if (ctx.eWayBill.providerMode === "gsp_api" || ctx.eWayBill.providerMode === "irp_integrated") {
    const creds = await loadGatewayCredentials(scope.organizationId, scope.locationId);
    try {
      const { data: updatedRemote } = await executeInstrumentedGatewayCall({
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        creds,
        operation: "ewb_part_b",
        targetKind: ctx.targetKind,
        targetId: ctx.targetId,
        documentNumber: ctx.docNo,
        fn: activeAdapter =>
          activeAdapter.updateEwbPartB(creds, {
            ewbNo: ctx.eWayBill.ewbNo,
            vehicleNo,
            transMode,
            transDocNo: consignmentRef,
            transDocDate: consignmentDate
              ? `${consignmentDate.slice(8, 10)}/${consignmentDate.slice(5, 7)}/${consignmentDate.slice(0, 4)}`
              : undefined,
            fromPlace: fromPlace || ctx.profile.city || ctx.profile.address,
            fromState: Number(fromStateRaw || ctx.profile.stateCode),
            reasonCode,
            reasonRem: typeof body.reasonRem === "string" && body.reasonRem.trim() ? body.reasonRem.trim().slice(0, 50) : EWB_PARTB_REASON_CODES[reasonCode],
          }),
      });
      if (updatedRemote.validUntil) validUntil = updatedRemote.validUntil;
    } catch (err: any) {
      throw err instanceof CommandError ? err : new CommandError(err?.statusCode || 503, err?.message || "Failed to update E-Way Bill Part B");
    }
  }

  return withTransaction(async session => {
    const updated = await ctx.Model.findOneAndUpdate(
      ctx.filterBy,
      {
        $set: {
          "eWayBill.status": "generated",
          "eWayBill.transMode": transMode,
          ...(vehicleNo ? { "eWayBill.vehicleNo": vehicleNo, "dispatch.vehicleNo": vehicleNo } : {}),
          ...(vehicleType ? { "eWayBill.vehicleType": vehicleType, "dispatch.vehicleType": vehicleType } : {}),
          ...(transporterId ? { "eWayBill.transporterId": transporterId, "dispatch.transporterId": transporterId } : {}),
          ...(transporterName ? { "eWayBill.transporterName": transporterName, "dispatch.transporterName": transporterName } : {}),
          ...(consignmentRef ? { "eWayBill.transDocNo": consignmentRef, "dispatch.consignmentRef": consignmentRef } : {}),
          ...(consignmentDate ? { "eWayBill.transDocDate": consignmentDate, "dispatch.consignmentDate": consignmentDate } : {}),
          ...(validUntil ? { "eWayBill.validUntil": validUntil } : {}),
          "dispatch.transportMode": transMode,
          "eWayBill.updatedBy": scope.actorId,
        },
        $unset: { "eWayBill.errorMessage": 1 },
      },
      { session, returnDocument: "after" },
    );
    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_EWB_PART_B_UPDATED",
        category: "BILLING",
        targetModel: ctx.targetModelName,
        targetId: updated._id,
        details: {
          docNo: ctx.docNo,
          ewbNo: ctx.eWayBill.ewbNo,
          transMode,
          vehicleNo: vehicleNo || null,
          reasonCode,
        },
      },
      session,
    );
    return { targetKind, targetId: id, eWayBill: updated.eWayBill };
  });
}

export async function extendDocumentEwayBill(req: FastifyRequest, targetKind: EwbTargetKind, rawId: string) {
  const body = object(req.body, [
    "locationId",
    "transportMode",
    "vehicleNo",
    "consignmentRef",
    "consignmentDate",
    "fromPlace",
    "fromStateCode",
    "remainingDistance",
    "extnRsnCode",
    "extnRemarks",
    "transitType",
    "consignmentStatus",
    "validUntil",
    "manualPortalConfirmed",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, body.locationId);
  const id = identifier(rawId);

  const transMode = String(body.transportMode || "") as TransportMode;
  const vehicleNo = body.vehicleNo ? normalizeVehicleNumber(String(body.vehicleNo)) : undefined;
  const consignmentRef = typeof body.consignmentRef === "string" ? body.consignmentRef.trim() : undefined;
  const consignmentDate = typeof body.consignmentDate === "string" ? body.consignmentDate.trim() : undefined;
  const partBErrs = validateDispatchPartBCompleteness({ transportMode: transMode, vehicleNo, consignmentRef, consignmentDate });
  if (partBErrs.length) throw new CommandError(400, partBErrs[0]);

  const remainingDistance = whole(body.remainingDistance, "remainingDistance", 10000);
  if (remainingDistance < 1) throw new CommandError(400, "Remaining transit distance must be at least 1 km");
  const fromPlace = text(body.fromPlace, "current transit place", 2, 50);
  const fromStateCode = String(body.fromStateCode || "").trim();
  if (!STATE_CODE_REGEX.test(fromStateCode)) throw new CommandError(400, "Current transit state code must be a valid 2-digit GST state code");
  const extnRsnCode = String(body.extnRsnCode || "");
  if (!Object.hasOwn(EWB_EXTEND_REASON_CODES, extnRsnCode)) {
    throw new CommandError(400, "Extension reason code must be NIC code 1 (Natural Calamity), 2 (Law & Order), 3 (Transshipment), 4 (Accident), or 5 (Others)");
  }
  const extnRemarks = text(body.extnRemarks, "EWB validity extension remarks", 3, 50);
  const consignmentStatus = body.consignmentStatus === "T" ? "T" : "M";
  const transitType = ["R", "W", "O"].includes(String(body.transitType || "")) ? (String(body.transitType) as "R" | "W" | "O") : undefined;

  const ctx = await loadEwbTargetContext(targetKind, id, scope.organizationId, scope.locationId);
  if (!ctx.eWayBill?.ewbNo || ctx.eWayBill.status !== "generated") {
    throw new CommandError(409, "Only an active generated E-Way Bill with Part B can have validity extended");
  }
  assertEwbExtensionWindow({ ewbDate: ctx.eWayBill.ewbDate, validUntil: ctx.eWayBill.validUntil });

  let nextValidUntil = typeof body.validUntil === "string" && body.validUntil.trim() ? body.validUntil.trim() : "";
  if (["gsp_api", "irp_integrated"].includes(ctx.eWayBill.providerMode)) {
    const creds = await loadGatewayCredentials(scope.organizationId, scope.locationId);
    if (!getIrpGspAdapter(creds.providerType).extendEwbValidity) {
      throw new CommandError(501, "Configured IRP/GSP provider adapter does not implement E-Way Bill validity extension");
    }
    try {
      const { data: extRes } = await executeInstrumentedGatewayCall({
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        creds,
        operation: "ewb_extend",
        targetKind: ctx.targetKind,
        targetId: ctx.targetId,
        documentNumber: ctx.docNo,
        fn: activeAdapter =>
          activeAdapter.extendEwbValidity!(creds, {
            ewbNo: ctx.eWayBill.ewbNo,
            vehicleNo,
            fromPlace,
            fromState: Number(fromStateCode),
            remainingDistance,
            transDocNo: consignmentRef,
            transDocDate: consignmentDate
              ? `${consignmentDate.slice(8, 10)}/${consignmentDate.slice(5, 7)}/${consignmentDate.slice(0, 4)}`
              : undefined,
            transMode,
            extnRsnCode,
            extnRemarks,
            transitType,
            consignmentStatus,
          }),
      });
      nextValidUntil = extRes.validUntil || nextValidUntil;
    } catch (err: any) {
      throw err instanceof CommandError ? err : new CommandError(err?.statusCode || 503, err?.message || "Failed to extend E-Way Bill validity");
    }
    if (!nextValidUntil) {
      throw new CommandError(502, "Gateway extension response did not return an updated validUntil timestamp");
    }
  } else {
    if (body.manualPortalConfirmed !== true) {
      throw new CommandError(400, "Confirm E-Way Bill validity extension on NIC EWB portal before recording locally");
    }
    if (!nextValidUntil) {
      throw new CommandError(400, "Updated E-Way Bill validUntil timestamp from NIC portal is required");
    }
  }

  return withTransaction(async session => {
    const updated = await ctx.Model.findOneAndUpdate(
      ctx.filterBy,
      {
        $set: {
          "eWayBill.validUntil": nextValidUntil,
          "eWayBill.lastExtendedAt": new Date(),
          "eWayBill.transMode": transMode,
          ...(vehicleNo ? { "eWayBill.vehicleNo": vehicleNo, "dispatch.vehicleNo": vehicleNo } : {}),
          ...(consignmentRef ? { "eWayBill.transDocNo": consignmentRef, "dispatch.consignmentRef": consignmentRef } : {}),
          ...(consignmentDate ? { "eWayBill.transDocDate": consignmentDate, "dispatch.consignmentDate": consignmentDate } : {}),
          "dispatch.transportMode": transMode,
          "eWayBill.updatedBy": scope.actorId,
        },
        $inc: { "eWayBill.extensionCount": 1 },
        $unset: { "eWayBill.errorMessage": 1 },
      },
      { session, returnDocument: "after" },
    );
    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_EWB_EXTENDED",
        category: "BILLING",
        targetModel: ctx.targetModelName,
        targetId: updated._id,
        details: {
          docNo: ctx.docNo,
          ewbNo: ctx.eWayBill.ewbNo,
          validUntil: nextValidUntil,
          remainingDistance,
          extnRsnCode,
        },
      },
      session,
    );
    return { targetKind, targetId: id, eWayBill: updated.eWayBill };
  });
}

export async function cancelDocumentEwayBill(req: FastifyRequest, targetKind: EwbTargetKind, rawId: string) {
  const body = object(req.body, ["locationId", "cancelReasonCode", "cancelRemarks", "manualPortalConfirmed", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, body.locationId);
  const id = identifier(rawId);
  const reasonCode = String(body.cancelReasonCode || "");
  if (!Object.hasOwn(EWB_CANCEL_REASON_CODES, reasonCode)) {
    throw new CommandError(400, "E-Way Bill cancel reason code must be 1 (Duplicate), 2 (Order Cancelled), 3 (Data Entry), or 4 (Others)");
  }
  const cancelRemarks = text(body.cancelRemarks, "EWB cancel remarks", 3, 50);

  const ctx = await loadEwbTargetContext(targetKind, id, scope.organizationId, scope.locationId);
  if (!ctx.eWayBill?.ewbNo || !["generated", "part_b_pending"].includes(ctx.eWayBill.status)) {
    throw new CommandError(409, "No active E-Way Bill found to cancel");
  }
  assertEwbCancelWindow({
    ewbDate: ctx.eWayBill.ewbDate,
    dispatchStatus: ctx.dispatch?.status,
  });

  if (["gsp_api", "irp_integrated"].includes(ctx.eWayBill.providerMode)) {
    const creds = await loadGatewayCredentials(scope.organizationId, scope.locationId);
    try {
      await executeInstrumentedGatewayCall({
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        creds,
        operation: "ewb_cancel",
        targetKind: ctx.targetKind,
        targetId: ctx.targetId,
        documentNumber: ctx.docNo,
        fn: activeAdapter =>
          activeAdapter.cancelEwayBill(creds, {
            ewbNo: ctx.eWayBill.ewbNo,
            cancelReasonCode: reasonCode as "1" | "2" | "3" | "4",
            cancelRemarks,
          }),
      });
    } catch (err: any) {
      throw err instanceof CommandError ? err : new CommandError(err?.statusCode || 503, err?.message || "Failed to cancel E-Way Bill");
    }
  } else if (body.manualPortalConfirmed !== true) {
    throw new CommandError(400, "Confirm E-Way Bill cancellation on NIC EWB portal before recording locally");
  }

  return withTransaction(async session => {
    const updated = await ctx.Model.findOneAndUpdate(
      ctx.filterBy,
      {
        $set: {
          "eWayBill.status": "cancelled",
          "eWayBill.cancelReason": `${reasonCode}: ${cancelRemarks}`,
          "eWayBill.cancelledAt": new Date(),
          "eWayBill.updatedBy": scope.actorId,
        },
        $unset: { "eWayBill.processingUntil": 1, "eWayBill.processingKey": 1 },
      },
      { session, returnDocument: "after" },
    );
    await createWithSession(
      AuditLog,
      {
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_EWB_CANCELLED",
        category: "BILLING",
        targetModel: ctx.targetModelName,
        targetId: updated._id,
        details: { docNo: ctx.docNo, ewbNo: ctx.eWayBill.ewbNo, reasonCode, cancelRemarks },
      },
      session,
    );
    return { targetKind, targetId: id, eWayBill: updated.eWayBill };
  });
}

export async function getCreditNoteComplianceStatus(req: FastifyRequest, rawId: string) {
  const scope = await purchaseScope(req, (req.query as { locationId?: string }).locationId);
  const id = identifier(rawId);
  const row = await PharmacyCreditNoteCompliance.findOne({ creditNoteId: id, organizationId: scope.organizationId, locationId: scope.locationId }).lean();
  return row || { creditNoteId: id, status: "not_applicable", applicable: false };
}

export async function getFinancialNoteComplianceStatus(req: FastifyRequest, rawId: string) {
  const scope = await purchaseScope(req, (req.query as { locationId?: string }).locationId);
  const id = identifier(rawId);
  const row = await PharmacyFinancialNoteCompliance.findOne({ financialNoteId: id, organizationId: scope.organizationId, locationId: scope.locationId }).lean();
  return row || { financialNoteId: id, status: "not_applicable", applicable: false };
}

export async function getComplianceGatewayCapabilities(req: FastifyRequest) {
  const query = object(req.query || {}, ["locationId", "organizationId", "organization_id"]);
  if (query.locationId) {
    await purchaseScope(req, query.locationId);
  }
  const sbxKey = resolveNicAuthPublicKeyPem("sandbox");
  const prodKey = resolveNicAuthPublicKeyPem("production");
  return {
    providers: getProviderCapabilityMatrix(),
    nicKeyConfig: {
      sandboxKeySource: sbxKey.source,
      productionKeySource: prodKey.source,
      sandboxConfigured: sbxKey.source !== "embedded_fallback",
      productionConfigured: prodKey.source !== "embedded_fallback",
    },
  };
}

export async function testComplianceGatewayConnection(req: FastifyRequest) {
  await requireOwner(req);
  const body = object(req.body || {}, [
    "locationId",
    "providerType",
    "environment",
    "baseUrl",
    "ewbBaseUrl",
    "irpPreference",
    "gstin",
    "clientId",
    "username",
    "clientSecret",
    "password",
    "organizationId",
    "organization_id",
  ]);
  const scope = await purchaseScope(req, body.locationId);
  const hasCandidate = body.providerType !== undefined || body.baseUrl !== undefined;

  let creds: IrpGatewayCredentials;
  let matchesSavedConfig = false;
  const savedRow = await PharmacyComplianceGateway.findOne({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
  })
    .select(GATEWAY_SECRET_FIELDS)
    .lean();

  if (!hasCandidate) {
    creds = await loadGatewayCredentials(scope.organizationId, scope.locationId, { allowDisabled: true });
    matchesSavedConfig = true;
  } else {
    if (!SUPPORTED_GATEWAY_PROVIDERS.has(String(body.providerType))) {
      throw new CommandError(400, "Unsupported IRP / GSP provider adapter");
    }
    if (!["sandbox", "production"].includes(String(body.environment))) {
      throw new CommandError(400, "Select sandbox or production gateway environment");
    }
    const providerType = String(body.providerType) as IrpGatewayCredentials["providerType"];
    const environment = String(body.environment) as IrpGatewayCredentials["environment"];
    const verifiedUrl = validateApprovedGatewayUrl(String(body.baseUrl || ""), providerType, environment);
    const verifiedEwbUrl =
      typeof body.ewbBaseUrl === "string" && body.ewbBaseUrl.trim()
        ? validateApprovedGatewayUrl(body.ewbBaseUrl.trim(), providerType, environment)
        : undefined;
    const irpPreferenceRaw = body.irpPreference === undefined ? "auto" : String(body.irpPreference);
    if (!["auto", "1", "2"].includes(irpPreferenceRaw)) {
      throw new CommandError(400, "IRP preference must be auto, 1, or 2");
    }
    const gstin = text(body.gstin, "branch GSTIN", 15, 15).toUpperCase();
    if (!GSTIN_REGEX.test(gstin)) {
      throw new CommandError(400, "Gateway GSTIN must be a valid 15-character GSTIN");
    }
    const profile = await PharmacyTaxProfile.findOne({ organizationId: scope.organizationId, locationId: scope.locationId }).lean();
    if (!profile || profile.registration !== "regular") {
      throw new CommandError(409, "Compliance gateway requires a Regular GST Pharmacy Tax Profile at this branch");
    }
    if (!profile.gstin || profile.gstin.trim().toUpperCase() !== gstin) {
      throw new CommandError(409, `Gateway GSTIN (${gstin}) must match the branch Pharmacy Tax Profile GSTIN (${profile.gstin || "unconfigured"})`);
    }
    const clientId = text(body.clientId, "GSP client ID", 2, 120);
    const username = text(body.username, "IRP/GSP API username", 2, 120);
    const rawSecret = typeof body.clientSecret === "string" && body.clientSecret.trim() ? body.clientSecret.trim() : undefined;
    const rawPassword = typeof body.password === "string" && body.password.trim() ? body.password.trim() : undefined;
    let clientSecret = rawSecret;
    let password = rawPassword;
    if ((!clientSecret || !password) && savedRow) {
      try {
        if (!clientSecret) clientSecret = decryptField(savedRow.clientSecretCiphertext);
        if (!password) password = decryptField(savedRow.passwordCiphertext);
      } catch {
        throw new CommandError(409, "Stored credentials could not be decrypted; enter secret and password to test connection");
      }
    }
    if (!clientSecret || !password) {
      throw new CommandError(400, "Client secret and API password are required to test unsaved credentials");
    }
    creds = {
      providerType,
      environment,
      baseUrl: verifiedUrl,
      ...(verifiedEwbUrl ? { ewbBaseUrl: verifiedEwbUrl } : {}),
      irpPreference: irpPreferenceRaw as "auto" | "1" | "2",
      gstin,
      clientId,
      username,
      clientSecret,
      password,
    };
    matchesSavedConfig = Boolean(
      savedRow &&
        savedRow.providerType === creds.providerType &&
        savedRow.environment === creds.environment &&
        savedRow.baseUrl === creds.baseUrl &&
        savedRow.gstin.trim().toUpperCase() === creds.gstin,
    );
  }

  invalidateGatewaySessionCache(creds);

  try {
    const { data: result, correlationId, latencyMs } = await executeInstrumentedGatewayCall({
      organizationId: scope.organizationId,
      locationId: scope.locationId,
      creds,
      operation: "connection_test",
      targetKind: "gateway",
      updateGatewayHealthOnResult: matchesSavedConfig,
      fn: async activeAdapter => {
        if (activeAdapter.testConnection) {
          return activeAdapter.testConnection(creds);
        }
        const t0 = Date.now();
        await activeAdapter.getIrnByDoc(creds, { docType: "INV", docNo: "CONNPROBE", docDateSlash: "01/01/2026" });
        return {
          ok: true,
          latencyMs: Date.now() - t0,
          endpointTested: creds.baseUrl,
          message: "Gateway read probe succeeded cleanly.",
          operationsChecked: ["irn_lookup"],
        };
      },
    });

    const testSummary = {
      testedAt: new Date(),
      testedEnvironment: creds.environment,
      ok: true,
      latencyMs: result.latencyMs || latencyMs,
      correlationId,
      endpointTested: result.endpointTested,
      message: result.message,
      operationsChecked: result.operationsChecked,
    };

    if (matchesSavedConfig && savedRow) {
      await PharmacyComplianceGateway.updateOne(
        { _id: savedRow._id },
        {
          $set: {
            lastVerifiedAt: testSummary.testedAt,
            lastConnectionTest: testSummary,
            authFailureCount: 0,
          },
          $unset: { lastAuthError: 1, lastAuthFailedAt: 1 },
        },
      );
      await AuditLog.create({
        organizationId: scope.organizationId,
        userId: scope.actorId,
        action: "PHARMACY_COMPLIANCE_GATEWAY_TESTED",
        category: "ADMIN",
        targetModel: "PharmacyComplianceGateway",
        targetId: savedRow._id,
        details: {
          locationId: scope.locationId,
          providerType: creds.providerType,
          environment: creds.environment,
          ok: true,
          latencyMs: testSummary.latencyMs,
          correlationId,
        },
      });
    }

    return {
      ...testSummary,
      testedAt: testSummary.testedAt.toISOString(),
      providerType: creds.providerType,
      tokenExpiresAt: result.tokenExpiresAt || null,
      publicKeySource: result.publicKeySource || null,
      savedConfigUpdated: matchesSavedConfig && Boolean(savedRow),
    };
  } catch (err: any) {
    const safeMsg = scrubGatewaySecrets(err?.message || "Connection test failed", [creds.clientSecret, creds.password]);
    const errorCode = err instanceof IrpUpstreamError ? err.errorCode : err?.statusCode === 429 ? "429" : undefined;
    const remediation = mapComplianceErrorRemediation(errorCode, safeMsg);
    const failedSummary = {
      testedAt: new Date(),
      testedEnvironment: creds.environment,
      ok: false,
      latencyMs: 0,
      diagnosticCode: errorCode || String(err?.statusCode || 503),
      endpointTested: creds.baseUrl,
      message: safeMsg,
      operationsChecked: ["connection_test"],
    };
    if (matchesSavedConfig && savedRow) {
      await PharmacyComplianceGateway.updateOne(
        { _id: savedRow._id },
        {
          $set: {
            lastConnectionTest: failedSummary,
          },
        },
      ).catch(() => {});
    }
    throw new CommandError(err?.statusCode || 503, `${safeMsg} — ${remediation.remediationHint}`);
  }
}

export async function resetComplianceGatewaySession(req: FastifyRequest) {
  await requireOwner(req);
  const body = object(req.body || {}, ["locationId", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, body.locationId);
  const row = await PharmacyComplianceGateway.findOne({ organizationId: scope.organizationId, locationId: scope.locationId }).lean();
  if (!row) {
    throw new CommandError(404, "Compliance gateway is not configured at this branch");
  }
  invalidateGatewaySessionCache({
    providerType: row.providerType,
    environment: row.environment,
    baseUrl: row.baseUrl,
    ewbBaseUrl: row.ewbBaseUrl || undefined,
    gstin: row.gstin,
    username: row.username,
    clientId: row.clientId,
  });
  await clearGatewayThrottleCooldown({
    organizationId: scope.organizationId,
    locationId: scope.locationId,
    gstin: row.gstin,
    providerType: row.providerType,
    environment: row.environment,
  });
  await AuditLog.create({
    organizationId: scope.organizationId,
    userId: scope.actorId,
    action: "PHARMACY_COMPLIANCE_GATEWAY_SESSION_RESET",
    category: "ADMIN",
    targetModel: "PharmacyComplianceGateway",
    targetId: row._id,
    details: {
      locationId: scope.locationId,
      providerType: row.providerType,
      environment: row.environment,
    },
  });
  return {
    locationId: scope.locationId,
    reset: true,
    session: { active: false },
  };
}

export async function getComplianceGatewayStatus(req: FastifyRequest) {
  const query = object(req.query || {}, ["locationId", "organizationId", "organization_id"]);
  const scope = await purchaseScope(req, query.locationId);

  const [
    gwRow,
    profile,
    recentLogs,
    invPendingIrn,
    invReconcileIrn,
    invFailedIrn,
    invReconcileEwb,
    invFailedEwb,
    cnPending,
    cnReconcile,
    fnPending,
    fnReconcile,
    challanReconcile,
    challanFailed,
    prReconcile,
    prFailed,
    outboxPending,
    outboxDeadLetter,
  ] = await Promise.all([
    PharmacyComplianceGateway.findOne({ organizationId: scope.organizationId, locationId: scope.locationId }).lean(),
    PharmacyTaxProfile.findOne({ organizationId: scope.organizationId, locationId: scope.locationId }).lean(),
    PharmacyComplianceCallLog.find({ organizationId: scope.organizationId, locationId: scope.locationId })
      .sort({ createdAt: -1 })
      .limit(25)
      .lean(),
    Invoice.countDocuments({ organizationId: scope.organizationId, locationId: scope.locationId, kind: "pharmacy", deletedAt: null, "eInvoice.status": "pending_irp" }),
    Invoice.countDocuments({ organizationId: scope.organizationId, locationId: scope.locationId, kind: "pharmacy", deletedAt: null, "eInvoice.status": "reconciliation_required" }),
    Invoice.countDocuments({ organizationId: scope.organizationId, locationId: scope.locationId, kind: "pharmacy", deletedAt: null, "eInvoice.status": "failed" }),
    Invoice.countDocuments({ organizationId: scope.organizationId, locationId: scope.locationId, kind: "pharmacy", deletedAt: null, "eWayBill.status": "reconciliation_required" }),
    Invoice.countDocuments({ organizationId: scope.organizationId, locationId: scope.locationId, kind: "pharmacy", deletedAt: null, "eWayBill.status": "failed" }),
    PharmacyCreditNoteCompliance.countDocuments({ organizationId: scope.organizationId, locationId: scope.locationId, status: "pending_irp" }),
    PharmacyCreditNoteCompliance.countDocuments({ organizationId: scope.organizationId, locationId: scope.locationId, status: "reconciliation_required" }),
    PharmacyFinancialNoteCompliance.countDocuments({ organizationId: scope.organizationId, locationId: scope.locationId, status: "pending_irp" }),
    PharmacyFinancialNoteCompliance.countDocuments({ organizationId: scope.organizationId, locationId: scope.locationId, status: "reconciliation_required" }),
    PharmacyDeliveryChallan.countDocuments({ organizationId: scope.organizationId, locationId: scope.locationId, "eWayBill.status": "reconciliation_required" }),
    PharmacyDeliveryChallan.countDocuments({ organizationId: scope.organizationId, locationId: scope.locationId, "eWayBill.status": "failed" }),
    PharmacyPurchaseReturnCompliance.countDocuments({ organizationId: scope.organizationId, locationId: scope.locationId, "eWayBill.status": "reconciliation_required" }),
    PharmacyPurchaseReturnCompliance.countDocuments({ organizationId: scope.organizationId, locationId: scope.locationId, "eWayBill.status": "failed" }),
    DomainEventOutbox.countDocuments({ organizationId: scope.organizationId, eventType: "pharmacy.einvoice.generate", status: { $in: ["pending", "retrying", "processing"] } }),
    DomainEventOutbox.countDocuments({ organizationId: scope.organizationId, eventType: "pharmacy.einvoice.generate", status: "dead_letter" }),
  ]);

  const gateway = safeGatewayDto(gwRow, scope.locationId);
  const selectedProvider = gateway.providerType as IrpGatewayCredentials["providerType"];
  const selectedEnv = gateway.environment as IrpGatewayCredentials["environment"];

  const sessionStatus = gwRow
    ? getGatewaySessionCacheStatus({
        providerType: gwRow.providerType,
        environment: gwRow.environment,
        baseUrl: gwRow.baseUrl,
        ewbBaseUrl: gwRow.ewbBaseUrl || undefined,
        gstin: gwRow.gstin,
        username: gwRow.username,
        clientId: gwRow.clientId,
        irpPreference: (gwRow.irpPreference as "auto" | "1" | "2" | undefined) || undefined,
      })
    : { active: false };

  const throttle = gwRow
    ? await getGatewayThrottleSnapshot({
        organizationId: scope.organizationId,
        locationId: scope.locationId,
        gstin: gwRow.gstin,
        providerType: gwRow.providerType,
        environment: gwRow.environment,
      })
    : null;

  const allHttpMetrics = resilientHttpClient.getAllMetrics();
  const complianceHttpMetrics = Object.fromEntries(
    Object.entries(allHttpMetrics).filter(([key]) => key.startsWith("gst-irp:") || key.startsWith("gst-ewb:")),
  );

  const nicKey = resolveNicAuthPublicKeyPem(selectedEnv);
  const needsNicRsaKey = selectedProvider === "nic_irp_v1" || selectedProvider === "taxpro_gsp";
  const capEntry = getProviderCapabilityMatrix().find(c => c.providerType === selectedProvider) || getProviderCapabilityMatrix()[0];

  const queueSummary = {
    einvoicePending: invPendingIrn + cnPending + fnPending,
    einvoiceReconciliationRequired: invReconcileIrn + cnReconcile + fnReconcile,
    einvoiceFailed: invFailedIrn,
    ewbReconciliationRequired: invReconcileEwb + challanReconcile + prReconcile,
    ewbFailed: invFailedEwb + challanFailed + prFailed,
    outboxPending,
    outboxDeadLetter,
  };

  const readinessChecks = [
    {
      key: "profile_regular_gstin",
      label: "Branch Tax Profile is Regular GST with 15-char GSTIN & valid 6-digit PIN",
      ok: Boolean(profile && profile.registration === "regular" && GSTIN_REGEX.test(profile.gstin || "") && PIN_CODE_REGEX.test(profile.pincode || "")),
    },
    {
      key: "gateway_configured_matching_gstin",
      label: "Encrypted IRP/GSP credentials saved and GSTIN matches branch tax profile",
      ok: Boolean(gwRow && profile?.gstin && gwRow.gstin.trim().toUpperCase() === profile.gstin.trim().toUpperCase()),
    },
    {
      key: "nic_public_key",
      label: needsNicRsaKey
        ? `Environment NIC RSA public key configured (${selectedEnv})`
        : "TLS + provider token encryption managed by selected GSP API",
      ok: !needsNicRsaKey || nicKey.source !== "embedded_fallback",
      advisoryOnly: needsNicRsaKey && nicKey.source === "embedded_fallback",
      note:
        needsNicRsaKey && nicKey.source === "embedded_fallback"
          ? `Set NIC_IRP_${selectedEnv === "sandbox" ? "SANDBOX" : "PRODUCTION"}_PUBLIC_KEY_PEM from the portal before live submission.`
          : undefined,
    },
    {
      key: "connection_tested_current_env",
      label: `Connection handshake verified in ${selectedEnv} environment`,
      ok: Boolean(gwRow?.lastConnectionTest?.ok && gwRow.lastConnectionTest.testedEnvironment === selectedEnv),
    },
    {
      key: "no_stuck_reconciliation",
      label: "No unresolved reconciliation_required IRNs/EWBs or dead-letter jobs",
      ok:
        queueSummary.einvoiceReconciliationRequired === 0 &&
        queueSummary.ewbReconciliationRequired === 0 &&
        queueSummary.outboxDeadLetter === 0,
    },
  ];

  return {
    locationId: scope.locationId,
    gateway,
    taxProfileSummary: {
      configured: Boolean(profile),
      registration: profile?.registration || null,
      gstin: profile?.gstin || null,
      eInvoiceMode: profile?.complianceConfig?.eInvoiceMode || "blocked",
      eWayBillMode: profile?.complianceConfig?.eWayBillMode || "none",
      eWayBillEnabled: Boolean(profile?.complianceConfig?.eWayBillEnabled),
      manualFallbackAlwaysAvailable: profile?.registration === "regular",
    },
    session: sessionStatus,
    throttle,
    httpMetrics: complianceHttpMetrics,
    nicKeySource: nicKey.source,
    capabilities: capEntry,
    queueSummary,
    readinessChecks,
    recentCallLogs: recentLogs.map(row => ({
      id: String(row._id),
      operation: row.operation,
      targetKind: row.targetKind,
      targetId: row.targetId || null,
      documentNumber: row.documentNumber || null,
      correlationId: row.correlationId,
      environment: row.environment,
      providerType: row.providerType,
      httpMethod: row.httpMethod || null,
      endpointHost: row.endpointHost || null,
      endpointPath: row.endpointPath || null,
      httpStatus: row.httpStatus ?? null,
      outcome: row.outcome,
      errorCode: row.errorCode || null,
      remediationHint: row.remediationHint || null,
      sanitizedMessage: row.sanitizedMessage || null,
      latencyMs: row.latencyMs ?? null,
      tokenRefreshed: Boolean(row.tokenRefreshed),
      createdAt: row.createdAt,
    })),
  };
}

/** Bounded automated reconciliation pass for stuck reconciliation_required IRNs and EWBs. */
export async function reconcilePendingComplianceDocuments(limit = 20): Promise<{
  checked: number;
  reconciled: number;
  errors: number;
}> {
  const now = new Date();
  let checked = 0;
  let reconciled = 0;
  let errors = 0;

  const stuckIrnInvoices = await Invoice.find({
    kind: "pharmacy",
    deletedAt: null,
    "eInvoice.status": "reconciliation_required",
    $or: [{ "eInvoice.nextRetryAt": { $exists: false } }, { "eInvoice.nextRetryAt": null }, { "eInvoice.nextRetryAt": { $lte: now } }],
  })
    .select("_id organizationId locationId createdBy")
    .limit(limit)
    .lean();

  for (const row of stuckIrnInvoices) {
    checked += 1;
    try {
      const res: any = await runWithContext(
        { organizationId: String(row.organizationId), correlationId: crypto.randomUUID() },
        () => reconcileTargetIrn(String(row.organizationId), String(row.locationId), String(row.createdBy || ""), "invoice", String(row._id)),
      );
      if (res?.reconciled) {
        reconciled += 1;
      } else {
        await Invoice.updateOne(
          { _id: row._id, "eInvoice.status": "reconciliation_required" },
          { $set: { "eInvoice.nextRetryAt": new Date(Date.now() + 5 * 60_000) } },
        );
      }
    } catch {
      errors += 1;
      await Invoice.updateOne(
        { _id: row._id, "eInvoice.status": "reconciliation_required" },
        { $set: { "eInvoice.nextRetryAt": new Date(Date.now() + 5 * 60_000) } },
      ).catch(() => {});
    }
  }

  const ewbModels: Array<{ kind: EwbTargetKind; Model: any }> = [
    { kind: "invoice", Model: Invoice },
    { kind: "challan", Model: PharmacyDeliveryChallan },
    { kind: "purchase_return", Model: PharmacyPurchaseReturnCompliance },
  ];

  for (const entry of ewbModels) {
    if (checked >= limit) break;
    const rows: any[] = await entry.Model.find({
      ...(entry.kind === "invoice" ? { kind: "pharmacy", deletedAt: null } : {}),
      "eWayBill.status": "reconciliation_required",
    })
      .select("_id organizationId locationId purchaseReturnId createdBy updatedBy")
      .limit(Math.max(1, limit - checked))
      .lean();

    for (const row of rows) {
      checked += 1;
      const targetId = entry.kind === "purchase_return" ? String(row.purchaseReturnId) : String(row._id);
      const orgId = String(row.organizationId);
      const locId = String(row.locationId);
      try {
        await runWithContext(
          { organizationId: orgId, correlationId: crypto.randomUUID() },
          async () => {
            const ctx = await loadEwbTargetContext(entry.kind, targetId, orgId, locId);
            const creds = await loadGatewayCredentials(orgId, locId);
            const found = await tryLookupExistingEwb(orgId, locId, creds, ctx);
            if (found) {
              await persistEwbOutcome(
                ctx,
                { organizationId: orgId, locationId: locId, actorId: String(row.updatedBy || row.createdBy || "") },
                found,
                ctx.targetKind === "invoice" && ctx.configuredMode === "irp_integrated" && ctx.irn ? "irp_integrated" : "gsp_api",
                `auto-reconcile-${crypto.randomUUID()}`,
                true,
                creds.environment,
              );
              reconciled += 1;
            }
          },
        );
      } catch {
        errors += 1;
      }
    }
  }

  return { checked, reconciled, errors };
}
