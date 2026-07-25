import { describe, expect, it } from 'vitest';
import { makeTestDb } from '../../__tests__/helpers.js';
import { getOrCreate, setStep, complete, reset } from '../user-state.repo.js';

const GITHUB_ID = 583231;
const GITHUB_LOGIN = 'octocat';

describe('user-state.repo', () => {
  it('getOrCreate on a new githubId returns step 1 / completed 0', () => {
    const db = makeTestDb();
    const row = getOrCreate(db, GITHUB_ID, GITHUB_LOGIN);
    expect(row.onboardingStep).toBe(1);
    expect(row.completed).toBe(0);
    expect(row.githubId).toBe(GITHUB_ID);
  });

  it('getOrCreate twice with the same id returns the same row, no duplicate error', () => {
    const db = makeTestDb();
    const first = getOrCreate(db, GITHUB_ID, GITHUB_LOGIN);
    const second = getOrCreate(db, GITHUB_ID, GITHUB_LOGIN);
    expect(second.githubId).toBe(first.githubId);
    expect(second.onboardingStep).toBe(first.onboardingStep);
  });

  it('setStep to 3 persists; subsequent getOrCreate returns step 3', () => {
    const db = makeTestDb();
    getOrCreate(db, GITHUB_ID, GITHUB_LOGIN);
    setStep(db, GITHUB_ID, 3);
    const row = getOrCreate(db, GITHUB_ID, GITHUB_LOGIN);
    expect(row.onboardingStep).toBe(3);
  });

  it('complete sets completed to 1', () => {
    const db = makeTestDb();
    getOrCreate(db, GITHUB_ID, GITHUB_LOGIN);
    complete(db, GITHUB_ID);
    const row = getOrCreate(db, GITHUB_ID, GITHUB_LOGIN);
    expect(row.completed).toBe(1);
  });

  it('reset sets onboardingStep to 1 and completed to 0', () => {
    const db = makeTestDb();
    getOrCreate(db, GITHUB_ID, GITHUB_LOGIN);
    setStep(db, GITHUB_ID, 4);
    complete(db, GITHUB_ID);
    reset(db, GITHUB_ID);
    const row = getOrCreate(db, GITHUB_ID, GITHUB_LOGIN);
    expect(row.onboardingStep).toBe(1);
    expect(row.completed).toBe(0);
  });

  it('setStep with value 5 throws RangeError', () => {
    const db = makeTestDb();
    getOrCreate(db, GITHUB_ID, GITHUB_LOGIN);
    expect(() => setStep(db, GITHUB_ID, 5)).toThrow(RangeError);
  });

  it('setStep with value 0 throws RangeError', () => {
    const db = makeTestDb();
    getOrCreate(db, GITHUB_ID, GITHUB_LOGIN);
    expect(() => setStep(db, GITHUB_ID, 0)).toThrow(RangeError);
  });
});
