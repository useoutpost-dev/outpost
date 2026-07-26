import { describe, expect, it, vi } from 'vitest';
import type { RawData } from 'ws';
import {
  AUTH_FAILURE_PATTERNS,
  ScriptedClient,
  computeVerdict,
  credentialFingerprint,
  parseArgs,
  redactSecrets,
  renderMarkdownReport,
  scanForAuthFailure,
  type RaceReport,
} from '../../scripts/refresh-race-test.js';

const CONFIRM = '--i-understand-this-costs-money';

describe('refresh-race parseArgs — safety gate', () => {
  it('refuses to run without the opt-in flag or env var', () => {
    const result = parseArgs(['--account-id=acc-1'], {});
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain(CONFIRM);
  });

  it('refuses when the env var has the wrong value', () => {
    const result = parseArgs(['--account-id=acc-1'], { OUTPOST_RACE_TEST_CONFIRM: 'yes' });
    expect(result.ok).toBe(false);
  });

  it('accepts the env var opt-in', () => {
    const result = parseArgs(['--account-id=acc-1'], {
      OUTPOST_RACE_TEST_CONFIRM: 'i-understand-this-costs-money',
    });
    expect(result.ok).toBe(true);
  });

  it('requires --account-id even when confirmed', () => {
    const result = parseArgs([CONFIRM], {});
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('--account-id');
  });
});

describe('refresh-race parseArgs — option parsing', () => {
  it('applies phase-plan defaults (5 sandboxes, overnight)', () => {
    const result = parseArgs([CONFIRM, '--account-id=acc-1'], {});
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.options.accountId).toBe('acc-1');
    expect(result.options.sandboxCount).toBe(5);
    expect(result.options.durationMs).toBe(480 * 60_000);
    expect(result.options.outDir).toMatch(/race-output$/);
  });

  it('parses explicit values', () => {
    const result = parseArgs(
      [
        CONFIRM,
        '--account-id=acc-2',
        '--sandboxes=3',
        '--minutes=10',
        '--prompt-interval-seconds=30',
        '--poll-interval-seconds=15',
        '--out=/tmp/race',
      ],
      {},
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.options).toEqual({
      accountId: 'acc-2',
      sandboxCount: 3,
      durationMs: 600_000,
      promptIntervalMs: 30_000,
      pollIntervalMs: 15_000,
      outDir: '/tmp/race',
    });
  });

  it('rejects zero, negative, non-numeric and absurd counts', () => {
    for (const bad of ['--sandboxes=0', '--sandboxes=-1', '--sandboxes=five', '--sandboxes=999']) {
      const result = parseArgs([CONFIRM, '--account-id=acc-1', bad], {});
      expect(result.ok).toBe(false);
    }
  });

  it('rejects an out-of-range duration', () => {
    const result = parseArgs([CONFIRM, '--account-id=acc-1', '--minutes=99999'], {});
    expect(result.ok).toBe(false);
  });
});

describe('scanForAuthFailure', () => {
  it('returns null for ordinary output', () => {
    expect(scanForAuthFailure('ok\n> claude -p "hi"\nHello!')).toBeNull();
  });

  it('detects a 401', () => {
    const match = scanForAuthFailure('API Error: 401 {"type":"error"}');
    expect(match?.pattern).toBe('401');
    expect(match?.snippet).toContain('401');
  });

  it('detects an OAuth login prompt case-insensitively', () => {
    expect(scanForAuthFailure('Please run /LOGIN to authenticate')?.pattern).toBe(
      'please run /login',
    );
  });

  it('sees through ANSI escape sequences', () => {
    const withAnsi = '\u001B[31mUnauthorized\u001B[0m';
    expect(scanForAuthFailure(withAnsi)?.pattern).toBe('unauthorized');
  });

  it('redacts token-like material in the snippet', () => {
    const match = scanForAuthFailure(
      'authentication_error using sk-ant-oat01-abcdefghijklmnopqrstuvwxyz0123456789',
    );
    expect(match).not.toBeNull();
    expect(match?.snippet).not.toContain('abcdefghijklmnopqrstuvwxyz');
  });

  it('covers every declared pattern', () => {
    for (const pattern of AUTH_FAILURE_PATTERNS) {
      expect(scanForAuthFailure(`prefix ${pattern} suffix`)).not.toBeNull();
    }
  });
});

describe('redactSecrets', () => {
  it('redacts api keys, long opaque strings and JWTs', () => {
    expect(redactSecrets('key sk-ant-api03-XYZ')).toContain('sk-ant-[REDACTED]');
    expect(redactSecrets(`tok ${'a'.repeat(50)}`)).toContain('[REDACTED]');
    expect(redactSecrets('eyJhbGciOiJIUzI1NiJ9.eyJhIjoxfQ.sig')).toContain('[REDACTED');
  });

  it('leaves short ordinary text alone', () => {
    expect(redactSecrets('sandbox race-1 failed')).toBe('sandbox race-1 failed');
  });
});

describe('credentialFingerprint', () => {
  it('is stable, short, and never echoes the blob', () => {
    const blob = '{"claudeAiOauth":{"accessToken":"a","refreshToken":"b"}}';
    const fp = credentialFingerprint(blob);
    expect(fp).toHaveLength(12);
    expect(fp).toBe(credentialFingerprint(blob));
    expect(blob).not.toContain(fp);
  });

  it('changes when the blob rotates', () => {
    expect(credentialFingerprint('a')).not.toBe(credentialFingerprint('b'));
  });
});

describe('computeVerdict', () => {
  it('reports the race as reproduced on any auth failure', () => {
    expect(
      computeVerdict({
        authFailures: 1,
        sandboxesWithOutput: 5,
        sandboxCount: 5,
        ranFullDuration: false,
      }),
    ).toBe('race-reproduced');
  });

  it('is inconclusive when the run was cut short', () => {
    expect(
      computeVerdict({
        authFailures: 0,
        sandboxesWithOutput: 5,
        sandboxCount: 5,
        ranFullDuration: false,
      }),
    ).toBe('inconclusive');
  });

  it('is inconclusive when a sandbox produced no output at all', () => {
    expect(
      computeVerdict({
        authFailures: 0,
        sandboxesWithOutput: 4,
        sandboxCount: 5,
        ranFullDuration: true,
      }),
    ).toBe('inconclusive');
  });

  it('reports not-reproduced on a clean full run', () => {
    expect(
      computeVerdict({
        authFailures: 0,
        sandboxesWithOutput: 5,
        sandboxCount: 5,
        ranFullDuration: true,
      }),
    ).toBe('race-not-reproduced');
  });
});

function makeReport(overrides: Partial<RaceReport> = {}): RaceReport {
  return {
    runId: 'run-1',
    startedAt: '2026-07-25T00:00:00.000Z',
    finishedAt: '2026-07-25T08:00:00.000Z',
    options: {
      accountId: 'acc-1',
      sandboxCount: 5,
      durationMs: 480 * 60_000,
      promptIntervalMs: 300_000,
      pollIntervalMs: 60_000,
    },
    sandboxes: [{ id: 's1', name: 'race-0', promptsSent: 4, bytesReceived: 128 }],
    authFailures: [],
    credentialRotations: [{ at: '2026-07-25T01:00:00.000Z', fingerprint: 'abc123abc123' }],
    rotationDetectionDegraded: false,
    errors: [],
    teardown: { destroyed: ['s1'], leaked: [] },
    verdict: 'race-not-reproduced',
    ...overrides,
  };
}

describe('renderMarkdownReport', () => {
  it('renders a clean run', () => {
    const md = renderMarkdownReport(makeReport());
    expect(md).toContain('race-not-reproduced');
    expect(md).toContain('None observed.');
    expect(md).toContain('Leaked: none');
  });

  it('shouts about leaked sandboxes', () => {
    const md = renderMarkdownReport(
      makeReport({ teardown: { destroyed: [], leaked: [{ id: 's1', message: 'timeout' }] } }),
    );
    expect(md).toContain('LEAKED');
    expect(md).toContain('s1: timeout');
  });

  it('flags degraded rotation detection', () => {
    const md = renderMarkdownReport(makeReport({ rotationDetectionDegraded: true }));
    expect(md).toContain('DEGRADED');
  });

  it('lists auth failures with their snippets', () => {
    const md = renderMarkdownReport(
      makeReport({
        verdict: 'race-reproduced',
        authFailures: [
          { at: '2026-07-25T02:00:00.000Z', sandboxName: 'race-3', pattern: '401', snippet: 'API Error: 401' },
        ],
      }),
    );
    expect(md).toContain('race-3');
    expect(md).toContain('401');
  });
});

describe('ScriptedClient', () => {
  it('records terminal bytes and forwards them to the output callback', () => {
    const seen: string[] = [];
    const client = new ScriptedClient((text) => seen.push(text));
    client.send(Buffer.from('hello'));
    expect(seen).toEqual(['hello']);
    expect(client.bytesReceived).toBe(5);
  });

  it('ignores control frames (strings) as terminal output', () => {
    const seen: string[] = [];
    const client = new ScriptedClient((text) => seen.push(text));
    client.send(JSON.stringify({ type: 'replay-end' }));
    expect(seen).toEqual([]);
    expect(client.bytesReceived).toBe(0);
  });

  it('writes prompts upstream as binary frames and counts them', () => {
    const client = new ScriptedClient(() => {});
    const frames: { text: string; isBinary: boolean }[] = [];
    client.on('message', (data: RawData, isBinary: boolean) => {
      frames.push({ text: String(data), isBinary });
    });

    client.sendPrompt('say "ok"');
    expect(client.promptsSent).toBe(1);
    expect(frames).toHaveLength(1);
    expect(frames[0]!.isBinary).toBe(true);
    expect(frames[0]!.text).toBe('claude -p "say \\"ok\\""\r');
  });

  it('surfaces handler errors to error listeners instead of throwing', () => {
    const client = new ScriptedClient(() => {});
    const onError = vi.fn();
    client.on('error', onError);
    client.on('message', () => {
      throw new Error('boom');
    });

    expect(() => client.write('x')).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('close() is idempotent, flips readyState, and stops writes', () => {
    const client = new ScriptedClient(() => {});
    const onClose = vi.fn();
    const onMessage = vi.fn();
    client.on('close', onClose);
    client.on('message', onMessage);

    client.close();
    client.close();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(client.readyState).toBe(3);

    client.write('after close');
    expect(onMessage).not.toHaveBeenCalled();
  });
});
