import { useEffect, useState } from 'react';
import { UsageBar } from '../components/UsageBar';
import { fetchUsage, rowTokens, totalTokens } from '../lib/usage';
import type { PerSandboxRow, UsageResponse } from '../lib/usage';

function sharePct(row: PerSandboxRow, total: number): number {
  if (total <= 0) return 0;
  return Math.round((rowTokens(row) / total) * 100);
}

export function Usage() {
  const [data, setData] = useState<UsageResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetchUsage()
      .then((d) => {
        if (cancelled) return;
        setData(d);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const total = data ? totalTokens(data.totals) : 0;
  const ranked = data ? [...data.perSandbox].sort((a, b) => rowTokens(b) - rowTokens(a)) : [];

  return (
    <div className="flex flex-1 flex-col gap-6 px-8 py-7">
      <div className="mx-auto flex w-full max-w-[1160px] flex-col gap-6">
        {/* Page header + totals */}
        <div className="flex items-end justify-between gap-8">
          <div>
            <h1 className="m-0 font-display text-[24px] font-semibold text-bonewhite">Usage</h1>
            <p className="mt-1.5 font-mono text-[11px] text-ash">
              last 30 days · est. api value — notional, not billing
            </p>
          </div>
          {data && (
            <div className="flex gap-7 text-right">
              <div>
                <div className="font-mono text-[10px] uppercase tracking-[0.12em] text-ash">
                  total tokens
                </div>
                <div className="mt-1 font-mono text-[22px] text-bonewhite">
                  {total.toLocaleString()}
                </div>
              </div>
              <div>
                <div className="font-mono text-[10px] uppercase tracking-[0.12em] text-ash">
                  est. api value
                </div>
                <div className="mt-1 font-mono text-[22px] text-bonewhite">
                  ${data.totals.estCostUsd.toFixed(2)}
                </div>
              </div>
            </div>
          )}
        </div>

        {loading && <p className="font-mono text-xs text-ash">loading…</p>}
        {error && <p className="font-mono text-xs text-rust">Error: {error}</p>}

        {!loading && !error && data && (
          <>
            <div className="border border-ash/20 bg-console px-5 py-5">
              <UsageBar
                percent={data.estimate.percent}
                inputTokens={data.totals.inputTokens}
                outputTokens={data.totals.outputTokens}
                estCostUsd={data.totals.estCostUsd}
              />
            </div>

            {/* By sandbox */}
            <div className="border border-ash/20 bg-console px-5 py-5">
              <h2 className="m-0 font-display text-sm font-semibold tracking-[0.03em] text-bonewhite">
                By sandbox
              </h2>

              <div
                className="mt-4 grid gap-4 border-b border-ash/20 pb-2 font-mono text-[10px] uppercase tracking-[0.12em] text-ash"
                style={{ gridTemplateColumns: '1.1fr 130px 130px 100px 1fr' }}
              >
                <div>sandbox</div>
                <div className="text-right">input</div>
                <div className="text-right">output</div>
                <div className="text-right">est. value</div>
                <div>share</div>
              </div>

              {ranked.length === 0 && (
                <p className="py-4 font-mono text-xs text-ash">
                  No usage recorded in the last 30 days.
                </p>
              )}

              {ranked.map((row) => {
                const pct = sharePct(row, total);
                return (
                  <div
                    key={row.sandboxId}
                    className="grid h-12 items-center gap-4 border-b border-ash/12"
                    style={{ gridTemplateColumns: '1.1fr 130px 130px 100px 1fr' }}
                  >
                    <div className="truncate font-body text-[13.5px] font-medium text-bonewhite">
                      {row.sandboxId}
                    </div>
                    <div className="text-right font-mono text-[12.5px] text-bonewhite">
                      {row.inputTokens.toLocaleString()}
                    </div>
                    <div className="text-right font-mono text-[12.5px] text-bonewhite">
                      {row.outputTokens.toLocaleString()}
                    </div>
                    <div className="text-right font-mono text-[12.5px] text-bonewhite">
                      ${row.estCostUsd.toFixed(2)}
                    </div>
                    <div className="flex items-center gap-2.5">
                      <div className="h-1.5 flex-1 bg-ash/15">
                        <div className="h-1.5 bg-beacon" style={{ width: `${pct}%` }} />
                      </div>
                      <span className="w-9 text-right font-mono text-[11px] text-ash">{pct}%</span>
                    </div>
                  </div>
                );
              })}
            </div>

            <p className="font-mono text-[11px] text-ash/80">
              figures are estimated api value from token counts at list prices. outpost does not
              bill.
            </p>
          </>
        )}
      </div>
    </div>
  );
}
