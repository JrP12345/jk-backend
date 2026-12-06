import { safeError } from "../utilities/safeError.ts";
import type { FastifyRequest, FastifyReply } from "fastify";
import { SaaSPlan } from "../models/SaaSPlan.ts";
import { Subscription } from "../models/Subscription.ts";
import { SubscriptionPayment } from "../models/SubscriptionPayment.ts";
import { SaaSInvoice } from "../models/SaaSInvoice.ts";
import { Organization } from "../models/Organization.ts";
import { subscriptionService, addBillingPeriod } from "../services/billing/SubscriptionService.ts";
import { razorpayService } from "../services/billing/RazorpayService.ts";
import { successResponse, errorResponse } from "../utilities/helpers.ts";
import { resolveTargetOrganizationId, checkLocationAccess } from "../utilities/tenant.ts";
import { enqueueTransactionalEmail } from "../services/CommunicationOutbox.ts";
import { summarizeSubscription } from "../services/billing/subscriptionSummary.ts";
import { withTransaction } from "../utilities/transaction.ts";
import { createProductQuote, type ProductQuoteInput } from "../services/billing/ProductQuoteService.ts";
import { getOrganizationProductEntitlements } from "../services/billing/ProductEntitlementService.ts";
import { commercialFingerprint, isProductPlan, validateCommercialPlan } from "../utilities/commercialQuote.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { previewPharmacyTrial } from "../services/PharmacyTrialService.ts";
import { openProductQuote, validateFreshProductQuote, validateProductFootprint, assertProductChangeAllowed } from "../services/billing/ProductActivationService.ts";

async function authorizeProductQuote(req: FastifyRequest, organizationId: string, planId: string, cycle: string, token: unknown) {
  if (token === undefined) return;
  if (!req.user || ["patient", "family_member", "guest"].includes(req.user.role)) throw new CommandError(403, "Staff authority is required for product checkout");
  const quote = openProductQuote(token, organizationId, planId, cycle);
  for (const location of quote.entitlements.locations) {
    const access = await checkLocationAccess(req, location.locationId);
    if (!access.allowed || access.organizationId !== organizationId) throw new CommandError(404, "Product location not found");
  }
}

/**
 * Get active commercial SaaS plans
 */
export async function getSaaSPlans(req: FastifyRequest, reply: FastifyReply) {
  try {
    const kind = (req.query as { kind?: string }).kind;
    if (kind !== undefined && kind !== "location_products") return reply.code(400).send(errorResponse("Unknown commercial catalogue kind"));
    const plans = await SaaSPlan.find({ status: "active", rootOnlyPharmacy: { $ne: true }, commercialFamily: kind === "location_products" ? "location_products" : { $exists: false } }).sort({ displayOrder: 1 }).lean();
    const formatted = plans.map((p: any) => ({ ...p, id: p._id.toString() }));
    return reply.code(200).send(successResponse(formatted, "SaaS plans fetched successfully"));
  } catch (err: any) {
    return reply.code(500).send(errorResponse("Failed to fetch SaaS plans", err.message));
  }
}

/**
 * Get subscription details for authenticated user's organization
 */
export async function getWorkspaceSubscriptionStatus(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  const organizationId = req.user?.organization_id;
  if (!organizationId) return reply.code(403).send(errorResponse("An organization workspace is required"));
  const subscription = await Subscription.findOne({ organizationId })
    .sort({ createdAt: 1, _id: 1 }).select("status trialEndsAt currentPeriodEnd entitlementSource").lean();
  const { status } = summarizeSubscription({}, subscription && {
    status: subscription.status,
    trialEndsAt: subscription.trialEndsAt,
    currentPeriodEnd: subscription.currentPeriodEnd,
    entitlementSource: subscription.entitlementSource,
  }, false);
  return reply.send(successResponse({ organizationId, status }));
}

export async function getSubscriptionDetails(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const orgId = await resolveTargetOrganizationId(req);
    if (!orgId) {
      return reply.code(400).send(errorResponse("No organization linked to account"));
    }

    const subscription = await subscriptionService.getOrInitializeSubscription(orgId);
    const [organization, paidPayment, latestPayment] = await Promise.all([
      Organization.findById(orgId).select("plan isActive status").lean(),
      SubscriptionPayment.exists({ organizationId: orgId, status: "captured" }),
      SubscriptionPayment.findOne({ organizationId: orgId }).sort({ createdAt: -1 }).select("status").lean(),
    ]);
    if (!organization) return reply.code(404).send(errorResponse("Organization not found"));
    return reply.code(200).send(successResponse({
      ...subscription.toJSON(),
      productEntitlements: await getOrganizationProductEntitlements(orgId),
      summary: summarizeSubscription(organization, subscription.toObject() as any, !!paidPayment, new Date(), latestPayment?.status || null),
    }));
  } catch (err: any) {
    return reply.code(500).send(errorResponse("Failed to fetch subscription details", err.message));
  }
}

export async function quoteProductsController(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const organizationId = await resolveTargetOrganizationId(req);
    if (!organizationId) throw new CommandError(400, "Select an organization before quoting products");
    return reply.send(successResponse(await createProductQuote(req, organizationId, req.body as ProductQuoteInput)));
  } catch (error) {
    return reply.code(error instanceof CommandError ? error.statusCode : 500).send(errorResponse(error instanceof CommandError ? error.message : "Unable to calculate product quote"));
  }
}

/**
 * Get organization usage metrics & quota limits
 */
export async function getOrganizationUsageMetrics(req: FastifyRequest, reply: FastifyReply) {
  try {
    const orgId = await resolveTargetOrganizationId(req);
    if (!orgId) {
      return reply.code(400).send(errorResponse("No organization linked to account"));
    }

    const usageInfo = await subscriptionService.getOrganizationUsage(orgId);
    return reply.code(200).send(successResponse(usageInfo));
  } catch (err: any) {
    return reply.code(500).send(errorResponse("Failed to fetch organization usage", err.message));
  }
}

/**
 * Create Razorpay Order for Checkout
 */
export async function createCheckoutOrderController(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const orgId = await resolveTargetOrganizationId(req);
    if (!orgId) {
      return reply.code(400).send(errorResponse("No organization linked to account"));
    }

    const { orderId } = (req.body || {}) as { orderId?: string };
    if (orderId !== undefined) {
      if (typeof orderId !== "string" || !/^order_[a-zA-Z0-9_-]{1,100}$/.test(orderId)) throw new CommandError(400, "Invalid checkout order reference");
      return reply.send(successResponse(await subscriptionService.resumeCheckoutOrder(orgId, orderId)));
    }

    const { planId, billingCycle, checkoutIntentId, quoteToken } = req.body as { planId: string; billingCycle?: "monthly" | "annual"; checkoutIntentId?: string; quoteToken?: string };
    if (!planId) {
      return reply.code(400).send(errorResponse("planId is required"));
    }

    req.log.info({ organizationId: orgId, planId, billingCycle: billingCycle || "monthly" }, "billing.create.started");
    await authorizeProductQuote(req, orgId, planId, billingCycle || "monthly", quoteToken);

    const checkoutData = await subscriptionService.createCheckoutOrder(
      orgId,
      planId,
      billingCycle || "monthly",
      checkoutIntentId,
      quoteToken,
    );

    req.log.info({ organizationId: orgId, paymentId: checkoutData.paymentId,
      orderId: checkoutData.orderId, reused: checkoutData.reused || false,
      alreadyCompleted: checkoutData.alreadyCompleted || false }, "billing.order.created");

    return reply.code(200).send(successResponse(checkoutData, "Checkout order created successfully"));
  } catch (err: any) {
    if (err.name === "PlanDowngradeViolationError") {
      return reply.code(409).send(errorResponse(err.message, {
        code: "PLAN_DOWNGRADE_LIMIT_EXCEEDED",
        violations: err.violations,
        currentUsage: err.currentUsage,
        targetPlan: err.targetPlan,
        activeLocations: err.activeLocations,
      }));
    }
    return reply.code(err instanceof CommandError ? err.statusCode : 400).send(errorResponse(err.message || "Failed to create checkout order"));
  }
}

/**
 * Validate Plan Downgrade Feasibility
 */
export async function validatePlanDowngradeController(req: FastifyRequest, reply: FastifyReply) {
  try {
    const orgId = await resolveTargetOrganizationId(req);
    if (!orgId) {
      return reply.code(400).send(errorResponse("No organization linked to account"));
    }

    const { planId } = ((req.body as any) || (req.query as any) || {}) as { planId: string };
    if (!planId) {
      return reply.code(400).send(errorResponse("planId is required"));
    }

    const validation = await subscriptionService.validatePlanDowngrade(orgId, planId);
    return reply.code(200).send(successResponse(validation, "Downgrade feasibility validated"));
  } catch (err: any) {
    return reply.code(400).send(errorResponse(err.message || "Failed to validate plan downgrade"));
  }
}

/**
 * Direct Switch Plan (for free plans or immediate switches without gateway order)
 */
export async function directSwitchPlanController(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const orgId = await resolveTargetOrganizationId(req);
    if (!orgId) {
      return reply.code(400).send(errorResponse("No organization linked to account"));
    }

    const { planId, billingCycle, quoteToken } = req.body as { planId: string; billingCycle?: "monthly" | "annual"; quoteToken?: string };
    if (!planId) {
      return reply.code(400).send(errorResponse("planId is required"));
    }

    await authorizeProductQuote(req, orgId, planId, billingCycle || "monthly", quoteToken);
    const result = await subscriptionService.directSwitchPlan(orgId, planId, billingCycle || "monthly", quoteToken);
    return reply.code(200).send(successResponse(result, "Plan switched successfully"));
  } catch (err: any) {
    if (err.name === "PlanDowngradeViolationError") {
      return reply.code(409).send(errorResponse(err.message, {
        code: "PLAN_DOWNGRADE_LIMIT_EXCEEDED",
        violations: err.violations,
        currentUsage: err.currentUsage,
        targetPlan: err.targetPlan,
        activeLocations: err.activeLocations,
      }));
    }
    return reply.code(err instanceof CommandError ? err.statusCode : 400).send(errorResponse(err.message || "Failed to switch plan"));
  }
}

/**
 * Verify Razorpay Payment Signature and activate subscription
 */
export async function verifyPaymentController(req: FastifyRequest, reply: FastifyReply) {
  try {
    const orgId = await resolveTargetOrganizationId(req);
    if (!orgId) {
      return reply.code(400).send(errorResponse("No organization linked to account"));
    }

    const { razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body as {
      razorpayOrderId: string;
      razorpayPaymentId: string;
      razorpaySignature: string;
    };

    if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
      return reply.code(400).send(errorResponse("razorpayOrderId, razorpayPaymentId, and razorpaySignature are required"));
    }

    const result = await subscriptionService.verifyAndActivateSubscription(
      orgId,
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature
    );

    req.log.info({ organizationId: orgId, orderId: razorpayOrderId, providerPaymentId: razorpayPaymentId,
      activated: result.success, pending: "pending" in result && result.pending,
      requiresReview: "requiresReview" in result && result.requiresReview }, "billing.payment.verified");

    return reply.code(200).send(successResponse(result, result.success ? "Subscription payment verified and activated successfully" : result.message));
  } catch (err: any) {
    return reply.code(400).send(errorResponse(err.message || "Payment verification failed"));
  }
}

export async function getCheckoutStatusController(req: FastifyRequest, reply: FastifyReply) {
  try {
    const orgId = await resolveTargetOrganizationId(req);
    if (!orgId) return reply.code(400).send(errorResponse("No organization linked to account"));
    const { orderId } = req.query as { orderId?: string };
    const result = await subscriptionService.reconcileCheckout(orgId, orderId);
    return reply.code(200).send(successResponse(result));
  } catch (err: any) {
    req.log.error(safeError(err), "billing.checkout.reconcile.failed");
    return reply.code(503).send(errorResponse("Payment status could not be confirmed. Please try again."));
  }
}

export async function abandonCheckoutController(req: FastifyRequest, reply: FastifyReply) {
  try {
    const orgId = await resolveTargetOrganizationId(req);
    if (!orgId) return reply.code(400).send(errorResponse("No organization linked to account"));
    const { orderId } = req.body as { orderId?: string };
    if (!orderId) return reply.code(400).send(errorResponse("orderId is required"));
    const result = await subscriptionService.abandonCheckout(orgId, orderId);
    return reply.code(200).send(successResponse(result));
  } catch (err: any) {
    return reply.code(400).send(errorResponse(err.message || "Checkout could not be abandoned"));
  }
}

/**
 * Razorpay Webhook Handler (Idempotent Signature Verification)
 */
export async function razorpayWebhookController(req: FastifyRequest, reply: FastifyReply) {
  try {
    const signature = req.headers["x-razorpay-signature"] as string;
    const rawBody = (req as any).rawBody;
    if (typeof rawBody !== "string") return reply.code(400).send({ error: "Raw webhook body is required" });

    req.log.info({ event: (req.body as any)?.event, eventId: req.headers["x-razorpay-event-id"] }, "billing.webhook.received");

    const result = await subscriptionService.processRazorpayWebhook(rawBody, signature || "", req.body);
    req.log.info({ event: (req.body as any)?.event, eventId: req.headers["x-razorpay-event-id"] }, "billing.webhook.verified");
    return reply.code(200).send(result);
  } catch (err: any) {
    req.log.error(safeError(err));
    return reply.code(400).send({ error: err.message || "Webhook processing failed" });
  }
}

/**
 * Cancel Subscription
 */
export async function cancelSubscriptionController(req: FastifyRequest, reply: FastifyReply) {
  try {
    const orgId = await resolveTargetOrganizationId(req);
    if (!orgId) {
      return reply.code(400).send(errorResponse("No organization linked to account"));
    }

    const result = await subscriptionService.cancelSubscription(orgId);
    return reply.code(200).send(successResponse(result, "Subscription cancelled successfully"));
  } catch (err: any) {
    return reply.code(400).send(errorResponse(err.message || "Failed to cancel subscription"));
  }
}

/**
 * List SaaS Invoices for organization
 */
export async function getSaaSInvoices(req: FastifyRequest, reply: FastifyReply) {
  try {
    const orgId = await resolveTargetOrganizationId(req);
    if (!orgId) {
      return reply.code(400).send(errorResponse("No organization linked to account"));
    }

    const invoices = await SaaSInvoice.find({ organizationId: orgId }).sort({ createdAt: -1 }).lean();
    const formatted = invoices.map((inv: any) => ({ ...inv, id: inv._id.toString() }));
    return reply.code(200).send(successResponse(formatted));
  } catch (err: any) {
    return reply.code(500).send(errorResponse("Failed to fetch SaaS invoices", err.message));
  }
}

export async function getPaymentAttempts(req: FastifyRequest, reply: FastifyReply) {
  try {
    const orgId = await resolveTargetOrganizationId(req);
    if (!orgId) return reply.code(400).send(errorResponse("No organization linked to account"));
    const attempts = await SubscriptionPayment.find({ organizationId: orgId }).sort({ createdAt: -1 }).limit(50)
      .select("organizationId subscriptionId planId razorpayOrderId razorpayPaymentId amount currency status billingCycle failureReason paidAt createdAt")
      .populate("planId", "name slug").lean();
    return reply.code(200).send(successResponse(attempts));
  } catch (err: any) {
    return reply.code(500).send(errorResponse("Failed to fetch payment attempts", err.message));
  }
}

export async function getBillingDetails(req: FastifyRequest, reply: FastifyReply) {
  const orgId = await resolveTargetOrganizationId(req);
  if (!orgId) return reply.code(400).send(errorResponse("No organization linked to account"));
  const org = await Organization.findById(orgId).select("billingDetails taxId email address").lean();
  if (!org) return reply.code(404).send(errorResponse("Organization not found"));
  return reply.send(successResponse({
    gstin: org.billingDetails?.gstin ?? org.taxId ?? "",
    billingEmail: org.billingDetails?.email ?? org.email ?? "",
    billingAddress: org.billingDetails?.address ?? org.address ?? "",
  }));
}

export async function saveBillingDetails(req: FastifyRequest, reply: FastifyReply) {
  const orgId = await resolveTargetOrganizationId(req);
  if (!orgId) return reply.code(400).send(errorResponse("No organization linked to account"));
  const body = (req.body || {}) as Record<string, unknown>;
  if (typeof body.gstin !== "string" || typeof body.billingEmail !== "string" || typeof body.billingAddress !== "string") {
    return reply.code(400).send(errorResponse("Billing details must be text"));
  }
  const gstin = body.gstin.trim().toUpperCase();
  const billingEmail = body.billingEmail.trim();
  const billingAddress = body.billingAddress.trim();
  if (gstin && !/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gstin)) {
    return reply.code(400).send(errorResponse("Enter a valid 15-character Indian GSTIN"));
  }
  if (billingEmail && (billingEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(billingEmail))) {
    return reply.code(400).send(errorResponse("Enter a valid billing email"));
  }
  if (billingAddress.length > 500) return reply.code(400).send(errorResponse("Billing address is too long"));
  const org = await Organization.findByIdAndUpdate(orgId, { $set: {
    "billingDetails.gstin": gstin,
    "billingDetails.email": billingEmail,
    "billingDetails.address": billingAddress,
  } }, { returnDocument: "after" }).select("billingDetails");
  if (!org) return reply.code(404).send(errorResponse("Organization not found"));
  return reply.send(successResponse({ gstin, billingEmail, billingAddress }, "Billing details saved"));
}

export async function adminGetPaymentReviews(req: FastifyRequest, reply: FastifyReply) {
  try {
    const reviews = await SubscriptionPayment.find({ status: "captured_review" }).sort({ paidAt: -1 }).limit(100)
      .select("organizationId planId razorpayOrderId razorpayPaymentId amount currency status paidAt")
      .populate("organizationId", "name email").populate("planId", "name slug").lean();
    return reply.code(200).send(successResponse(reviews));
  } catch (err: any) {
    return reply.code(500).send(errorResponse("Failed to fetch payment reviews", err.message));
  }
}

// ─── ADMIN CONTROLLERS ──────────────────────────────────────────────

/**
 * Platform Admin: Get all plans
 */
export async function adminGetPlans(req: FastifyRequest, reply: FastifyReply) {
  try {
    const plans = await SaaSPlan.find({}).select("+editVersion").sort({ displayOrder: 1 }).lean();
    const formatted = plans.map(p => ({ ...p, id: p._id.toString(), editVersion: p.editVersion ?? 0 }));
    return reply.code(200).send(successResponse(formatted));
  } catch (err: any) {
    return reply.code(500).send(errorResponse("Failed to fetch admin plans", err.message));
  }
}

/**
 * Platform Admin: Create or update SaaS Plan
 */
export async function adminUpsertPlan(req: FastifyRequest, reply: FastifyReply) {
  try {
    const body = req.body as any;
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    const slug = typeof body?.slug === "string" ? body.slug.trim() : "";
    const description = typeof body?.description === "string" ? body.description.trim() : "";
    const fields: Record<string, string> = {};
    if (!name || name.length > 200) fields.name = "Enter a plan name of up to 200 characters.";
    if (body?.id === undefined && (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 100)) fields.slug = "Use up to 100 lowercase letters, numbers and hyphens.";
    if (!description) fields.description = "Enter a short plan description.";
    if (Object.keys(fields).length) return reply.code(400).send(errorResponse("Review the plan details.", { fields }));
    for (const key of ["selfServicePharmacy", "rootOnlyPharmacy", "standalonePharmacyOnly"]) {
      if (Object.hasOwn(body, key) && typeof body[key] !== "boolean") throw new CommandError(400, "Review the pharmacy plan availability and scope");
    }

    const editing = body.id !== undefined;
    if (editing && (typeof body.id !== "string" || !/^[a-f\d]{24}$/i.test(body.id))) throw new CommandError(400, "Invalid plan identifier");
    const existing = editing ? await SaaSPlan.findById(body.id).select("+editVersion") : null;
    if (editing && !existing) throw new CommandError(404, "Plan no longer exists");
    const version = existing?.editVersion ?? 0;
    const staleResponse = () => reply.code(409).send(errorResponse("The plan changed. Review your draft and reload the saved plan before applying your edits.", { code: "PLAN_CHANGED" }));
    if (existing && body.editVersion !== version) return staleResponse();
    if (existing && slug !== existing.slug) throw new CommandError(409, "The slug cannot change after the plan is created");
    if (existing && Object.hasOwn(body, "commercialFamily") && body.commercialFamily !== existing.commercialFamily) throw new CommandError(409, "The pricing model cannot change after the plan is created");
    if (existing && Object.hasOwn(body, "standalonePharmacyOnly") && body.standalonePharmacyOnly !== !!existing.standalonePharmacyOnly) throw new CommandError(409, "The standalone pharmacy scope cannot change after the plan is created");
    if (!existing && await SaaSPlan.exists({ slug })) return reply.code(409).send(errorResponse("That slug is already used.", { fields: { slug: "Choose a unique slug." } }));
    const previousData = existing?.toObject();
    const effective = { ...previousData, ...body, name, slug, description, limits: { ...previousData?.limits, ...body.limits } };
    if (effective.trialDays !== undefined && (!Number.isInteger(effective.trialDays) || effective.trialDays < 0 || effective.trialDays > 365)) fields.trialDays = "Enter 0 to 365 whole days.";
    for (const [key, max] of [["maxLocations", 100], ["maxDoctors", 10_000], ["maxStaff", 10_000], ["maxPatients", Number.MAX_SAFE_INTEGER]] as const) {
      const value = effective.limits[key];
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0 || value > max)) fields[key] = `Enter a whole number from 0 to ${max}.`;
    }
    if (Object.keys(fields).length) return reply.code(400).send(errorResponse("Review the plan limits.", { fields }));
    if (isProductPlan(effective)) {
      if (["starter", "professional", "enterprise"].includes(slug)) throw new CommandError(409, "Product catalogues need a separate slug from legacy tiers");
      const pricing = structuredClone(effective.commercialPricing);
      if (pricing && typeof pricing === "object") {
        for (const period of ["monthly", "annual"]) {
          if (pricing[period]?.additionalPharmacyPaise === null) delete pricing[period].additionalPharmacyPaise;
        }
        if (pricing.annual === null) delete pricing.annual;
        pricing.revision = existing?.commercialPricing?.revision ?? 1;
      }
      effective.commercialPricing = pricing;
      validateCommercialPlan(effective);
      const previous = existing?.commercialPricing?.revision;
      const previousPricing = previousData?.commercialPricing;
      if (previousPricing?.annual === null) delete previousPricing.annual;
      if (previousPricing?.monthly.additionalPharmacyPaise === null) delete previousPricing.monthly.additionalPharmacyPaise;
      if (previousPricing?.annual?.additionalPharmacyPaise === null) delete previousPricing.annual.additionalPharmacyPaise;
      const changed = existing && commercialFingerprint({ pricing: previousPricing, limits: previousData?.limits, legacyTier: previousData?.legacyTier, currency: previousData?.currency }) !==
        commercialFingerprint({ pricing: effective.commercialPricing, limits: effective.limits, legacyTier: effective.legacyTier, currency: effective.currency });
      if (previous && changed) effective.commercialPricing.revision = previous + 1;
    } else if (body.commercialPricing) throw new CommandError(400, "Product prices require an explicit commercial family");
    if (effective.selfServicePharmacy === true && effective.rootOnlyPharmacy === true) throw new CommandError(400, "Choose either public signup or Root-assisted setup");
    if (effective.standalonePharmacyOnly === true && (!isProductPlan(effective) || effective.limits.maxDoctors !== 0)) {
      throw new CommandError(400, "Standalone pharmacy plans require location pricing and zero doctor seats");
    }
    if ((effective.selfServicePharmacy === true || effective.rootOnlyPharmacy === true) &&
      (!isProductPlan(effective) || !Number.isInteger(effective.trialDays) || effective.trialDays < 1 || effective.limits.maxStaff < 1 || effective.limits.maxLocations < 1)) {
      throw new CommandError(400, "Pharmacy setup requires a product plan, at least one trial day, one branch and one staff seat");
    }
    if (effective.selfServicePharmacy === true || effective.rootOnlyPharmacy === true) {
      previewPharmacyTrial({ ...effective, id: existing?.id ?? "000000000000000000000003" });
    }
    const allowed = ["name", "slug", "description", "monthlyPrice", "annualPrice", "currency", "trialDays", "selfServicePharmacy", "rootOnlyPharmacy", "standalonePharmacyOnly", "status", "displayOrder", "isPopular", "limits", "features", "legacyTier", "commercialFamily", "commercialPricing"];
    const values = Object.fromEntries(allowed.filter(key => Object.hasOwn(effective, key)).map(key => [key, effective[key]]));
    const versionMatch = version === 0 ? { $in: [0, null] } : version;
    const plan = existing
      ? await SaaSPlan.findOneAndUpdate({ _id: existing.id, editVersion: versionMatch }, { $set: { ...values, editVersion: version + 1 } }, { returnDocument: "after", runValidators: true }).select("+editVersion")
      : await SaaSPlan.create(values);
    if (!plan) return staleResponse();

    return reply.code(200).send(successResponse({ ...plan.toJSON(), editVersion: plan.editVersion ?? 0 }, "SaaS Plan saved successfully"));
  } catch (err: any) {
    if (err instanceof CommandError) return reply.code(err.statusCode).send(errorResponse(err.message));
    if (err.code === 11000 && err.keyPattern?.slug) return reply.code(409).send(errorResponse("That slug is already used.", { fields: { slug: "Choose a unique slug." } }));
    if (err.name === "ValidationError") {
      const fields = Object.fromEntries(Object.keys(err.errors).map(path => [path, "Enter a valid value."]));
      return reply.code(400).send(errorResponse("Review the highlighted plan settings.", { fields }));
    }
    req.log.error({ error: safeError(err) }, "Unable to save SaaS plan");
    return reply.code(500).send(errorResponse("Unable to save the plan. Check the plan list before trying again."));
  }
}

/**
 * Platform Admin: List all subscriptions across platform
 */
export async function adminGetSubscriptions(req: FastifyRequest, reply: FastifyReply) {
  try {
    const subscriptions = await Subscription.find({})
      .populate("organizationId", "name city email plan")
      .populate("planId")
      .sort({ createdAt: -1 })
      .lean();

    // Only return subscriptions with an active/existing organization
    const validSubscriptions = subscriptions.filter((s: any) => s.organizationId);
    const formatted = validSubscriptions.map((s: any) => ({ ...s, id: s._id.toString() }));
    return reply.code(200).send(successResponse(formatted));
  } catch (err: any) {
    return reply.code(500).send(errorResponse("Failed to fetch admin subscriptions", err.message));
  }
}

/**
 * Platform Admin: Extend Trial Period for an organization
 */
export async function adminExtendTrial(req: FastifyRequest, reply: FastifyReply) {
  const { id } = req.params as { id: string };
  const { extraDays, expectedStatus, expectedEnd } = (req.body || {}) as {
    extraDays?: number; expectedStatus?: string; expectedEnd?: string;
  };
  if (!/^[a-f\d]{24}$/i.test(id) || typeof extraDays !== "number" || !Number.isSafeInteger(extraDays) || extraDays < 1 || extraDays > 365) {
    return reply.code(400).send(errorResponse("Enter between 1 and 365 whole days"));
  }
  if (typeof expectedStatus !== "string" || typeof expectedEnd !== "string" || !Number.isFinite(Date.parse(expectedEnd))) {
    return reply.code(400).send(errorResponse("Review the current subscription and end date before extending access"));
  }

  try {
    const { eventBus } = await import("../events/eventBus.ts");
    const { EVENT_TYPES } = await import("../events/types.ts");
    const { subscription, title, endLabel } = await withTransaction(async session => {
      if (!session?.inTransaction()) throw new CommandError(503, "Subscription extension requires a transaction-capable database");
      const current = await Subscription.findById(id).session(session);
      if (!current) throw new CommandError(404, "Subscription not found");
      const access = current.status === "active";
      const end = access ? current.currentPeriodEnd : current.trialEndsAt;
      if (current.status !== expectedStatus || end?.getTime() !== Date.parse(expectedEnd)) {
        throw new CommandError(409, "The subscription changed. Review its current end date before extending it");
      }
      const legacyTrial = !current.entitlementSource && (current.status === "trialing" ||
        current.trialEndsAt.getTime() === current.currentPeriodEnd.getTime());
      const trial = ["trialing", "expired"].includes(current.status) &&
        (current.entitlementSource === "trial" || legacyTrial);
      if ((!access && !trial) || current.cancelledAt || current.pendingCheckout?.paymentId) {
        throw new CommandError(409, "This subscription needs a reviewed grant or payment resolution");
      }
      if (legacyTrial && trial && await SubscriptionPayment.exists({
        subscriptionId: current._id, status: { $in: ["created", "captured", "captured_review", "refunded"] },
      }).session(session)) {
        throw new CommandError(409, "Review this subscription's payment history before extending it");
      }
      if (access && current.entitlementSource === "paid" && !current.commercialQuote) {
        const payment = await SubscriptionPayment.findOne({
          subscriptionId: current._id, status: { $in: ["captured", "refunded"] },
        }).sort({ paidAt: -1, _id: -1 }).select("status").session(session);
        if (payment?.status !== "captured") throw new CommandError(409, "A current captured payment is required to extend paid access");
      }

      const now = new Date();
      const newEnd = new Date(Math.max(end.getTime(), now.getTime()) + extraDays * 86_400_000);
      const update = access ? { currentPeriodEnd: newEnd } : { status: "trialing", entitlementSource: "trial", trialEndsAt: newEnd, currentPeriodEnd: newEnd };
      const subscription = await Subscription.findOneAndUpdate({ _id: current._id, status: current.status,
        [access ? "currentPeriodEnd" : "trialEndsAt"]: end }, {
        $set: { ...update, lastBillingChangeAt: now }, $inc: { __v: 1 },
      }, { session, returnDocument: "after", runValidators: true });
      if (!subscription) throw new CommandError(409, "The subscription changed. Review its current end date before extending it");

      const organizationId = subscription.organizationId.toString();
      const entitlement = await getOrganizationProductEntitlements(organizationId, now, session);
      if (entitlement.mode === "review_required") throw new CommandError(409, "Review the existing product entitlement before extending access");
      const title = access ? "Subscription access extended" : "Free trial extended";
      const endLabel = newEnd.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" });
      await eventBus.publishDurable({
        eventId: `subscription-extension:${subscription.id}:${newEnd.getTime()}`,
        eventType: EVENT_TYPES.SYSTEM_ALERT,
        category: "billing",
        organizationId,
        title,
        message: `The new end date is ${endLabel}.`,
        severity: "success",
        actionUrl: "/dashboard/settings/billing",
      }, session);
      return { subscription, title, endLabel };
    });

    try {
      const organization = await Organization.findById(subscription.organizationId).select("email");
      if (organization?.email && !organization.email.includes("placeholder.com")) {
        await enqueueTransactionalEmail({
          to: organization.email,
          subject: `[Ekavyu] ${title}`,
          html: `<p>${title}. The new end date is ${endLabel}.</p>`,
          idempotencyKey: `transactional-email:subscription-extension:${subscription.id}:${subscription.currentPeriodEnd.getTime()}`,
        });
      }
    } catch (error) {
      req.log.warn({ error: safeError(error) }, "Could not enqueue subscription extension email");
    }
    return reply.code(200).send(successResponse(subscription, title));
  } catch (error) {
    if (error instanceof CommandError) return reply.code(error.statusCode).send(errorResponse(error.message));
    req.log.error({ error: safeError(error) }, "Subscription extension failed");
    return reply.code(500).send(errorResponse("Could not extend subscription access"));
  }
}

/**
 * Platform Admin: Explicit, attributed manual entitlement grant.
 */
export async function adminActivateSubscription(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "no-store");
  try {
    const { id } = req.params as { id: string };
    const { planSlug, billingCycle = "monthly", reason, quoteToken, grantKind = "manual" } = (req.body || {}) as { planSlug?: string; billingCycle?: "monthly" | "annual"; reason?: string; quoteToken?: string; grantKind?: "manual" | "trial" };
    if (!planSlug || !reason?.trim() || reason.trim().length < 10) {
      return reply.code(400).send(errorResponse("An active plan and a reason of at least 10 characters are required for a manual grant"));
    }

    const plan = await SaaSPlan.findOne({ slug: planSlug, status: "active" });
    if (!plan) return reply.code(400).send(errorResponse("Selected plan is not active"));
    if (isProductPlan(plan) && !quoteToken) return reply.code(409).send(errorResponse("Product subscriptions require a reviewed location selection and activation workflow"));
    if (!["manual", "trial"].includes(grantKind) || grantKind === "trial" && (!isProductPlan(plan) || !Number.isSafeInteger(plan.trialDays) || plan.trialDays < 1 || plan.trialDays > 365)) throw new CommandError(400, "A configured product trial duration is required");

    const now = new Date();
    if (billingCycle !== "monthly" && billingCycle !== "annual") return reply.code(400).send(errorResponse("Invalid billing cycle"));
    const periodEnd = addBillingPeriod(now, billingCycle);

    const subscription = await withTransaction(async (session) => {
      const target = await Subscription.findById(id).session(session);
      if (!target) return null;
      if (target.pendingCheckout?.paymentId) throw new Error("A checkout is in progress for this organization");
      const quote = isProductPlan(plan) ? openProductQuote(quoteToken, String(target.organizationId), plan.id, billingCycle) : undefined;
      if (target.commercialQuote && !quote) throw new CommandError(409, "A product subscription requires a reviewed product selection");
      if (quote) {
        await validateFreshProductQuote(quote, plan, session);
        await validateProductFootprint(quote, session, true);
        assertProductChangeAllowed(target, quote, now);
      }
      target.planId = plan._id;
      target.set("commercialQuote", quote);
      target.status = grantKind === "trial" ? "trialing" : "active";
      target.entitlementSource = grantKind;
      target.manualGrantReason = reason.trim();
      target.manualGrantedBy = req.user!.id as any;
      target.manualGrantedAt = now;
      target.cancelledAt = null;
      target.billingCycle = billingCycle;
      target.currentPeriodStart = now;
      target.currentPeriodEnd = periodEnd;
      if (grantKind === "trial") {
        target.trialStartedAt = now;
        target.trialEndsAt = new Date(now.getTime() + plan.trialDays * 86400000);
        target.currentPeriodEnd = target.trialEndsAt;
      }
      target.lastBillingChangeAt = now;
      await target.save({ session });
      const organization = await Organization.findByIdAndUpdate(target.organizationId, {
        plan: plan.legacyTier || plan.slug,
        maxLocations: quote?.entitlements.maxLocations ?? plan.limits?.maxLocations ?? 1,
        maxDoctors: quote?.entitlements.maxDoctors ?? plan.limits?.maxDoctors ?? 2,
        maxStaff: quote?.entitlements.maxStaff ?? plan.limits?.maxStaff ?? 5,
      }, { session });
      if (!organization) throw new Error("Subscription organization not found");
      return target;
    });
    if (!subscription) return reply.code(404).send(errorResponse("Subscription not found"));

    return reply.code(200).send(successResponse(subscription, "Manual subscription access granted"));
  } catch (err: any) {
    return reply.code(err instanceof CommandError ? err.statusCode : 500).send(errorResponse("Failed to activate subscription", err.message));
  }
}

/**
 * Platform Admin: Refund Payment
 */
export async function adminRefundPayment(req: FastifyRequest, reply: FastifyReply) {
  try {
    const { paymentId } = req.params as { paymentId: string };
    const payment = await SubscriptionPayment.findById(paymentId);
    if (!payment) {
      return reply.code(404).send(errorResponse("Payment record not found"));
    }
    if ((payment.status !== "captured" && payment.status !== "captured_review") || !payment.razorpayPaymentId) {
      return reply.code(409).send(errorResponse("Only a captured provider payment can be refunded"));
    }

    const refund = await razorpayService.processRefund({
      paymentId: payment.razorpayPaymentId,
      amount: payment.amount,
    });

    await withTransaction(async session => {
      const current = await SubscriptionPayment.findById(payment._id).session(session);
      if (!current) throw new Error("Refunded payment needs reconciliation");
      current.status = "refunded";
      await current.save({ session });
      await SaaSInvoice.findOneAndUpdate({ paymentId: payment._id }, { status: "refunded" }, { session });
      // Serialize revocation with product new-business transactions and activation.
      await Subscription.findOneAndUpdate({ _id: payment.subscriptionId }, { $inc: { __v: 1 } }, { session });
    });

    return reply.code(200).send(successResponse(refund, "Refund processed successfully"));
  } catch (err: any) {
    return reply.code(400).send(errorResponse("Failed to process refund", err.message));
  }
}

/**
 * Platform Admin: Get dynamic Razorpay Gateway credentials from MongoDB
 */
export async function adminGetRazorpayConfig(req: FastifyRequest, reply: FastifyReply) {
  try {
    const { SaaSConfig } = await import("../models/SaaSConfig.ts");
    const config = await SaaSConfig.findOne({ key: "platform_config" }).lean();
    const rawKeySecret = config?.razorpayKeySecret || process.env.RAZORPAY_KEY_SECRET || "";
    const rawWebhookSecret = config?.razorpayWebhookSecret || process.env.RAZORPAY_WEBHOOK_SECRET || "";

    return reply.code(200).send(successResponse({
      keyId: config?.razorpayKeyId || process.env.RAZORPAY_KEY_ID || "",
      keySecret: rawKeySecret ? "••••••••••••••••" : "",
      webhookSecret: rawWebhookSecret ? "••••••••••••••••" : "",
      hasKeySecret: Boolean(rawKeySecret),
      hasWebhookSecret: Boolean(rawWebhookSecret),
      isLiveMode: config?.isLiveMode || false,
    }));
  } catch (err: any) {
    return reply.code(500).send(errorResponse("Failed to fetch Razorpay gateway config", err.message));
  }
}

/**
 * Platform Admin: Save dynamic Razorpay Gateway credentials into MongoDB
 */
export async function adminSaveRazorpayConfig(req: FastifyRequest, reply: FastifyReply) {
  try {
    const { SaaSConfig } = await import("../models/SaaSConfig.ts");
    const { keyId, keySecret, webhookSecret, isLiveMode } = req.body as {
      keyId: string;
      keySecret?: string;
      webhookSecret?: string;
      isLiveMode?: boolean;
    };

    const existing = await SaaSConfig.findOne({ key: "platform_config" });
    if (typeof keyId !== "string" || !/^rzp_(test|live)_/.test(keyId.trim())) {
      return reply.code(400).send(errorResponse("A valid Razorpay test or live Key ID is required"));
    }
    if (Boolean(isLiveMode) !== keyId.trim().startsWith("rzp_live_")) {
      return reply.code(400).send(errorResponse("Gateway mode must match the Razorpay Key ID"));
    }

    const updateFields: any = {
      key: "platform_config",
      razorpayKeyId: (keyId || "").trim(),
      isLiveMode: isLiveMode || false,
    };

    const trimmedKeySecret = (keySecret || "").trim();
    if (trimmedKeySecret && !trimmedKeySecret.includes("••••")) {
      updateFields.razorpayKeySecret = trimmedKeySecret;
    } else if (existing?.razorpayKeySecret) {
      updateFields.razorpayKeySecret = existing.razorpayKeySecret;
    }

    const trimmedWebhookSecret = (webhookSecret || "").trim();
    if (trimmedWebhookSecret && !trimmedWebhookSecret.includes("••••")) {
      updateFields.razorpayWebhookSecret = trimmedWebhookSecret;
    } else if (existing?.razorpayWebhookSecret) {
      updateFields.razorpayWebhookSecret = existing.razorpayWebhookSecret;
    }

    const changesCredentials = Boolean(existing && (
      (existing.razorpayKeyId && existing.razorpayKeyId !== updateFields.razorpayKeyId) ||
      (updateFields.razorpayKeySecret && updateFields.razorpayKeySecret !== existing.razorpayKeySecret) ||
      (updateFields.razorpayWebhookSecret && updateFields.razorpayWebhookSecret !== existing.razorpayWebhookSecret)
    ));
    if (changesCredentials && await SubscriptionPayment.exists({ status: "created" })) {
      return reply.code(409).send(errorResponse("Reconcile open checkout orders before rotating Razorpay credentials"));
    }

    const config = await SaaSConfig.findOneAndUpdate(
      { key: "platform_config" },
      { $set: updateFields },
      { upsert: true, returnDocument: "after" }
    );

    return reply.code(200).send(successResponse({
      keyId: config.razorpayKeyId || "",
      keySecret: config.razorpayKeySecret ? "••••••••••••••••" : "",
      webhookSecret: config.razorpayWebhookSecret ? "••••••••••••••••" : "",
      hasKeySecret: Boolean(config.razorpayKeySecret),
      hasWebhookSecret: Boolean(config.razorpayWebhookSecret),
      isLiveMode: config.isLiveMode || false,
    }, "Platform Razorpay Gateway credentials saved securely!"));
  } catch (err: any) {
    return reply.code(500).send(errorResponse("Failed to save Razorpay config to MongoDB", err.message));
  }
}
