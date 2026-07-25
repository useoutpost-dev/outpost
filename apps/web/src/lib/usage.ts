export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estCostUsd: number;
}

export interface PerSandboxRow {
  sandboxId: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estCostUsd: number;
}

export interface UsageEstimate {
  percent: number | null;
  confidence: string;
  method: string;
}

export interface UsageResponse {
  totals: UsageTotals;
  perSandbox: PerSandboxRow[];
  estimate: UsageEstimate;
}

export async function fetchUsage(): Promise<UsageResponse> {
  const res = await fetch('/api/usage', { credentials: 'include' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as UsageResponse;
}

/** Compact token count for the top bar: 1_240_000 → "1.24M". */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

export function totalTokens(t: UsageTotals): number {
  return t.inputTokens + t.outputTokens + t.cacheReadTokens + t.cacheWriteTokens;
}

export function rowTokens(r: PerSandboxRow): number {
  return r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheWriteTokens;
}
