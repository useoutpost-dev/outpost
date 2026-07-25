import { useCallback, useEffect, useState } from 'react';

export interface OnboardingState {
  step: number;
  completed: boolean;
  advance: (nextStep: number) => Promise<void>;
  skip: () => Promise<void>;
  isLoading: boolean;
  error: string | null;
}

/**
 * Server-authoritative onboarding state. localStorage is never read or written
 * here — the server is the single source of truth so state survives refresh
 * and multiple tabs (last-write-wins by design).
 */
export function useOnboarding(): OnboardingState {
  const [step, setStep] = useState(1);
  const [completed, setCompleted] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch('/api/onboarding', { credentials: 'include' })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<{ step: number; completed: boolean }>;
      })
      .then((data) => {
        setStep(data.step);
        setCompleted(data.completed);
        setIsLoading(false);
      })
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : String(err));
        setIsLoading(false);
      });
  }, []);

  const advance = useCallback(async (nextStep: number) => {
    try {
      const res = await fetch('/api/onboarding', {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ step: nextStep }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setStep(nextStep);
      setError(null);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const skip = useCallback(async () => {
    try {
      const res = await fetch('/api/onboarding/skip', {
        method: 'POST',
        credentials: 'include',
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setCompleted(true);
      setError(null);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  return { step, completed, advance, skip, isLoading, error };
}
