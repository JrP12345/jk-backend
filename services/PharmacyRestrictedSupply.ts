import mongoose from "mongoose";
import { Medicine } from "../models/Medicine.ts";
import { Location } from "../models/Location.ts";
import { Organization } from "../models/Organization.ts";
import { Patient } from "../models/Patient.ts";
import { User } from "../models/User.ts";
import { Doctor } from "../models/Doctor.ts";
import { ScheduleH1Register } from "../models/ScheduleH1Register.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { PharmacyScheduleXRecord } from "../models/PharmacyScheduleXRecord.ts";
import { PharmacyNdpsRecord } from "../models/PharmacyNdpsRecord.ts";
import { PharmacyPrescriptionAttachment } from "../models/PharmacyPrescriptionAttachment.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { authorizePrescriptionDispense } from "./PrescriptionDispenseAuthority.ts";
import { genuineDetail } from "../utilities/pharmacyEvidence.ts";
import { validateSellerLicences, type PharmacyBusinessChannel, type SellerLicenceRecord } from "../utilities/pharmacyLicences.ts";
import { assertControlledWorkflowAllowed } from "../utilities/pharmacyControlledPolicy.ts";
import { getLocationTimezone, locationDateKey } from "../utilities/locationTime.ts";
import { evaluateSpecialtyDispenseRules } from "../utilities/pharmacySpecialty.ts";
import { createWithSession } from "../utilities/transaction.ts";
import { qualifyPharmacyProfessional } from "./PharmacyPharmacistAuthority.ts";
import { readExternalPrescription, externalPrescriptionDocument, reviewedControlledExternalMedicine, reviewedExternalMedicine } from "./PharmacyExternalPrescriptionService.ts";
import { addUtcYears, enforceStatutoryRetentionFloor, requireRetainedFile } from "./PharmacyFileCustodyService.ts";

export interface RestrictedSupplyContext {
  organizationId?: string | mongoose.Types.ObjectId;
  patientId?: string | mongoose.Types.ObjectId;
  doctorId?: string | mongoose.Types.ObjectId;
  encounterId?: string | mongoose.Types.ObjectId;
  invoiceId?: string | mongoose.Types.ObjectId;
  shipmentId?: string | mongoose.Types.ObjectId;
  challanId?: string | mongoose.Types.ObjectId;
  dispenseId?: string | mongoose.Types.ObjectId;
  dispensedBy?: string | mongoose.Types.ObjectId;
  dispensedAt?: Date;
  externalPrescriptionId?: string;
  externalPrescriptionRevision?: number;
  wholesaleSale?: boolean;
  hospitalIpd?: boolean;
  channel?: PharmacyBusinessChannel;
  movementKind?: "dispense" | "challan_out";
  vaultCustodyVerified?: boolean;
  prescriptionCopyRef?: string;
  prescriberName?: string;
  prescriberRegNo?: string;
  signedIndentRef?: string;
  consignmentNoteRef?: string;
  buyerLicenceNumber?: string;
  buyerLicenceForm?: string;
  buyerLicenceStateCode?: string;
  prescriptionAllocations?: import("./PharmacyOperationService.ts").PrescriptionAllocation[];
}

const reviewRequired = () => new CommandError(409, "Restricted supply requires reviewed classification, current professionals and complete signed prescription/recipient details");

function resolveSupplyChannel(context?: RestrictedSupplyContext): PharmacyBusinessChannel {
  if (context?.channel) return context.channel;
  if (context?.wholesaleSale) return "wholesale";
  if (context?.hospitalIpd) return "hospital_ipd";
  if (context?.prescriptionAllocations?.length || context?.encounterId || context?.patientId) return "clinical";
  return "retail";
}

export type PreparedRestrictedSupply =
  | null
  | {
      kind?: "h_h1";
      medicine: any;
      mappings: Array<{ prescriptionId: string; medicineId?: string; quantity: number }>;
      common: Record<string, any>;
      attachmentIds?: string[];
      minimumRetentionYears?: number;
    }
  | {
      kind: "controlled";
      scheduleType: "schedule_x" | "narcotic";
      channel: "retail" | "wholesale" | "clinical" | "hospital_ipd";
      medicine: any;
      mappings: Array<{ prescriptionId: string; medicineId?: string; quantity: number }>;
      matchedLicence: SellerLicenceRecord;
      pharmacist: Awaited<ReturnType<typeof qualifyPharmacyProfessional>>;
      organizationId: string;
      locationId: string;
      invoiceId?: unknown;
      challanId?: unknown;
      dispenseId?: unknown;
      dispensedBy: string;
      dispensedAt: Date;
      prescriptionCopyRef?: string;
      attachmentIds?: string[];
      externalPrescriptionId?: unknown;
      externalPrescriptionRevision?: number;
      encounterId?: unknown;
      clinicalNoteId?: unknown;
      patientId?: unknown;
      patientName?: string;
      patientAddress?: string;
      prescriberName?: string;
      prescriberRegNo?: string;
      prescriberCouncil?: string;
      prescriberAddress?: string;
      signedIndentRef?: string;
      consignmentNoteRef?: string;
      buyerLicenceNumber?: string;
      buyerLicenceForm?: string;
      buyerLicenceStateCode?: string;
    };

/** Runs before any stock delta, within the allocator's transaction. Never trusts display strings from its caller. */
export async function prepareRestrictedSupply(
  medicineId: string,
  locationId: string,
  quantity: number,
  context?: RestrictedSupplyContext,
): Promise<PreparedRestrictedSupply> {
  const medicine = await Medicine.findOne({ _id: medicineId, locationId, deletedAt: null }).lean();
  if (!medicine || !["general", "schedule_h", "schedule_h1", "schedule_x", "narcotic"].includes(medicine.scheduleType || "")) throw reviewRequired();

  const specialtyCheck = evaluateSpecialtyDispenseRules((medicine as any).specialtyProfile);
  if (specialtyCheck.blockedReason) {
    throw new CommandError(409, specialtyCheck.blockedReason);
  }

  const channel = resolveSupplyChannel(context);
  const organizationIdStr = context?.organizationId ? String(context.organizationId) : undefined;
  const taxProfile = organizationIdStr
    ? await PharmacyTaxProfile.findOne({ organizationId: organizationIdStr, locationId }).select("dispensaryMode medicalPractitionerRegNo stateCode locationId drugLicences").lean()
    : await PharmacyTaxProfile.findOne({ locationId }).select("dispensaryMode medicalPractitionerRegNo stateCode locationId drugLicences organizationId").lean();
  const location = await Location.findById(locationId).select("organizationId pharmacyCapability").lean();
  const organization = organizationIdStr
    ? await Organization.findById(organizationIdStr).select("workspaceProfile").lean()
    : null;
  const effectiveOrgId = organizationIdStr || (location ? String(location.organizationId) : undefined);
  const orgProfile = organization ?? (effectiveOrgId ? await Organization.findById(effectiveOrgId).select("workspaceProfile").lean() : null);

  if (!taxProfile) {
    throw new CommandError(409, "Configured seller issuer and drug-licence profile is required before billing or dispensing");
  }
  const todayKey = locationDateKey(new Date(), await getLocationTimezone(locationId));
  const sellerCheck = validateSellerLicences(taxProfile, todayKey, {
    channel,
    scheduleType: medicine.scheduleType,
    requiresScheduleC: Boolean((medicine as any).requiresScheduleC),
    workspaceProfile: orgProfile?.workspaceProfile,
    locationId,
    stateCode: taxProfile.stateCode,
  });

  const controlled = medicine.scheduleType === "schedule_x" || medicine.scheduleType === "narcotic";
  if (controlled) {
    if (channel === "offline" || channel === "transfer") {
      throw new CommandError(409, "Controlled Schedule X and NDPS medicines are blocked in offline and branch transfer workflows");
    }
    const matchedLicence = assertControlledWorkflowAllowed({
      scheduleType: medicine.scheduleType as "schedule_x" | "narcotic",
      channel,
      capability: (location as any)?.pharmacyCapability,
      profile: taxProfile,
      workspaceProfile: orgProfile?.workspaceProfile,
      todayKey,
      locationId,
    });

    if (
      !context?.vaultCustodyVerified ||
      !(mongoose as any).transactionAsyncLocalStorage?.getStore()?.session?.inTransaction()
    ) {
      throw new CommandError(409, "Schedule X / NDPS supply requires verified double-lock vault custody in an active transaction");
    }
    const sourceDocId = context.invoiceId ?? context.challanId ?? context.dispenseId;
    if (!effectiveOrgId || !sourceDocId || !context.dispensedBy || !mongoose.isValidObjectId(context.dispensedBy)) {
      throw new CommandError(409, "Schedule X / NDPS supply requires organization, document, and pharmacist context");
    }
    const review = medicine.dispensingReview;
    if (!review || review.scheduleType !== medicine.scheduleType || !review.confirmedAt || !review.confirmedBy || !genuineDetail(review.reviewReference) || !Number.isSafeInteger(medicine.dispensingRevision) || medicine.dispensingRevision! < 1) {
      throw reviewRequired();
    }

    const pharmacist = await qualifyPharmacyProfessional(effectiveOrgId, locationId, String(context.dispensedBy), "pharmacist");
    const dispensedAt = context.dispensedAt || new Date();

    if (channel === "wholesale") {
      if (!genuineDetail(context.signedIndentRef) || !genuineDetail(context.buyerLicenceNumber) || !context.buyerLicenceForm) {
        throw new CommandError(409, "Wholesale controlled supply requires buyer licence details and signed buyer indent");
      }
      if (medicine.scheduleType === "narcotic" && !genuineDetail(context.consignmentNoteRef)) {
        throw new CommandError(409, "Wholesale NDPS supply requires a Rule 52D consignment note reference");
      }
      return {
        kind: "controlled",
        scheduleType: medicine.scheduleType as "schedule_x" | "narcotic",
        channel: "wholesale",
        medicine,
        mappings: [{ prescriptionId: String(sourceDocId), quantity }],
        matchedLicence,
        pharmacist,
        organizationId: effectiveOrgId,
        locationId,
        invoiceId: context.invoiceId,
        challanId: context.challanId,
        dispenseId: context.dispenseId,
        dispensedBy: String(context.dispensedBy),
        dispensedAt,
        signedIndentRef: context.signedIndentRef!.trim(),
        consignmentNoteRef: context.consignmentNoteRef?.trim(),
        buyerLicenceNumber: context.buyerLicenceNumber!.trim(),
        buyerLicenceForm: context.buyerLicenceForm,
        buyerLicenceStateCode: context.buyerLicenceStateCode,
      };
    }

    if (context.externalPrescriptionId) {
      if (!mongoose.isValidObjectId(context.externalPrescriptionId)) throw reviewRequired();
      const row = await readExternalPrescription({ organizationId: effectiveOrgId, locationId }, context.externalPrescriptionId);
      const source = externalPrescriptionDocument(row);
      const allowed = source.lines.find(line => line.medicineId === medicineId);
      if (
        row.status !== "approved" ||
        row.revision !== context.externalPrescriptionRevision ||
        row.validUntil.getTime() < Date.now() ||
        !allowed ||
        quantity > allowed.quantity - allowed.supplied ||
        !reviewedControlledExternalMedicine(medicine) ||
        medicine.dispensingRevision !== allowed.expectedDispensingRevision ||
        medicine.unitDefinition?.version !== allowed.expectedUnitVersion
      ) {
        throw reviewRequired();
      }
      const attachments = await PharmacyPrescriptionAttachment.find({
        organizationId: effectiveOrgId,
        locationId,
        sourceKind: "outside",
        prescriptionId: row._id,
        state: "attached",
      }).select("_id").lean();
      if (!attachments.length) {
        throw new CommandError(409, "Controlled external prescription requires at least one uploaded and retained original prescription copy");
      }
      const attachmentIds = attachments.map(a => String(a._id));
      for (const fileId of attachmentIds) {
        await requireRetainedFile({ organizationId: effectiveOrgId, locationId, actorId: String(context.dispensedBy) } as any, fileId);
      }
      return {
        kind: "controlled",
        scheduleType: medicine.scheduleType as "schedule_x" | "narcotic",
        channel,
        medicine,
        mappings: [{ prescriptionId: context.externalPrescriptionId, quantity }],
        matchedLicence,
        pharmacist,
        organizationId: effectiveOrgId,
        locationId,
        invoiceId: context.invoiceId,
        dispenseId: context.dispenseId,
        dispensedBy: String(context.dispensedBy),
        dispensedAt,
        prescriptionCopyRef: context.prescriptionCopyRef?.trim() || `RX-ATT-${attachmentIds[0].slice(-8).toUpperCase()}`,
        attachmentIds,
        externalPrescriptionId: row._id,
        externalPrescriptionRevision: row.revision,
        patientName: source.patientName,
        patientAddress: source.patientAddress,
        prescriberName: source.prescriberName,
        prescriberRegNo: source.prescriberRegistration,
        prescriberCouncil: source.prescriberCouncil,
        prescriberAddress: source.prescriberAddress,
      };
    }

    if (channel === "retail") {
      throw new CommandError(
        409,
        "Retail Schedule X / NDPS dispensing cannot use walk-in fields alone; use an approved prescription with retained copy evidence",
      );
    }

    // Clinical or hospital IPD path
    if (![context.patientId, context.doctorId].every(id => mongoose.isValidObjectId(id))) {
      throw new CommandError(409, "Clinical/IPD controlled dispensing requires verified patient and prescriber IDs");
    }
    const doctorId = String(context.doctorId);
    const prescriber = await qualifyPharmacyProfessional(effectiveOrgId, locationId, doctorId, "prescriber");
    const doctor = await Doctor.findOneAndUpdate({ userId: doctorId, organizationId: effectiveOrgId, isActive: true, registrationNumber: prescriber.qualification.registrationNumber }, { $inc: { __v: 1 } });
    const patient = await Patient.findOneAndUpdate({ _id: context.patientId, organizationId: effectiveOrgId, deletedAt: null }, { $inc: { __v: 1 } });
    const patientName = patient?.name || (patient?.userId ? (await User.findById(patient.userId).select("name"))?.name : undefined);
    if (!doctor || !patient || !genuineDetail(patientName) || !genuineDetail(patient.address)) throw reviewRequired();

    let encounterId = context.encounterId;
    let clinicalNoteId: unknown;
    const rawMappings = context.prescriptionAllocations || [];
    let mappings: Array<{ prescriptionId: string; medicineId?: string; quantity: number }> = rawMappings;
    if (channel === "clinical") {
      if (!mongoose.isValidObjectId(context.encounterId)) throw reviewRequired();
      const source = await authorizePrescriptionDispense({ organizationId: effectiveOrgId, locationId, actorId: String(context.dispensedBy) }, {
        patientId: String(context.patientId),
        locationId,
        doctorId,
        encounterId: String(context.encounterId),
        items: [{ medicineId, quantity }],
        prescriptionIds: rawMappings.map(rx => rx.prescriptionId),
        prescriptionAllocations: rawMappings,
      });
      if (!source.note || String(source.note.signature?.signerId) !== doctorId || source.prescriptions.some(rx =>
        String(rx.medicineId) !== medicineId || rx.doctorRegistrationNumber !== prescriber.qualification.registrationNumber)) {
        throw reviewRequired();
      }
      encounterId = source.encounterId;
      clinicalNoteId = source.note._id;
      mappings = source.mappings.filter(rx => rx.medicineId === medicineId);
    } else if (!mappings.length) {
      mappings = [{ prescriptionId: String(sourceDocId), quantity }];
    }

    return {
      kind: "controlled",
      scheduleType: medicine.scheduleType as "schedule_x" | "narcotic",
      channel,
      medicine,
      mappings,
      matchedLicence,
      pharmacist,
      organizationId: effectiveOrgId,
      locationId,
      invoiceId: context.invoiceId,
      dispenseId: context.dispenseId,
      dispensedBy: String(context.dispensedBy),
      dispensedAt,
      encounterId,
      clinicalNoteId,
      patientId: patient._id,
      patientName,
      patientAddress: patient.address,
      prescriberName: prescriber.person.name,
      prescriberRegNo: prescriber.qualification.registrationNumber,
      prescriberCouncil: prescriber.qualification.council,
      prescriberAddress: prescriber.qualification.address,
      prescriptionCopyRef: context.prescriptionCopyRef?.trim() || (clinicalNoteId ? `EMR-${String(clinicalNoteId).slice(-8).toUpperCase()}` : undefined),
    };
  }

  if (medicine.scheduleType === "general") {
    // Shared/terminology-adopted medicines must never enter clinical supply without explicit branch classification review.
    if (((medicine as any).globalProductId || (medicine as any).catalogueSource?.provider) &&
        (!medicine.dispensingReview?.confirmedAt || !medicine.dispensingReview?.confirmedBy || (medicine.dispensingRevision || 0) < 1)) {
      throw reviewRequired();
    }
    return null;
  }
  if (medicine.scheduleType === "otc" || medicine.scheduleType === "schedule_g") {
    const review = medicine.dispensingReview;
    if (!review || review.scheduleType !== medicine.scheduleType || !review.confirmedAt || !review.confirmedBy || !genuineDetail(review.reviewReference) || !Number.isSafeInteger(medicine.dispensingRevision) || medicine.dispensingRevision! < 1) {
      throw reviewRequired();
    }
    return null;
  }
  if (!(mongoose as any).transactionAsyncLocalStorage?.getStore()?.session?.inTransaction()) throw reviewRequired();
  if (context?.wholesaleSale) {
    const sourceDocId = context.invoiceId ?? context.challanId;
    if (![context.organizationId, sourceDocId, context.dispenseId, context.dispensedBy].every(id => mongoose.isValidObjectId(id)) || !context.dispensedAt || !Number.isFinite(context.dispensedAt.getTime())) throw reviewRequired();
    const review = medicine.dispensingReview;
    if (!review || review.scheduleType !== medicine.scheduleType || !review.confirmedAt || !review.confirmedBy || !genuineDetail(review.reviewReference) || !Number.isSafeInteger(medicine.dispensingRevision) || medicine.dispensingRevision! < 1 ||
        !await Location.exists({ _id: locationId, organizationId: String(context.organizationId), isActive: true })) {
      throw reviewRequired();
    }
    return null;
  }

  const sellerLicenceMeta = sellerCheck.scheduleKExempt
    ? { sellerLicenceForm: "Schedule K Item 5", sellerLicenceNumber: taxProfile.medicalPractitionerRegNo || "Schedule K" }
    : sellerCheck.matchedLicence
      ? { sellerLicenceForm: sellerCheck.matchedLicence.formType, sellerLicenceNumber: sellerCheck.matchedLicence.number }
      : {};
  const hYears = medicine.scheduleType === "schedule_h1" ? 3 : 2;

  if (context?.externalPrescriptionId) {
    const sourceDocId = context.invoiceId ?? context.shipmentId;
    if (![context.organizationId, sourceDocId, context.dispenseId, context.dispensedBy, context.externalPrescriptionId].every(id => mongoose.isValidObjectId(id)) || !context.dispensedAt || !Number.isFinite(context.dispensedAt.getTime())) throw reviewRequired();
    const organizationId = String(context.organizationId), actorId = String(context.dispensedBy);
    const row = await readExternalPrescription({ organizationId, locationId }, context.externalPrescriptionId), source = externalPrescriptionDocument(row);
    const allowed = source.lines.find(line => line.medicineId === medicineId);
    if (row.status !== "approved" || row.revision !== context.externalPrescriptionRevision || row.validUntil.getTime() < Date.now() || !allowed || quantity > allowed.quantity - allowed.supplied ||
      !reviewedExternalMedicine(medicine) || medicine.dispensingRevision !== allowed.expectedDispensingRevision || medicine.unitDefinition?.version !== allowed.expectedUnitVersion || !await Location.exists({ _id: locationId, organizationId, isActive: true })) throw reviewRequired();
    const pharmacist = await qualifyPharmacyProfessional(organizationId, locationId, actorId, "pharmacist");
    const attachments = await PharmacyPrescriptionAttachment.find({
      organizationId,
      locationId,
      sourceKind: "outside",
      prescriptionId: row._id,
      state: "attached",
    }).select("_id").lean();
    return {
      kind: "h_h1",
      medicine,
      mappings: [{ prescriptionId: context.externalPrescriptionId, quantity }],
      attachmentIds: attachments.map(a => String(a._id)),
      minimumRetentionYears: hYears,
      common: {
        recordVersion: 2, externalPrescriptionId: row._id, externalPrescriptionRevision: row.revision,
        organizationId, locationId, medicineId, medicineName: medicine.name, genericName: medicine.genericName, manufacturer: medicine.manufacturer || undefined,
        scheduleType: medicine.scheduleType, classificationReviewReference: medicine.dispensingReview!.reviewReference!,
        patientName: source.patientName, patientAddress: source.patientAddress, patientPhone: source.patientPhone,
        doctorName: source.prescriberName, doctorAddress: source.prescriberAddress, doctorRegNumber: source.prescriberRegistration, doctorCouncil: source.prescriberCouncil,
        doctorReviewReference: source.prescriberReviewReference, doctorReviewRevision: 1,
        dispensedBy: actorId, dispensedByName: pharmacist.person.name, pharmacistRegNumber: pharmacist.qualification.registrationNumber,
        pharmacistCouncil: pharmacist.qualification.council, pharmacistReviewReference: pharmacist.qualification.reviewReference, pharmacistReviewRevision: pharmacist.qualification.revision,
        ...(context.invoiceId ? { invoiceId: context.invoiceId } : {}), ...(context.shipmentId ? { shipmentId: context.shipmentId } : {}), dispenseId: context.dispenseId, dispensedAt: context.dispensedAt, signatureMode: "reviewed_electronic_record",
        ...sellerLicenceMeta,
      },
    };
  }
  if (!context || ![context.organizationId, context.patientId, context.doctorId, context.encounterId, context.invoiceId, context.dispenseId, context.dispensedBy].every(id => mongoose.isValidObjectId(id)) ||
      !context.dispensedAt || !Number.isFinite(context.dispensedAt.getTime())) throw reviewRequired();
  const review = medicine.dispensingReview;
  if (!review || review.scheduleType !== medicine.scheduleType || !review.confirmedAt || !review.confirmedBy || !genuineDetail(review.reviewReference) || !Number.isSafeInteger(medicine.dispensingRevision) || medicine.dispensingRevision! < 1) throw reviewRequired();
  const organizationId = String(context.organizationId), actorId = String(context.dispensedBy), doctorId = String(context.doctorId);
  if (!await Location.exists({ _id: locationId, organizationId, isActive: true })) throw reviewRequired();
  const pharmacist = await qualifyPharmacyProfessional(organizationId, locationId, actorId, "pharmacist"), prescriber = await qualifyPharmacyProfessional(organizationId, locationId, doctorId, "prescriber");
  const doctor = await Doctor.findOneAndUpdate({ userId: doctorId, organizationId, isActive: true, registrationNumber: prescriber.qualification.registrationNumber }, { $inc: { __v: 1 } });
  const patient = await Patient.findOneAndUpdate({ _id: context.patientId, organizationId, deletedAt: null }, { $inc: { __v: 1 } });
  const patientName = patient?.name || (patient?.userId ? (await User.findById(patient.userId).select("name"))?.name : undefined);
  if (!doctor || !patient || !genuineDetail(patientName) || !genuineDetail(patient.address)) throw reviewRequired();
  const mappings = context.prescriptionAllocations || [];
  const source = await authorizePrescriptionDispense({ organizationId, locationId, actorId }, {
    patientId: String(context.patientId), locationId, doctorId, encounterId: String(context.encounterId),
    items: [{ medicineId, quantity }], prescriptionIds: mappings.map(rx => rx.prescriptionId), prescriptionAllocations: mappings,
  });
  if (!source.note || String(source.note.signature?.signerId) !== doctorId || source.prescriptions.some(rx =>
    String(rx.medicineId) !== medicineId || rx.doctorRegistrationNumber !== prescriber.qualification.registrationNumber)) throw reviewRequired();
  const clinicalAttachments = await PharmacyPrescriptionAttachment.find({
    organizationId,
    locationId,
    sourceKind: "clinic",
    prescriptionId: { $in: mappings.map(rx => rx.prescriptionId) },
    state: "attached",
  }).select("_id").lean();
  return {
    kind: "h_h1",
    medicine,
    mappings,
    attachmentIds: clinicalAttachments.map(a => String(a._id)),
    minimumRetentionYears: hYears,
    common: {
      recordVersion: 1, organizationId, locationId, medicineId, medicineName: medicine.name, genericName: medicine.genericName,
      manufacturer: medicine.manufacturer || undefined, scheduleType: medicine.scheduleType, classificationReviewReference: review.reviewReference,
      patientId: patient._id, patientName, patientAddress: patient.address, patientPhone: patient.phone || undefined,
      doctorId, doctorName: prescriber.person.name, doctorAddress: prescriber.qualification.address,
      doctorRegNumber: prescriber.qualification.registrationNumber, doctorCouncil: prescriber.qualification.council,
      doctorReviewReference: prescriber.qualification.reviewReference, doctorReviewRevision: prescriber.qualification.revision,
      dispensedBy: actorId, dispensedByName: pharmacist.person.name, pharmacistRegNumber: pharmacist.qualification.registrationNumber,
      pharmacistCouncil: pharmacist.qualification.council, pharmacistReviewReference: pharmacist.qualification.reviewReference,
      pharmacistReviewRevision: pharmacist.qualification.revision, encounterId: source.encounterId,
      clinicalNoteId: source.note._id, invoiceId: context.invoiceId, dispenseId: context.dispenseId,
      dispensedAt: context.dispensedAt, signatureMode: "reviewed_electronic_record",
      ...sellerLicenceMeta,
    },
  };
}

export async function recordRestrictedSupply(
  prepared: PreparedRestrictedSupply,
  lots: Array<{ batchId?: string; batchNumber: string; expiryDate?: Date; quantity: number }>,
) {
  if (!prepared) return;
  const session = (mongoose as any).transactionAsyncLocalStorage?.getStore()?.session as mongoose.ClientSession | undefined;
  if (!session?.inTransaction()) throw reviewRequired();

  if (prepared.kind === "controlled") {
    const remaining = prepared.mappings.map(rx => ({ ...rx }));
    const retentionUntil = addUtcYears(prepared.dispensedAt, 2);
    for (const lot of lots) {
      if (!genuineDetail(lot.batchNumber) || !lot.expiryDate || !Number.isFinite(new Date(lot.expiryDate).getTime())) throw reviewRequired();
      let quantity = lot.quantity;
      for (const rx of remaining) {
        const supplied = Math.min(quantity, rx.quantity);
        if (!supplied) continue;
        const base = {
          organizationId: prepared.organizationId,
          locationId: prepared.locationId,
          channel: prepared.channel,
          medicineId: prepared.medicine._id,
          medicineName: prepared.medicine.name,
          genericName: prepared.medicine.genericName,
          batchId: lot.batchId,
          batchKey: lot.batchId || "aggregate",
          batchNumber: lot.batchNumber,
          expiryDate: lot.expiryDate,
          quantityDispensed: supplied,
          vaultCustodyVerified: true,
          ...(prepared.invoiceId ? { invoiceId: prepared.invoiceId } : {}),
          ...(prepared.dispenseId ? { dispenseId: prepared.dispenseId } : {}),
          ...(prepared.challanId ? { challanId: prepared.challanId } : {}),
          ...(prepared.externalPrescriptionId ? { externalPrescriptionId: prepared.externalPrescriptionId, externalPrescriptionRevision: prepared.externalPrescriptionRevision } : {}),
          ...(prepared.channel === "clinical" ? { prescriptionId: rx.prescriptionId, encounterId: prepared.encounterId, clinicalNoteId: prepared.clinicalNoteId } : {}),
          ...(prepared.patientId ? { patientId: prepared.patientId } : {}),
          ...(prepared.patientName ? { patientName: prepared.patientName } : {}),
          ...(prepared.patientAddress ? { patientAddress: prepared.patientAddress } : {}),
          ...(prepared.prescriberName ? { prescriberName: prepared.prescriberName } : {}),
          ...(prepared.prescriberRegNo ? { prescriberRegNo: prepared.prescriberRegNo } : {}),
          ...(prepared.prescriberCouncil ? { prescriberCouncil: prepared.prescriberCouncil } : {}),
          pharmacistId: prepared.pharmacist.person._id,
          pharmacistName: prepared.pharmacist.person.name,
          pharmacistRegNumber: prepared.pharmacist.qualification.registrationNumber,
          pharmacistCouncil: prepared.pharmacist.qualification.council,
          pharmacistReviewReference: prepared.pharmacist.qualification.reviewReference,
          pharmacistReviewRevision: prepared.pharmacist.qualification.revision,
          ...(prepared.prescriptionCopyRef ? { prescriptionCopyRef: prepared.prescriptionCopyRef } : {}),
          ...(prepared.attachmentIds?.length ? { retainedRxAttachmentIds: prepared.attachmentIds } : {}),
          ...(prepared.signedIndentRef ? { signedIndentRef: prepared.signedIndentRef } : {}),
          ...(prepared.buyerLicenceNumber ? { buyerLicenceNumber: prepared.buyerLicenceNumber } : {}),
          ...(prepared.buyerLicenceForm ? { buyerLicenceForm: prepared.buyerLicenceForm } : {}),
          dispensedBy: prepared.dispensedBy,
          dispensedAt: prepared.dispensedAt,
          retentionUntil,
        };
        if (prepared.scheduleType === "schedule_x") {
          await createWithSession(
            PharmacyScheduleXRecord,
            {
              ...base,
              manufacturer: prepared.medicine.manufacturer || undefined,
              prescriberAddress: prepared.prescriberAddress,
              scheduleType: "schedule_x",
              sellerLicenceForm: prepared.matchedLicence.formType as "20F" | "20G",
              sellerLicenceNumber: prepared.matchedLicence.number,
            },
            session,
          );
        } else {
          const ndpsAuthorityMode =
            prepared.matchedLicence.formType === "ndps_dealer"
              ? "licensed_dealer"
              : prepared.matchedLicence.formType === "ndps_rmi"
                ? "recognized_medical_institution"
                : "licensed_chemist";
          await createWithSession(
            PharmacyNdpsRecord,
            {
              ...base,
              ndpsAuthorityMode,
              ndpsLicenceForm: prepared.matchedLicence.formType as "ndps_chemist" | "ndps_dealer" | "ndps_rmi",
              ndpsLicenceNumber: prepared.matchedLicence.number,
              ...(prepared.consignmentNoteRef ? { consignmentNoteRef: prepared.consignmentNoteRef } : {}),
              ...(prepared.buyerLicenceStateCode ? { buyerLicenceStateCode: prepared.buyerLicenceStateCode } : {}),
              form3ERef: `3E-${String(prepared.dispenseId || prepared.invoiceId || prepared.challanId).slice(-8).toUpperCase()}`,
            },
            session,
          );
        }
        rx.quantity -= supplied;
        quantity -= supplied;
      }
      if (quantity) throw reviewRequired();
    }
    if (remaining.some(rx => rx.quantity)) throw reviewRequired();
    if (prepared.attachmentIds?.length) {
      await enforceStatutoryRetentionFloor(
        { organizationId: prepared.organizationId, locationId: prepared.locationId },
        prepared.attachmentIds,
        2,
        prepared.dispensedAt,
        session,
      );
    }
    return;
  }

  const remaining = prepared.mappings.map(rx => ({ ...rx }));
  for (const lot of lots) {
    if (!genuineDetail(lot.batchNumber) || !lot.expiryDate || !Number.isFinite(new Date(lot.expiryDate).getTime())) throw reviewRequired();
    let quantity = lot.quantity;
    for (const rx of remaining) {
      const supplied = Math.min(quantity, rx.quantity);
      if (!supplied) continue;
      await createWithSession(
        ScheduleH1Register,
        {
          ...prepared.common,
          batchId: lot.batchId,
          batchKey: lot.batchId || "aggregate",
          batchNumber: lot.batchNumber,
          expiryDate: lot.expiryDate,
          quantityDispensed: supplied,
          ...(prepared.common.recordVersion === 1 ? { prescriptionId: rx.prescriptionId } : {}),
        },
        session,
      );
      rx.quantity -= supplied; quantity -= supplied;
    }
    if (quantity) throw reviewRequired();
  }
  if (remaining.some(rx => rx.quantity)) throw reviewRequired();
  if (prepared.attachmentIds?.length && prepared.minimumRetentionYears) {
    await enforceStatutoryRetentionFloor(
      { organizationId: String(prepared.common.organizationId), locationId: String(prepared.common.locationId) },
      prepared.attachmentIds,
      prepared.minimumRetentionYears,
      prepared.common.dispensedAt || new Date(),
      session,
    );
  }
}

/** Legacy rows stay intact and visible; missing facts are never reconstructed. */
export function registerEvidenceStatus(entry: any) {
  const missing = ["patientName", "patientAddress", "doctorName", "doctorAddress", "doctorRegNumber", "dispensedByName", "pharmacistRegNumber", "batchNumber"].filter(field => !genuineDetail(entry[field]));
  const source = entry.recordVersion === 2 ? entry.externalPrescriptionId && Number.isSafeInteger(entry.externalPrescriptionRevision) && entry.externalPrescriptionRevision > 0 : entry.recordVersion === 1 && entry.prescriptionId && entry.clinicalNoteId && entry.doctorId;
  if (!source || !entry.dispenseId || !(entry.invoiceId || entry.shipmentId) || !entry.dispensedBy) missing.push("captured_supply_evidence");
  return { ...entry, registerKind: entry.scheduleType === "schedule_h" ? "prescription" : entry.scheduleType, requiresReview: missing.length > 0, missingEvidence: missing };
}

export function controlledRegisterEvidenceStatus(entry: any, scheduleType: "schedule_x" | "narcotic") {
  const missing = ["pharmacistName", "pharmacistRegNumber", "batchNumber"].filter(field => !genuineDetail(entry?.[field]));
  if (entry?.vaultCustodyVerified !== true) missing.push("vaultCustodyVerified");
  if (scheduleType === "schedule_x") {
    if (!genuineDetail(entry?.sellerLicenceForm) || !genuineDetail(entry?.sellerLicenceNumber)) missing.push("sellerLicenceNumber");
  } else {
    if (!genuineDetail(entry?.ndpsAuthorityMode) || !genuineDetail(entry?.ndpsLicenceNumber)) missing.push("ndpsLicenceNumber");
    if (!genuineDetail(entry?.form3ERef)) missing.push("form3ERef");
  }
  if (entry?.channel === "wholesale") {
    if (!genuineDetail(entry?.buyerLicenceNumber) || !genuineDetail(entry?.buyerLicenceForm)) missing.push("buyerLicenceNumber");
    if (!genuineDetail(entry?.signedIndentRef)) missing.push("signedIndentRef");
    if (scheduleType === "narcotic" && !genuineDetail(entry?.consignmentNoteRef)) missing.push("consignmentNoteRef");
  } else {
    if (!genuineDetail(entry?.patientName)) missing.push("patientName");
    if (!genuineDetail(entry?.prescriberName)) missing.push("prescriberName");
    if (!genuineDetail(entry?.prescriberRegNo)) missing.push("prescriberRegNo");
    const hasRxLink = Boolean(
      entry?.externalPrescriptionId ||
      entry?.prescriptionId ||
      genuineDetail(entry?.prescriptionCopyRef) ||
      (Array.isArray(entry?.retainedRxAttachmentIds) && entry.retainedRxAttachmentIds.length > 0),
    );
    if (!hasRxLink || !(entry?.invoiceId || entry?.dispenseId)) missing.push("captured_supply_evidence");
  }
  return {
    ...entry,
    scheduleType,
    requiresReview: missing.length > 0,
    missingEvidence: missing,
  };
}
