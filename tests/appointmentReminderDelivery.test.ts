import { Types } from 'mongoose';
import { describe, expect, it } from 'vitest';
import { runAppointmentReminderBatch } from '../jobs/appointmentReminderJob.ts';
import { Appointment } from '../models/Appointment.ts';
import { Location } from '../models/Location.ts';
import { Organization } from '../models/Organization.ts';
import { OrgMember } from '../models/OrgMember.ts';
import { OutboundMessage } from '../models/OutboundMessage.ts';
import { Patient } from '../models/Patient.ts';
import { Subscription } from '../models/Subscription.ts';
import { User } from '../models/User.ts';
import { readCommunicationTemplate } from '../services/CommunicationOutbox.ts';
import { patientCommunicationPolicy } from '../services/PatientCommunicationPolicy.ts';
import { patientCommunicationFixture } from './helpers/patientCommunicationFixture.ts';

const hour = 60 * 60 * 1000;

async function tenant(phone: string) {
  const org = await Organization.create({ name: 'Appointment reminder clinic', city: 'Mumbai', timezone: 'Asia/Kolkata' });
  const admin = await User.create({ name: 'Reminder administrator', email: `${org.id}@example.test`, role: 'admin' });
  await OrgMember.create({ userId: admin.id, organizationId: org.id, role: 'admin' });
  const periodEnd = new Date(Date.now() + 240 * hour);
  await Subscription.create({ organizationId: org.id, planId: new Types.ObjectId(), status: 'active', trialEndsAt: periodEnd, currentPeriodEnd: periodEnd });
  const fixture = await patientCommunicationFixture(org.id, phone);
  await Appointment.updateOne({ _id: fixture.appointment.id }, { bookingMode: 'time_slot', appointmentTime: new Date(Date.now() + 23.5 * hour) });
  return { org, ...fixture };
}

const reminderFilter = (organizationId: string) => ({ 'payload.organizationId': organizationId, 'payload.templateId': 'APPOINTMENT_REMINDER' });
const enableReminders = (organizationId: string, enabled: boolean) => Organization.updateOne({ _id: organizationId }, {
  'whatsappConfig.notifications.sendAppointmentReminder': enabled,
});

describe('Appointment WhatsApp reminders', () => {
  it('only queues consented, due, confirmed slots for explicitly enabled organizations and deduplicates concurrent scans', async () => {
    const enabled = await tenant('919876510831');
    await Location.updateOne({ _id: enabled.branch.id }, { timezone: 'Invalid/Timezone' });
    const disabled = await tenant('919876510832');
    const optedOut = await tenant('919876510834');
    await Patient.updateOne({ _id: optedOut.patient.id }, { optOutWhatsApp: true });
    await enableReminders(optedOut.org.id, true);
    const future = await Appointment.create({
      organizationId: enabled.org.id, locationId: enabled.branch.id, patientId: enabled.patient.id, doctorId: enabled.appointment.doctorId,
      appointmentTime: new Date(Date.now() + 26 * hour), appointmentType: 'reception', status: 'confirmed', bookingMode: 'time_slot', tokenNumber: 23,
    });
    await enableReminders(enabled.org.id, true);
    await Promise.all([runAppointmentReminderBatch(), runAppointmentReminderBatch()]);
    const rows = await OutboundMessage.find(reminderFilter(enabled.org.id)).select('+sensitivePayloadCiphertext');
    expect(rows).toHaveLength(1);
    expect(rows[0].payload).toMatchObject({ organizationId: enabled.org.id, appointmentId: enabled.appointment.id, patientId: enabled.patient.id });
    expect(rows[0].payload.appointmentId).not.toBe(future.id);
    expect(rows[0].payload).not.toHaveProperty('phone');
    const reminder = readCommunicationTemplate(rows[0]);
    expect(reminder.phone).toBe('919876510831');
    const due = await Appointment.findById(enabled.appointment.id).orFail();
    expect(reminder.variables.appointmentTime).toBe(due.appointmentTime.toLocaleString('en-US', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }));
    expect(await OutboundMessage.countDocuments(reminderFilter(disabled.org.id))).toBe(0);
    expect(await OutboundMessage.countDocuments(reminderFilter(optedOut.org.id))).toBe(0);
  });

  it('rechecks toggle and cancellation before sending a queued reminder', async () => {
    const { org, appointment } = await tenant('919876510833');
    await enableReminders(org.id, true);
    await runAppointmentReminderBatch();
    const row = await OutboundMessage.findOne(reminderFilter(org.id)).select('+sensitivePayloadCiphertext').orFail();
    const { communicationContext, phone } = readCommunicationTemplate(row);
    await enableReminders(org.id, false);
    await expect(patientCommunicationPolicy(communicationContext!, 'whatsapp', phone)).rejects.toMatchObject({ reason: 'COMMUNICATION_CHANNEL_DISABLED' });
    await enableReminders(org.id, true);
    const resumed = await Appointment.findById(appointment.id).orFail();
    await Appointment.updateOne({ _id: appointment.id }, { appointmentTime: new Date(resumed.appointmentTime.getTime() + 25 * hour) });
    await expect(patientCommunicationPolicy(communicationContext!, 'whatsapp', phone)).rejects.toMatchObject({ reason: 'COMMUNICATION_SOURCE_CHANGED' });
    await Appointment.updateOne({ _id: appointment.id }, { status: 'cancelled', appointmentTime: resumed.appointmentTime });
    await expect(patientCommunicationPolicy(communicationContext!, 'whatsapp', phone)).rejects.toMatchObject({ reason: 'COMMUNICATION_SOURCE_CHANGED' });
  });
});
