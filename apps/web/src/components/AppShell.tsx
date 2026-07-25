import { useEffect, useState } from 'react';
import { Terminal } from '../screens/Terminal';
import { SandboxCreate } from '../screens/SandboxCreate';
import { Usage } from '../screens/Usage';
import { Settings } from '../screens/Settings';
import { SandboxList } from '../screens/SandboxList/SandboxList';
import { fetchUsage, formatTokens, totalTokens } from '../lib/usage';

interface AppShellProps {
  login?: string;
  onReplayOnboarding: () => Promise<void> | void;
}

type View =
  | { kind: 'list' }
  | { kind: 'create' }
  | { kind: 'terminal'; sandboxId: string; name: string }
  | { kind: 'usage' }
  | { kind: 'settings' };

type NavKey = 'sandboxes' | 'usage' | 'settings';

const NAV: { key: NavKey; label: string; view: View }[] = [
  { key: 'sandboxes', label: 'Sandboxes', view: { kind: 'list' } },
  { key: 'usage', label: 'Usage', view: { kind: 'usage' } },
  { key: 'settings', label: 'Settings', view: { kind: 'settings' } },
];

function initials(login: string | undefined): string {
  if (!login) return '··';
  const parts = login.split(/[-_.\s]+/).filter(Boolean);
  const letters =
    parts.length > 1 ? `${parts[0]?.[0] ?? ''}${parts[1]?.[0] ?? ''}` : login.slice(0, 2);
  return letters.toUpperCase();
}

export function AppShell({ login, onReplayOnboarding }: AppShellProps) {
  const [view, setView] = useState<View>({ kind: 'list' });
  const [summary, setSummary] = useState<string | null>(null);

  // Top-bar usage chip. Best-effort: a failed fetch simply leaves the chip out
  // rather than blocking the shell from rendering.
  useEffect(() => {
    let cancelled = false;
    fetchUsage()
      .then((d) => {
        if (cancelled) return;
        setSummary(
          `${formatTokens(totalTokens(d.totals))} tok · $${d.totals.estCostUsd.toFixed(2)} est`
        );
      })
      .catch(() => {
        if (!cancelled) setSummary(null);
      });
    return () => {
      cancelled = true;
    };
  }, [view.kind]);

  // Terminal is the deliberate full-viewport exception — it owns the whole
  // screen so xterm.js gets every available row.
  if (view.kind === 'terminal') {
    return (
      <Terminal
        sandboxId={view.sandboxId}
        name={view.name}
        onBack={() => setView({ kind: 'list' })}
      />
    );
  }

  const activeNav: NavKey =
    view.kind === 'usage' ? 'usage' : view.kind === 'settings' ? 'settings' : 'sandboxes';

  return (
    <div className="flex min-h-screen flex-col bg-basalt">
      <header className="flex h-14 flex-none items-center gap-[30px] border-b border-ash/20 bg-console px-5">
        <span className="select-none font-display text-sm font-semibold uppercase tracking-[0.2em] text-bonewhite">
          OUTPOST
        </span>

        <nav className="flex items-center gap-[22px]">
          {NAV.map((item) => (
            <button
              key={item.key}
              type="button"
              onClick={() => setView(item.view)}
              aria-current={activeNav === item.key ? 'page' : undefined}
              className={[
                'font-body text-[13px] transition-colors duration-150 motion-reduce:transition-none',
                activeNav === item.key
                  ? 'font-medium text-bonewhite'
                  : 'text-ash hover:text-bonewhite',
              ].join(' ')}
            >
              {item.label}
            </button>
          ))}
        </nav>

        <div className="flex-1" />

        {/* Create is reachable from the sandbox list context only — matches the
            canvas, where Usage and Settings drop the action. */}
        {activeNav === 'sandboxes' && view.kind !== 'create' && (
          <button
            type="button"
            onClick={() => setView({ kind: 'create' })}
            data-onboarding-target="create-button"
            className="h-8 flex-none px-3.5 font-body text-[12.5px] font-semibold text-basalt bg-beacon transition-opacity duration-150 hover:opacity-90 motion-reduce:transition-none"
          >
            New sandbox
          </button>
        )}

        {summary && <span className="font-mono text-[11px] text-ash">{summary}</span>}

        <span
          title={login}
          className="flex h-[26px] w-[26px] flex-none items-center justify-center rounded-full border border-ash/35 bg-ash/20 font-mono text-[10px] text-bonewhite"
        >
          {initials(login)}
        </span>
      </header>

      <main className="flex flex-1 flex-col">
        {view.kind === 'list' && (
          <SandboxList
            onOpenTerminal={(id, name) => setView({ kind: 'terminal', sandboxId: id, name })}
          />
        )}
        {view.kind === 'create' && (
          <SandboxCreate
            onCreated={() => setView({ kind: 'list' })}
            onBack={() => setView({ kind: 'list' })}
          />
        )}
        {view.kind === 'usage' && <Usage />}
        {view.kind === 'settings' && (
          <Settings
            onLeave={() => setView({ kind: 'list' })}
            onReplayOnboarding={onReplayOnboarding}
          />
        )}
      </main>
    </div>
  );
}
