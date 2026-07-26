import type { FastifyInstance } from 'fastify';

/**
 * `GET /api/settings` — session-gated by the global auth gate already registered
 * on the app. Returns only the injected allowlist; never exposes env vars,
 * internal config, or credential material. No DB access.
 */
export function registerSettingsRoutes(app: FastifyInstance, deps: { allowedIds: number[] }): void {
  const { allowedIds } = deps;

  app.get('/api/settings', async (_req, reply) => {
    return reply.status(200).send({ allowlist: allowedIds });
  });
}
