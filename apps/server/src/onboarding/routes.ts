import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { OutpostError } from '@outpost/shared-api';
import type { Db } from '../db/client.js';
import { getOrCreate, setStep, complete, reset } from './user-state.repo.js';

const putBodySchema = z.object({
  step: z.number().int().min(1).max(4),
});

/**
 * Onboarding state API. All routes are session-gated by the global auth gate
 * (registerAuthGate) — no per-route auth code here. State is keyed on
 * `req.githubId` (server-authoritative from the session); there is no
 * client-supplied user-id parameter on any route.
 */
export function registerOnboardingRoutes(app: FastifyInstance, deps: { db: Db }): void {
  const { db } = deps;

  app.get('/api/onboarding', async (req, reply) => {
    try {
      const row = getOrCreate(db, req.githubId as number, req.githubLogin as string);
      return reply.status(200).send({ step: row.onboardingStep, completed: row.completed === 1 });
    } catch (err) {
      req.log.error(err, 'GET /api/onboarding failed');
      throw new OutpostError('INTERNAL', 500, 'internal error', { cause: err });
    }
  });

  app.put('/api/onboarding', async (req, reply) => {
    const parsed = putBodySchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send({ error: 'invalid body' });

    try {
      // Ensure a row exists before the update — a client may PUT before its
      // first GET (e.g. a resumed session).
      getOrCreate(db, req.githubId as number, req.githubLogin as string);
      setStep(db, req.githubId as number, parsed.data.step);
      return reply.status(200).send({ step: parsed.data.step });
    } catch (err) {
      if (err instanceof RangeError) {
        return reply.status(400).send({ error: err.message });
      }
      req.log.error(err, 'PUT /api/onboarding failed');
      throw new OutpostError('INTERNAL', 500, 'internal error', { cause: err });
    }
  });

  app.post('/api/onboarding/skip', async (req, reply) => {
    try {
      getOrCreate(db, req.githubId as number, req.githubLogin as string);
      complete(db, req.githubId as number);
      return reply.status(200).send({ completed: true });
    } catch (err) {
      req.log.error(err, 'POST /api/onboarding/skip failed');
      throw new OutpostError('INTERNAL', 500, 'internal error', { cause: err });
    }
  });

  app.post('/api/onboarding/replay', async (req, reply) => {
    try {
      getOrCreate(db, req.githubId as number, req.githubLogin as string);
      reset(db, req.githubId as number);
      return reply.status(200).send({ step: 1, completed: false });
    } catch (err) {
      req.log.error(err, 'POST /api/onboarding/replay failed');
      throw new OutpostError('INTERNAL', 500, 'internal error', { cause: err });
    }
  });
}
