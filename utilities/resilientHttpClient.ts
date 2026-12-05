import crypto from "node:crypto";
import { requestContextStore } from "./context.ts";
import { withConcurrencyBudget } from "./concurrencyBudget.ts";
import { MAX_PROVIDER_CONCURRENCY } from "./scalability.ts";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";

export interface CircuitBreakerOptions {
  failureThreshold?: number; // Number of consecutive failures to open circuit (default: 5)
  resetTimeoutMs?: number; // Cooldown before trying half-open (default: 20000ms)
  halfOpenSuccessThreshold?: number; // Number of consecutive successes to close circuit (default: 2)
}

class CircuitBreaker {
  public state: "CLOSED" | "OPEN" | "HALF_OPEN" = "CLOSED";
  public failures = 0;
  public successes = 0;
  public lastFailureTime = 0;
  private halfOpenInFlight = false;
  public readonly name: string;
  public readonly options: Required<CircuitBreakerOptions>;

  constructor(
    name: string,
    options: Required<CircuitBreakerOptions> = {
      failureThreshold: 5,
      resetTimeoutMs: 20_000,
      halfOpenSuccessThreshold: 2,
    },
  ) {
    this.name = name;
    this.options = options;
  }

  public canExecute(): boolean {
    const now = Date.now();
    if (this.state === "OPEN") {
      if (now - this.lastFailureTime > this.options.resetTimeoutMs) {
        this.state = "HALF_OPEN";
        this.successes = 0;
        this.halfOpenInFlight = true;
        return true;
      }
      return false;
    }
    if (this.state === "HALF_OPEN") {
      if (this.halfOpenInFlight) return false;
      this.halfOpenInFlight = true;
    }
    return true;
  }

  public recordSuccess(): void {
    this.halfOpenInFlight = false;
    if (this.state === "HALF_OPEN") {
      this.successes++;
      if (this.successes >= this.options.halfOpenSuccessThreshold) {
        this.state = "CLOSED";
        this.failures = 0;
      }
    } else {
      this.failures = 0;
    }
  }

  public recordFailure(): void {
    this.halfOpenInFlight = false;
    this.failures++;
    this.lastFailureTime = Date.now();
    if (this.state === "HALF_OPEN" || this.failures >= this.options.failureThreshold) {
      this.state = "OPEN";
    }
  }
}

export interface ProviderMetrics {
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  circuitBreakerTrips: number;
  totalLatencyMs: number;
  averageLatencyMs: number;
  lastError?: string;
  lastErrorTime?: string;
}

export class CircuitBreakerOpenError extends Error {
  public readonly provider: string;

  constructor(provider: string) {
    super(`Circuit breaker is OPEN for provider '${provider}'. Request rejected to prevent amplification.`);
    this.name = "CircuitBreakerOpenError";
    this.provider = provider;
  }
}

export class AmbiguousOutcomeError extends Error {
  public readonly provider: string;
  public readonly idempotencyKey?: string;
  public readonly originalError?: any;

  constructor(
    provider: string,
    idempotencyKey?: string,
    originalError?: any,
  ) {
    super(
      `Ambiguous outcome for provider '${provider}' with idempotency key '${idempotencyKey || "none"}'. Mutation state cannot be confirmed. Manual or automated reconciliation required.`,
    );
    this.name = "AmbiguousOutcomeError";
    this.provider = provider;
    this.idempotencyKey = idempotencyKey;
    this.originalError = originalError;
  }
}

export class RedirectBlockedError extends Error {
  public readonly provider: string;
  public readonly status: number;

  constructor(provider: string, status = 302) {
    super(`Blocked HTTP redirect (status ${status}) from provider '${provider}' to protect credentials and egress policy.`);
    this.name = "RedirectBlockedError";
    this.provider = provider;
    this.status = status;
  }
}

export interface ResilientRequestOptions {
  provider: string; // e.g. "razorpay", "whatsapp", "abdm", "sms"
  method?: HttpMethod;
  headers?: Record<string, string>;
  body?: any;
  timeoutMs?: number; // Explicit timeout (mandatory default 10s)
  totalTimeoutMs?: number;
  idempotencyKey?: string;
  correlationId?: string;
  isIdempotent?: boolean; // Override automated classification
  maxRetries?: number;
  enableCircuitBreaker?: boolean;
  rejectRedirects?: boolean;
}

export interface ResilientResponse<T = any> {
  status: number;
  headers: Headers;
  data: T;
  latencyMs: number;
  retries: number;
}

export class ResilientHttpClient {
  private circuitBreakers: Map<string, CircuitBreaker> = new Map();
  private metrics: Map<string, ProviderMetrics> = new Map();

  private getCircuitBreaker(provider: string): CircuitBreaker {
    if (!this.circuitBreakers.has(provider)) {
      this.circuitBreakers.set(provider, new CircuitBreaker(provider));
    }
    return this.circuitBreakers.get(provider)!;
  }

  private getMetrics(provider: string): ProviderMetrics {
    if (!this.metrics.has(provider)) {
      this.metrics.set(provider, {
        totalRequests: 0,
        successfulRequests: 0,
        failedRequests: 0,
        circuitBreakerTrips: 0,
        totalLatencyMs: 0,
        averageLatencyMs: 0,
      });
    }
    return this.metrics.get(provider)!;
  }

  public getAllMetrics(): Record<string, ProviderMetrics> {
    const result: Record<string, ProviderMetrics> = {};
    for (const [provider, metric] of this.metrics.entries()) {
      result[provider] = { ...metric };
    }
    return result;
  }

  /**
   * Safe classification: GET, HEAD, OPTIONS, PUT, DELETE are idempotent by HTTP spec.
   * POST and PATCH are only safe to retry if an explicit idempotencyKey is supplied.
   */
  public isOperationSafeToRetry(method: HttpMethod, hasIdempotencyKey: boolean, override?: boolean): boolean {
    if (typeof override === "boolean") return override;
    const idempotentMethods = ["GET", "HEAD", "OPTIONS", "PUT", "DELETE"];
    if (idempotentMethods.includes(method)) return true;
    return hasIdempotencyKey;
  }

  /**
   * Parse Retry-After header adhering to RFC 7231
   */
  private parseRetryAfter(response: Response): number | null {
    const header = response.headers.get("retry-after");
    if (!header) return null;

    const seconds = parseInt(header, 10);
    if (!isNaN(seconds)) {
      return Math.max(100, Math.min(seconds * 1000, 30_000));
    }

    const dateMs = new Date(header).getTime();
    if (!isNaN(dateMs)) {
      return Math.max(100, Math.min(dateMs - Date.now(), 30_000));
    }

    return null;
  }

  /**
   * Execute outbound HTTP call with explicit timeout, circuit breaker, bounded retry, and telemetry.
   */
  public async request<T = any>(url: string, options: ResilientRequestOptions): Promise<ResilientResponse<T>> {
    return withConcurrencyBudget(`provider:${options.provider}`, MAX_PROVIDER_CONCURRENCY, () => this.requestBounded<T>(url, options));
  }
  private async requestBounded<T = any>(url: string, options: ResilientRequestOptions): Promise<ResilientResponse<T>> {
    const provider = options.provider;
    const method = (options.method || "GET").toUpperCase() as HttpMethod;
    const timeoutMs = options.timeoutMs || 10_000;
    const hasIdempotency = !!options.idempotencyKey;
    const safeToRetry = this.isOperationSafeToRetry(method, hasIdempotency, options.isIdempotent);
    const maxRetries = options.maxRetries ?? (safeToRetry ? 2 : 0);
    const useCircuitBreaker = options.enableCircuitBreaker !== false;

    const breaker = useCircuitBreaker ? this.getCircuitBreaker(provider) : null;
    const metric = this.getMetrics(provider);

    // 1. Check Circuit Breaker
    if (breaker && !breaker.canExecute()) {
      metric.circuitBreakerTrips++;
      throw new CircuitBreakerOpenError(provider);
    }

    // 2. Prepare Headers (inject Correlation ID & Idempotency Key)
    const context = requestContextStore.getStore();
    const correlationId =
      options.correlationId ||
      context?.correlationId ||
      crypto.randomUUID();

    const headers: Record<string, string> = {
      "X-Correlation-ID": correlationId,
      "X-Request-ID": correlationId,
      ...(options.headers || {}),
    };

    if (options.idempotencyKey) {
      headers["Idempotency-Key"] = options.idempotencyKey;
      headers["X-Idempotency-Key"] = options.idempotencyKey;
    }

    if (options.body && typeof options.body === "object" && !(options.body instanceof FormData || options.body instanceof URLSearchParams)) {
      if (!headers["Content-Type"]) {
        headers["Content-Type"] = "application/json";
      }
    }

    const requestBody =
      options.body && typeof options.body === "object" && headers["Content-Type"]?.includes("application/json")
        ? JSON.stringify(options.body)
        : options.body;

    let attempt = 0;
    const startTime = Date.now();
    const deadline = startTime + (options.totalTimeoutMs || 8_000);

    while (attempt <= maxRetries) {
      if (Date.now() >= deadline) { breaker?.recordFailure(); throw new Error("Provider total deadline exceeded"); }
      attempt++;
      metric.totalRequests++;

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), Math.max(1, Math.min(timeoutMs, deadline - Date.now())));
      const attemptStart = Date.now();

      let response: Response;
      let data: any;
      try {
        response = await fetch(url, {
          method,
          headers,
          body: requestBody,
          signal: controller.signal,
          ...(options.rejectRedirects ? { redirect: "manual" as RequestRedirect } : {}),
        });
        if (options.rejectRedirects && (response.redirected || (response.status >= 300 && response.status < 400))) {
          clearTimeout(timeoutId);
          breaker?.recordFailure();
          metric.failedRequests++;
          metric.lastError = `Redirect blocked: HTTP ${response.status}`;
          metric.lastErrorTime = new Date().toISOString();
          throw new RedirectBlockedError(provider, response.status || 302);
        }
        const contentType = response.headers.get("content-type") || "";
        data = contentType.includes("application/json") ? await response.json() : await response.text();
      } catch (err: any) {
        clearTimeout(timeoutId);
        if (err instanceof RedirectBlockedError) throw err;
        clearTimeout(timeoutId);
        metric.failedRequests++;
        metric.lastError = err?.message || "Outbound HTTP failed";
        metric.lastErrorTime = new Date().toISOString();
        breaker?.recordFailure();

        // Safe retry on network or timeout failure
        if (safeToRetry && attempt <= maxRetries) {
          const backoff = Math.min(10_000, 500 * Math.pow(2, attempt - 1) + Math.random() * 200);
          await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(backoff, deadline - Date.now()))));
          continue;
        }

        // A transport failure cannot prove whether a non-idempotent mutation took effect.
        if (!safeToRetry) {
          throw new AmbiguousOutcomeError(provider, options.idempotencyKey, err);
        }

        throw err;
      }

      clearTimeout(timeoutId);
      const latencyMs = Date.now() - attemptStart;
      metric.totalLatencyMs += latencyMs;
      metric.averageLatencyMs = Math.round(metric.totalLatencyMs / metric.totalRequests);

      if (response.ok) {
        breaker?.recordSuccess();
        metric.successfulRequests++;
        return { status: response.status, headers: response.headers, data, latencyMs, retries: attempt - 1 };
      }

      // Client errors prove the provider responded; they do not indicate an outage.
      if (response.status >= 500 || response.status === 429) breaker?.recordFailure();
      else breaker?.recordSuccess();
      metric.failedRequests++;
      metric.lastError = `HTTP ${response.status}: ${response.statusText}`;
      metric.lastErrorTime = new Date().toISOString();

      if ([500, 502, 503, 504, 429].includes(response.status) && safeToRetry && attempt <= maxRetries) {
        const retryAfterMs = this.parseRetryAfter(response);
        const backoffDelay = retryAfterMs ?? Math.min(10_000, 500 * Math.pow(2, attempt - 1) + Math.random() * 200);
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(backoffDelay, deadline - Date.now()))));
        continue;
      }

      if (!safeToRetry && response.status >= 500) {
        throw new AmbiguousOutcomeError(provider, options.idempotencyKey, new Error(`HTTP ${response.status}`));
      }

      const errText = typeof data === "string" ? data : JSON.stringify(data);
      const error = new Error(`Provider '${provider}' request failed with status ${response.status}`);
      (error as any).status = response.status;
      (error as any).data = data;
      (error as any).responseBody = errText;
      throw error;
    }

    throw new Error(`Outbound request to provider '${provider}' exceeded maximum retry attempts (${maxRetries}).`);
  }
}

export const resilientHttpClient = new ResilientHttpClient();
