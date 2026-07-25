import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup, fireEvent } from '@testing-library/react';
import { AppShell } from '../AppShell';

const USAGE = {
  totals: {
    inputTokens: 842_100,
    outputTokens: 96_400,
    cacheReadTokens: 284_900,
    cacheWriteTokens: 33_000,
    estCostUsd: 18.4,
  },
  perSandbox: [
    {
      sandboxId: 'api-refactor',
      inputTokens: 512_400,
      outputTokens: 60_000,
      cacheReadTokens: 60_000,
      cacheWriteTokens: 10_000,
      estCostUsd: 8.4,
    },
    {
      sandboxId: 'docs-site',
      inputTokens: 218_900,
      outputTokens: 40_000,
      cacheReadTokens: 50_000,
      cacheWriteTokens: 10_000,
      estCostUsd: 4.1,
    },
  ],
  estimate: { percent: 62, confidence: 'low', method: 'token-ratio' },
};

const STUB: Record<string, unknown> = {
  '/api/usage': USAGE,
  '/api/accounts': [
    { id: 'a1', label: 'claude-max-1', kind: 'subscription', hasCredentials: true, createdAt: '' },
    { id: 'a2', label: 'api-key-2', kind: 'api_key', hasCredentials: true, createdAt: '' },
  ],
  '/api/settings': { allowlist: [1_048_221, 2_290_417] },
  '/api/sandboxes': [],
};

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : String(input);
      const key = Object.keys(STUB).find((k) => url.startsWith(k));
      return Promise.resolve(
        new Response(JSON.stringify(key ? STUB[key] : {}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );
    })
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderShell() {
  return render(<AppShell login="sujan-shrestha" onReplayOnboarding={() => {}} />);
}

describe('AppShell — persistent chrome', () => {
  it('renders the wordmark, all three nav entries, and the account initials', async () => {
    renderShell();

    expect(screen.getByText('OUTPOST')).toBeDefined();
    for (const label of ['Sandboxes', 'Usage', 'Settings']) {
      expect(screen.getByRole('button', { name: label })).toBeDefined();
    }
    expect(screen.getByText('SS')).toBeDefined();
  });

  it('shows the compact usage chip once /api/usage resolves', async () => {
    renderShell();
    // 842_100 + 96_400 + 284_900 + 33_000 = 1_256_400 → "1.26M tok · $18.40 est"
    await waitFor(() => expect(screen.getByText('1.26M tok · $18.40 est')).toBeDefined());
  });

  it('marks the active nav entry with aria-current', async () => {
    renderShell();

    expect(screen.getByRole('button', { name: 'Sandboxes' }).getAttribute('aria-current')).toBe(
      'page'
    );
    expect(screen.getByRole('button', { name: 'Usage' }).getAttribute('aria-current')).toBeNull();
  });

  it('only offers "New sandbox" from the sandbox list context', async () => {
    renderShell();
    expect(screen.getByRole('button', { name: 'New sandbox' })).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'Usage' }));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'New sandbox' })).toBeNull()
    );
  });
});

describe('AppShell — screens render inside the shell', () => {
  it('Usage shows totals, per-sandbox share rows, and the not-billing disclaimer', async () => {
    renderShell();
    fireEvent.click(screen.getByRole('button', { name: 'Usage' }));

    await waitFor(() => expect(screen.getByText('1,256,400')).toBeDefined());
    expect(screen.getByText('api-refactor')).toBeDefined();
    expect(screen.getByText('docs-site')).toBeDefined();
    // api-refactor holds 642,400 of 1,256,400 tokens → 51%
    expect(screen.getByText('51%')).toBeDefined();
    expect(screen.getByText(/outpost does not\s+bill/)).toBeDefined();

    // The shell chrome is still mounted — not a separate full-page screen.
    expect(screen.getByText('OUTPOST')).toBeDefined();
  });

  it('Settings shows the replay control, accounts, and the allowlist', async () => {
    renderShell();
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));

    // "Replay onboarding" is both the section heading and the button label.
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Replay onboarding' })).toBeDefined()
    );
    expect(screen.getByRole('button', { name: 'Replay onboarding' })).toBeDefined();
    expect(screen.getByText('claude-max-1')).toBeDefined();
    expect(screen.getByText('api-key-2')).toBeDefined();
    expect(screen.getByText('id 1048221')).toBeDefined();
    expect(screen.getByText('read-only · 2 entries')).toBeDefined();
    expect(screen.getByText('OUTPOST')).toBeDefined();
  });
});
