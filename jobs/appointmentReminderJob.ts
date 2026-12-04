import type { Types } from 'mongoose';
import { Appointment } from '../models/Appointment.ts';
import { Doctor } from '../models/Doctor.ts';
import { Location } from '../models/Location.ts';
import { Organization } from '../models/Organization.ts';
import { OutboundMessage } from '../models/OutboundMessage.ts';
import { User } from '../models/User.ts';
import { enqueueCommunicationTemplate } from '../services/CommunicationOutbox.ts';
import { CommunicationPolicyError, patientCommunicationPolicy } from '../services/PatientCommunicationPolicy.ts';
import { appointmentReminderWindow } from '../utilities/appointmentReminderWindow.ts';
import { COUNTRY_SETTINGS, isCountryCode, isIanaTimezone } from '../utilities/countrySettings.ts';
import { WorkerLoop } from '../utilities/workerLoop.ts';

const batchSize = 50;
const loop = new WorkerLoop();
interface ReminderCursor { appointmentTime: Date; _id: Types.ObjectId }
let cursor: ReminderCursor | undefined;

export async function runAppointmentReminderBatch(after?: ReminderCursor) {
  const window = appointmentReminderWindow(new Date());
  const organizations = await Organization.find({
    isActive: true,
    status: 'active',
    'whatsappConfig.mode': { $ne: 'disabled' },
    'whatsappConfig.notifications.sendAppointmentReminder': true,
  }).select('timezone countryCode').lean();
  const organizationsById = new Map(organizations.map(org => [String(org._id), org]));
  if (!organizations.length) return { processed: 0 };

  const appointments = await Appointment.find({
    organizationId: { $in: organizations.map(org => org._id) },
    status: 'confirmed',
    bookingMode: 'time_slot',
    appointmentTime: { $gt: window.after, $lte: window.through },
    ...(after ? { $or: [
      { appointmentTime: { $gt: after.appointmentTime } },
      { appointmentTime: after.appointmentTime, _id: { $gt: after._id } },
    ] } : {}),
  }).sort({ appointmentTime: 1, _id: 1 }).select('organizationId locationId doctorId patientId appointmentTime communicationRevision').limit(batchSize).lean();

  for (const appointment of appointments) {
    const organizationId = String(appointment.organizationId);
    const appointmentId = String(appointment._id);
    const locationId = String(appointment.locationId);
    const appointmentTime = appointment.appointmentTime.toISOString();
    const idempotencyKey = `whatsapp:appointment-reminder:${organizationId}:${appointmentId}:${appointmentTime}`;
    if (await OutboundMessage.exists({ idempotencyKey, 'payload.organizationId': organizationId })) continue;
    try {
      const decision = await patientCommunicationPolicy({
        organizationId, locationId, appointmentId,
        patientId: String(appointment.patientId),
        appointmentStatus: 'confirmed',
        appointmentTime,
        appointmentDoctorId: String(appointment.doctorId),
        communicationRevision: appointment.communicationRevision || 0,
        communicationAction: 'appointment_reminder',
        automated: true,
      }, 'whatsapp');
      const [location, profile] = await Promise.all([
        Location.findOne({ _id: locationId, organizationId, isActive: true }).select('name timezone').lean(),
        Doctor.findOne({ organizationId, isActive: true, $or: [{ _id: appointment.doctorId }, { userId: appointment.doctorId }] }).select('userId').lean(),
      ]);
      if (!location || !profile) continue;
      const clinician = await User.findOne({ _id: profile.userId, isActive: true }).select('name').lean();
      if (!clinician) continue;
      const org = organizationsById.get(organizationId)!;
      const country = org.countryCode || 'IN';
      const defaultZone = isCountryCode(country) ? COUNTRY_SETTINGS[country].defaultTimezone : null;
      const timeZone = [location.timezone, org.timezone, defaultZone].find(isIanaTimezone);
      if (!timeZone) {
        // Without a reliable timezone, avoid sending a misleading appointment time.
        console.warn('[Appointment reminders] Scheduling skipped because the workspace timezone is unavailable');
        continue;
      }
      const time = appointment.appointmentTime.toLocaleString('en-US', { timeZone, dateStyle: 'medium', timeStyle: 'short' });
      const patientName = decision.patient?.name || 'Patient';
      await enqueueCommunicationTemplate({
        organizationId, appointmentId, idempotencyKey, channel: 'whatsapp', templateId: 'APPOINTMENT_REMINDER',
        phone: decision.recipient, patientName, communicationContext: decision.context,
        variables: { patientName, locationName: location.name, doctorName: clinician.name, appointmentTime: time },
      });
    } catch (error) {
      if (!(error instanceof CommunicationPolicyError)) throw error;
    }
  }
  const last = appointments.at(-1);
  return { processed: appointments.length, nextCursor: last && appointments.length === batchSize ? { appointmentTime: last.appointmentTime, _id: last._id } : undefined };
}

export function startAppointmentReminderJob(intervalMs = 60_000) {
  loop.start(async () => {
    const result = await runAppointmentReminderBatch(cursor);
    cursor = result.nextCursor;
    return result;
  }, intervalMs);
}
export const stopAppointmentReminderJob = () => loop.stop();
export const appointmentReminderProgress = () => loop.progress();
