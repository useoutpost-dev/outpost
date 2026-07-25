import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { userState, type UserStateRow } from '../db/schema.js';

/**
 * Fetch the user's onboarding state, creating a fresh row (step 1, not
 * completed) on first call. Upsert via `onConflictDoNothing` so two
 * concurrent first-calls for the same github id never race into a duplicate
 * row or a UNIQUE-constraint error.
 */
export function getOrCreate(db: Db, githubId: number, githubLogin: string): UserStateRow {
  db.insert(userState)
    .values({ githubId, githubLogin, onboardingStep: 1, completed: 0 })
    .onConflictDoNothing()
    .run();

  const row = db.select().from(userState).where(eq(userState.githubId, githubId)).get();
  if (!row) {
    // Should be unreachable: the insert above guarantees a row exists.
    throw new Error(`user_state row missing for githubId ${githubId} after getOrCreate insert`);
  }
  return row;
}

/**
 * Absolute set of the onboarding step. Idempotent — safe to call twice with
 * the same value (e.g. a double-fired advance()). Valid range is 1–4;
 * anything outside throws RangeError, which callers map to HTTP 400.
 */
export function setStep(db: Db, githubId: number, step: number): void {
  if (!Number.isInteger(step) || step < 1 || step > 4) {
    throw new RangeError(`onboarding step must be an integer between 1 and 4, got ${step}`);
  }
  db.update(userState)
    .set({ onboardingStep: step, updatedAt: new Date() })
    .where(eq(userState.githubId, githubId))
    .run();
}

/** Marks onboarding as complete (used by both the final step and skip). */
export function complete(db: Db, githubId: number): void {
  db.update(userState)
    .set({ completed: 1, updatedAt: new Date() })
    .where(eq(userState.githubId, githubId))
    .run();
}

/** Resets onboarding back to its initial state (used by "replay onboarding"). */
export function reset(db: Db, githubId: number): void {
  db.update(userState)
    .set({ onboardingStep: 1, completed: 0, updatedAt: new Date() })
    .where(eq(userState.githubId, githubId))
    .run();
}
