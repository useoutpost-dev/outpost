import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OutpostError } from '@outpost/shared-api';
import { buildApp } from '../index.js';
import { createSession } from '../auth/auth.repo.js';
import { generateSessionToken, SESSION_COOKIE_NAME } from '../auth/session.js';
import {
  makeTestDb,
  testGithubConfig,
  makeFakeSandboxService,
  makeStubSessionManager,
  makeFakeCredentialsService,
  testCollectorToken,
} from './helpers.js';

const LOGIN = 'octocat';
const GITHUB_ID = 583231;

beforeEach(() => {
  process.env.OUTPOST_ALLOWED_GITHUB_IDS = String(GITHUB_ID);
});
afterEach(() => {
  delete process.env.OUTPOST_ALLOWED_GITHUB_IDS;
});

/** Build an app with an authenticated session cookie helper for gated routes. */
function authedApp() {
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
  createSession(db, token, { githubId: GITHUB_ID, githubLogin: LOGIN });
  return { app, cookie: `${SESSION_COOKIE_NAME}=${token}` };
}

describe('server app', () => {
  it('GET /health returns 200 {ok:true}', async () => {
    const { app } = authedApp();
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
  });

  it('maps OutpostError to its httpStatus and safe body', async () => {
    const { app, cookie } = authedApp();
    app.get('/boom', () => {
      throw new OutpostError('NOT_FOUND', 404, 'no such sandbox');
    });
    const res = await app.inject({ method: 'GET', url: '/boom', headers: { cookie } });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'no such sandbox' } });
  });

  it('hides unexpected errors behind a generic 500', async () => {
    const { app, cookie } = authedApp();
    app.get('/crash', () => {
      throw new Error('secret internal detail');
    });
    const res = await app.inject({ method: 'GET', url: '/crash', headers: { cookie } });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: 'INTERNAL', message: 'Internal server error' } });
    expect(res.body).not.toContain('secret internal detail');
  });

  it('logs only allowlisted metadata for server-side OutpostError failures', async () => {
    const { app, cookie } = authedApp();
    const logError = vi.spyOn(app.log, 'error').mockImplementation(() => {});
    app.get('/provider-failure', () => {
      throw new OutpostError('PROVIDER_ERROR', 502, 'provider failed', {
        cause: new Error('secret upstream response body'),
      });
    });

    const res = await app.inject({
      method: 'GET',
      url: '/provider-failure',
      headers: { cookie },
    });

    expect(res.statusCode).toBe(502);
    expect(logError).toHaveBeenCalledWith(
      { code: 'PROVIDER_ERROR', httpStatus: 502 },
      'OutpostError',
    );
    expect(JSON.stringify(logError.mock.calls)).not.toContain('secret upstream response body');
  });

  it('logs the provider request shape but never the provider response body', async () => {
    const { app, cookie } = authedApp();
    const logError = vi.spyOn(app.log, 'error').mockImplementation(() => {});
    app.get('/fly-4xx', () => {
      // The exact cause shape fly-client.ts attaches to a non-2xx response.
      throw new OutpostError('PROVIDER_ERROR', 502, 'sandbox provider request failed', {
        cause: {
          path: '/apps/outpost-sandboxes/volumes',
          status: 404,
          body: '{"error":"App not found: SECRETAPPNAME"}',
        },
      });
    });

    const res = await app.inject({ method: 'GET', url: '/fly-4xx', headers: { cookie } });

    expect(res.statusCode).toBe(502);
    expect(logError).toHaveBeenCalledWith(
      {
        code: 'PROVIDER_ERROR',
        httpStatus: 502,
        providerPath: '/apps/outpost-sandboxes/volumes',
        providerStatus: 404,
      },
      'OutpostError',
    );
    expect(JSON.stringify(logError.mock.calls)).not.toContain('SECRETAPPNAME');
    // The client response stays body-free regardless of what was logged.
    expect(res.json()).toEqual({
      error: { code: 'PROVIDER_ERROR', message: 'sandbox provider request failed' },
    });
  });

  it('logs the failure kind for a network-level provider failure', async () => {
    const { app, cookie } = authedApp();
    const logError = vi.spyOn(app.log, 'error').mockImplementation(() => {});
    app.get('/fly-network', () => {
      throw new OutpostError('PROVIDER_UNAVAILABLE', 503, 'sandbox provider request failed', {
        cause: { path: 'createMachine', kind: 'network', cause: new Error('ECONNREFUSED') },
      });
    });

    await app.inject({ method: 'GET', url: '/fly-network', headers: { cookie } });

    expect(logError).toHaveBeenCalledWith(
      {
        code: 'PROVIDER_UNAVAILABLE',
        httpStatus: 503,
        providerPath: 'createMachine',
        providerKind: 'network',
      },
      'OutpostError',
    );
  });

  it('drops non-primitive cause fields rather than logging them', async () => {
    const { app, cookie } = authedApp();
    const logError = vi.spyOn(app.log, 'error').mockImplementation(() => {});
    app.get('/odd-cause', () => {
      throw new OutpostError('PROVIDER_ERROR', 502, 'provider failed', {
        cause: { path: { nested: 'SECRETVALUE' }, status: '404' },
      });
    });

    await app.inject({ method: 'GET', url: '/odd-cause', headers: { cookie } });

    expect(logError).toHaveBeenCalledWith(
      { code: 'PROVIDER_ERROR', httpStatus: 502 },
      'OutpostError',
    );
    expect(JSON.stringify(logError.mock.calls)).not.toContain('SECRETVALUE');
  });
});
