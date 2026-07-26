import { useEffect, useState } from 'react';

interface AccountPublic {
  id: string;
  label: string;
  kind: 'subscription' | 'api_key';
  hasCredentials: boolean;
  createdAt: string;
}

interface SettingsResponse {
  allowlist: number[];
}

interface SandboxSummary {
  status: string;
  accountId: string | null;
}

export interface SettingsProps {
  /** Return to the sandbox list — used so the replayed tour opens over a live screen. */
  onLeave: () => void;
  onReplayOnboarding: () => Promise<void> | void;
}

export function Settings({ onLeave, onReplayOnboarding }: SettingsProps) {
  const [accounts, setAccounts] = useState<AccountPublic[]>([]);
  const [allowlist, setAllowlist] = useState<number[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [replaying, setReplaying] = useState(false);
  // Count of currently-running sandboxes per accountId — used only to flag
  // subscription (OAuth) accounts that are shared across concurrent sandboxes,
  // since those sandboxes share one credential file and can race on token refresh.
  const [runningCountByAccount, setRunningCountByAccount] = useState<Record<string, number>>({});

  useEffect(() => {
    setLoading(true);
    setError(null);

    Promise.all([
      fetch('/api/accounts', { credentials: 'include' }).then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<AccountPublic[]>;
      }),
      fetch('/api/settings', { credentials: 'include' }).then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<SettingsResponse>;
      }),
    ])
      .then(([accountsData, settingsData]) => {
        setAccounts(accountsData);
        setAllowlist(settingsData.allowlist);
        setLoading(false);
      })
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });

    fetch('/api/sandboxes', { credentials: 'include' })
      .then((res) => (res.ok ? (res.json() as Promise<SandboxSummary[]>) : []))
      .then((data) => {
        const counts: Record<string, number> = {};
        for (const sb of data) {
          if (sb.accountId && sb.status === 'running') {
            counts[sb.accountId] = (counts[sb.accountId] ?? 0) + 1;
          }
        }
        setRunningCountByAccount(counts);
      })
      // Best-effort only — the accounts list still renders without this.
      .catch(() => {});
  }, []);

  async function handleReplay() {
    setReplaying(true);
    try {
      // Navigate back to the sandbox list first so the spotlight overlay
      // reopens over a live screen rather than a blank Settings page.
      onLeave();
      await onReplayOnboarding();
    } finally {
      setReplaying(false);
    }
  }

  return (
    <div className="flex flex-1 flex-col px-8 py-7">
      <div className="flex w-full max-w-[820px] flex-col gap-[22px]">
        <h1 className="m-0 font-display text-[24px] font-semibold text-bonewhite">Settings</h1>

        {loading && <p className="font-mono text-xs text-ash">loading…</p>}
        {error && <p className="font-mono text-xs text-rust">Error: {error}</p>}

        {!loading && !error && (
          <>
            {/* Replay onboarding */}
            <section className="flex items-center justify-between gap-6 border border-ash/20 bg-console px-[22px] py-5">
              <div>
                <h2 className="m-0 font-display text-sm font-semibold text-bonewhite">
                  Replay onboarding
                </h2>
                <p className="mt-1.5 font-body text-[12.5px] text-ash">
                  Walks through the sandbox list, creating a sandbox, the terminal, and usage —
                  four steps.
                </p>
              </div>
              <button
                type="button"
                onClick={handleReplay}
                disabled={replaying}
                className="h-[34px] flex-none px-4 font-body text-[12.5px] font-semibold text-basalt bg-beacon transition-opacity duration-150 hover:opacity-90 disabled:opacity-50 motion-reduce:transition-none"
              >
                {replaying ? 'Replaying…' : 'Replay onboarding'}
              </button>
            </section>

            {/* Accounts */}
            <section className="border border-ash/20 bg-console px-[22px] py-5">
              <h2 className="m-0 font-display text-sm font-semibold text-bonewhite">Accounts</h2>
              <p className="mt-1.5 font-mono text-[10.5px] text-ash">
                read-only · {accounts.length} configured
              </p>
              <div className="mt-3.5 border-t border-ash/20">
                {accounts.length === 0 && (
                  <p className="py-3 font-mono text-xs text-ash">No accounts yet.</p>
                )}
                {accounts.map((acc) => {
                  const runningCount = runningCountByAccount[acc.id] ?? 0;
                  const isShared = acc.kind === 'subscription' && runningCount >= 2;
                  return (
                    <div key={acc.id} className="border-b border-ash/12 py-2">
                      <div className="flex h-7 items-center justify-between">
                        <span className="font-body text-[13px] text-bonewhite">{acc.label}</span>
                        <span className="font-mono text-[11.5px] text-ash">
                          {acc.kind === 'api_key' ? 'api key' : 'oauth · subscription'}
                          {acc.hasCredentials ? '' : ' · no credentials'}
                        </span>
                      </div>
                      {isShared && (
                        <p className="font-mono text-[11px] text-rust">
                          ! shared across {runningCount} running sandboxes — concurrent token
                          refresh may cause auth failures
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>

            {/* Allowlist */}
            <section className="border border-ash/20 bg-console px-[22px] py-5">
              <h2 className="m-0 font-display text-sm font-semibold text-bonewhite">
                Allowed GitHub IDs
              </h2>
              <p className="mt-1.5 font-mono text-[10.5px] text-ash">
                read-only · {allowlist.length} {allowlist.length === 1 ? 'entry' : 'entries'}
              </p>
              <div className="mt-3.5 border-t border-ash/20">
                {allowlist.length === 0 && (
                  <p className="py-3 font-mono text-xs text-ash">No allowlist entries.</p>
                )}
                {allowlist.map((id) => (
                  <div
                    key={id}
                    className="flex h-[42px] items-center justify-between border-b border-ash/12"
                  >
                    <span className="font-mono text-[12.5px] text-bonewhite">id {id}</span>
                  </div>
                ))}
              </div>
            </section>
          </>
        )}
      </div>
    </div>
  );
}
