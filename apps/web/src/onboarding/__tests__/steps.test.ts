import { describe, expect, it } from 'vitest';
import { STEPS } from '../steps';

const EXPECTED_TARGET_KEYS = ['sandbox-list', 'create-button', 'terminal', 'usage-bar'];

describe('STEPS', () => {
  it('has exactly 4 entries', () => {
    expect(STEPS).toHaveLength(4);
  });

  it('each entry has non-empty targetKey, heading, and body', () => {
    for (const step of STEPS) {
      expect(step.targetKey.length).toBeGreaterThan(0);
      expect(step.heading.length).toBeGreaterThan(0);
      expect(step.body.length).toBeGreaterThan(0);
    }
  });

  it('targetKey values match the data-onboarding-target keys in order', () => {
    expect(STEPS.map((s) => s.targetKey)).toEqual(EXPECTED_TARGET_KEYS);
  });
});
