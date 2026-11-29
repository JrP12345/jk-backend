import mongoose from "mongoose";
import { Medicine } from "../models/Medicine.ts";
import { Location } from "../models/Location.ts";
import { Patient } from "../models/Patient.ts";
import { User } from "../models/User.ts";
import { Doctor } from "../models/Doctor.ts";
import { ScheduleH1Register } from "../models/ScheduleH1Register.ts";
import { PharmacyTaxProfile } from "../models/PharmacyTaxProfile.ts";
import { PharmacyScheduleXRecord } from "../models/PharmacyScheduleXRecord.ts";
import { CommandError } from "./CommandReceiptService.ts";
import { authorizePrescriptionDispense } from "./PrescriptionDispenseAuthority.ts";
import { genuineDetail } from "../utilities/pharmacyEvidence.ts";
import { validateSellerLicences } from "../utilities/pharmacyLicences.ts";
import { getLocationTimezone, locationDateKey } from "../utilities/locationTime.ts";
import { evaluateSpecialtyDispenseRules } from "../utilities/pharmacySpecialty.ts";
import { qualifyPharmacyProfessional } from "./PharmacyPharmacistAuthority.ts";
import { readExternalPrescription, externalPrescriptionDocument, reviewedExternalMedicine } from "./PharmacyExternalPrescriptionService.ts";

export interface RestrictedSupplyContext {
  organizationId?: string | mongoose.Types.ObjectId;
  patientId?: string | mongoose.Types.ObjectId;
  doctorId?: string | mongoose.Types.ObjectId;
  encounterId?: string | mongoose.Types.ObjectId;
  invoiceId?: string | mongoose.Types.ObjectId;
  challanId?: string | mongoose.Types.ObjectId;
  dispenseId?: string | mongoose.Types.ObjectId;
  dispensedBy?: string | mongoose.Types.ObjectId;
  dispensedAt?: Date;
  externalPrescriptionId?: string;
  externalPrescriptionRevision?: number;
  wholesaleSale?: boolean;
  movementKind?: "dispense" | "challan_out";
  vaultCustodyVerified?: boolean;
  prescriptionCopyRef?: string;
  prescriberName?: string;
  prescriberRegNo?: string;
  signedIndentRef?: string;
  buyerLicenceNumber?: string;
  prescriptionAllocations?: import("./PharmacyOperationService.ts").PrescriptionAllocation[];
}
const reviewRequired = () => new CommandError(409, "Restricted supply requires reviewed classification, current professionals and complete signed prescription/recipient details");

/** Runs before any stock delta, within the allocator's transaction. Never trusts display strings from its caller. */
export async function prepareRestrictedSupply(medicineId: string, locationId: string, quantity: number, context?: RestrictedSupplyContext) {
  const medicine = await Medicine.findOne({ _id: medicineId, locationId, deletedAt: null }).lean();
  if (!medicine || !["general", "schedule_h", "schedule_h1", "schedule_x", "narcotic"].includes(medicine.scheduleType || "")) throw reviewRequired();

  const specialtyCheck = evaluateSpecialtyDispenseRules((medicine as any).specialtyProfile);
  if (specialtyCheck.blockedReason) {
    throw new CommandError(409, specialtyCheck.blockedReason);
  }

  const taxProfile = context?.organizationId
    ? await PharmacyTaxProfile.findOne({ organizationId: context.organizationId, locationId }).select("drugLicences").lean()
    : null;
  if (taxProfile?.drugLicences?.length) {
    const todayKey = locationDateKey(new Date(), await getLocationTimezone(locationId));
    validateSellerLicences(taxProfile, todayKey, {
      isWholesale: Boolean(context?.wholesaleSale),
      scheduleType: medicine.scheduleType,
    });
  }

  if (["schedule_x", "narcotic"].includes(medicine.scheduleType)) {
    if (
      !context?.vaultCustodyVerified ||
      !(mongoose as any).transactionAsyncLocalStorage?.getStore()?.session?.inTransaction()
    ) {
      throw new CommandError(409, "Schedule X / narcotic supply requires verified double-lock vault custody in an active transaction");
    }
    const sourceDocId = context.invoiceId ?? context.challanId ?? context.dispenseId;
    if (!context.organizationId || !sourceDocId || !context.dispensedBy) {
      throw new CommandError(409, "Schedule X / narcotic supply requires organization, document, and pharmacist/actor context");
    }
    if (context.wholesaleSale) {
      if (!genuineDetail(context.signedIndentRef) || !genuineDetail(context.buyerLicenceNumber)) {
        throw new CommandError(409, "Wholesale Schedule X supply requires signed indent reference and buyer Form 20F/20G licence");
      }
    } else if (!genuineDetail(context.prescriptionCopyRef)) {
      throw new CommandError(409, "Retail Schedule X supply requires duplicate prescription copy reference (Rule 65(9))");
    }
    const now = context.dispensedAt || new Date();
    const retentionUntil = new Date(now.getTime() + 731 * 24 * 60 * 60 * 1000);
    const session = (mongoose as any).transactionAsyncLocalStorage.getStore().session as mongoose.ClientSession;
    await PharmacyScheduleXRecord.create(
      [
        {
          organizationId: context.organizationId,
          locationId,
          channel: context.wholesaleSale ? "wholesale" : "retail",
          sourceDocumentId: sourceDocId,
          medicineId: medicine._id,
          medicineName: medicine.name,
          scheduleType: medicine.scheduleType as "schedule_x" | "narcotic",
          quantity,
          vaultCustodyVerified: true,
          ...(context.prescriptionCopyRef ? { prescriptionCopyRef: context.prescriptionCopyRef } : {}),
          ...(context.prescriberName ? { prescriberName: context.prescriberName } : {}),
          ...(context.prescriberRegNo ? { prescriberRegNo: context.prescriberRegNo } : {}),
          ...(context.signedIndentRef ? { signedIndentRef: context.signedIndentRef } : {}),
          ...(context.buyerLicenceNumber ? { buyerLicenceNumber: context.buyerLicenceNumber } : {}),
          serialNumber: `SX-${String(sourceDocId).slice(-8)}-${String(medicine._id).slice(-6)}`,
          retentionUntil,
          actorId: context.dispensedBy,
        },
      ],
      { session },
    );
    return null;
  }
  if (medicine.scheduleType === "general") return null;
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
  if (context?.externalPrescriptionId) {
    if (![context.organizationId, context.invoiceId, context.dispenseId, context.dispensedBy, context.externalPrescriptionId].every(id => mongoose.isValidObjectId(id)) || !context.dispensedAt || !Number.isFinite(context.dispensedAt.getTime())) throw reviewRequired();
    const organizationId = String(context.organizationId), actorId = String(context.dispensedBy);
    const row = await readExternalPrescription({ organizationId, locationId }, context.externalPrescriptionId), source = externalPrescriptionDocument(row);
    const allowed = source.lines.find(line => line.medicineId === medicineId);
    if (row.status !== "approved" || row.revision !== context.externalPrescriptionRevision || row.validUntil.getTime() < Date.now() || !allowed || quantity > allowed.quantity - allowed.supplied ||
      !reviewedExternalMedicine(medicine) || medicine.dispensingRevision !== allowed.expectedDispensingRevision || medicine.unitDefinition?.version !== allowed.expectedUnitVersion || !await Location.exists({ _id: locationId, organizationId, isActive: true })) throw reviewRequired();
    const pharmacist = await qualifyPharmacyProfessional(organizationId, locationId, actorId, "pharmacist");
    return { medicine, mappings: [{ prescriptionId: context.externalPrescriptionId, quantity }], common: {
      recordVersion: 2, externalPrescriptionId: row._id, externalPrescriptionRevision: row.revision,
      organizationId, locationId, medicineId, medicineName: medicine.name, genericName: medicine.genericName, manufacturer: medicine.manufacturer || undefined,
      scheduleType: medicine.scheduleType, classificationReviewReference: medicine.dispensingReview!.reviewReference!,
      patientName: source.patientName, patientAddress: source.patientAddress, patientPhone: source.patientPhone,
      doctorName: source.prescriberName, doctorAddress: source.prescriberAddress, doctorRegNumber: source.prescriberRegistration, doctorCouncil: source.prescriberCouncil,
      doctorReviewReference: source.prescriberReviewReference, doctorReviewRevision: 1,
      dispensedBy: actorId, dispensedByName: pharmacist.person.name, pharmacistRegNumber: pharmacist.qualification.registrationNumber,
      pharmacistCouncil: pharmacist.qualification.council, pharmacistReviewReference: pharmacist.qualification.reviewReference, pharmacistReviewRevision: pharmacist.qualification.revision,
      invoiceId: context.invoiceId, dispenseId: context.dispenseId, dispensedAt: context.dispensedAt, signatureMode: "reviewed_electronic_record",
    } };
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
  // Focused completion without a signed prescription record cannot establish restricted-drug evidence.
  if (!source.note || String(source.note.signature?.signerId) !== doctorId || source.prescriptions.some(rx =>
    String(rx.medicineId) !== medicineId || rx.doctorRegistrationNumber !== prescriber.qualification.registrationNumber)) throw reviewRequired();
  return { medicine, mappings, common: {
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
  } };
}

export async function recordRestrictedSupply(prepared: Awaited<ReturnType<typeof prepareRestrictedSupply>>,
  lots: Array<{ batchId?: string; batchNumber: string; expiryDate?: Date; quantity: number }>) {
  if (!prepared) return;
  if (!(mongoose as any).transactionAsyncLocalStorage?.getStore()?.session?.inTransaction()) throw reviewRequired();
  const remaining = prepared.mappings.map(rx => ({ ...rx }));
  for (const lot of lots) {
    if (!genuineDetail(lot.batchNumber) || !lot.expiryDate || !Number.isFinite(new Date(lot.expiryDate).getTime())) throw reviewRequired();
    let quantity = lot.quantity;
    for (const rx of remaining) {
      const supplied = Math.min(quantity, rx.quantity);
      if (!supplied) continue;
      await ScheduleH1Register.create({ ...prepared.common, batchId: lot.batchId, batchKey: lot.batchId || "aggregate", batchNumber: lot.batchNumber,
        expiryDate: lot.expiryDate, quantityDispensed: supplied, ...(prepared.common.recordVersion === 1 ? { prescriptionId: rx.prescriptionId } : {}) });
      rx.quantity -= supplied; quantity -= supplied;
    }
    if (quantity) throw reviewRequired();
  }
  if (remaining.some(rx => rx.quantity)) throw reviewRequired();
}

/** Legacy rows stay intact and visible; missing facts are never reconstructed. */
export function registerEvidenceStatus(entry: any) {
  const missing = ["patientName", "patientAddress", "doctorName", "doctorAddress", "doctorRegNumber", "dispensedByName", "pharmacistRegNumber", "batchNumber"].filter(field => !genuineDetail(entry[field]));
  const source = entry.recordVersion === 2 ? entry.externalPrescriptionId && Number.isSafeInteger(entry.externalPrescriptionRevision) && entry.externalPrescriptionRevision > 0 : entry.recordVersion === 1 && entry.prescriptionId && entry.clinicalNoteId && entry.doctorId;
  if (!source || !entry.dispenseId || !entry.invoiceId || !entry.dispensedBy) missing.push("captured_supply_evidence");
  return { ...entry, registerKind: entry.scheduleType === "schedule_h" ? "prescription" : entry.scheduleType, requiresReview: missing.length > 0, missingEvidence: missing };
}
