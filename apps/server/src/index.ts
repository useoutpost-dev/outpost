import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import websocket from '@fastify/websocket';
import type { LookupFunction } from 'node:net';
import { OutpostError } from '@outpost/shared-api';
import { runMigrations } from './db/migrate.js';
import type { Db } from './db/client.js';
import { loadGithubConfig, type Fetcher, type GithubConfig } from './auth/github.js';
import { registerAuthGate, parseAllowedIds } from './auth/middleware.js';
import { registerAuthRoutes } from './auth/routes.js';
import { registerSandboxRoutes } from './sandboxes/routes.js';
import type { SandboxService } from './sandboxes/service.js';
import { registerCredentialRoutes } from './credentials/routes.js';
import type { CredentialsService } from './credentials/service.js';
import { registerTerminalRoute } from './terminal/ws.js';
import type { SessionManager } from './terminal/session-manager.js';
import { findSandboxById } from './sandboxes/sandboxes.repo.js';
import { registerCollectorRoutes } from './telemetry/collector.js';
import { registerUsageRoutes } from './telemetry/routes.js';
import { registerPortRoutes } from './proxy/routes.js';
import { registerPreviewProxy, type ResolveTarget } from './proxy/proxy.js';
import { PreviewGrantStore } from './proxy/grants.js';
import { registerEventRoutes } from './events/routes.js';
import { registerOnboardingRoutes } from './onboarding/routes.js';
import { registerSettingsRoutes } from './settings/routes.js';
import type { FixedWindowLimiter } from './rate-limit/limiter.js';
import { registerWebStatic, isPublicStaticRequest } from './static/serve.js';

export interface BuildAppOptions {
  db: Db;
  githubConfig: GithubConfig;
  /** Injectable fetcher so tests can stub GitHub without real network. */
  fetcher?: Fetcher;
  /** Sandbox service — required in production; tests supply a fake-provider-backed instance. */
  sandboxService: SandboxService;
  /** Terminal session manager — gates and serves the terminal WS route. */
  sessionManager: SessionManager;
  /** Credential/account service — backs the /api/accounts routes. */
  credentialsService: CredentialsService;
  /** Bearer token the OTLP collector (`POST /v1/metrics`) requires. */
  collectorToken: string;
  /** Bare preview domain (no scheme/port). When set, the preview proxy is wired. */
  previewDomain?: string;
  /**
   * Resolves a sandbox row + port to a forward address. Required only when
   * `previewDomain` is set. Production supplies the Fly 6PN internal-DNS impl;
   * tests inject a resolver pointing at a fake upstream server.
   */
  resolveTarget?: ResolveTarget;
  /** @internal Test-only DNS lookup for fake upstream socket tests. */
  proxyLookup?: LookupFunction;
  /** Injectable clock-backed store for preview-grant tests. */
  previewGrants?: PreviewGrantStore;
  /**
   * Override the built-in rate limiters. Production leaves this unset and gets
   * the defaults from `rate-limit/limiter.ts`; tests inject tight limits so a
   * 429 can be provoked without thousands of requests.
   */
  rateLimiters?: {
    login?: FixedWindowLimiter;
    sandboxCreate?: FixedWindowLimiter;
    terminalUpgrade?: FixedWindowLimiter;
  };
  /**
   * Serve the built web UI from this server (single origin). Opt-in rather than
   * default-on because `apps/web/dist` is gitignored: an implicit default would
   * make every API test behave differently depending on whether the developer
   * happened to have run a web build. Production boot passes `true`.
   */
  serveWeb?: boolean;
  /** Override the web build directory (defaults to `apps/web/dist`). */
  webDistPath?: string;
  /**
   * Number of proxy hops to trust when deriving `req.ip` from
   * `X-Forwarded-For` (used as the pre-session rate-limit key, see
   * `rate-limit/limiter.ts: ipKey`). Off (`false`) by default. `1` trusts
   * exactly the nearest hop, so `req.ip` becomes the rightmost/edge-appended
   * XFF entry — the one a proxy like Fly's edge appends itself and a client
   * cannot forge. A boolean `true` would mean trust-ALL-proxies, which makes
   * proxy-addr return the LEFTMOST entry — fully attacker-controlled on a
   * standard single-proxy deploy. Only meaningful when a real proxy fronts
   * the app (e.g. Fly's edge) — see `OUTPOST_TRUST_PROXY` in
   * `docs/env-reference.md` for the tradeoff. Never enable this for a server
   * reachable directly on a public port: the header becomes attacker-controlled.
   */
  trustProxy?: boolean | number;
}

/**
 * Strip the query string from a URL for logging. The pino default req serializer
 * logs req.url including the query, which on /auth/callback would leak the
 * one-time OAuth `code`. Keep only the path (everything before the first '?').
 */
export function stripUrlQuery(url: string): string {
  const q = url.indexOf('?');
  return q === -1 ? url : url.slice(0, q);
}

/**
 * Off by default, matching the OUTPOST_INSECURE_COOKIES style: set to exactly
 * `1` to opt in. The env contract is unchanged (`OUTPOST_TRUST_PROXY=1`), but
 * the value handed to Fastify is the number `1` (trust one hop), not `true`
 * (trust all hops) — see `BuildAppOptions.trustProxy` for why that distinction
 * matters.
 */
export function parseTrustProxy(env: NodeJS.ProcessEnv = process.env): 1 | false {
  return env.OUTPOST_TRUST_PROXY === '1' ? 1 : false;
}

/**
 * Non-secret fields an OutpostError cause may carry, extracted for logging.
 *
 * Provider causes are structured objects, e.g. `{ path, status, body }` from
 * `fly-client.ts` or `{ path, kind, cause }` for a network/parse failure. The
 * body is the only sensitive part — a Fly response can echo machine env, which
 * carries base64 credential blobs — so it is dropped here and the request shape
 * is kept. Without this, every provider failure logs as an indistinguishable
 * `{ code: 'PROVIDER_ERROR' }` with no way to tell a bad token from a bad
 * region. Values are type-checked, not just picked, so a hostile or unexpected
 * cause shape cannot smuggle an object into the log line.
 */
export function causeMeta(err: unknown): {
  providerPath?: string;
  providerStatus?: number;
  providerKind?: string;
} {
  const cause = (err as { cause?: unknown } | undefined)?.cause;
  if (typeof cause !== 'object' || cause === null) return {};
  const { path, status, kind } = cause as Record<string, unknown>;
  return {
    ...(typeof path === 'string' ? { providerPath: path } : {}),
    ...(typeof status === 'number' ? { providerStatus: status } : {}),
    ...(typeof kind === 'string' ? { providerKind: kind } : {}),
  };
}

export function buildApp(opts: BuildAppOptions) {
  const {
    db,
    githubConfig,
    fetcher,
    sandboxService,
    sessionManager,
    credentialsService,
    collectorToken,
    previewDomain,
    resolveTarget,
    proxyLookup,
    previewGrants: injectedPreviewGrants,
    rateLimiters,
    serveWeb = false,
    webDistPath,
    trustProxy = false,
  } = opts;
  const previewGrants = injectedPreviewGrants ?? new PreviewGrantStore();
  const app = Fastify({
    // See BuildAppOptions.trustProxy: off by default, so req.ip is always the
    // socket peer unless an operator opts in via OUTPOST_TRUST_PROXY. When on,
    // this is a HOP COUNT (1), not a boolean — Fastify's proxy-addr trusts
    // exactly that many proxies nearest the server and takes req.ip from the
    // XFF entry just past them (the one Fly's edge appends itself). Passing
    // `true` here would mean trust-all and take the leftmost entry instead,
    // which a client can fully control by prepending fake hops to XFF.
    trustProxy,
    logger: {
      serializers: {
        // Never log the query string; it may carry the OAuth code on /auth/callback.
        // Whitelist serializer: method + url only — request bodies (which carry
        // API keys on POST /api/accounts) must never reach the logger.
        req(req: { method: string; url: string }) {
          return { method: req.method, url: stripUrlQuery(req.url) };
        },
      },
    },
  });

  app.setErrorHandler((err, _req, reply) => {
    if (OutpostError.is(err)) {
      // Log only allowlisted metadata. Provider causes can contain raw Fly
      // response bodies and machine environment values, so `body` stays private
      // — but the request shape (`path`, `status`, `kind`) is not secret and is
      // the only thing that makes a provider failure diagnosable in production.
      if (err.httpStatus >= 500) {
        app.log.error(
          { code: err.code, httpStatus: err.httpStatus, ...causeMeta(err) },
          'OutpostError',
        );
      }
      return reply.status(err.httpStatus).send(err.toJSON());
    }
    app.log.error(err);
    return reply
      .status(500)
      .send({ error: { code: 'INTERNAL', message: 'Internal server error' } });
  });

  app.register(cookie);
  // First-party Fastify WS transport for the terminal route. The global
  // onRequest auth gate still runs on the upgrade request before the handler.
  // maxPayload caps a single frame (1MB covers any paste) so one oversized
  // frame can't balloon memory before the ring buffer ever sees it.
  app.register(websocket, { options: { maxPayload: 1024 * 1024 } });

  app.get('/health', () => ({ ok: true }));

  // Preview proxy hook must run BEFORE the auth gate: a matched preview request
  // is hijacked and never reaches session auth (public ports must work without a
  // cookie; private ports are checked inside the proxy). Only wired when a
  // preview domain is configured; otherwise preview hosts hit normal routing.
  if (previewDomain) {
    if (!resolveTarget) {
      throw new Error('previewDomain is set but resolveTarget was not provided to buildApp');
    }
    registerPreviewProxy(app, {
      db,
      previewDomain,
      previewGrants,
      resolveTarget,
      lookup: proxyLookup,
    });
  }

  // Flipped to true below only if a real web build was found. Registration is
  // synchronous and completes before `listen()`, so the hook never observes a
  // stale value at request time.
  let webStaticEnabled = false;
  registerAuthGate(app, db, {
    // Static assets and SPA deep links must load without a session (the login
    // page is one of them). Scoped to GET/HEAD on non-API paths only — every
    // `/api`, `/auth`, `/health`, `/v1` path stays gated exactly as before.
    isPublic: (req) => webStaticEnabled && isPublicStaticRequest(req.method, req.url),
  });
  registerAuthRoutes(app, { db, githubConfig, fetcher, loginLimiter: rateLimiters?.login });
  registerSandboxRoutes(app, {
    service: sandboxService,
    createLimiter: rateLimiters?.sandboxCreate,
  });
  registerCredentialRoutes(app, { service: credentialsService });
  registerCollectorRoutes(app, { db, collectorToken });
  registerUsageRoutes(app, { db });
  registerEventRoutes(app, { db });
  registerPortRoutes(app, { db, previewDomain, previewGrants });
  registerOnboardingRoutes(app, { db });
  registerSettingsRoutes(app, { allowedIds: parseAllowedIds(process.env) });

  // WS route registration must be inside a plugin scope that has @fastify/websocket
  // loaded; register after the plugin above so `{ websocket: true }` is recognized.
  app.register(async (scope) => {
    registerTerminalRoute(scope, {
      sessionManager,
      allowedOrigin: githubConfig.baseUrl,
      upgradeLimiter: rateLimiters?.terminalUpgrade,
      lookupSandbox: (id) => {
        const row = findSandboxById(db, id);
        if (!row) return undefined;
        return { status: row.status, terminalToken: row.terminalToken };
      },
    });
  });

  // Registered last so the SPA fallback's not-found handler can never shadow an
  // API route. A missing build warns and leaves the API fully functional.
  if (serveWeb) {
    webStaticEnabled = registerWebStatic(app, webDistPath ? { webDistPath } : {});
  }

  return app;
}

export interface SandboxBootConfig {
  apiToken: string;
  app: string;
  region: string;
}

export interface BootConfig {
  githubConfig: GithubConfig;
  fly: SandboxBootConfig;
  sandbox: { image: string; collectorEndpoint: string; collectorToken: string };
  /** Optional bare preview domain; when absent the preview proxy is not wired. */
  previewDomain?: string;
}

/** Validate all required boot-time env; throw a loud error on any problem. */
export function loadBootConfig(env: NodeJS.ProcessEnv = process.env): BootConfig {
  // parseAllowedIds throws loudly on any non-numeric entry.
  if (parseAllowedIds(env).length === 0) {
    throw new Error('OUTPOST_ALLOWED_GITHUB_IDS is unset or empty; refusing to boot (would lock everyone out)');
  }
  const githubConfig = loadGithubConfig(env);

  const flyApiToken = env.FLY_API_TOKEN?.trim();
  if (!flyApiToken) throw new Error('FLY_API_TOKEN is required but unset or empty');

  const flyApp = env.FLY_SANDBOX_APP?.trim();
  if (!flyApp) throw new Error('FLY_SANDBOX_APP is required but unset or empty');

  const flyRegion = env.FLY_REGION?.trim();
  if (!flyRegion) throw new Error('FLY_REGION is required but unset or empty');

  const sandboxImage = env.OUTPOST_SANDBOX_IMAGE?.trim();
  if (!sandboxImage) throw new Error('OUTPOST_SANDBOX_IMAGE is required but unset or empty');

  const collectorEndpoint = env.OUTPOST_COLLECTOR_ENDPOINT?.trim();
  if (!collectorEndpoint) throw new Error('OUTPOST_COLLECTOR_ENDPOINT is required but unset or empty');

  // Bearer token gating POST /v1/metrics and injected into every sandbox's
  // OTEL_EXPORTER_OTLP_HEADERS. Fail at boot, not on the first metric flush.
  // The error must never echo the token value.
  const collectorToken = env.OUTPOST_COLLECTOR_TOKEN?.trim();
  if (!collectorToken) throw new Error('OUTPOST_COLLECTOR_TOKEN is required but unset or empty');
  if (collectorToken.length < 32) {
    throw new Error('OUTPOST_COLLECTOR_TOKEN must be at least 32 characters (e.g. `openssl rand -hex 32`)');
  }

  // Fail at boot, not on the first account operation. Only the shape is checked
  // here (32 bytes base64); crypto.ts owns the actual key derivation. The error
  // must never echo the key value.
  const masterKey = env.OUTPOST_MASTER_KEY?.trim();
  if (!masterKey) throw new Error('OUTPOST_MASTER_KEY is required but unset or empty');
  if (Buffer.from(masterKey, 'base64').length !== 32) {
    throw new Error('OUTPOST_MASTER_KEY must be 32 bytes base64 (e.g. `openssl rand -base64 32`)');
  }

  // Optional. When set, must be a bare domain (no scheme, no port, no path).
  // Mirrors the OUTPOST_COLLECTOR_TOKEN optional/required env style: validated
  // at boot so a malformed value fails loud instead of silently disabling the
  // proxy. When absent, the preview proxy is simply not wired.
  const rawPreviewDomain = env.OUTPOST_PREVIEW_DOMAIN?.trim();
  let previewDomain: string | undefined;
  if (rawPreviewDomain) {
    if (/^[a-z]+:\/\//i.test(rawPreviewDomain) || rawPreviewDomain.includes('/') || rawPreviewDomain.includes(':')) {
      throw new Error('OUTPOST_PREVIEW_DOMAIN must be a bare domain (no scheme, port, or path)');
    }
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(rawPreviewDomain)) {
      throw new Error('OUTPOST_PREVIEW_DOMAIN is not a valid domain');
    }
    previewDomain = rawPreviewDomain.toLowerCase();
  }

  return {
    githubConfig,
    fly: { apiToken: flyApiToken, app: flyApp, region: flyRegion },
    sandbox: { image: sandboxImage, collectorEndpoint, collectorToken },
    ...(previewDomain ? { previewDomain } : {}),
  };
}

const isDirectRun = process.argv[1]?.endsWith('index.ts') || process.argv[1]?.endsWith('index.js');

if (isDirectRun) {
  try {
    const config = loadBootConfig();
    const db = runMigrations();

    // Boot-time import of Fly provider (parallel agent owns this file).
    const { createFlyProvider } = await import('./sandboxes/providers/fly/fly-provider.js');
    const { reconcileOrphans } = await import('./sandboxes/reconcile.js');
    const { createSandboxService } = await import('./sandboxes/service.js');
    const { createSessionManager } = await import('./terminal/session-manager.js');
    const { createCredentialsService } = await import('./credentials/service.js');

    const provider = createFlyProvider(config.fly);

    // Orphan sweep runs before routes accept traffic, but must not be able to
    // brick the install. A Fly outage, an expired token, or a network blip used
    // to make the whole server refuse to boot — no login, no UI — while the
    // orphaned machines it was trying to clean up kept billing anyway. Failing
    // closed bought nothing, so log loudly and serve degraded: sandbox
    // operations will surface their own typed provider errors, and the sweep
    // retries on the next restart.
    try {
      await reconcileOrphans({ db, provider });
    } catch (err) {
      console.error(
        'orphan reconciliation failed at boot; continuing without it. Sandbox operations may be unavailable until the provider is reachable:',
        err instanceof Error ? err.message : err,
      );
    }

    const sessionManager = createSessionManager({
      provider,
      getTerminalToken: (id) => findSandboxById(db, id)?.terminalToken ?? null,
      getProviderRef: (id) => findSandboxById(db, id)?.providerRef ?? null,
      log: { warn: (m) => console.warn(m), error: (m) => console.error(m) },
    });

    const credentialsService = createCredentialsService({ db, provider });

    const sandboxService = createSandboxService({
      db,
      provider,
      config: config.sandbox,
      onTeardown: (id) => sessionManager.destroy(id),
      credentialsService,
      // Resource-limit env overrides are resolved here; invalid values warn and
      // fall back to the defaults rather than failing the boot.
      limitsLogger: { warn: (m) => console.warn(m) },
    });
    // Fly 6PN internal DNS: <machine-id>.vm.<app>.internal (same shape the
    // terminal endpoint uses). The target address is derived ONLY from the DB
    // sandbox row's providerRef — never from the request Host/path/query.
    const resolveTarget: ResolveTarget = async (sandbox, port) => {
      if (!sandbox.providerRef) {
        throw new Error('sandbox has no providerRef; cannot resolve preview target');
      }
      return { hostname: `${sandbox.providerRef}.vm.${config.fly.app}.internal`, port };
    };

    const app = buildApp({
      db,
      githubConfig: config.githubConfig,
      sandboxService,
      sessionManager,
      credentialsService,
      collectorToken: config.sandbox.collectorToken,
      previewDomain: config.previewDomain,
      resolveTarget,
      serveWeb: true,
      trustProxy: parseTrustProxy(),
    });
    // Guard against an empty or non-numeric PORT (e.g. a blank `PORT=` line in
    // .env): Number('') is 0, which makes Node bind a random ephemeral port.
    const parsedPort = Number(process.env.PORT);
    const port = Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : 3001;
    await app.listen({ port, host: '0.0.0.0' });
  } catch (err) {
    console.error('server failed to start:', err instanceof Error ? err.message : err);
    process.exit(1);
  }
}
