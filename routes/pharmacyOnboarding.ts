import type { FastifyInstance } from "fastify";
import { pharmacyOnboardingController } from "../controllers/pharmacyOnboarding.ts";
import { authenticate, requirePlatformRoot } from "../middleware/auth.ts";

/** Public identity challenges grant only this caller's new-business setup, never an operational bypass. */
export default async function pharmacyOnboardingRoutes(app: FastifyInstance) {
  app.get("/api/pharmacy/onboarding/options", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, pharmacyOnboardingController("options"));
  app.get("/api/admin/pharmacy/onboarding/options", {
    preHandler: [authenticate, requirePlatformRoot()],
    schema: { querystring: { type: "object", additionalProperties: false, properties: { planId: { type: "string", pattern: "^[a-fA-F0-9]{24}$" } } } },
  }, pharmacyOnboardingController("assisted-options"));
  for (const stage of ["start", "resend", "verify", "status", "complete"] as const) {
    app.post(`/api/pharmacy/onboarding/${stage}`, { config: { rateLimit: { max: stage === "start" || stage === "resend" ? 5 : 20, timeWindow: "10 minutes" } } }, pharmacyOnboardingController(stage));
  }
}
