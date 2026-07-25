import { useCallback, useEffect, useState } from 'react';
import { AppShell } from './components/AppShell';
import { Login } from './routes/Login';
import { fetchSession } from './lib/session';
import type { Session } from './lib/session';
import { useOnboarding } from './onboarding/useOnboarding';
import { SpotlightOverlay } from './onboarding/SpotlightOverlay';

type AuthState = 'loading' | 'unauthenticated' | 'authenticated';

export function App() {
  const [authState, setAuthState] = useState<AuthState>('loading');
  const [session, setSession] = useState<Session | null>(null);

  useEffect(() => {
    fetchSession().then((s) => {
      if (s) {
        setSession(s);
        setAuthState('authenticated');
      } else {
        setAuthState('unauthenticated');
      }
    });
  }, []);

  const onboarding = useOnboarding();

  // Local override so Settings → "Replay onboarding" can reopen the overlay
  // at step 1 without a page reload. Cleared as soon as the overlay advances
  // or is skipped, handing control back to the server-authoritative hook.
  const [replayOverride, setReplayOverride] = useState<{ step: number; completed: boolean } | null>(null);

  const handleReplayOnboarding = useCallback(async () => {
    try {
      await fetch('/api/onboarding/replay', { method: 'POST', credentials: 'include' });
    } catch {
      // best-effort — still reopen the overlay locally even if the request fails
    }
    setReplayOverride({ step: 1, completed: false });
  }, []);

  const handleAdvance = useCallback(
    (next: number) => {
      setReplayOverride(null);
      void onboarding.advance(next);
    },
    [onboarding]
  );

  const handleSkip = useCallback(() => {
    setReplayOverride(null);
    void onboarding.skip();
  }, [onboarding]);

  const overlayStep = replayOverride?.step ?? onboarding.step;
  const overlayCompleted = replayOverride?.completed ?? onboarding.completed;

  if (authState === 'loading') {
    return (
      <div className="flex min-h-screen items-center justify-center bg-basalt">
        <span className="font-mono text-xs text-ash">connecting…</span>
      </div>
    );
  }

  if (authState === 'unauthenticated') {
    return <Login />;
  }

  return (
    <>
      <AppShell login={session?.login} onReplayOnboarding={handleReplayOnboarding} />
      {!onboarding.isLoading && !overlayCompleted && (
        <SpotlightOverlay
          step={overlayStep}
          onAdvance={handleAdvance}
          onSkip={handleSkip}
        />
      )}
    </>
  );
}
