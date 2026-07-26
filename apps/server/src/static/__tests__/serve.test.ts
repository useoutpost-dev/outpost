import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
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
import {
  defaultWebDistPath,
  isPublicStaticRequest,
  isServerPath,
  pathnameOf,
} from '../serve.js';

const LOGIN = 'octocat';
const GITHUB_ID = 583231;
const INDEX_HTML = '<!doctype html><html><body><div id="root"></div></body></html>';
const ASSET_JS = 'console.log("bundle");';

let distDir: string;

beforeEach(() => {
  process.env.OUTPOST_ALLOWED_GITHUB_IDS = String(GITHUB_ID);
  distDir = mkdtempSync(path.join(tmpdir(), 'outpost-dist-'));
  writeFileSync(path.join(distDir, 'index.html'), INDEX_HTML);
  mkdirSync(path.join(distDir, 'assets'));
  writeFileSync(path.join(distDir, 'assets', 'index-a1b2c3d4.js'), ASSET_JS);
});

afterEach(() => {
  delete process.env.OUTPOST_ALLOWED_GITHUB_IDS;
  rmSync(distDir, { recursive: true, force: true });
});

function makeApp(webDistPath: string) {
  const db = makeTestDb();
  const app = buildApp({
    db,
    githubConfig: testGithubConfig,
    sandboxService: makeFakeSandboxService(db),
    sessionManager: makeStubSessionManager(),
    credentialsService: makeFakeCredentialsService(db),
    collectorToken: testCollectorToken,
    serveWeb: true,
    webDistPath,
  });
  const token = generateSessionToken();
  createSession(db, token, { githubId: GITHUB_ID, githubLogin: LOGIN });
  return { app, cookie: `${SESSION_COOKIE_NAME}=${token}` };
}

describe('path classification', () => {
  it('strips query and hash', () => {
    expect(pathnameOf('/settings?tab=a')).toBe('/settings');
    expect(pathnameOf('/settings#x')).toBe('/settings');
    expect(pathnameOf('/settings')).toBe('/settings');
  });

  it('treats server prefixes as server paths, on exact or / boundary only', () => {
    expect(isServerPath('/api')).toBe(true);
    expect(isServerPath('/api/sandboxes')).toBe(true);
    expect(isServerPath('/auth/login')).toBe(true);
    expect(isServerPath('/health')).toBe(true);
    expect(isServerPath('/v1/metrics')).toBe(true);
    expect(isServerPath('/apidocs')).toBe(false);
    expect(isServerPath('/healthy')).toBe(false);
    expect(isServerPath('/settings')).toBe(false);
    expect(isServerPath('/')).toBe(false);
  });

  it('only GET/HEAD on non-server paths are publicly static', () => {
    expect(isPublicStaticRequest('GET', '/settings')).toBe(true);
    expect(isPublicStaticRequest('HEAD', '/')).toBe(true);
    expect(isPublicStaticRequest('POST', '/settings')).toBe(false);
    expect(isPublicStaticRequest('GET', '/api/sandboxes')).toBe(false);
    expect(isPublicStaticRequest('DELETE', '/whatever')).toBe(false);
  });

  it('defaults the dist path to apps/web/dist', () => {
    expect(defaultWebDistPath().endsWith(path.join('apps', 'web', 'dist'))).toBe(true);
  });
});

describe('serving the web build', () => {
  it('serves index.html at / without a session', async () => {
    const { app } = makeApp(distDir);
    const res = await app.inject({ method: 'GET', url: '/' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).toBe(INDEX_HTML);
    expect(res.headers['cache-control']).toBe('no-cache');
  });

  it('serves index.html for an SPA deep link like /settings', async () => {
    const { app } = makeApp(distDir);
    const res = await app.inject({ method: 'GET', url: '/settings' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe(INDEX_HTML);
  });

  it('serves a hashed asset with an immutable cache policy', async () => {
    const { app } = makeApp(distDir);
    const res = await app.inject({ method: 'GET', url: '/assets/index-a1b2c3d4.js' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe(ASSET_JS);
    expect(res.headers['cache-control']).toBe('public, max-age=31536000, immutable');
  });

  it('returns a JSON 404 (not index.html) for an unknown API path', async () => {
    const { app, cookie } = makeApp(distDir);
    const res = await app.inject({ method: 'GET', url: '/api/unknown', headers: { cookie } });
    expect(res.statusCode).toBe(404);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'not found' } });
  });

  it('still 401s an unauthenticated /api call rather than serving HTML', async () => {
    const { app } = makeApp(distDir);
    const res = await app.inject({ method: 'GET', url: '/api/sandboxes' });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('UNAUTHORIZED');
  });

  it('does not make a non-GET unknown path public', async () => {
    const { app } = makeApp(distDir);
    const res = await app.inject({ method: 'POST', url: '/whatever' });
    expect(res.statusCode).toBe(401);
  });

  it('keeps /health and /auth/login behaviour unchanged', async () => {
    const { app } = makeApp(distDir);
    const health = await app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ ok: true });

    const login = await app.inject({ method: 'GET', url: '/auth/login' });
    expect(login.statusCode).toBe(302);
  });

  it('leaves the OTLP collector path token-gated, not HTML', async () => {
    const { app } = makeApp(distDir);
    const res = await app.inject({ method: 'POST', url: '/v1/metrics', payload: {} });
    expect(res.statusCode).toBe(401);
    expect(res.headers['content-type']).not.toContain('text/html');
  });

  it('never serves a dotfile in the dist dir (e.g. .env)', async () => {
    const secret = 'OUTPOST_MASTER_KEY=super-secret-value';
    writeFileSync(path.join(distDir, '.env'), secret);
    const { app } = makeApp(distDir);
    const res = await app.inject({ method: 'GET', url: '/.env' });
    // `dotfiles: 'deny'` makes @fastify/static throw a 403 for the request; the
    // app's generic error handler (index.ts) then maps any non-OutpostError to a
    // plain 500 rather than forwarding the plugin's status or body. Either way
    // the file is never reached: no 200, and the secret never appears in the
    // response.
    expect(res.statusCode).not.toBe(200);
    expect(res.body).not.toContain(secret);
    expect(res.headers['content-type']).not.toContain('text/plain');
  });

  it('boots and serves the API when dist is missing', async () => {
    const missing = path.join(distDir, 'does-not-exist');
    const { app, cookie } = makeApp(missing);
    const health = await app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);

    // No SPA fallback: an unknown path is a plain 404, and it is still gated.
    const anon = await app.inject({ method: 'GET', url: '/settings' });
    expect(anon.statusCode).toBe(401);
    const authed = await app.inject({ method: 'GET', url: '/settings', headers: { cookie } });
    expect(authed.statusCode).toBe(404);
    expect(authed.headers['content-type']).not.toContain('text/html');
  });
});
