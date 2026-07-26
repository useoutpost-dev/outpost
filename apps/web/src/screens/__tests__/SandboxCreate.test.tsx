import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, waitFor, cleanup, fireEvent } from '@testing-library/react';
import { SandboxCreate } from '../SandboxCreate';

const ACCOUNTS = [
  { id: 'sub-1', label: 'claude-max', kind: 'subscription', hasCredentials: true, createdAt: '' },
  { id: 'key-1', label: 'api-key', kind: 'api_key', hasCredentials: true, createdAt: '' },
];

function stubFetch(sandboxes: unknown[]) {
  const STUB: Record<string, unknown> = {
    '/api/accounts': ACCOUNTS,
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

describe('SandboxCreate — shared subscription credentials warning', () => {
  it('warns when the selected subscription account already backs a running sandbox', async () => {
    stubFetch([{ status: 'running', accountId: 'sub-1' }]);
    render(<SandboxCreate onCreated={() => {}} onBack={() => {}} />);

    fireEvent.click(await screen.findByLabelText('Use existing account'));
    fireEvent.click(await screen.findByText('claude-max'));

    await waitFor(() =>
      expect(screen.getByText(/Shared subscription credentials/)).toBeDefined(),
    );
    expect(screen.getByText(/fight over/)).toBeDefined();
  });

  it('shows no warning for an API-key account or an unused subscription account', async () => {
    stubFetch([]);
    render(<SandboxCreate onCreated={() => {}} onBack={() => {}} />);

    fireEvent.click(await screen.findByLabelText('Use existing account'));
    fireEvent.click(await screen.findByText('api-key'));

    await waitFor(() => expect(screen.getByText('api-key')).toBeDefined());
    expect(screen.queryByText(/Shared subscription credentials/)).toBeNull();
  });
});
