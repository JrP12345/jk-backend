import { CommandError } from "../services/CommandReceiptService.ts";
import { redisClient } from "./redis.ts";

interface LocalBucket {
  timestamps: number[];
  consecutiveValidationErrors: number;
  cooldownUntilMs: number;
}

const localBuckets = new Map<string, LocalBucket>();
let maxPerMinuteOverride: number | null = null;
let validationStreakOverride: number | null = null;

const DEFAULT_MAX_PER_MINUTE = Math.max(10, Number(process.env.PHARMACY_GATEWAY_RATE_LIMIT_PER_MINUTE || 60));
const DEFAULT_VALIDATION_STREAK_LIMIT = Math.max(3, Number(process.env.PHARMACY_GATEWAY_ERROR_STREAK_LIMIT || 5));
const COOLDOWN_MS = 30_000;

export function configureGatewayThrottleForTesting(opts: { maxPerMinute?: number | null; validationStreakLimit?: number | null } | null) {
  if (process.env.NODE_ENV === "production" && opts !== null) {
    throw new Error("Gateway throttle testing overrides are not allowed in production");
  }
  maxPerMinuteOverride = opts?.maxPerMinute ?? null;
  validationStreakOverride = opts?.validationStreakLimit ?? null;
}

export function resetGatewayThrottleForTesting() {
  if (process.env.NODE_ENV === "production") {
    throw new Error("Resetting gateway throttle for tests is not allowed in production");
  }
  localBuckets.clear();
  maxPerMinuteOverride = null;
  validationStreakOverride = null;
}

function throttleKey(scope: { organizationId: string; locationId: string; gstin: string; providerType: string; environment: string }): string {
  return `gwthrottle:${scope.organizationId}:${scope.locationId}:${scope.gstin}:${scope.providerType}:${scope.environment}`;
}

export async function consumeGatewayRateLimit(scope: {
  organizationId: string;
  locationId: string;
  gstin: string;
  providerType: string;
  environment: string;
}): Promise<{ remaining: number; limitPerMinute: number }> {
  const key = throttleKey(scope);
  const maxPerMinute = maxPerMinuteOverride ?? DEFAULT_MAX_PER_MINUTE;
  const now = Date.now();
  const windowStart = now - 60_000;

  if (redisClient?.status === "ready") {
    const cooldownRaw = await redisClient.get(`${key}:cooldown`).catch(() => null);
    const cooldownUntil = cooldownRaw ? Number(cooldownRaw) : 0;
    if (cooldownUntil > now) {
      const waitSec = Math.max(1, Math.ceil((cooldownUntil - now) / 1000));
      throw new CommandError(
        429,
        `Compliance gateway temporarily paused (${waitSec}s cooldown) after repeated validation rejections to protect GSTIN ${scope.gstin} from portal lockouts.`,
      );
    }
    const rKey = `${key}:req`;
    const member = `${now}:${Math.random().toString(36).slice(2, 8)}`;
    const count = await redisClient.eval(
      "redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1]); local c = redis.call('ZCARD', KEYS[1]); if c >= tonumber(ARGV[3]) then return -1 end; redis.call('ZADD', KEYS[1], ARGV[2], ARGV[4]); redis.call('PEXPIRE', KEYS[1], 70000); return c + 1",
      1,
      rKey,
      windowStart,
      now,
      maxPerMinute,
      member,
    ) as number;
    if (count < 0) {
      throw new CommandError(
        429,
        `Compliance gateway outbound rate limit (${maxPerMinute}/min) reached for GSTIN ${scope.gstin}. Retry shortly.`,
      );
    }
    return { remaining: Math.max(0, maxPerMinute - count), limitPerMinute: maxPerMinute };
  }

  let bucket = localBuckets.get(key);
  if (!bucket) {
    bucket = { timestamps: [], consecutiveValidationErrors: 0, cooldownUntilMs: 0 };
    localBuckets.set(key, bucket);
  }
  if (bucket.cooldownUntilMs > now) {
    const waitSec = Math.max(1, Math.ceil((bucket.cooldownUntilMs - now) / 1000));
    throw new CommandError(
      429,
      `Compliance gateway temporarily paused (${waitSec}s cooldown) after repeated validation rejections to protect GSTIN ${scope.gstin} from portal lockouts.`,
    );
  }
  bucket.timestamps = bucket.timestamps.filter(ts => ts > windowStart);
  if (bucket.timestamps.length >= maxPerMinute) {
    throw new CommandError(
      429,
      `Compliance gateway outbound rate limit (${maxPerMinute}/min) reached for GSTIN ${scope.gstin}. Retry shortly.`,
    );
  }
  bucket.timestamps.push(now);
  return { remaining: Math.max(0, maxPerMinute - bucket.timestamps.length), limitPerMinute: maxPerMinute };
}

export async function recordGatewayThrottleOutcome(
  scope: { organizationId: string; locationId: string; gstin: string; providerType: string; environment: string },
  outcome: "success" | "validation_or_auth_error" | "rate_limited" | "transient_error",
  retryAfterMs?: number,
) {
  const key = throttleKey(scope);
  const streakLimit = validationStreakOverride ?? DEFAULT_VALIDATION_STREAK_LIMIT;
  const now = Date.now();

  if (redisClient?.status === "ready") {
    if (outcome === "success") {
      await Promise.all([
        redisClient.del(`${key}:streak`).catch(() => {}),
        redisClient.del(`${key}:cooldown`).catch(() => {}),
      ]);
      return;
    }
    if (outcome === "rate_limited") {
      const until = now + Math.max(5_000, Math.min(retryAfterMs || COOLDOWN_MS, 60_000));
      await redisClient.set(`${key}:cooldown`, String(until), "PX", 70_000).catch(() => {});
      return;
    }
    if (outcome === "validation_or_auth_error") {
      const next = await redisClient.incr(`${key}:streak`).catch(() => 0);
      await redisClient.pexpire(`${key}:streak`, 180_000).catch(() => {});
      if (next >= streakLimit) {
        await redisClient.set(`${key}:cooldown`, String(now + COOLDOWN_MS), "PX", COOLDOWN_MS + 10_000).catch(() => {});
      }
    }
    return;
  }

  let bucket = localBuckets.get(key);
  if (!bucket) {
    bucket = { timestamps: [], consecutiveValidationErrors: 0, cooldownUntilMs: 0 };
    localBuckets.set(key, bucket);
  }
  if (outcome === "success") {
    bucket.consecutiveValidationErrors = 0;
    bucket.cooldownUntilMs = 0;
  } else if (outcome === "rate_limited") {
    bucket.cooldownUntilMs = now + Math.max(5_000, Math.min(retryAfterMs || COOLDOWN_MS, 60_000));
  } else if (outcome === "validation_or_auth_error") {
    bucket.consecutiveValidationErrors += 1;
    if (bucket.consecutiveValidationErrors >= streakLimit) {
      bucket.cooldownUntilMs = now + COOLDOWN_MS;
    }
  }
}

export async function clearGatewayThrottleCooldown(scope: {
  organizationId: string;
  locationId: string;
  gstin: string;
  providerType: string;
  environment: string;
}) {
  const key = throttleKey(scope);
  localBuckets.delete(key);
  if (redisClient?.status === "ready") {
    await Promise.all([
      redisClient.del(`${key}:streak`).catch(() => {}),
      redisClient.del(`${key}:cooldown`).catch(() => {}),
    ]);
  }
}

export async function getGatewayThrottleSnapshot(scope: {
  organizationId: string;
  locationId: string;
  gstin: string;
  providerType: string;
  environment: string;
}): Promise<{
  limitPerMinute: number;
  usedLastMinute: number;
  remainingThisMinute: number;
  consecutiveValidationErrors: number;
  cooldownActive: boolean;
  cooldownUntil: string | null;
}> {
  const key = throttleKey(scope);
  const limitPerMinute = maxPerMinuteOverride ?? DEFAULT_MAX_PER_MINUTE;
  const now = Date.now();
  const windowStart = now - 60_000;

  if (redisClient?.status === "ready") {
    await redisClient.zremrangebyscore(`${key}:req`, "-inf", windowStart).catch(() => 0);
    const [used, streakRaw, cooldownRaw] = await Promise.all([
      redisClient.zcard(`${key}:req`).catch(() => 0),
      redisClient.get(`${key}:streak`).catch(() => "0"),
      redisClient.get(`${key}:cooldown`).catch(() => null),
    ]);
    const cooldownMs = cooldownRaw ? Number(cooldownRaw) : 0;
    return {
      limitPerMinute,
      usedLastMinute: used,
      remainingThisMinute: Math.max(0, limitPerMinute - used),
      consecutiveValidationErrors: Number(streakRaw || 0) || 0,
      cooldownActive: cooldownMs > now,
      cooldownUntil: cooldownMs > now ? new Date(cooldownMs).toISOString() : null,
    };
  }

  const bucket = localBuckets.get(key);
  const used = bucket ? bucket.timestamps.filter(ts => ts > windowStart).length : 0;
  const cooldownMs = bucket?.cooldownUntilMs || 0;
  return {
    limitPerMinute,
    usedLastMinute: used,
    remainingThisMinute: Math.max(0, limitPerMinute - used),
    consecutiveValidationErrors: bucket?.consecutiveValidationErrors || 0,
    cooldownActive: cooldownMs > now,
    cooldownUntil: cooldownMs > now ? new Date(cooldownMs).toISOString() : null,
  };
}
