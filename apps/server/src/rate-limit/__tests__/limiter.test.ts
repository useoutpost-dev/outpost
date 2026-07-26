import { describe, expect, it, vi } from 'vitest';
import { OutpostError } from '@outpost/shared-api';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  FixedWindowLimiter,
  LOGIN_RATE_LIMIT,
  SANDBOX_CREATE_RATE_LIMIT,
  TERMINAL_UPGRADE_RATE_LIMIT,
  identityKey,
  ipKey,
  rateLimitHook,
} from '../limiter.js';

describe('FixedWindowLimiter', () => {
  it('allows up to the limit and blocks beyond it', () => {
    const limiter = new FixedWindowLimiter({ limit: 3, windowMs: 1000, now: () => 1000 });
    expect(limiter.allow('k')).toBe(true);
    expect(limiter.allow('k')).toBe(true);
    expect(limiter.allow('k')).toBe(true);
    expect(limiter.allow('k')).toBe(false);
    expect(limiter.allow('k')).toBe(false);
  });

  it('resets after the window elapses', () => {
    let now = 1000;
    const limiter = new FixedWindowLimiter({ limit: 2, windowMs: 100, now: () => now });
    expect(limiter.allow('k')).toBe(true);
    expect(limiter.allow('k')).toBe(true);
    expect(limiter.allow('k')).toBe(false);
    now += 99;
    expect(limiter.allow('k')).toBe(false);
    now += 1; // window boundary reached
    expect(limiter.allow('k')).toBe(true);
  });

  it('keeps separate budgets per key and does not collide across IPs and sessions', () => {
    const limiter = new FixedWindowLimiter({ limit: 1, windowMs: 1000, now: () => 1000 });
    expect(limiter.allow('ip:1.1.1.1')).toBe(true);
    expect(limiter.allow('ip:1.1.1.1')).toBe(false);
    // Different IP is unaffected.
    expect(limiter.allow('ip:2.2.2.2')).toBe(true);
    // A session key that stringifies like an IP key still lands in its own slot.
    expect(limiter.allow('gh:1.1.1.1')).toBe(true);
    expect(limiter.allow('gh:42')).toBe(true);
    expect(limiter.allow('gh:42')).toBe(false);
    expect(limiter.allow('gh:43')).toBe(true);
  });

  it('evicts expired keys instead of growing past bucketLimit', () => {
    let now = 0;
    const limiter = new FixedWindowLimiter({ limit: 1, windowMs: 100, bucketLimit: 2, now: () => now });
    expect(limiter.allow('a')).toBe(true);
    expect(limiter.allow('b')).toBe(true);
    now += 200; // both expired
    expect(limiter.allow('c')).toBe(true);
    // 'a' was swept, so it starts a fresh window rather than being blocked.
    expect(limiter.allow('a')).toBe(true);
    expect(limiter.allow('a')).toBe(false);
  });

  it('evicts the oldest live key when the bucket is full of unexpired entries', () => {
    const limiter = new FixedWindowLimiter({ limit: 1, windowMs: 1000, bucketLimit: 2, now: () => 500 });
    expect(limiter.allow('a')).toBe(true);
    expect(limiter.allow('b')).toBe(true);
    expect(limiter.allow('c')).toBe(true); // evicts 'a'
    expect(limiter.allow('b')).toBe(false); // 'b' survived with its count
  });

  it('reports remaining window time for Retry-After', () => {
    let now = 1000;
    const limiter = new FixedWindowLimiter({ limit: 1, windowMs: 500, now: () => now });
    expect(limiter.retryAfterMs('k')).toBe(0);
    limiter.allow('k');
    now += 200;
    expect(limiter.retryAfterMs('k')).toBe(300);
    now += 500;
    expect(limiter.retryAfterMs('k')).toBe(0);
  });

  it('rejects nonsensical configuration', () => {
    expect(() => new FixedWindowLimiter({ limit: 0, windowMs: 100 })).toThrow(/limit/);
    expect(() => new FixedWindowLimiter({ limit: 1, windowMs: 0 })).toThrow(/windowMs/);
  });

  it('ships limits generous enough for a single human user', () => {
    expect(LOGIN_RATE_LIMIT).toEqual({ limit: 20, windowMs: 300_000 });
    expect(SANDBOX_CREATE_RATE_LIMIT).toEqual({ limit: 10, windowMs: 600_000 });
    expect(TERMINAL_UPGRADE_RATE_LIMIT).toEqual({ limit: 60, windowMs: 60_000 });
  });
});

describe('key functions', () => {
  it('ipKey uses the request ip with a namespace prefix', () => {
    expect(ipKey({ ip: '10.0.0.1' })).toBe('ip:10.0.0.1');
  });

  it('ipKey falls back when the ip is empty', () => {
    expect(ipKey({ ip: '' })).toBe('ip:unknown');
  });

  it('identityKey prefers the session github id', () => {
    expect(identityKey({ ip: '10.0.0.1', githubId: 42 })).toBe('gh:42');
  });

  it('identityKey falls back to the ip when unauthenticated', () => {
    expect(identityKey({ ip: '10.0.0.1', githubId: undefined })).toBe('ip:10.0.0.1');
  });
});

function fakeReq(key: string): FastifyRequest {
  return { ip: key, log: { warn: vi.fn() } } as unknown as FastifyRequest;
}

function fakeReply(): FastifyReply & { headers: Record<string, string> } {
  const headers: Record<string, string> = {};
  return {
    headers,
    header(name: string, value: string) {
      headers[name] = value;
      return this;
    },
  } as unknown as FastifyReply & { headers: Record<string, string> };
}

describe('rateLimitHook', () => {
  it('passes under the limit and throws 429 over it', async () => {
    const limiter = new FixedWindowLimiter({ limit: 1, windowMs: 1000, now: () => 0 });
    const hook = rateLimitHook(limiter, ipKey, 'slow down');
    const reply = fakeReply();

    await expect(hook(fakeReq('1.1.1.1'), reply)).resolves.toBeUndefined();

    await expect(hook(fakeReq('1.1.1.1'), reply)).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      httpStatus: 429,
      safeMessage: 'slow down',
    });
    expect(reply.headers['retry-after']).toBe('1');
  });

  it('does not block a different key', async () => {
    const limiter = new FixedWindowLimiter({ limit: 1, windowMs: 1000, now: () => 0 });
    const hook = rateLimitHook(limiter, ipKey);
    await hook(fakeReq('1.1.1.1'), fakeReply());
    await expect(hook(fakeReq('2.2.2.2'), fakeReply())).resolves.toBeUndefined();
  });

  it('fails closed onto a shared bucket when key derivation throws', async () => {
    const limiter = new FixedWindowLimiter({ limit: 1, windowMs: 1000, now: () => 0 });
    const hook = rateLimitHook(limiter, () => {
      throw new Error('boom');
    });
    const req = fakeReq('1.1.1.1');
    await expect(hook(req, fakeReply())).resolves.toBeUndefined();
    await expect(hook(req, fakeReply())).rejects.toBeInstanceOf(OutpostError);
    expect((req.log.warn as ReturnType<typeof vi.fn>)).toHaveBeenCalled();
  });
});
