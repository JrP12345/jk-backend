import type { FastifyInstance } from "fastify";
import {
  getOrganizations,
  getOrganizationDetails,
  getPublicLocations,
  getPublicLocationDetails,
  getPublicDoctorProfile,
  getPublicAppointmentTracker,
  issuePublicTrackerCheckInCapability,
  processPublicTrackerCheckIn,
  printPublicTrackerPrescription,
  joinPublicQueue,
  processPublicTrackerReturn,
  getPublicQueueTv,
  trackSiteVisitController,
} from "../controllers/public.ts";

import { getDoctorSlots } from "../controllers/appointment.ts";
import { createPublicBookingSession } from "../controllers/auth.ts";
import { getPublicDiscovery } from "../controllers/publicDiscovery.ts";
import { getPublicMedicines, createPublicPickup, getPublicPickup, getPublicPickupAttachment } from "../controllers/pharmacyStorefront.ts";

export default async function publicRoutes(app: FastifyInstance) {
  const isTest = process.env.NODE_ENV === "test";
  app.get("/api/public/discovery", getPublicDiscovery);
  app.get("/api/public/locations/:slug/medicines", { config: { rateLimit: { max: isTest ? 1000 : 60, timeWindow: "1 minute" } } }, getPublicMedicines);
  app.post("/api/public/locations/:slug/pickups", { bodyLimit: 12 * 1024 * 1024, config: { rateLimit: { max: isTest ? 1000 : 5, timeWindow: "10 minutes" } } }, createPublicPickup);
  app.post("/api/public/pharmacy-pickup/status", { bodyLimit: 1000, config: { rateLimit: { max: isTest ? 1000 : 60, timeWindow: "1 minute" } } }, getPublicPickup);
  app.post("/api/public/pharmacy-pickup/attachment", { bodyLimit: 1000, config: { rateLimit: { max: isTest ? 1000 : 60, timeWindow: "1 minute" } } }, getPublicPickupAttachment);
  // GET /api/public/organizations — List all hospitals/locations
  app.get("/api/public/organizations", getOrganizations);

  // GET /api/public/organizations/:id — Get details & doctors for a specific hospital
  app.get("/api/public/organizations/:id", getOrganizationDetails);

  // GET /api/public/locations — List and filter active locations
  app.get("/api/public/locations", getPublicLocations);

  // GET /api/public/locations/:id — Get details & assigned doctors for a specific location location
  app.get("/api/public/locations/:id", getPublicLocationDetails);

  app.get("/api/public/doctors/:doctorId/profile", getPublicDoctorProfile);

  // GET /api/public/doctors/:doctorId/slots — Get slot & booking mode availability for unauthenticated guests
  app.get("/api/public/doctors/:doctorId/slots", getDoctorSlots);

  // POST /api/public/booking-session â€” OTP-free session limited to appointment creation
  app.post("/api/public/booking-session", {
    schema: {
      body: {
        type: "object",
        required: ["name", "phone"],
        properties: {
          name: { type: "string", minLength: 1, maxLength: 100 },
          phone: { type: "string", minLength: 8, maxLength: 32 },
          email: { type: "string", maxLength: 254 },
        },
        additionalProperties: false,
      },
    },
    config: {
      rateLimit: {
        max: isTest ? 1000 : 20,
        timeWindow: "1 minute",
      },
    },
  }, createPublicBookingSession);

  // GET /api/public/track/:appointmentId — Public live queue tracking for patient
  app.get("/api/public/track/:appointmentId", getPublicAppointmentTracker);

  // POST /api/public/track/:appointmentId/check-in — Patient "I have arrived" self check-in
  app.post("/api/public/track/:appointmentId/check-in-capability", {
    config: { rateLimit: { max: isTest ? 1000 : 10, timeWindow: "10 minutes" } },
  }, issuePublicTrackerCheckInCapability);
  app.post("/api/public/track/:appointmentId/check-in", {
    config: { rateLimit: { max: isTest ? 1000 : 10, timeWindow: "10 minutes" } },
  }, processPublicTrackerCheckIn);

  // POST /api/public/track/:appointmentId/return — Patient "I'm back from lab/break" signal
  app.post("/api/public/track/:appointmentId/return", processPublicTrackerReturn);

  // GET /api/public/track/:appointmentId/prescription/print — Printable official prescription HTML
  app.get("/api/public/track/:appointmentId/prescription/print", printPublicTrackerPrescription);

  // POST /api/public/join-queue — Fast walk-in queue join via Location QR Poster
  app.post("/api/public/join-queue", joinPublicQueue);

  // GET /api/public/queue-tv/:locationId — Public Waiting Room TV display feed (kiosk/monitors)
  app.get("/api/public/queue-tv/:locationId", getPublicQueueTv);
  app.get("/api/public/queue/tv", getPublicQueueTv);

  // POST /api/public/track-visit — Anonymous site traffic and location attribution tracking
  app.post("/api/public/track-visit", trackSiteVisitController);
}
