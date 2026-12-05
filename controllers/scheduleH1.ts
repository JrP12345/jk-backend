import type { FastifyRequest, FastifyReply } from "fastify";
import { errorResponse, escapeRegex } from '../utilities/helpers.ts';
import { ScheduleH1Register } from "../models/ScheduleH1Register.ts";
import { PharmacyScheduleXRecord } from "../models/PharmacyScheduleXRecord.ts";
import { PharmacyNdpsRecord } from "../models/PharmacyNdpsRecord.ts";
import { getPaginationParams, setPaginationHeaders } from "../utilities/helpers.ts";
import { checkLocationAccess, getRequestLocationIds, resolveAuthorizedOrganizationScope } from "../utilities/tenant.ts";
import { controlledRegisterEvidenceStatus, registerEvidenceStatus } from "../services/PharmacyRestrictedSupply.ts";
import { calendarDate, identifier, object } from "../schemas/pharmacyPurchases.ts";
import { getLocationTimezone, locationDayRange } from "../utilities/locationTime.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { withTransaction, createWithSession } from "../utilities/transaction.ts";
import { requireStockTransaction } from "../utilities/pharmacyInventory.ts";
import { AuditLog } from "../models/AuditLog.ts";

async function getRegisterScope(request: FastifyRequest) {
  const scope = resolveAuthorizedOrganizationScope(request);
  if (!scope.allowed) return scope;

  const { locationId } = request.query as { locationId?: string };
  const filter: Record<string, any> = {};
  if (locationId) {
    identifier(locationId);
    const locationAccess = await checkLocationAccess(request, locationId);
    if (!locationAccess.allowed) return locationAccess;
    if (scope.organizationId && scope.organizationId !== locationAccess.organizationId) {
      return { allowed: false as const, statusCode: 404 as const, message: "Location not found" };
    }
    filter.organizationId = locationAccess.organizationId;
    filter.locationId = locationId;
  } else {
    // Root support reads must deliberately select a tenant or a physical location.
    if (!scope.organizationId) {
      return { allowed: false as const, statusCode: 400 as const, message: "Organization or location context is required" };
    }
    filter.organizationId = scope.organizationId;
    const locationIds = await getRequestLocationIds(request);
    if (locationIds) filter.locationId = { $in: locationIds };
  }
  return { allowed: true as const, filter };
}

async function registerFilter(request: FastifyRequest, allowedSchedules: readonly string[] | null, defaultSchedule?: string) {
  const query = object(request.query, ["locationId", "scheduleType", "startDate", "endDate", "search", "page", "limit", "organizationId", "organization_id"]);
  const scope = await getRegisterScope(request);
  if (!scope.allowed) throw new CommandError(scope.statusCode, scope.message);
  const filter = scope.filter;
  if (allowedSchedules) {
    filter.scheduleType = query.scheduleType || defaultSchedule;
    if (!allowedSchedules.includes(filter.scheduleType)) {
      throw new CommandError(400, "Schedule H1 register covers schedule_h and schedule_h1; use dedicated Schedule X and NDPS registers for controlled drugs");
    }
  }
  if (query.startDate !== undefined || query.endDate !== undefined) {
    if (!query.locationId) throw new CommandError(400, "Select a branch for business-day filters");
    const start = calendarDate(query.startDate), end = calendarDate(query.endDate);
    if (start > end) throw new CommandError(400, "Register start date must precede the end date");
    const timezone = await getLocationTimezone(query.locationId);
    filter.dispensedAt = { $gte: locationDayRange(start, timezone).start, $lte: locationDayRange(end, timezone).end };
  }
  if (query.search !== undefined) {
    if (typeof query.search !== "string" || query.search.length > 200) throw new CommandError(400, "Search must contain at most 200 characters");
    const search = escapeRegex(query.search.trim());
    if (search) filter.$or = ["medicineName", "patientName", "doctorName", "prescriberName", "batchNumber", "buyerLicenceNumber", "signedIndentRef", "consignmentNoteRef", "form3ERef"].map(key => ({ [key]: { $regex: search, $options: "i" } }));
  }
  for (const [key, maximum] of [["page", 400], ["limit", 100]] as const) if (query[key] !== undefined && (!/^[1-9]\d*$/.test(String(query[key])) || Number(query[key]) > maximum)) throw new CommandError(400, `Invalid register ${key}`);
  return { filter, query };
}
function failure(reply: FastifyReply, error: unknown) {
  return reply.code(error instanceof CommandError ? error.statusCode : 503).send(errorResponse(error instanceof CommandError ? error.message : "Register could not be read completely; retry or narrow the filters"));
}
export async function getScheduleH1Entries(request: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
  const { filter, query } = await registerFilter(request, ["schedule_h", "schedule_h1"], "schedule_h1");
  const { page: currentPage, limit: pageSize, skip } = getPaginationParams(query);
  if (skip > 10000) throw new CommandError(409, "Narrow the register filters before reading deeper pages");
  const { totalCount, entries } = await withTransaction(async session => {
    requireStockTransaction(session);
    const totalCount = await ScheduleH1Register.countDocuments(filter).maxTimeMS(5000).session(session);
    const entries = await ScheduleH1Register.find(filter).sort({ dispensedAt: -1, _id: -1 }).skip(skip).limit(pageSize).maxTimeMS(5000).session(session).lean();
    return { totalCount, entries };
  }, { readConcern: { level: "snapshot" } });
  const totalPages = Math.ceil(totalCount / pageSize);

  setPaginationHeaders(reply, { totalCount, totalPages, currentPage, pageSize });
  return reply.send({
    success: true,
    data: entries.map(registerEvidenceStatus),
    pagination: {
      total: totalCount,
      page: currentPage,
      limit: pageSize,
      totalPages,
    },
  });
  } catch (error) { return failure(reply, error); }
}

export async function exportScheduleH1Register(request: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
  const { filter, query } = await registerFilter(request, ["schedule_h", "schedule_h1"], "schedule_h1");
  const entries = await withTransaction(async session => {
    requireStockTransaction(session);
    const records = await ScheduleH1Register.find(filter).sort({ dispensedAt: -1, _id: -1 }).limit(10001).maxTimeMS(5000).session(session).lean();
    if (records.length > 10000) throw new CommandError(409, "Register export exceeds 10,000 rows; narrow the branch, date or search filters");
    await createWithSession(AuditLog, { userId: request.user!.id, organizationId: filter.organizationId, action: "PHARMACY_REGISTER_EXPORTED", targetModel: "ScheduleH1Register", category: "ADMIN", details: { locationId: query.locationId, scheduleType: filter.scheduleType, startDate: query.startDate, endDate: query.endDate, records: records.length } }, session);
    return records;
  }, { readConcern: { level: "snapshot" } });
  return reply.send({
    success: true,
    data: {
      generatedAt: new Date().toISOString(),
      statutoryAct: filter.scheduleType === "schedule_h1" ? "Drugs and Cosmetics Rules, 1945 (Rule 65 - Schedule H1 Register)" : "Drugs and Cosmetics Rules, 1945 (Rule 65 - prescription register)",
      scheduleType: filter.scheduleType,
      locationId: query.locationId || null,
      filters: { startDate: query.startDate || null, endDate: query.endDate || null, search: query.search || "" },
      totalRecords: entries.length,
      records: entries.map(registerEvidenceStatus),
    },
  });
  } catch (error) { return failure(reply, error); }
}

export async function getScheduleXEntries(request: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const { filter, query } = await registerFilter(request, null);
    const { page: currentPage, limit: pageSize, skip } = getPaginationParams(query);
    if (skip > 10000) throw new CommandError(409, "Narrow the register filters before reading deeper pages");
    const { totalCount, entries } = await withTransaction(async session => {
      requireStockTransaction(session);
      const totalCount = await PharmacyScheduleXRecord.countDocuments(filter).maxTimeMS(5000).session(session);
      const entries = await PharmacyScheduleXRecord.find(filter).sort({ dispensedAt: -1, _id: -1 }).skip(skip).limit(pageSize).maxTimeMS(5000).session(session).lean();
      return { totalCount, entries };
    }, { readConcern: { level: "snapshot" } });
    const totalPages = Math.ceil(totalCount / pageSize);
    setPaginationHeaders(reply, { totalCount, totalPages, currentPage, pageSize });
    return reply.send({
      success: true,
      data: entries.map(row => controlledRegisterEvidenceStatus(row, "schedule_x")),
      pagination: { total: totalCount, page: currentPage, limit: pageSize, totalPages },
    });
  } catch (error) { return failure(reply, error); }
}

export async function exportScheduleXRegister(request: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const { filter, query } = await registerFilter(request, null);
    const entries = await withTransaction(async session => {
      requireStockTransaction(session);
      const records = await PharmacyScheduleXRecord.find(filter).sort({ dispensedAt: -1, _id: -1 }).limit(10001).maxTimeMS(5000).session(session).lean();
      if (records.length > 10000) throw new CommandError(409, "Register export exceeds 10,000 rows; narrow the branch, date or search filters");
      await createWithSession(AuditLog, { userId: request.user!.id, organizationId: filter.organizationId, action: "PHARMACY_REGISTER_EXPORTED", targetModel: "PharmacyScheduleXRecord", category: "ADMIN", details: { locationId: query.locationId, scheduleType: "schedule_x", startDate: query.startDate, endDate: query.endDate, records: records.length } }, session);
      return records;
    }, { readConcern: { level: "snapshot" } });
    return reply.send({
      success: true,
      data: {
        generatedAt: new Date().toISOString(),
        statutoryAct: "Drugs Rules, 1945 (Rule 65(9) - Schedule X Register, Form 20F/20G, 2-year retention)",
        scheduleType: "schedule_x",
        locationId: query.locationId || null,
        filters: { startDate: query.startDate || null, endDate: query.endDate || null, search: query.search || "" },
        totalRecords: entries.length,
        records: entries.map(row => controlledRegisterEvidenceStatus(row, "schedule_x")),
      },
    });
  } catch (error) { return failure(reply, error); }
}

export async function getNdpsEntries(request: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const { filter, query } = await registerFilter(request, null);
    const { page: currentPage, limit: pageSize, skip } = getPaginationParams(query);
    if (skip > 10000) throw new CommandError(409, "Narrow the register filters before reading deeper pages");
    const { totalCount, entries } = await withTransaction(async session => {
      requireStockTransaction(session);
      const totalCount = await PharmacyNdpsRecord.countDocuments(filter).maxTimeMS(5000).session(session);
      const entries = await PharmacyNdpsRecord.find(filter).sort({ dispensedAt: -1, _id: -1 }).skip(skip).limit(pageSize).maxTimeMS(5000).session(session).lean();
      return { totalCount, entries };
    }, { readConcern: { level: "snapshot" } });
    const totalPages = Math.ceil(totalCount / pageSize);
    setPaginationHeaders(reply, { totalCount, totalPages, currentPage, pageSize });
    return reply.send({
      success: true,
      data: entries.map(row => controlledRegisterEvidenceStatus(row, "narcotic")),
      pagination: { total: totalCount, page: currentPage, limit: pageSize, totalPages },
    });
  } catch (error) { return failure(reply, error); }
}

export async function exportNdpsRegister(request: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const { filter, query } = await registerFilter(request, null);
    const entries = await withTransaction(async session => {
      requireStockTransaction(session);
      const records = await PharmacyNdpsRecord.find(filter).sort({ dispensedAt: -1, _id: -1 }).limit(10001).maxTimeMS(5000).session(session).lean();
      if (records.length > 10000) throw new CommandError(409, "Register export exceeds 10,000 rows; narrow the branch, date or search filters");
      await createWithSession(AuditLog, { userId: request.user!.id, organizationId: filter.organizationId, action: "PHARMACY_REGISTER_EXPORTED", targetModel: "PharmacyNdpsRecord", category: "ADMIN", details: { locationId: query.locationId, scheduleType: "narcotic", startDate: query.startDate, endDate: query.endDate, records: records.length } }, session);
      return records;
    }, { readConcern: { level: "snapshot" } });
    return reply.send({
      success: true,
      data: {
        generatedAt: new Date().toISOString(),
        statutoryAct: "NDPS Rules, 1985 (Chapter VA Rule 52D / Form 3E / Form 3F - Essential Narcotic Drugs, 2-year retention)",
        scheduleType: "narcotic",
        locationId: query.locationId || null,
        filters: { startDate: query.startDate || null, endDate: query.endDate || null, search: query.search || "" },
        totalRecords: entries.length,
        records: entries.map(row => controlledRegisterEvidenceStatus(row, "narcotic")),
      },
    });
  } catch (error) { return failure(reply, error); }
}
