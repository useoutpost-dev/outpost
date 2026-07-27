import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { buildApp } from '../index.js';
import { sandboxes } from '../db/schema.js';
import { createSession } from '../auth/auth.repo.js';
import { generateSessionToken, SESSION_COOKIE_NAME } from '../auth/session.js';
import { findSandboxById } from '../sandboxes/sandboxes.repo.js';
import { FixedWindowLimiter } from '../rate-limit/limiter.js';
import {
  makeTestDb,
  testGithubConfig,
  makeFakeProvider,
  makeFakeSandboxService,
  makeStubSessionManager,
  makeSessionManager,
  makeFakeCredentialsService,
  startFakeDaemon,
  testCollectorToken,
} from './helpers.js';
import type { Db } from '../db/client.js';

const GITHUB_ID = 583231;
const LOGIN = 'octocat';
const OTHER_ID = 999001;

beforeEach(() => {
  process.env.OUTPOST_ALLOWED_GITHUB_IDS = `${GITHUB_ID},${OTHER_ID}`;
});
afterEach(() => {
  delete process.env.OUTPOST_ALLOWED_GITHUB_IDS;
});

function sessionCookie(db: Db, githubId: number, login: string): string {
  const token = generateSessionToken();
  createSession(db, token, { githubId, githubLogin: login });
  return `${SESSION_COOKIE_NAME}=${token}`;
}

describe('rate limiting — /auth/login (per IP)', () => {
  it('allows under the limit, 429s over it, and resets after the window', async () => {
    let now = 0;
    const db = makeTestDb();
    const app = buildApp({
      db,
      githubConfig: testGithubConfig,
      sandboxService: makeFakeSandboxService(db),
      sessionManager: makeStubSessionManager(),
      credentialsService: makeFakeCredentialsService(db),
      collectorToken: testCollectorToken,
      rateLimiters: {
        login: new FixedWindowLimiter({ limit: 2, windowMs: 1000, now: () => now }),
      },
    });

    expect((await app.inject({ method: 'GET', url: '/auth/login' })).statusCode).toBe(302);
    expect((await app.inject({ method: 'GET', url: '/auth/login' })).statusCode).toBe(302);

    const blocked = await app.inject({ method: 'GET', url: '/auth/login' });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toEqual({
      error: { code: 'RATE_LIMITED', message: 'too many login attempts' },
    });
    expect(blocked.headers['retry-after']).toBe('1');

    now += 1000;
    expect((await app.inject({ method: 'GET', url: '/auth/login' })).statusCode).toBe(302);

    await app.close();
  });

  // Over a real socket the key comes from req.ip. Cross-IP isolation itself is
  // covered by the limiter unit tests (loopback gives every client 127.0.0.1).
  it('keys off the real socket IP on a listening server', async () => {
    const db = makeTestDb();
    const app = buildApp({
      db,
      githubConfig: testGithubConfig,
      sandboxService: makeFakeSandboxService(db),
      sessionManager: makeStubSessionManager(),
      credentialsService: makeFakeCredentialsService(db),
      collectorToken: testCollectorToken,
      rateLimiters: {
        login: new FixedWindowLimiter({ limit: 1, windowMs: 60_000, now: () => 0 }),
      },
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as AddressInfo).port;

    const first = await fetch(`http://127.0.0.1:${port}/auth/login`, { redirect: 'manual' });
    expect(first.status).toBe(302);
    const second = await fetch(`http://127.0.0.1:${port}/auth/login`, { redirect: 'manual' });
    // Same IP (127.0.0.1) → over limit.
    expect(second.status).toBe(429);

    await app.close();
  });
});

describe('rate limiting — POST /api/sandboxes (per session identity)', () => {
  async function makeApp(now: () => number) {
    const db = makeTestDb();
    const app = buildApp({
      db,
      githubConfig: testGithubConfig,
      sandboxService: makeFakeSandboxService(db),
      sessionManager: makeStubSessionManager(),
      credentialsService: makeFakeCredentialsService(db),
      collectorToken: testCollectorToken,
      rateLimiters: {
        sandboxCreate: new FixedWindowLimiter({ limit: 2, windowMs: 1000, now }),
      },
    });
    return { app, db };
  }

  it('allows under the limit, 429s over it, and resets after the window', async () => {
    let now = 0;
    const { app, db } = await makeApp(() => now);
    const cookie = sessionCookie(db, GITHUB_ID, LOGIN);
    const create = (name: string) =>
      app.inject({ method: 'POST', url: '/api/sandboxes', headers: { cookie }, payload: { name } });

    expect((await create('box-a')).statusCode).toBe(201);
    expect((await create('box-b')).statusCode).toBe(201);

    const blocked = await create('box-c');
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.code).toBe('RATE_LIMITED');

    now += 1000;
    expect((await create('box-d')).statusCode).toBe(201);

    await app.close();
  });

  it('keys by session identity, so a second session is unaffected', async () => {
    const { app, db } = await makeApp(() => 0);
    const cookieA = sessionCookie(db, GITHUB_ID, LOGIN);
    const cookieB = sessionCookie(db, OTHER_ID, 'other');

    for (const name of ['a1', 'a2']) {
      const res = await app.inject({
        method: 'POST', url: '/api/sandboxes', headers: { cookie: cookieA }, payload: { name },
      });
      expect(res.statusCode).toBe(201);
    }
    const blockedA = await app.inject({
      method: 'POST', url: '/api/sandboxes', headers: { cookie: cookieA }, payload: { name: 'a3' },
    });
    expect(blockedA.statusCode).toBe(429);

    const okB = await app.inject({
      method: 'POST', url: '/api/sandboxes', headers: { cookie: cookieB }, payload: { name: 'b1' },
    });
    expect(okB.statusCode).toBe(201);

    await app.close();
  });

  it('leaves read routes uncapped', async () => {
    const { app, db } = await makeApp(() => 0);
    const cookie = sessionCookie(db, GITHUB_ID, LOGIN);
    for (let i = 0; i < 5; i += 1) {
      const res = await app.inject({ method: 'GET', url: '/api/sandboxes', headers: { cookie } });
      expect(res.statusCode).toBe(200);
    }
    await app.close();
  });
});

describe('rate limiting — terminal WS upgrade (per session identity)', () => {
  it('rejects the over-limit upgrade with 429 before any socket is opened', async () => {
    const daemon = await startFakeDaemon({ token: 'a'.repeat(64) });
    const db = makeTestDb();
    const provider = makeFakeProvider({ terminalUrl: () => daemon.url });
    const sessionManager = makeSessionManager(
      provider,
      (id) => findSandboxById(db, id)?.terminalToken ?? null,
      (id) => findSandboxById(db, id)?.providerRef ?? null,
    );
    let now = 0;
    const app = buildApp({
      db,
      githubConfig: testGithubConfig,
      sandboxService: makeFakeSandboxService(db, provider),
      sessionManager,
      credentialsService: makeFakeCredentialsService(db),
      collectorToken: testCollectorToken,
      rateLimiters: {
        terminalUpgrade: new FixedWindowLimiter({ limit: 1, windowMs: 1000, now: () => now }),
      },
    });
    db.insert(sandboxes)
      .values({
        id: 'sbx-1',
        name: 'termbox',
        provider: 'fly',
        providerRef: 'machine-1',
        status: 'running',
        terminalToken: 'a'.repeat(64),
      })
      .run();
    const cookie = sessionCookie(db, GITHUB_ID, LOGIN);

    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as AddressInfo).port;
    const url = `ws://127.0.0.1:${port}/api/sandboxes/sbx-1/terminal`;

    const first = new WebSocket(url, { headers: { cookie } });
    await once(first, 'open');

    const second = new WebSocket(url, { headers: { cookie } });
    const [err] = (await once(second, 'error')) as [Error];
    expect(err.message).toMatch(/429/);

    // Window rollover lets a fresh upgrade through.
    now += 1000;
    const third = new WebSocket(url, { headers: { cookie } });
    await once(third, 'open');

    first.close();
    third.close();
    sessionManager.destroyAll();
    await app.close();
    await daemon.close();
  });
});

describe('rate limiting — trustProxy opt-in (X-Forwarded-For)', () => {
  function makeApp(trustProxy: boolean | number) {
    const db = makeTestDb();
    const app = buildApp({
      db,
      githubConfig: testGithubConfig,
      sandboxService: makeFakeSandboxService(db),
      sessionManager: makeStubSessionManager(),
      credentialsService: makeFakeCredentialsService(db),
      collectorToken: testCollectorToken,
      trustProxy,
      rateLimiters: {
        login: new FixedWindowLimiter({ limit: 1, windowMs: 60_000, now: () => 0 }),
      },
    });
    return app;
  }

  it('keys off the socket peer when the flag is off, even with a spoofed X-Forwarded-For', async () => {
    const app = makeApp(false);
    // Two requests, two different (spoofed) forwarded IPs — should collapse
    // onto the same socket-peer bucket and the second should be blocked.
    const first = await app.inject({
      method: 'GET',
      url: '/auth/login',
      headers: { 'x-forwarded-for': '1.2.3.4' },
    });
    expect(first.statusCode).toBe(302);
    const second = await app.inject({
      method: 'GET',
      url: '/auth/login',
      headers: { 'x-forwarded-for': '5.6.7.8' },
    });
    expect(second.statusCode).toBe(429);
    await app.close();
  });

  it('keys off the forwarded client when the flag is on', async () => {
    const app = makeApp(1);
    const first = await app.inject({
      method: 'GET',
      url: '/auth/login',
      headers: { 'x-forwarded-for': '1.2.3.4' },
    });
    expect(first.statusCode).toBe(302);
    // Different forwarded client — distinct bucket, so it is not blocked.
    const second = await app.inject({
      method: 'GET',
      url: '/auth/login',
      headers: { 'x-forwarded-for': '5.6.7.8' },
    });
    expect(second.statusCode).toBe(302);
    // Same forwarded client as the first request — same bucket, now blocked.
    const third = await app.inject({
      method: 'GET',
      url: '/auth/login',
      headers: { 'x-forwarded-for': '1.2.3.4' },
    });
    expect(third.statusCode).toBe(429);
    await app.close();
  });

  // Regression coverage for the trustProxy:true -> 1 fix. These exercise the
  // real Fly shape (`<client-supplied prefix>, <edge-appended real IP>`),
  // which `trustProxy: true` (trust-all, take-leftmost) gets backwards: the
  // leftmost entry is fully attacker-controlled. `trustProxy: 1` (trust one
  // hop, take-rightmost) is what makes these pass.

  it('collapses two different client-supplied XFF prefixes with the same edge-appended IP into one bucket', async () => {
    const app = makeApp(1);
    const first = await app.inject({
      method: 'GET',
      url: '/auth/login',
      headers: { 'x-forwarded-for': '9.9.9.9, 203.0.113.5' },
    });
    expect(first.statusCode).toBe(302);
    // Different spoofed prefix, same real (edge-appended) client IP — must
    // land in the same bucket as the first request.
    const second = await app.inject({
      method: 'GET',
      url: '/auth/login',
      headers: { 'x-forwarded-for': '8.8.8.8, 203.0.113.5' },
    });
    expect(second.statusCode).toBe(429);
    await app.close();
  });

  it('is not fooled by padding the XFF chain with extra fake hops', async () => {
    const app = makeApp(1);
    const first = await app.inject({
      method: 'GET',
      url: '/auth/login',
      headers: { 'x-forwarded-for': '9.9.9.9, 203.0.113.5' },
    });
    expect(first.statusCode).toBe(302);
    const second = await app.inject({
      method: 'GET',
      url: '/auth/login',
      headers: { 'x-forwarded-for': '1.1.1.1, 2.2.2.2, 3.3.3.3, 203.0.113.5' },
    });
    expect(second.statusCode).toBe(429);
    await app.close();
  });

  it('still gives distinct real clients distinct buckets', async () => {
    const app = makeApp(1);
    const first = await app.inject({
      method: 'GET',
      url: '/auth/login',
      headers: { 'x-forwarded-for': '9.9.9.9, 203.0.113.5' },
    });
    expect(first.statusCode).toBe(302);
    // Different real (edge-appended) client IP — distinct bucket, not blocked
    // even though the first client already used up its budget.
    const second = await app.inject({
      method: 'GET',
      url: '/auth/login',
      headers: { 'x-forwarded-for': '9.9.9.9, 203.0.113.9' },
    });
    expect(second.statusCode).toBe(302);
    await app.close();
  });

  it('buckets on an IPv6 edge-appended client, not the spoofed IPv4 prefix', async () => {
    const app = makeApp(1);
    const first = await app.inject({
      method: 'GET',
      url: '/auth/login',
      headers: { 'x-forwarded-for': '9.9.9.9, 2001:db8::1' },
    });
    expect(first.statusCode).toBe(302);
    // Same IPv6 client, different spoofed IPv4 prefix — same bucket.
    const second = await app.inject({
      method: 'GET',
      url: '/auth/login',
      headers: { 'x-forwarded-for': '1.1.1.1, 2001:db8::1' },
    });
    expect(second.statusCode).toBe(429);
    await app.close();
  });

  // NOTE: unlike the four tests above, this one passes under the old
  // `trustProxy: true` too — `Fly-Client-IP` was inert under both settings.
  // It is documentation of a header three docs wrongly claimed was consulted,
  // not regression cover for the hop-count fix. Verified 2026-07-26 by
  // coercing buildApp back to the boolean: the four above go red, this stays
  // green.
  it('ignores Fly-Client-IP entirely — Fastify never reads it', async () => {
    const app = makeApp(1);
    // No X-Forwarded-For on either request, only Fly-Client-IP, which
    // differs between the two. If Fastify consulted this header, the
    // requests would land in distinct buckets and both would succeed. It
    // doesn't, so both fall back to the (identical) socket-peer address and
    // the second is blocked — this documents that the header is inert.
    const first = await app.inject({
      method: 'GET',
      url: '/auth/login',
      headers: { 'fly-client-ip': '203.0.113.5' },
    });
    expect(first.statusCode).toBe(302);
    const second = await app.inject({
      method: 'GET',
      url: '/auth/login',
      headers: { 'fly-client-ip': '203.0.113.9' },
    });
    expect(second.statusCode).toBe(429);
    await app.close();
  });
});
