import { CommandError } from "../services/CommandReceiptService.ts";
import { PHARMACY_CUSTOMER_TYPES, DRUG_LICENCE_FORM_TYPES } from "../utilities/pharmacyWholesaleEligibility.ts";

const invalid = (message: string): never => { throw new CommandError(400, message); };
export function object(input: unknown, keys: string[]) {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !keys.includes(key))) return invalid("Unsupported or incomplete purchase fields");
  return input as Record<string, any>;
}
export function text(value: unknown, name: string, min: number, max: number) {
  if (typeof value !== "string" || value.trim().length < min || value.trim().length > max) return invalid(`Invalid ${name}`);
  return value.trim();
}
export function identifier(value: unknown) { const result = text(value, "identifier", 24, 24); if (!/^[a-f\d]{24}$/i.test(result)) return invalid("Invalid identifier"); return result.toLowerCase(); }
export function whole(value: unknown, name: string, max = 100_000_000_000) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) return invalid(`Invalid ${name}; provide a bounded whole number`);
  return value;
}
export function calendarDate(value: unknown) {
  const date = text(value, "date", 10, 10), parsed = new Date(`${date}T12:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date || date < "2000-01-01" || date > "2199-12-31") return invalid("Invalid calendar date");
  return date;
}
export function partyInput(raw: unknown, editing: boolean) {
  const body = object(raw, ["locationId", "locationIds", "name", "kinds", "customerType", "routeBeat", "address", "city", "pincode", "stateCode", "shippingAddress", "shippingCity", "shippingPincode", "shippingStateCode", "phone", "email", "gstRegistration", "gstin", "licence", "creditPolicy", "memberDiscountBps", "archived", "expectedRevision", "organizationId", "organization_id"]);
  for (const key of ["phone", "email", "gstin", "city", "pincode", "stateCode", "shippingAddress", "shippingCity", "shippingPincode", "shippingStateCode"]) if (body[key] !== undefined && typeof body[key] !== "string") return invalid(`Invalid ${key}`);
  if (editing && (body.locationIds === undefined || typeof body.archived !== "boolean")) return invalid("A party edit must preserve explicit branch visibility and archive status");
  if (!Array.isArray(body.kinds) || !body.kinds.length || body.kinds.length > 2 || new Set(body.kinds).size !== body.kinds.length || body.kinds.some((value: unknown) => !["supplier", "customer"].includes(value as string))) return invalid("Select supplier, customer or both");
  if (body.routeBeat !== undefined && !body.kinds.includes("customer")) return invalid("Route / beat applies only to customers");
  const routeBeat = body.routeBeat === undefined ? undefined : text(body.routeBeat, "route / beat", 0, 100);
  let customerType: string | undefined;
  if (body.customerType !== undefined) {
    if (typeof body.customerType !== "string" || !(PHARMACY_CUSTOMER_TYPES as readonly string[]).includes(body.customerType)) return invalid("Invalid customer type");
    if (body.customerType !== "retail" && !body.kinds.includes("customer")) return invalid("Business customer type requires the customer role");
    customerType = body.customerType;
  }
  if (!["registered", "composition", "unregistered"].includes(body.gstRegistration)) return invalid("Select the actual GST registration status");
  const gstin = ["registered", "composition"].includes(body.gstRegistration) ? text(body.gstin, "GSTIN", 15, 15).toUpperCase() : undefined;
  if (gstin && !/^(0[1-9]|[12][0-9]|3[0-8]|97)[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gstin) || !gstin && body.gstin) return invalid("GSTIN does not match the registration selection");
  const rawStateCode = typeof body.stateCode === "string" && body.stateCode.trim() ? text(body.stateCode, "state code", 2, 2) : undefined;
  if (rawStateCode && rawStateCode === "25") return invalid("State code 25 merged into 26 (Dadra & Nagar Haveli and Daman & Diu); select state code 26");
  if (rawStateCode && !/^(0[1-9]|[12][0-9]|3[0-8]|97)$/.test(rawStateCode)) return invalid("State code must be a valid 2-digit Indian GST state/territory code (01–38 or 97)");
  if (gstin && rawStateCode && gstin.slice(0, 2) !== rawStateCode) return invalid("GSTIN state prefix must match the party state code");
  const stateCode = rawStateCode ?? (gstin ? gstin.slice(0, 2) : undefined);
  const city = typeof body.city === "string" && body.city.trim() ? text(body.city, "city", 2, 100) : undefined;
  const pincode = typeof body.pincode === "string" && body.pincode.trim() ? text(body.pincode, "PIN code", 6, 6) : undefined;
  if (pincode && !/^[1-9][0-9]{5}$/.test(pincode)) return invalid("PIN code must be a valid 6-digit Indian postal code");
  const shippingAddress = typeof body.shippingAddress === "string" && body.shippingAddress.trim() ? text(body.shippingAddress, "shipping address", 3, 500) : undefined;
  const shippingCity = typeof body.shippingCity === "string" && body.shippingCity.trim() ? text(body.shippingCity, "shipping city", 2, 100) : undefined;
  const shippingPincode = typeof body.shippingPincode === "string" && body.shippingPincode.trim() ? text(body.shippingPincode, "shipping PIN code", 6, 6) : undefined;
  if (shippingPincode && !/^[1-9][0-9]{5}$/.test(shippingPincode)) return invalid("Shipping PIN code must be a valid 6-digit Indian postal code");
  const shippingStateCode = typeof body.shippingStateCode === "string" && body.shippingStateCode.trim() ? text(body.shippingStateCode, "shipping state code", 2, 2) : undefined;
  if (shippingStateCode && shippingStateCode === "25") return invalid("Shipping state code 25 merged into 26 (DNH & DD); select state code 26");
  if (shippingStateCode && !/^(0[1-9]|[12][0-9]|3[0-8]|97)$/.test(shippingStateCode)) return invalid("Shipping state code must be a valid 2-digit Indian GST state/territory code (01–38 or 97)");
  let licence;
  if (body.licence !== undefined) {
    const value = object(body.licence, [
      "number",
      "validUntil",
      "formType",
      "stateCode",
      "retentionPaidAt",
      "retentionReceiptRef",
      "nextRetentionDue",
      "continuationKind",
      "continuationRef",
      "continuationSubmittedOn",
      "status",
    ]);
    if (value.formType !== undefined && (typeof value.formType !== "string" || !(DRUG_LICENCE_FORM_TYPES as readonly string[]).includes(value.formType))) return invalid("Invalid drug licence form type");
    const licenceStateCode = typeof value.stateCode === "string" && value.stateCode.trim() ? text(value.stateCode, "licence state code", 2, 2).toUpperCase() : undefined;
    if (licenceStateCode && licenceStateCode === "25") return invalid("Licence state code 25 merged into 26 (DNH & DD); select state code 26");
    if (licenceStateCode && !/^(0[1-9]|[12][0-9]|3[0-8]|97)$/.test(licenceStateCode)) return invalid("Licence state code must be a valid 2-digit Indian GST state/territory code (01–38 or 97)");
    if (value.continuationKind !== undefined && !["retention_pending", "renewal_pending"].includes(value.continuationKind)) return invalid("Invalid licence continuation kind");
    if (value.status !== undefined && !["active", "suspended", "cancelled"].includes(value.status)) return invalid("Invalid licence status");
    licence = {
      number: text(value.number, "drug licence", 3, 80),
      ...(value.validUntil !== undefined && String(value.validUntil).trim() ? { validUntil: calendarDate(value.validUntil) } : {}),
      ...(value.formType !== undefined ? { formType: value.formType } : {}),
      ...(licenceStateCode ? { stateCode: licenceStateCode } : {}),
      ...(value.retentionPaidAt !== undefined && String(value.retentionPaidAt).trim() ? { retentionPaidAt: calendarDate(value.retentionPaidAt) } : {}),
      ...(value.retentionReceiptRef !== undefined && String(value.retentionReceiptRef).trim() ? { retentionReceiptRef: text(value.retentionReceiptRef, "retention receipt reference", 3, 80) } : {}),
      ...(value.nextRetentionDue !== undefined && String(value.nextRetentionDue).trim() ? { nextRetentionDue: calendarDate(value.nextRetentionDue) } : {}),
      ...(value.continuationKind !== undefined ? { continuationKind: value.continuationKind } : {}),
      ...(value.continuationRef !== undefined && String(value.continuationRef).trim() ? { continuationRef: text(value.continuationRef, "continuation reference", 3, 80) } : {}),
      ...(value.continuationSubmittedOn !== undefined && String(value.continuationSubmittedOn).trim() ? { continuationSubmittedOn: calendarDate(value.continuationSubmittedOn) } : {}),
      ...(value.status !== undefined ? { status: value.status } : {}),
    };
  }
  if (body.kinds.includes("supplier") && !licence) return invalid("Record the actual supplier licence number");
  if (customerType && customerType !== "retail") {
    if (!licence) return invalid("Record the buyer drug licence or institutional registration number");
    if (!licence.formType || licence.formType === "other" || licence.formType === "20A" || licence.formType === "21A") {
      return invalid("Select an eligible B2B buyer drug licence form (20, 21, 20_21, 20B, 21B, 20B_21B, 20F, 20G, institutional, or NDPS)");
    }
    if ((customerType === "distributor" || customerType === "stockist") && !["20B", "21B", "20B_21B", "20G", "ndps_dealer"].includes(licence.formType)) {
      return invalid("Distributors and stockists require Form 20B / 21B, 20G, or NDPS dealer licence");
    }
    if (customerType === "chemist" && !["20", "21", "20_21", "20B", "21B", "20B_21B", "20F", "20G", "ndps_chemist", "ndps_dealer"].includes(licence.formType)) {
      return invalid("Retail chemists require Form 20 / 21, 20B / 21B, 20F / 20G, or NDPS chemist licence");
    }
    if (customerType === "institution" && !["institutional", "20", "21", "20_21", "20B", "21B", "20B_21B", "20F", "ndps_rmi"].includes(licence.formType)) {
      return invalid("Institutions require an institutional permit, Form 20/21/20B/21B/20F, or NDPS RMI licence");
    }
    if (!licence.validUntil && !(licence.retentionPaidAt && licence.retentionReceiptRef && licence.nextRetentionDue)) {
      return invalid("B2B buyer drug licence requires a validity date or Rule 63 retention due date");
    }
    const buyerPremisesState = shippingStateCode || stateCode;
    if (buyerPremisesState && (!licence.stateCode || licence.stateCode !== buyerPremisesState)) {
      return invalid(`Buyer drug licence premises state must match delivery/billing state (${buyerPremisesState})`);
    }
  }
  let creditPolicy: { limitPaise?: number; termsDays?: number; blockOverdue: boolean } | null | undefined;
  if (body.memberDiscountBps !== undefined && !body.kinds.includes("customer")) return invalid("Member pricing applies only to customers");
  const memberDiscountBps = body.memberDiscountBps === undefined ? undefined : whole(body.memberDiscountBps, "member discount basis points", 10000);
  if (body.creditPolicy !== undefined) {
    if (!body.kinds.includes("customer")) return invalid("Credit policy applies only to a customer");
    if (body.creditPolicy === null) creditPolicy = null;
    else { const policy = object(body.creditPolicy, ["limitPaise", "termsDays", "blockOverdue"]);
      if (typeof policy.blockOverdue !== "boolean") return invalid("Choose whether overdue credit is blocked");
      const termsDays = policy.termsDays === undefined ? undefined : whole(policy.termsDays, "credit terms", 365);
      if (termsDays === 0 || policy.blockOverdue && termsDays === undefined) return invalid("Overdue rules require actual credit terms from 1 to 365 days");
      creditPolicy = { ...(policy.limitPaise !== undefined ? { limitPaise: whole(policy.limitPaise, "credit limit") } : {}), ...(termsDays !== undefined ? { termsDays } : {}), blockOverdue: policy.blockOverdue };
    }
  }
  const locationId = identifier(body.locationId);
  const locationIds = body.locationIds === undefined ? [locationId] : body.locationIds;
  if (!Array.isArray(locationIds) || !locationIds.length || locationIds.length > 100) return invalid("Select 1 to 100 visible branches");
  const locations = [...new Set(locationIds.map(identifier))].sort();
  if (!locations.includes(locationId)) return invalid("Party visibility must include the current branch");
  if (body.archived !== undefined && typeof body.archived !== "boolean") return invalid("Archived must be boolean");
  const phone = body.phone ? text(body.phone, "phone", 3, 30) : "", email = body.email ? text(body.email, "email", 3, 200) : "";
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return invalid("Invalid email");
  return { locationId, locationIds: locations, name: text(body.name, "party name", 2, 200), kinds: [...body.kinds].sort() as string[],
    ...(customerType ? { customerType } : {}), ...(routeBeat !== undefined ? { routeBeat } : {}), address: text(body.address, "address", 3, 500),
    ...(city ? { city } : {}), ...(pincode ? { pincode } : {}),
    ...(stateCode ? { stateCode } : {}), ...(shippingAddress ? { shippingAddress } : {}), ...(shippingCity ? { shippingCity } : {}), ...(shippingPincode ? { shippingPincode } : {}), ...(shippingStateCode ? { shippingStateCode } : {}),
    phone, email,
    gstRegistration: body.gstRegistration as "registered" | "composition" | "unregistered", ...(gstin ? { gstin } : {}), ...(licence ? { licence } : {}), ...(creditPolicy !== undefined ? { creditPolicy } : {}), ...(memberDiscountBps !== undefined ? { memberDiscountBps } : {}), archived: body.archived ?? false,
    ...(editing ? { expectedRevision: whole(body.expectedRevision, "party revision", Number.MAX_SAFE_INTEGER - 1) } : {}) };
}
export function purchaseLineInput(rawLine: unknown) {
  const line = object(rawLine, ["lineId", "medicineId", "expectedUnitVersion", "packs", "looseUnits", "freePacks", "freeLooseUnits", "baseAmountPaise", "discountPaise", "gstRateBps", "hsnCode", "sellingPricePaise", "mrpPaise"]);
  const lineId = text(line.lineId, "line reference", 8, 100);
  if (!/^[a-zA-Z0-9_-]+$/.test(lineId)) return invalid("Each purchase line needs a distinct stable reference");
  const amount = whole(line.baseAmountPaise, "line amount"), discount = whole(line.discountPaise, "discount"), selling = whole(line.sellingPricePaise, "selling price"), mrp = line.mrpPaise === undefined ? undefined : whole(line.mrpPaise, "MRP");
  if (discount > amount || mrp !== undefined && selling > mrp) return invalid("Discount exceeds base amount or selling price exceeds MRP");
  const hsnCode = text(line.hsnCode, "HSN", 4, 8); if (!/^\d{4}(\d{2})?(\d{2})?$/.test(hsnCode)) return invalid("HSN must have 4, 6 or 8 digits");
  return { lineId, medicineId: identifier(line.medicineId), expectedUnitVersion: whole(line.expectedUnitVersion, "unit version", Number.MAX_SAFE_INTEGER),
    packs: whole(line.packs, "packs", Number.MAX_SAFE_INTEGER), looseUnits: whole(line.looseUnits, "loose units", Number.MAX_SAFE_INTEGER),
    freePacks: whole(line.freePacks, "free packs", Number.MAX_SAFE_INTEGER), freeLooseUnits: whole(line.freeLooseUnits, "free loose units", Number.MAX_SAFE_INTEGER),
    baseAmountPaise: amount, discountPaise: discount, gstRateBps: whole(line.gstRateBps, "GST basis points", 10000), hsnCode, sellingPricePaise: selling, ...(mrp !== undefined ? { mrpPaise: mrp } : {}) };
}
export function draftInput(raw: unknown, editing: boolean) {
  const body = object(raw, ["locationId", "supplierId", "purchaseOrderId", "expectedSupplierRevision", "supplierInvoiceNumber", "invoiceDate", "statedTotalPaise", "reverseCharge", "tdsSection", "tdsPaise", "lines", "notes", "expectedRevision", "organizationId", "organization_id"]);
  if (!Array.isArray(body.lines) || !body.lines.length || body.lines.length > 100) return invalid("A purchase draft needs 1 to 100 lines");
  const seen = new Set<string>();
  const lines = body.lines.map((rawLine: unknown) => {
    const line = purchaseLineInput(rawLine);
    if (seen.has(line.lineId)) return invalid("Each purchase line needs a distinct stable reference");
    seen.add(line.lineId);
    return line;
  });
  const invoiceDate = calendarDate(body.invoiceDate), year = Number(invoiceDate.slice(0, 4)) - (Number(invoiceDate.slice(5, 7)) < 4 ? 1 : 0);
  const invoiceNumber = text(body.supplierInvoiceNumber, "supplier invoice number", 1, 80).normalize("NFKC");
  if (/[\p{Cc}\p{Cf}]/u.test(invoiceNumber)) return invalid("Supplier invoice identity cannot contain hidden format or control characters");
  if (body.reverseCharge !== undefined && typeof body.reverseCharge !== "boolean") return invalid("Reverse charge flag must be boolean");
  const reverseCharge = Boolean(body.reverseCharge);
  const tdsSection = typeof body.tdsSection === "string" && body.tdsSection.trim() ? text(body.tdsSection, "TDS section", 2, 20) : undefined;
  const tdsPaise = body.tdsPaise === undefined ? 0 : whole(body.tdsPaise, "TDS amount (paise)");
  return { locationId: identifier(body.locationId), supplierId: identifier(body.supplierId), expectedSupplierRevision: whole(body.expectedSupplierRevision, "supplier revision", Number.MAX_SAFE_INTEGER),
    ...(body.purchaseOrderId !== undefined ? { purchaseOrderId: identifier(body.purchaseOrderId) } : {}),
    supplierInvoiceNumber: invoiceNumber, normalizedInvoiceNumber: invoiceNumber.toUpperCase().replace(/\s+/g, ""), invoiceDate, invoiceFY: `${year}-${year + 1}`,
    statedTotalPaise: whole(body.statedTotalPaise, "stated supplier total"), reverseCharge, ...(tdsSection ? { tdsSection } : {}), ...(tdsPaise ? { tdsPaise } : {}), lines, notes: body.notes === undefined ? "" : text(body.notes, "notes", 0, 1000),
    ...(editing ? { expectedRevision: whole(body.expectedRevision, "draft revision", Number.MAX_SAFE_INTEGER - 1) } : {}) };
}
export function purchasePostingInput(raw: unknown) {
  const body = object(raw, ["locationId", "expectedRevision", "expectedSupplierRevision", "supplierStateCode", "taxMode", "costTreatment", "reverseCharge", "roundOffPaise", "reviewReference", "organizationId", "organization_id"]);
  if (body.reverseCharge !== undefined && typeof body.reverseCharge !== "boolean") return invalid("Reverse charge flag must be boolean");
  const supplierStateCode = text(body.supplierStateCode, "supplier state", 2, 2);
  if (supplierStateCode === "25") return invalid("Supplier state code 25 merged into 26 (DNH & DD); select state code 26");
  if (!/^(0[1-9]|[12][0-9]|3[0-8]|97)$/.test(supplierStateCode) || !["sgst", "utgst", "igst"].includes(body.taxMode) || !["include_tax", "exclude_tax"].includes(body.costTreatment) ||
      !Number.isSafeInteger(body.roundOffPaise) || Math.abs(body.roundOffPaise) > 99) return invalid("Select reviewed supply state, tax mode, cost treatment and bounded explicit round-off");
  return { locationId: identifier(body.locationId), expectedRevision: whole(body.expectedRevision, "purchase revision", Number.MAX_SAFE_INTEGER - 1),
    expectedSupplierRevision: whole(body.expectedSupplierRevision, "supplier revision", Number.MAX_SAFE_INTEGER - 1), supplierStateCode,
    ...(body.reverseCharge !== undefined ? { reverseCharge: body.reverseCharge as boolean } : {}),
    taxMode: body.taxMode as "sgst" | "utgst" | "igst", costTreatment: body.costTreatment as "include_tax" | "exclude_tax", roundOffPaise: body.roundOffPaise as number,
    reviewReference: text(body.reviewReference, "actual supplier/tax review reference", 3, 200) };
}
export function purchaseReceiptInput(raw: unknown) {
  const body = object(raw, ["locationId", "expectedRevision", "deliveryReference", "lines", "organizationId", "organization_id"]);
  const deliveryReference = text(body.deliveryReference, "delivery reference", 3, 100).normalize("NFKC");
  if (/[\p{Cc}\p{Cf}]/u.test(deliveryReference) || !Array.isArray(body.lines) || !body.lines.length || body.lines.length > 100) return invalid("Record an actual delivery reference and 1 to 100 receipt lines");
  const seen = new Set<string>();
  const lines = body.lines.map((rawLine: unknown) => {
    const line = object(rawLine, ["lineId", "purchaseLineId", "billedBaseUnits", "freeBaseUnits", "batchNumber", "expiry"]);
    const lineId = text(line.lineId, "delivery line", 8, 100), purchaseLineId = text(line.purchaseLineId, "purchase line", 8, 100);
    if (!/^[a-zA-Z0-9_-]+$/.test(lineId) || seen.has(lineId)) return invalid("Delivery lines need distinct stable references"); seen.add(lineId);
    const expiry = object(line.expiry, ["precision", "value"]);
    if (!["month", "day"].includes(expiry.precision)) return invalid("Record printed expiry precision");
    const billedBaseUnits = whole(line.billedBaseUnits, "received billed units", Number.MAX_SAFE_INTEGER), freeBaseUnits = whole(line.freeBaseUnits, "received free units", Number.MAX_SAFE_INTEGER);
    if (!Number.isSafeInteger(billedBaseUnits + freeBaseUnits) || billedBaseUnits + freeBaseUnits <= 0) return invalid("Receipt quantities must be positive safe base units");
    return { lineId, purchaseLineId, billedBaseUnits, freeBaseUnits, batchNumber: text(line.batchNumber, "printed batch", 1, 100), expiry: { precision: expiry.precision as "month" | "day", value: text(expiry.value, "printed expiry", 7, 10) } };
  });
  return { locationId: identifier(body.locationId), expectedRevision: whole(body.expectedRevision, "purchase revision", Number.MAX_SAFE_INTEGER - 1),
    deliveryReference, normalizedDeliveryReference: deliveryReference.toUpperCase().replace(/\s+/g, ""), lines };
}
