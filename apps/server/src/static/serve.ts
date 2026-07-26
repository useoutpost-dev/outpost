import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import type { FastifyInstance, FastifyReply } from 'fastify';

/**
 * Route prefixes owned by the server. These must NEVER fall through to the SPA
 * index.html: an unknown path under one of them is a real API 404 (JSON), and a
 * gated one must still return 401. Keep in sync with the route registrations in
 * `index.ts` and with PUBLIC_PATHS in `auth/middleware.ts`.
 *
 * - `/api`    — sandboxes, accounts, usage, events, ports, onboarding, settings,
 *               and the terminal WS upgrade (`/api/sandboxes/:id/terminal`)
 * - `/auth`   — OAuth login/callback/logout/me
 * - `/health` — liveness probe
 * - `/v1`     — OTLP collector (`POST /v1/metrics`), bearer-token gated
 */
export const SERVER_PATH_PREFIXES = ['/api', '/auth', '/health', '/v1'] as const;

/** Strip query/hash and normalize to a bare pathname. */
export function pathnameOf(url: string): string {
  const cut = url.search(/[?#]/);
  return cut === -1 ? url : url.slice(0, cut);
}

/**
 * True when the path belongs to the server API surface rather than the SPA.
 * Matches a prefix only on an exact hit or a `/` boundary, so `/apidocs` is a
 * SPA path while `/api` and `/api/x` are not.
 */
export function isServerPath(url: string): boolean {
  const p = pathnameOf(url);
  return SERVER_PATH_PREFIXES.some((prefix) => p === prefix || p.startsWith(`${prefix}/`));
}

/**
 * True when a request may be served the static bundle without a session.
 * Deliberately narrow: only GET/HEAD, and only for paths outside the server API
 * surface. Everything a GET here can yield is public build output (index.html or
 * a hashed Vite asset), so this widens nothing that carries user data.
 */
export function isPublicStaticRequest(method: string, url: string): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false;
  return !isServerPath(url);
}

/** Long-lived cache for content-hashed Vite output; nothing else. */
const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
/** index.html must be revalidated every load or deploys never land in browsers. */
const HTML_CACHE_CONTROL = 'no-cache';

/** Default location of the built web bundle relative to this source file. */
export function defaultWebDistPath(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../web/dist');
}

export interface WebStaticOptions {
  /** Directory holding the `@outpost/web` Vite build. Defaults to apps/web/dist. */
  webDistPath?: string;
}

/**
 * Serve the web build from the same origin as the API, with an SPA history
 * fallback. Single-origin is deliberate: it keeps the SameSite=Lax session
 * cookie and the terminal WebSocket working with no CORS surface at all.
 *
 * Returns false (and logs a warning) when the build is missing, so a
 * self-hoster who forgot `pnpm --filter @outpost/web build` still gets a working
 * API instead of a boot crash.
 */
export function registerWebStatic(app: FastifyInstance, opts: WebStaticOptions = {}): boolean {
  const root = opts.webDistPath ?? process.env.OUTPOST_WEB_DIST?.trim() ?? defaultWebDistPath();

  // Read index.html once at boot: it validates the directory, and serving the
  // fallback from memory avoids a disk read (and an unhandled ENOENT) per 404.
  let indexHtml: Buffer;
  try {
    indexHtml = readFileSync(path.join(root, 'index.html'));
  } catch (err) {
    app.log.warn(
      { webDistPath: root, reason: err instanceof Error ? err.message : String(err) },
      'web build not found — serving API only. Run `pnpm --filter @outpost/web build` (or set OUTPOST_WEB_DIST) to serve the UI.',
    );
    return false;
  }

  app.register(fastifyStatic, {
    root,
    prefix: '/',
    // The SPA fallback below owns `/` and every unmatched path; letting the
    // static plugin also resolve directory indexes would duplicate that.
    index: false,
    list: false,
    // Assert traversal/dotfile safety explicitly rather than relying on the
    // plugin's default. `dotfiles: 'deny'` returns 403 for any dotfile path
    // instead of falling through to the SPA index.html.
    dotfiles: 'deny',
    // @fastify/static v10 (via @fastify/send v4, checked in node_modules) has no
    // `followSymlinks`/equivalent option: it resolves the request path with
    // `path.resolve`/`path.normalize` and rejects `..` segments, but does not
    // special-case symlinks — `fs.stat` follows them like any other OS read. This
    // is a no-op today (Vite build output contains no symlinks), so there is
    // nothing to disable here; noted for the next person who looks for the flag.
    // @fastify/static v10 hands this a FastifyReply, not a raw ServerResponse.
    setHeaders(reply, filePath) {
      reply.header(
        'Cache-Control',
        filePath.endsWith('.html') ? HTML_CACHE_CONTROL : IMMUTABLE_CACHE_CONTROL,
      );
    },
  });

  const sendIndex = (reply: FastifyReply) =>
    reply
      .status(200)
      .type('text/html; charset=utf-8')
      .header('Cache-Control', HTML_CACHE_CONTROL)
      .send(indexHtml);

  // `/` is served explicitly rather than via the static plugin's directory
  // index, so the app root and every SPA deep link go through one code path.
  app.get('/', (_req, reply) => sendIndex(reply));

  app.setNotFoundHandler((req, reply) => {
    if (!isPublicStaticRequest(req.method, req.url)) {
      return reply
        .status(404)
        .type('application/json')
        .send({ error: { code: 'NOT_FOUND', message: 'not found' } });
    }
    return sendIndex(reply);
  });

  return true;
}
