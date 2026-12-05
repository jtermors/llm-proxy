// In-memory fixed-window rate limiter for the Next.js runtime.
// The platform runs ONE persistent standalone Node instance for this app, so a process-local counter is an
// accurate per-instance limit. Caveat: if the app is ever scaled to multiple instances, each keeps its own
// window (the effective global limit becomes limit * instances). Documented in README/UNVERIFIED.md.
import type { Config } from '../src/config';

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();

/** Occasionally drop expired buckets so the Map cannot grow without bound under many distinct client IPs. */
function sweep(now: number): void {
  if (buckets.size < 5_000) return;
  for (const [k, b] of buckets) if (now >= b.resetAt) buckets.delete(k);
}

export interface RateLimitResult {
  allowed: boolean;
  retryAfter: number;
}

/**
 * Fixed-window counter. `limitPerMinute <= 0` disables the limit (always allowed).
 * Returns retryAfter in seconds when blocked.
 */
export function checkRateLimit(key: string, limitPerMinute: number, now: number = Date.now()): RateLimitResult {
  if (!Number.isFinite(limitPerMinute) || limitPerMinute <= 0) return { allowed: true, retryAfter: 0 };
  sweep(now);
  const b = buckets.get(key);
  if (!b || now >= b.resetAt) {
    buckets.set(key, { count: 1, resetAt: now + 60_000 });
    return { allowed: true, retryAfter: 0 };
  }
  if (b.count >= limitPerMinute) {
    return { allowed: false, retryAfter: Math.max(1, Math.ceil((b.resetAt - now) / 1000)) };
  }
  b.count += 1;
  return { allowed: true, retryAfter: 0 };
}

/**
 * Derives a rate-limit key from the request. When the proxy trusts a forwarding hop, the first X-Forwarded-For
 * address is used; otherwise all clients share one global bucket (conservative: never trusts a spoofable header).
 */
export function clientKey(request: Request, trustProxy: Config['trustProxy']): string {
  if (trustProxy) {
    const xff = request.headers.get('x-forwarded-for');
    if (xff) {
      const first = xff.split(',')[0]?.trim();
      if (first) return first;
    }
    const real = request.headers.get('x-real-ip');
    if (real) return real.trim();
  }
  return 'global';
}

/** Test-only: clears all buckets. */
export function __resetRateLimit(): void {
  buckets.clear();
}
