import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../index.js';
import { createSession } from '../../auth/auth.repo.js';
import { generateSessionToken, SESSION_COOKIE_NAME } from '../../auth/session.js';
import {
  makeTestDb,
  testGithubConfig,
  makeFakeSandboxService,
  makeStubSessionManager,
  makeFakeCredentialsService,
  testCollectorToken,
} from '../../__tests__/helpers.js';

const GITHUB_ID = 583231;

beforeEach(() => {
  process.env.OUTPOST_ALLOWED_GITHUB_IDS = String(GITHUB_ID);
});
afterEach(() => {
  delete process.env.OUTPOST_ALLOWED_GITHUB_IDS;
});

function makeApp() {
  const db = makeTestDb();
  const app = buildApp({
    db,
    githubConfig: testGithubConfig,
    sandboxService: makeFakeSandboxService(db),
    sessionManager: makeStubSessionManager(),
    credentialsService: makeFakeCredentialsService(db),
    collectorToken: testCollectorToken,
  });
  const token = generateSessionToken();
  createSession(db, token, { githubId: GITHUB_ID, githubLogin: 'octocat' });
  return { app, db, cookie: `${SESSION_COOKIE_NAME}=${token}` };
}

describe('onboarding routes', () => {
  it('GET /onboarding with no prior state returns step 1, completed false', async () => {
    const { app, cookie } = makeApp();
    const res = await app.inject({ method: 'GET', url: '/api/onboarding', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ step: 1, completed: false });
  });

  it('PUT /onboarding persists across a subsequent GET', async () => {
    const { app, cookie } = makeApp();
    const put = await app.inject({
      method: 'PUT',
      url: '/api/onboarding',
      headers: { cookie },
      payload: { step: 3 },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toEqual({ step: 3 });

    const get = await app.inject({ method: 'GET', url: '/api/onboarding', headers: { cookie } });
    expect(get.json()).toEqual({ step: 3, completed: false });
  });

  it('POST /onboarding/skip completes onboarding, reflected in a subsequent GET', async () => {
    const { app, cookie } = makeApp();
    const skip = await app.inject({ method: 'POST', url: '/api/onboarding/skip', headers: { cookie } });
    expect(skip.statusCode).toBe(200);
    expect(skip.json()).toEqual({ completed: true });

    const get = await app.inject({ method: 'GET', url: '/api/onboarding', headers: { cookie } });
    expect(get.json().completed).toBe(true);
  });

  it('POST /onboarding/replay resets to step 1, completed false', async () => {
    const { app, cookie } = makeApp();
    await app.inject({ method: 'PUT', url: '/api/onboarding', headers: { cookie }, payload: { step: 4 } });
    await app.inject({ method: 'POST', url: '/api/onboarding/skip', headers: { cookie } });

    const replay = await app.inject({ method: 'POST', url: '/api/onboarding/replay', headers: { cookie } });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual({ step: 1, completed: false });
  });

  it('PUT /onboarding with an out-of-range step returns 400', async () => {
    const { app, cookie } = makeApp();
    const res = await app.inject({
      method: 'PUT',
      url: '/api/onboarding',
      headers: { cookie },
      payload: { step: 99 },
    });
    expect(res.statusCode).toBe(400);
  });

  it('GET returns a generic OutpostError body on an unexpected DB failure', async () => {
    const { app, db, cookie } = makeApp();
    db.run(sql`DROP TABLE user_state`);

    const res = await app.inject({ method: 'GET', url: '/api/onboarding', headers: { cookie } });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: 'INTERNAL', message: 'internal error' } });
  });

  it('all routes require a session cookie (401 without)', async () => {
    const { app } = makeApp();
    const get = await app.inject({ method: 'GET', url: '/api/onboarding' });
    expect(get.statusCode).toBe(401);
    const put = await app.inject({ method: 'PUT', url: '/api/onboarding', payload: { step: 2 } });
    expect(put.statusCode).toBe(401);
    const skip = await app.inject({ method: 'POST', url: '/api/onboarding/skip' });
    expect(skip.statusCode).toBe(401);
    const replay = await app.inject({ method: 'POST', url: '/api/onboarding/replay' });
    expect(replay.statusCode).toBe(401);
  });
});
