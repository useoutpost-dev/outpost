import type { FastifyReply, FastifyRequest } from 'fastify';
import { OutpostError } from '@outpost/shared-api';

/**
 * Shared in-process fixed-window rate limiter.
 *
 * Extracted from the preview proxy's PreviewUpgradeLimiter (proxy.ts) so auth,
 * sandbox creation and the terminal upgrade reuse one implementation instead of
 * pulling in a new dependency. Single-process by design: Outpost self-host runs
 * one server, and the goal is stopping brute force / runaway loops, not exact
 * distributed quota.
 *
 * `bucketLimit` bounds the key map so an attacker rotating keys (e.g. spoofed
 * IPs) cannot grow it without bound: expired entries are swept first, then the
 * oldest inserted key is evicted.
 */
export interface FixedWindowOptions {
  /** Max allowed events per key per window. */
  limit: number;
  /** Window length in ms. */
  windowMs: number;
  /** Max distinct keys tracked at once. */
  bucketLimit?: number;
  /** Injectable clock for tests. */
  now?: () => number;
}

const DEFAULT_BUCKET_LIMIT = 4096;

export class FixedWindowLimiter {
  private readonly attempts = new Map<string, { startedAt: number; count: number }>();
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly bucketLimit: number;
  private readonly now: () => number;

  constructor(options: FixedWindowOptions) {
    if (!Number.isFinite(options.limit) || options.limit < 1) {
      throw new Error('FixedWindowLimiter: limit must be >= 1');
    }
    if (!Number.isFinite(options.windowMs) || options.windowMs < 1) {
      throw new Error('FixedWindowLimiter: windowMs must be >= 1');
    }
    this.limit = options.limit;
    this.windowMs = options.windowMs;
    this.bucketLimit = options.bucketLimit ?? DEFAULT_BUCKET_LIMIT;
    this.now = options.now ?? Date.now;
  }

  /** True if this event is within the key's window budget. */
  allow(key: string): boolean {
    const now = this.now();
    const current = this.attempts.get(key);
    if (!current || now - current.startedAt >= this.windowMs) {
      if (this.attempts.size >= this.bucketLimit) {
        for (const [storedKey, value] of this.attempts) {
          if (now - value.startedAt >= this.windowMs) this.attempts.delete(storedKey);
        }
        if (this.attempts.size >= this.bucketLimit) {
          const oldest = this.attempts.keys().next().value as string | undefined;
          if (oldest) this.attempts.delete(oldest);
        }
      }
      this.attempts.set(key, { startedAt: now, count: 1 });
      return true;
    }
    current.count += 1;
    return current.count <= this.limit;
  }

  /** Milliseconds until the key's current window rolls over (0 if none open). */
  retryAfterMs(key: string): number {
    const current = this.attempts.get(key);
    if (!current) return 0;
    const remaining = current.startedAt + this.windowMs - this.now();
    return remaining > 0 ? remaining : 0;
  }
}

// --- Chosen limits ---------------------------------------------------------
// Single-user allowlist app: every number here is far above what one human
// (or their browser) can produce, so a legitimate user never sees a 429.

/** /auth/login, keyed by client IP (no session exists yet). 20 per 5 minutes. */
export const LOGIN_RATE_LIMIT: FixedWindowOptions = { limit: 20, windowMs: 5 * 60_000 };

/** POST /api/sandboxes, keyed by session identity. Each call provisions a real
 *  Fly machine, so a runaway loop costs money: 10 per 10 minutes. */
export const SANDBOX_CREATE_RATE_LIMIT: FixedWindowOptions = { limit: 10, windowMs: 10 * 60_000 };

/** Terminal WS upgrade, keyed by session identity. Normal use is a handful of
 *  tabs plus reconnects; 60 per minute only trips a reconnect storm. */
export const TERMINAL_UPGRADE_RATE_LIMIT: FixedWindowOptions = { limit: 60, windowMs: 60_000 };

/**
 * Key for pre-session routes: the client IP (`req.ip`).
 *
 * `req.ip` itself is derived by Fastify's `trustProxy` option, controlled by
 * `OUTPOST_TRUST_PROXY` (see `index.ts: parseTrustProxy`, off by default):
 *   - off: `req.ip` is always the raw socket peer address. Safe against a
 *     spoofed `X-Forwarded-For`, but if a real proxy fronts the app without
 *     preserving per-client peer addresses (e.g. Fly's edge), every request
 *     can collapse onto one bucket and trip spurious 429s.
 *   - on: one-hop trust — `req.ip` is the `X-Forwarded-For` entry the nearest
 *     proxy appended itself (e.g. Fly's edge), so a client-supplied XFF
 *     prefix is ignored. Correct behind exactly one real proxy, but if the
 *     server is directly reachable on a public port, there is no real proxy
 *     to append anything, so the client's own XFF becomes the rightmost
 *     entry and is honoured — the limiter is trivially bypassed by rotating it.
 * This function just reads `req.ip`; it never parses headers itself.
 */
export function ipKey(req: Pick<FastifyRequest, 'ip'>): string {
  return `ip:${req.ip || 'unknown'}`;
}

/**
 * Key for authenticated routes: the session's GitHub id. Falls back to the IP
 * when the gate has not populated an identity (e.g. public path misuse) so the
 * limiter always has a non-colliding key — the `ip:`/`gh:` prefixes keep the two
 * namespaces disjoint.
 */
export function identityKey(req: Pick<FastifyRequest, 'ip' | 'githubId'>): string {
  return req.githubId === undefined ? ipKey(req) : `gh:${req.githubId}`;
}

/**
 * Build a Fastify onRequest hook that rejects over-limit requests with 429.
 * Throwing keeps the response shape identical to every other error (the app's
 * setErrorHandler renders OutpostError.toJSON()).
 */
export function rateLimitHook(
  limiter: FixedWindowLimiter,
  keyOf: (req: FastifyRequest) => string,
  message = 'too many requests',
): (req: FastifyRequest, reply: FastifyReply) => Promise<void> {
  return async (req, reply) => {
    let key: string;
    try {
      key = keyOf(req);
    } catch (err) {
      // A key function must never take the request down; fail closed onto a
      // shared bucket rather than skipping the limit entirely.
      req.log.warn(`rate-limit: key derivation failed: ${err instanceof Error ? err.message : String(err)}`);
      key = 'unknown';
    }
    if (limiter.allow(key)) return;
    const retryAfterSec = Math.max(1, Math.ceil(limiter.retryAfterMs(key) / 1000));
    reply.header('retry-after', String(retryAfterSec));
    throw new OutpostError('RATE_LIMITED', 429, message);
  };
}
