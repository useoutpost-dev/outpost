import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import { OutpostError } from '@outpost/shared-api';
import type { SessionManager } from './session-manager.js';
import {
  FixedWindowLimiter,
  TERMINAL_UPGRADE_RATE_LIMIT,
  identityKey,
  rateLimitHook,
} from '../rate-limit/limiter.js';

/**
 * Registers the terminal WebSocket route.
 *
 * GET /api/sandboxes/:id/terminal
 *
 * The global `onRequest` auth gate (registerAuthGate) runs BEFORE this handler
 * on the upgrade request — an unauthenticated upgrade is rejected with 401 and
 * no WebSocket is ever established. We add no PUBLIC_PATHS entry; the route is
 * gated by the same rule as every other /api route.
 *
 * By the time the handler runs the socket is already upgraded, so sandbox-state
 * failures (404 unknown, 409 not running / no token) are reported to the client
 * as a JSON control frame plus a clean close rather than an HTTP status.
 */
export interface TerminalRouteDeps {
  sessionManager: SessionManager;
  /** Resolve the sandbox's current status + terminal token from the DB. */
  lookupSandbox(id: string): { status: string; terminalToken: string | null } | undefined;
  /** Base URL of the app; a browser Origin header must match its origin. */
  allowedOrigin: string;
  /** Injectable limiter (tests drive a fake clock / tighter limit). */
  upgradeLimiter?: FixedWindowLimiter;
}

/** Application close codes (4000-4999 are reserved for app use per RFC 6455). */
const CLOSE_NOT_FOUND = 4404;
const CLOSE_CONFLICT = 4409;
const CLOSE_INTERNAL = 4500;

export function registerTerminalRoute(app: FastifyInstance, deps: TerminalRouteDeps): void {
  const { sessionManager, lookupSandbox, allowedOrigin } = deps;
  const expectedOrigin = new URL(allowedOrigin).origin;

  // Browsers always send Origin on a WS upgrade; a mismatch means a cross-site
  // page is trying to ride the session cookie, so reject pre-upgrade with 403.
  // A missing Origin (non-browser client) passes — it still needs cookie auth.
  app.addHook('onRequest', async (req) => {
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== expectedOrigin) {
      throw new OutpostError('FORBIDDEN', 403, 'cross-origin request rejected');
    }
  });

  // Each upgrade opens (or joins) a session holding an upstream socket + ring
  // buffer, so a reconnect storm is a memory/FD amplifier. Runs on the upgrade
  // request, after the global auth gate, so it is keyed by session identity and
  // rejected as a plain 429 before any WebSocket exists.
  const upgradeLimiter = deps.upgradeLimiter ?? new FixedWindowLimiter(TERMINAL_UPGRADE_RATE_LIMIT);
  const upgradeRateLimit = rateLimitHook(
    upgradeLimiter,
    identityKey,
    'too many terminal connections',
  );
  app.addHook('onRequest', upgradeRateLimit);

  app.get('/api/sandboxes/:id/terminal', { websocket: true }, async (socket: WebSocket, req) => {
    const { id } = req.params as { id: string };

    try {
      const sandbox = lookupSandbox(id);
      if (!sandbox) {
        closeWith(socket, CLOSE_NOT_FOUND, 'NOT_FOUND', 'sandbox not found');
        return;
      }
      if (sandbox.status !== 'running') {
        closeWith(socket, CLOSE_CONFLICT, 'CONFLICT', 'sandbox is not running');
        return;
      }
      if (!sandbox.terminalToken) {
        closeWith(socket, CLOSE_CONFLICT, 'CONFLICT', 'terminal unavailable');
        return;
      }

      await sessionManager.attach(id, socket);
    } catch (err) {
      // attach() can throw OutpostError (e.g. token became null) or a dial error.
      if (OutpostError.is(err)) {
        closeWith(socket, CLOSE_CONFLICT, err.code, err.safeMessage);
      } else {
        req.log.error(`terminal: attach failed for sandbox ${id}`);
        closeWith(socket, CLOSE_INTERNAL, 'INTERNAL', 'terminal error');
      }
    }
  });
}

/** Send a machine-readable error control frame, then close cleanly. Never logs
 *  terminal data or tokens. */
function closeWith(socket: WebSocket, code: number, errorCode: string, message: string): void {
  try {
    if (socket.readyState === socket.OPEN) {
      socket.send(JSON.stringify({ type: 'error', code: errorCode, message }));
    }
  } catch {
    /* ignore: we're closing anyway */
  }
  try {
    socket.close(code, message);
  } catch {
    /* ignore */
  }
}
