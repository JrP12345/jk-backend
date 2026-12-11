import type { FastifyRequest } from "fastify";
import type { ClientSession } from "mongoose";
import { Location } from "../models/Location.ts";
import { Organization } from "../models/Organization.ts";
import { pharmacyRequestAllows } from "./PharmacyCapabilityService.ts";
import { PHARMACY_DOCUMENT_UNIT_CODES, normalizeUnitDefinition } from "../utilities/medicineCatalogue.ts";
import { isNonLotRetailProduct } from "../utilities/pharmacyCounterProduct.ts";
import { PHARMACY_TAX_TREATMENTS, type PharmacyTaxTreatment } from "../utilities/pharmacyTax.ts";
import { validateSellerLicences } from "../utilities/pharmacyLicences.ts";
import { getLocationTimezone, locationDateKey } from "../utilities/locationTime.ts";
import { loadPharmacyIssuer } from "./PharmacyDocumentService.ts";
import { CommandError } from "./CommandReceiptService.ts";

export async function requireImportBillingAuthority(req: FastifyRequest) {
  if (!await pharmacyRequestAllows(req, "manageSettings")) {
    throw new CommandError(403, "Pharmacy settings or administrator review permission is required to import and enable billing");
  }
}

/** Both preview and row commit check current branch and issuer facts without inventing approvals. */
export async function importBillingContext(req: FastifyRequest, scope: { organizationId: string; locationId: string }, session: ClientSession | null = null) {
  await requireImportBillingAuthority(req);
  const branch = await Location.findOne({ _id: scope.locationId, organizationId: scope.organizationId, isActive: { $ne: false } }).select("pharmacyCapability").session(session).lean();
  if (!branch?.pharmacyCapability?.enabled || branch.pharmacyCapability.retailEnabled === false || branch.pharmacyCapability.inventoryMode !== "billing_only" || !branch.pharmacyCapability.generalMerchandiseWithoutBatch) {
    throw new CommandError(409, "Import and enable billing requires Simple catalogue and billing at an active retail branch");
  }
  const issuer = await loadPharmacyIssuer(scope.organizationId, scope.locationId, session === null);
  const organization = await Organization.findById(scope.organizationId).select("workspaceProfile").session(session).lean();
  const today = locationDateKey(new Date(), await getLocationTimezone(scope.locationId));
  validateSellerLicences(issuer, today, { channel: "retail", scheduleType: "general", requiresScheduleC: false, workspaceProfile: organization?.workspaceProfile, locationId: scope.locationId, stateCode: issuer.stateCode });
  return { minimumHsnDigits: issuer.minimumHsnDigits, today };
}

export function catalogueBillingEnablement(data: Record<string, any>, minimumHsnDigits: number) {
  if (!isNonLotRetailProduct({ ...data, stockQuantity: 0 })) throw new CommandError(400, "Only eligible general merchandise without batches can be imported and enabled for billing");
  if (typeof data.hsnCode !== "string" || !/^\d{4}(\d{2})?(\d{2})?$/.test(data.hsnCode) || data.hsnCode.length < minimumHsnDigits) throw new CommandError(400, `Enter an explicit HSN code with at least ${minimumHsnDigits} digits to enable billing`);
  if (typeof data.gstRate !== "number" || !Number.isFinite(data.gstRate) || data.gstRate < 0 || data.gstRate > 28) throw new CommandError(400, "Enter an explicit GST rate to enable billing");
  if (!(PHARMACY_TAX_TREATMENTS as readonly unknown[]).includes(data.taxTreatment)) throw new CommandError(400, "Enter an explicit tax treatment to enable billing");
  if (data.taxTreatment === "taxable" ? data.gstRate <= 0 : data.gstRate !== 0) throw new CommandError(400, "Tax treatment and GST rate must match before enabling billing");
  const units = normalizeUnitDefinition(data.unitDefinition, 1);
  return { unitCode: PHARMACY_DOCUMENT_UNIT_CODES[units.baseUnit], treatment: data.taxTreatment as PharmacyTaxTreatment };
}
