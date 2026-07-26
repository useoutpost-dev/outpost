import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import { Settings } from '../Settings';

const ACCOUNTS = [
  { id: 'sub-1', label: 'claude-max', kind: 'subscription', hasCredentials: true, createdAt: '' },
  { id: 'key-1', label: 'api-key', kind: 'api_key', hasCredentials: true, createdAt: '' },
];

function stubFetch(sandboxes: unknown[]) {
  const STUB: Record<string, unknown> = {
    '/api/accounts': ACCOUNTS,
    '/api/settings': { allowlist: [] },
    '/api/sandboxes': sandboxes,
  };
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : String(input);
      const key = Object.keys(STUB).find((k) => url.startsWith(k));
      return Promise.resolve(
        new Response(JSON.stringify(key ? STUB[key] : {}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Settings — shared subscription credentials warning', () => {
  it('flags a subscription account backing two or more running sandboxes', async () => {
    stubFetch([
      { status: 'running', accountId: 'sub-1' },
      { status: 'running', accountId: 'sub-1' },
    ]);
    render(<Settings onLeave={() => {}} onReplayOnboarding={() => {}} />);

    await waitFor(() => expect(screen.getByText('claude-max')).toBeDefined());
    expect(screen.getByText(/shared across 2 running sandboxes/)).toBeDefined();
  });

  it('does not flag an account backing only one running sandbox', async () => {
    stubFetch([{ status: 'running', accountId: 'sub-1' }]);
    render(<Settings onLeave={() => {}} onReplayOnboarding={() => {}} />);

    await waitFor(() => expect(screen.getByText('claude-max')).toBeDefined());
    expect(screen.queryByText(/shared across/)).toBeNull();
  });
});
