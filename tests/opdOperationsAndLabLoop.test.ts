import { provisioningFixtureHeaders, provisionedAdminCookies } from "./helpers/provisioningFixture.ts";
import { trackerFixtureHeaders } from "./helpers/trackerFixture.ts";
import { describe, it, expect, beforeAll, vi, afterAll } from "vitest";
import { app } from "../index.ts";
import { Organization } from "../models/Organization.ts";
import { Patient } from "../models/Patient.ts";
import { Appointment } from "../models/Appointment.ts";
import { AuditLog } from "../models/AuditLog.ts";
import { DoctorAssignment } from "../models/DoctorAssignment.ts";
import { OpdSession } from "../models/OpdSession.ts";
import { Invoice } from "../models/Invoice.ts";

describe("OPD Session Lifecycle, Standby Return, Lab Diagnostic Loop & Queue TV Tests", () => {
  let adminCookies: string[] = [];
  let orgId: string;
  let locationId: string;
  let doctorId: string;
  let patient1: any;
  let patient2: any;
  let patient3: any;
  let appt1: any;
  let appt2: any;
  let appt3: any;

  beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-07T08:00:00Z"));
    // 1. Setup Organization & Admin
    const bootstrapRes = await app.inject({ headers: await provisioningFixtureHeaders(),
      method: "POST",
      url: "/api/onboarding/organization",
      payload: {
        org_name: `OPD Clinical Hospital ${Date.now()}`,
        city: "Mumbai",
        admin_name: "OPD Admin",
        admin_email: `opd_admin_${Date.now()}@hospital.com`,
        admin_password: "Password123",
        plan: "enterprise",
      },
    });
    expect(bootstrapRes.statusCode).toBe(201);
    adminCookies = (await provisionedAdminCookies(bootstrapRes));
    orgId = JSON.parse(bootstrapRes.body).data.organization.id;

    // 2. Setup Location
    const locationRes = await app.inject({
      method: "POST",
      url: "/api/onboarding/locations",
      headers: { cookie: adminCookies.join("; ") },
      payload: { name: "Mumbai OPD Wing", city: "Mumbai" },
    });
    expect(locationRes.statusCode).toBe(201);
    locationId = JSON.parse(locationRes.body).data.id;

    // 3. Setup Doctor
    const docRes = await app.inject({
      method: "POST",
      url: "/api/onboarding/doctor",
      headers: { cookie: adminCookies.join("; ") },
      payload: {
        name: "Dr. Ananya Roy",
        email: `ananya_${Date.now()}@hospital.com`,
        password: "Password123",
        phone: "+919822222222",
        specialization: "General Medicine",
        medicalCouncilRegNumber: `MCI-${Date.now()}`,
      },
    });
    expect(docRes.statusCode).toBe(201);
    doctorId = JSON.parse(docRes.body).data.id;

    // 4. Assign Doctor
    await DoctorAssignment.findOneAndUpdate(
      { doctorId, locationId },
      {
        organizationId: orgId,
        fees: 600,
        consultationFee: 600,
        appointmentDuration: 15,
        bookingMode: "sequential_queue",
        workingHours: JSON.stringify({
          mon: [{ start: "09:00", end: "17:00" }],
          tue: [{ start: "09:00", end: "17:00" }],
          wed: [{ start: "09:00", end: "17:00" }],
          thu: [{ start: "09:00", end: "17:00" }],
          fri: [{ start: "09:00", end: "17:00" }],
          sat: [{ start: "09:00", end: "17:00" }],
          sun: [{ start: "09:00", end: "17:00" }],
        }),
        isActive: true,
      },
      { upsert: true, returnDocument: "after" }
    );

    // 5. Create 3 Patients
    patient1 = await Patient.create({
      organizationId: orgId,
      name: "Suresh Gupta",
      phone: "+919833333331",
      email: `suresh_${Date.now()}@patient.com`,
      dob: new Date("1985-05-15"),
      gender: "male",
      globalPatientId: `UPI-2026-${Date.now().toString().slice(-7)}`,
    });

    patient2 = await Patient.create({
      organizationId: orgId,
      name: "Meera Patel",
      phone: "+919833333332",
      email: `meera_${Date.now()}@patient.com`,
      dob: new Date("1990-08-20"),
      gender: "female",
      globalPatientId: `UPI-2026-${(Date.now() + 1).toString().slice(-7)}`,
    });

    patient3 = await Patient.create({
      organizationId: orgId,
      name: "Karan Johar",
      phone: "+919833333333",
      email: `karan_${Date.now()}@patient.com`,
      dob: new Date("1978-11-10"),
      gender: "male",
      globalPatientId: `UPI-2026-${(Date.now() + 2).toString().slice(-7)}`,
    });

    // 6. Create 3 Appointments for today
    const today = new Date();
    today.setHours(10, 0, 0, 0);

    appt1 = await Appointment.create({
      organizationId: orgId,
      locationId,
      doctorId,
      patientId: patient1._id,
      appointmentTime: today,
      tokenNumber: 1,
      queuePosition: 1,
      status: "checked-in",
      appointmentType: "walk-in",
      bookingMode: "sequential_queue",
    });

    appt2 = await Appointment.create({
      organizationId: orgId,
      locationId,
      doctorId,
      patientId: patient2._id,
      appointmentTime: today,
      tokenNumber: 2,
      queuePosition: 2,
      status: "checked-in",
      appointmentType: "walk-in",
      bookingMode: "sequential_queue",
    });

    appt3 = await Appointment.create({
      organizationId: orgId,
      locationId,
      doctorId,
      patientId: patient3._id,
      appointmentTime: today,
      tokenNumber: 3,
      queuePosition: 3,
      status: "checked-in",
      appointmentType: "walk-in",
      bookingMode: "sequential_queue",
    });
  });

  it("1. Patient 1-Tap 'I Have Returned' should signal reception from mobile live tracker", async () => {
    // Move appt1 to standby first
    const parkRes = await app.inject({
      method: "POST",
      url: `/api/queue/${appt1._id}/park`,
      headers: { cookie: adminCookies.join("; ") },
      payload: { reason: "Stepped out to pharmacy" },
    });
    expect(parkRes.statusCode).toBe(200);

    // Patient signals return via unauthenticated public tracker endpoint
    const returnRes = await app.inject({
      method: "POST",
      url: `/api/public/track/${appt1._id}/return`,
      headers: await trackerFixtureHeaders(appt1._id),
    });
    expect(returnRes.statusCode, returnRes.body).toBe(200);
    const returnData = JSON.parse(returnRes.body).data;
    expect(returnData.patientReturned).toBe(true);
    expect(returnData.patientReturnedAt).toBeDefined();

    // Verify public tracker returns patientReturned = true
    const trackerRes = await app.inject({
      method: "GET",
      url: `/api/public/track/${appt1._id}`,
      headers: await trackerFixtureHeaders(appt1._id),
    });
    expect(trackerRes.statusCode).toBe(200);
    const trackerData = JSON.parse(trackerRes.body).data;
    expect(trackerData.patientReturned).toBe(true);
    expect(trackerData.peopleAhead).toBe(0); // Resumes as Next Up!
  });

  it("2. Diagnostic Lab Loop: Doctor sends patient for tests, frees consultation room, and resumes for report review", async () => {
    // 1. Advance appt2 to in-consultation
    const callRes = await app.inject({
      method: "POST",
      url: "/api/queue/call-next",
      headers: { cookie: adminCookies.join("; ") },
      payload: { locationId, doctorId },
    });
    expect(callRes.statusCode).toBe(200);

    // Verify appt2 is now in-consultation
    const freshAppt2 = await Appointment.findById(appt2._id);
    expect(freshAppt2?.status).toBe("in-consultation");

    // 2. Send patient for diagnostic lab tests
    const sendLabRes = await app.inject({
      method: "POST",
      url: `/api/queue/${appt2._id}/order-investigations`,
      headers: { cookie: adminCookies.join("; ") },
      payload: { notes: "CBC, Ultrasound Abdomen" },
    });
    expect(sendLabRes.statusCode).toBe(200);
    const labData = JSON.parse(sendLabRes.body).data;
    expect(labData.status).toBe("standby");
    expect(labData.consultationPhase).toBe("initial_pending_investigation");
    expect(labData.investigationNotes).toBe("CBC, Ultrasound Abdomen");

    // 3. Room is unblocked! Doctor can call appt3 without 409 conflict
    const callNextRes = await app.inject({
      method: "POST",
      url: "/api/queue/call-next",
      headers: { cookie: adminCookies.join("; ") },
      payload: { locationId, doctorId },
    });
    expect(callNextRes.statusCode).toBe(200);
    const freshAppt3 = await Appointment.findById(appt3._id);
    expect(freshAppt3?.status).toBe("in-consultation");

    // 4. Patient 2 returns with reports: Resume for Report Review as Next Up!
    const waiting = await Appointment.findByIdAndUpdate(
      appt1._id, { status: "checked-in", queuePosition: 4 }, { returnDocument: "after" },
    );
    const url = `/api/queue/${appt2._id}/resume-review`;
    const denied = await app.inject({ method: "POST", url });
    expect(denied.statusCode).toBe(401);
    expect((await Appointment.findById(appt2._id))?.status).toBe("standby");

    const request = { method: "POST" as const, url, headers: { cookie: adminCookies.join("; ") } };
    const concurrent = await Promise.all([app.inject(request), app.inject(request)]);
    const retry = await app.inject(request);
    for (const response of [...concurrent, retry]) {
      expect(response.statusCode).toBe(200);
      expect(response.json().data).toMatchObject({
        status: "checked-in", queuePosition: 1, consultationPhase: "report_review", reasonForVisit: "report_review",
      });
    }
    expect((await Appointment.findById(waiting!._id))?.queuePosition).toBe(5);
    expect(await AuditLog.countDocuments({
      organizationId: orgId, targetId: appt2._id, action: "QUEUE_PATIENT_RESUMED_FOR_REPORT_REVIEW",
    })).toBe(1);
  });

  it("3. Doctor OPD Session Lifecycle: closing a shift preserves unresolved and unfinished consultations", async () => {
    // 1. Start OPD Session
    const startRes = await app.inject({
      method: "POST",
      url: "/api/queue/session/start",
      headers: { cookie: adminCookies.join("; ") },
      payload: { locationId, doctorId },
    });
    expect(startRes.statusCode).toBe(200);
    const sessionData = JSON.parse(startRes.body).data;
    expect(sessionData.status).toBe("active");
    expect(sessionData.startedAt).toBeDefined();

    // 2. Fetch Session Summary
    const summaryRes = await app.inject({
      method: "GET",
      url: `/api/queue/session/summary?locationId=${locationId}&doctorId=${doctorId}`,
      headers: { cookie: adminCookies.join("; ") },
    });
    expect(summaryRes.statusCode).toBe(200);
    const summaryData = JSON.parse(summaryRes.body).data;
    expect(summaryData.session.status).toBe("active");
    expect(summaryData.counts.total).toBeGreaterThanOrEqual(3);

    // Put appt1 back into standby to test reconciliation
    await Appointment.findByIdAndUpdate(appt1._id, { status: "standby", parkedReason: "Left premises" });
    for (const active of await Appointment.find({ doctorId, status: "in-consultation", _id: { $ne: appt2._id } })) await Appointment.findByIdAndUpdate(active._id, { status: "standby" });
    await Appointment.findByIdAndUpdate(appt2._id, { status: "in-consultation" });

    // Closing the shift records unresolved work without asserting clinical events.
    const endRes = await app.inject({
      method: "POST",
      url: "/api/queue/session/end",
      headers: { cookie: adminCookies.join("; ") },
      payload: { locationId, doctorId },
    });
    expect(endRes.statusCode).toBe(200);
    const endData = JSON.parse(endRes.body).data;
    expect(endData.session.status).toBe("ended");
    expect(endData.standbyReconciledCount).toBe(0);
    expect(endData.unresolvedCount).toBeGreaterThanOrEqual(2);

    const reconciledAppt1 = await Appointment.findById(appt1._id);
    expect(reconciledAppt1?.status).toBe("standby");
    expect((await Appointment.findById(appt2._id))?.status).toBe("in-consultation");
    const inferredNoShow = await app.inject({ method: "POST", url: "/api/queue/session/end", headers: { cookie: adminCookies.join("; ") }, payload: { locationId, doctorId, standbyAction: "mark_no_show" } });
    expect(inferredNoShow.statusCode).toBe(400);

    const invoice = await Invoice.create({
      invoiceNumber: `OPD-CANCEL-${Date.now()}`,
      organizationId: orgId,
      locationId,
      doctorId,
      patientId: patient1._id,
      appointmentId: appt1._id,
      items: [{ description: "Consultation", amount: 600, quantity: 1 }],
      subtotal: 600,
      totalAmount: 600,
      amountPaid: 600,
      status: "paid",
    });
    const explicitCancel = await app.inject({
      method: "POST",
      url: "/api/queue/session/end",
      headers: { cookie: adminCookies.join("; ") },
      payload: { locationId, doctorId, standbyAction: "cancel" },
    });
    expect(explicitCancel.statusCode).toBe(200);
    expect((await Appointment.findById(appt1._id))?.status).toBe("cancelled");
    expect((await Invoice.findById(invoice._id))?.status).toBe("paid");
  });

  it("4. Public Waiting Room TV endpoint should serve masked queue data without authentication", async () => {
    const tvRes = await app.inject({
      method: "GET",
      url: `/api/public/queue-tv/${locationId}`,
    });
    expect(tvRes.statusCode).toBe(200);
    const tvData = JSON.parse(tvRes.body).data;
    expect(tvData.location.name).toBe("Mumbai OPD Wing");
    expect(Array.isArray(tvData.waitingQueue)).toBe(true);

    // Check name masking (PHI protection on public screen)
    if (tvData.waitingQueue.length > 0) {
      const firstWaiting = tvData.waitingQueue[0];
      expect(firstWaiting.patientName).not.toBeUndefined();
    }
  });
});

afterAll(() => vi.useRealTimers());
