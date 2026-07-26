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

const GITHUB_ID = 123;

afterEach(() => {
  delete process.env.OUTPOST_ALLOWED_GITHUB_IDS;
});

function makeApp() {
  process.env.OUTPOST_ALLOWED_GITHUB_IDS = '123,456';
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

describe('settings routes', () => {
  beforeEach(() => {
    delete process.env.OUTPOST_ALLOWED_GITHUB_IDS;
  });

  it('GET /settings with a valid session returns the allowlist', async () => {
    const { app, cookie } = makeApp();
    const res = await app.inject({ method: 'GET', url: '/api/settings', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ allowlist: [123, 456] });
  });

  it('GET /settings without a session cookie returns 401', async () => {
    const { app } = makeApp();
    const res = await app.inject({ method: 'GET', url: '/api/settings' });
    expect(res.statusCode).toBe(401);
  });
});
