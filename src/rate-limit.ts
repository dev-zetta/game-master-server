export interface RateLimitRule {
  readonly windowMs: number;
  readonly maxRequests: number;
}

export interface RateLimitResult {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly retryAfterSeconds: number;
}

interface BucketEntry {
  count: number;
  resetAtMs: number;
}

const MAX_BUCKETS = 20_000;

/**
 * Bounded fixed-window in-memory rate limiter with injectable clock for deterministic tests.
 */
export class InMemoryRateLimiter {
  private readonly buckets = new Map<string, BucketEntry>();
  private readonly now: () => number;

  public constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  public check(key: string, rule: RateLimitRule): RateLimitResult {
    const nowMs = this.now();
    if (this.buckets.size >= MAX_BUCKETS) {
      this.prune(nowMs);
    }
    const existing = this.buckets.get(key);
    if (!existing || existing.resetAtMs <= nowMs) {
      this.buckets.set(key, { count: 1, resetAtMs: nowMs + rule.windowMs });
      return {
        allowed: true,
        remaining: Math.max(0, rule.maxRequests - 1),
        retryAfterSeconds: 0,
      };
    }
    if (existing.count >= rule.maxRequests) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAtMs - nowMs) / 1_000)),
      };
    }
    existing.count += 1;
    return {
      allowed: true,
      remaining: Math.max(0, rule.maxRequests - existing.count),
      retryAfterSeconds: 0,
    };
  }

  private prune(nowMs: number): void {
    for (const [key, entry] of this.buckets) {
      if (entry.resetAtMs <= nowMs) {
        this.buckets.delete(key);
      }
    }
    // If still above capacity under flood, evict oldest entries.
    while (this.buckets.size >= MAX_BUCKETS) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey === undefined) break;
      this.buckets.delete(oldestKey);
    }
  }
}
