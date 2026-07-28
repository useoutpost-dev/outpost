/**
 * refresh-race-test — Phase 8 credential-refresh race harness.
 *
 * WHAT THIS TESTS
 * ---------------
 * Claude Code refreshes its subscription OAuth token by rotating the refresh
 * token in place: it exchanges the current refresh token and writes back a NEW
 * one. When N sandboxes are seeded from the SAME subscription account (one
 * shared credential blob), each running its own Claude Code process, they can
 * all attempt a refresh from the same starting refresh token. If the provider
 * invalidates the old refresh token on use, only the first process wins and the
 * rest are left holding a dead token -> 401 / "please run /login".
 *
 * This harness creates N sandboxes bound to ONE subscription account, drives
 * scripted Claude Code activity on all of them concurrently, and watches for
 * authentication failures plus changes to the stored credential blob.
 *
 * READING THE RESULT
 * ------------------
 * POSITIVE (race reproduced): one or more sandboxes emit auth-failure output
 * (401 / unauthorized / authentication_error / "run /login" / "token expired")
 * at or shortly after a credentialBlobHash change, while at least one other
 * sandbox keeps working. The report's `authFailures` array is non-empty and its
 * timestamps cluster around a `credentialRotations` entry.
 *
 * NEGATIVE (race not reproduced): `authFailures` is empty for the full run and
 * every sandbox kept producing output past at least one token-refresh window
 * (runs shorter than the access-token TTL prove nothing — run long enough that
 * a refresh must have happened, i.e. overnight).
 *
 * MITIGATION IF POSITIVE
 * ----------------------
 * Server-side refresh lock: Outpost (not the sandboxes) owns refresh. A single
 * server-side mutex performs the refresh once, persists the new blob via
 * `credentials/service.ts`, and re-seeds every live sandbox from it; sandboxes
 * never refresh independently. Cheaper interim workaround: one subscription
 * account per sandbox (auth mode (b)), or API-key accounts (mode (c)).
 *
 * SAFETY
 * ------
 * This spends real money (Fly machines + a real Claude subscription). It refuses
 * to do anything without an explicit opt-in flag, and it always tears down every
 * sandbox it created, including on error and on SIGINT/SIGTERM.
 *
 * CREDENTIAL HANDLING
 * -------------------
 * The harness NEVER reads or writes credential files. Rotation detection goes
 * through the credentials service only, and only a truncated SHA-256 of the
 * blob is ever recorded — no token material reaches disk or the console.
 *
 * USAGE
 *   pnpm --filter @outpost/server exec tsx scripts/refresh-race-test.ts \
 *     --account-id=<subscription account id> \
 *     --sandboxes=5 --minutes=480 \
 *     --i-understand-this-costs-money
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RawData } from 'ws';
import type { ClientSocket } from '../src/terminal/session-manager.js';

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface RaceTestOptions {
  accountId: string;
  sandboxCount: number;
  durationMs: number;
  /** Delay between scripted prompts on a single sandbox. */
  promptIntervalMs: number;
  /** Delay between credential-rotation polls. */
  pollIntervalMs: number;
  outDir: string;
}

export type ParseArgsResult =
  | { ok: true; options: RaceTestOptions }
  | { ok: false; reason: string };

const CONFIRM_FLAG = '--i-understand-this-costs-money';
const CONFIRM_ENV = 'OUTPOST_RACE_TEST_CONFIRM';

const DEFAULT_SANDBOXES = 5;
const DEFAULT_MINUTES = 480; // overnight
const DEFAULT_PROMPT_INTERVAL_SEC = 300;
const DEFAULT_POLL_INTERVAL_SEC = 60;

/** Output lands next to the script and is gitignored (reports quote sandbox output). */
const DEFAULT_OUT_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '.race-output',
);

function parsePositiveInt(raw: string, label: string, max: number): number | string {
  if (!/^\d+$/.test(raw)) return `${label} must be a positive integer (got "${raw}")`;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) return `${label} must be >= 1 (got "${raw}")`;
  if (value > max) return `${label} must be <= ${max} (got ${value})`;
  return value;
}

/**
 * Parse CLI args. Pure — no I/O, no env mutation — so it is unit-testable.
 * `env` is passed in so the confirmation env var can be exercised in tests.
 */
export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = {}): ParseArgsResult {
  const confirmed =
    argv.includes(CONFIRM_FLAG) || env[CONFIRM_ENV]?.trim() === 'i-understand-this-costs-money';
  if (!confirmed) {
    return {
      ok: false,
      reason:
        `refusing to run without ${CONFIRM_FLAG} (or ${CONFIRM_ENV}=i-understand-this-costs-money). ` +
        'This test creates real Fly machines and burns real Claude subscription usage.',
    };
  }

  const flags = new Map<string, string>();
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq === -1) {
      flags.set(arg.slice(2), '');
      continue;
    }
    flags.set(arg.slice(2, eq), arg.slice(eq + 1));
  }

  const accountId = flags.get('account-id')?.trim();
  if (!accountId) {
    return { ok: false, reason: '--account-id=<subscription account id> is required' };
  }

  const sandboxCount = parsePositiveInt(
    flags.get('sandboxes')?.trim() || String(DEFAULT_SANDBOXES),
    '--sandboxes',
    20,
  );
  if (typeof sandboxCount === 'string') return { ok: false, reason: sandboxCount };

  const minutes = parsePositiveInt(
    flags.get('minutes')?.trim() || String(DEFAULT_MINUTES),
    '--minutes',
    1440,
  );
  if (typeof minutes === 'string') return { ok: false, reason: minutes };

  const promptIntervalSec = parsePositiveInt(
    flags.get('prompt-interval-seconds')?.trim() || String(DEFAULT_PROMPT_INTERVAL_SEC),
    '--prompt-interval-seconds',
    3600,
  );
  if (typeof promptIntervalSec === 'string') return { ok: false, reason: promptIntervalSec };

  const pollIntervalSec = parsePositiveInt(
    flags.get('poll-interval-seconds')?.trim() || String(DEFAULT_POLL_INTERVAL_SEC),
    '--poll-interval-seconds',
    3600,
  );
  if (typeof pollIntervalSec === 'string') return { ok: false, reason: pollIntervalSec };

  return {
    ok: true,
    options: {
      accountId,
      sandboxCount,
      durationMs: minutes * 60_000,
      promptIntervalMs: promptIntervalSec * 1000,
      pollIntervalMs: pollIntervalSec * 1000,
      outDir: flags.get('out')?.trim() || DEFAULT_OUT_DIR,
    },
  };
}

// ---------------------------------------------------------------------------
// Output scanning
// ---------------------------------------------------------------------------

/**
 * Substrings that indicate the sandbox lost its credentials. Matched
 * case-insensitively against terminal output. Deliberately broad: a false
 * positive is cheap (it is recorded with a snippet a human reads), a missed
 * auth failure wastes an entire overnight run.
 */
export const AUTH_FAILURE_PATTERNS: readonly string[] = [
  '401',
  'unauthorized',
  'authentication_error',
  'authentication failed',
  'invalid_grant',
  'invalid refresh token',
  'refresh token',
  'oauth token has expired',
  'token has expired',
  'please run /login',
  'run `/login`',
  'credentials are invalid',
  'not authenticated',
];

/**
 * Redact anything that looks like token material before it reaches a report.
 * Claude Code error output can echo tokens; long opaque strings and known token
 * prefixes are replaced wholesale.
 */
export function redactSecrets(text: string): string {
  return text
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, 'sk-ant-[REDACTED]')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[REDACTED]')
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[REDACTED-JWT]');
}

export interface AuthFailureMatch {
  pattern: string;
  /** Redacted, length-capped excerpt of the matching line. */
  snippet: string;
}

/** Strip ANSI escape sequences so pattern matching sees plain text. */
function stripAnsi(text: string): string {
  return (
    text
      // CSI: ESC [ params final-byte
      .replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, '')
      // OSC: ESC ] ... BEL (or ESC \)
      .replace(/\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)?/g, '')
  );
}

/**
 * Scan a chunk of terminal output for auth-failure indicators. Returns the
 * first match with a redacted snippet, or null.
 */
export function scanForAuthFailure(text: string): AuthFailureMatch | null {
  const plain = stripAnsi(text);
  const lower = plain.toLowerCase();
  for (const pattern of AUTH_FAILURE_PATTERNS) {
    const idx = lower.indexOf(pattern);
    if (idx === -1) continue;
    const start = Math.max(0, idx - 80);
    const snippet = redactSecrets(plain.slice(start, idx + 160)).replace(/\s+/g, ' ').trim();
    return { pattern, snippet };
  }
  return null;
}

/** Truncated fingerprint of the credential blob — never the blob itself. */
export function credentialFingerprint(blob: string): string {
  return crypto.createHash('sha256').update(blob, 'utf8').digest('hex').slice(0, 12);
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

export interface RaceReport {
  runId: string;
  startedAt: string;
  finishedAt: string;
  options: Omit<RaceTestOptions, 'outDir'>;
  sandboxes: { id: string; name: string; promptsSent: number; bytesReceived: number }[];
  authFailures: {
    at: string;
    sandboxName: string;
    pattern: string;
    snippet: string;
  }[];
  credentialRotations: { at: string; fingerprint: string }[];
  /** True when captureFromSandbox never succeeded (e.g. provider.exec unimplemented). */
  rotationDetectionDegraded: boolean;
  errors: { at: string; stage: string; message: string }[];
  teardown: { destroyed: string[]; leaked: { id: string; message: string }[] };
  verdict: 'race-reproduced' | 'race-not-reproduced' | 'inconclusive';
}

export function renderMarkdownReport(report: RaceReport): string {
  const lines: string[] = [];
  lines.push(`# Credential refresh-race test — ${report.runId}`);
  lines.push('');
  lines.push(`- Verdict: **${report.verdict}**`);
  lines.push(`- Started: ${report.startedAt}`);
  lines.push(`- Finished: ${report.finishedAt}`);
  lines.push(`- Sandboxes: ${report.options.sandboxCount} sharing account ${report.options.accountId}`);
  lines.push(`- Duration: ${Math.round(report.options.durationMs / 60000)} min`);
  lines.push('');
  lines.push('## Sandboxes');
  for (const s of report.sandboxes) {
    lines.push(`- ${s.name} (${s.id}): ${s.promptsSent} prompts, ${s.bytesReceived} bytes out`);
  }
  lines.push('');
  lines.push(`## Auth failures (${report.authFailures.length})`);
  if (report.authFailures.length === 0) {
    lines.push('None observed.');
  } else {
    for (const f of report.authFailures) {
      lines.push(`- ${f.at} — ${f.sandboxName} — matched \`${f.pattern}\`: ${f.snippet}`);
    }
  }
  lines.push('');
  lines.push(`## Credential rotations (${report.credentialRotations.length})`);
  if (report.rotationDetectionDegraded) {
    lines.push(
      'DEGRADED: the provider never returned a credential blob (provider.exec may be ' +
        'unimplemented), so rotation timing is unavailable for this run.',
    );
  }
  for (const r of report.credentialRotations) {
    lines.push(`- ${r.at} — blob fingerprint ${r.fingerprint}`);
  }
  lines.push('');
  lines.push(`## Errors (${report.errors.length})`);
  for (const e of report.errors) {
    lines.push(`- ${e.at} — ${e.stage}: ${e.message}`);
  }
  lines.push('');
  lines.push('## Teardown');
  lines.push(`- Destroyed: ${report.teardown.destroyed.length}`);
  if (report.teardown.leaked.length > 0) {
    lines.push('- **LEAKED — destroy these by hand, they bill forever:**');
    for (const l of report.teardown.leaked) {
      lines.push(`  - ${l.id}: ${l.message}`);
    }
  } else {
    lines.push('- Leaked: none');
  }
  lines.push('');
  return lines.join('\n');
}

/** Decide the verdict from observed signals. Pure. */
export function computeVerdict(input: {
  authFailures: number;
  sandboxesWithOutput: number;
  sandboxCount: number;
  ranFullDuration: boolean;
}): RaceReport['verdict'] {
  if (input.authFailures > 0) return 'race-reproduced';
  if (!input.ranFullDuration) return 'inconclusive';
  if (input.sandboxesWithOutput < input.sandboxCount) return 'inconclusive';
  return 'race-not-reproduced';
}

// ---------------------------------------------------------------------------
// Scripted terminal client
// ---------------------------------------------------------------------------

type MessageHandler = (data: RawData, isBinary: boolean) => void;

/**
 * A non-browser {@link ClientSocket} that the session manager can drive. It
 * records every terminal byte it receives and can write keystrokes upstream —
 * this is how the harness runs Claude Code without inventing a provider API.
 */
export class ScriptedClient implements ClientSocket {
  readyState = 1; // OPEN
  bytesReceived = 0;
  promptsSent = 0;

  private messageHandlers: MessageHandler[] = [];
  private closeHandlers: (() => void)[] = [];
  private errorHandlers: ((err: Error) => void)[] = [];
  private closed = false;

  constructor(private readonly onOutput: (text: string) => void) {}

  send(data: string | Buffer): void {
    if (typeof data === 'string') return; // control frames carry no terminal output
    this.bytesReceived += data.length;
    this.onOutput(data.toString('utf8'));
  }

  on(event: 'message', cb: MessageHandler): void;
  on(event: 'close', cb: () => void): void;
  on(event: 'error', cb: (err: Error) => void): void;
  on(event: string, cb: unknown): void {
    if (event === 'message') this.messageHandlers.push(cb as MessageHandler);
    else if (event === 'close') this.closeHandlers.push(cb as () => void);
    else if (event === 'error') this.errorHandlers.push(cb as (err: Error) => void);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3; // CLOSED
    for (const cb of this.closeHandlers) {
      try {
        cb();
      } catch {
        // a close handler must never break teardown
      }
    }
  }

  /** Write keystrokes to the PTY via the session manager's client handler. */
  write(text: string): void {
    if (this.closed) return;
    const buf = Buffer.from(text, 'utf8');
    for (const handler of this.messageHandlers) {
      try {
        handler(buf as unknown as RawData, true);
      } catch (err) {
        this.reportError(err);
      }
    }
  }

  /** Send one scripted Claude Code prompt (headless mode, one turn). */
  sendPrompt(prompt: string): void {
    const escaped = prompt.replace(/"/g, '\\"');
    this.write(`claude -p "${escaped}"\r`);
    this.promptsSent += 1;
  }

  private reportError(err: unknown): void {
    const error = err instanceof Error ? err : new Error(String(err));
    for (const cb of this.errorHandlers) {
      try {
        cb(error);
      } catch {
        // ignore secondary failures
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Runtime (only reached under the opt-in flag)
// ---------------------------------------------------------------------------

const PROMPTS = [
  'Reply with exactly the word: ok',
  'What is 2 + 2? Answer with the number only.',
  'Reply with exactly the word: alive',
  'Name one primary color. One word only.',
];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errMsg(err: unknown): string {
  return redactSecrets(err instanceof Error ? err.message : String(err));
}

function printWarning(options: RaceTestOptions): void {
  const minutes = Math.round(options.durationMs / 60000);
  console.warn(
    [
      '',
      '='.repeat(72),
      ' CREDENTIAL REFRESH-RACE TEST — THIS SPENDS REAL MONEY',
      '='.repeat(72),
      ` It will create ${options.sandboxCount} Fly machines (+ one volume each) and keep`,
      ` them running for ~${minutes} minutes, driving real Claude Code turns against`,
      ` subscription account ${options.accountId}.`,
      '',
      ' Costs: Fly machine-hours + volume storage + real Claude usage.',
      ' Teardown: every sandbox this run creates is destroyed on exit, on error,',
      ' and on SIGINT/SIGTERM. If teardown fails, the machine ids are printed and',
      ' written to the report — DESTROY THEM BY HAND, they bill forever.',
      '',
      ' Ctrl-C once to stop cleanly. Do NOT SIGKILL: that skips teardown.',
      '='.repeat(72),
      '',
    ].join('\n'),
  );
}

async function writeReport(outDir: string, report: RaceReport): Promise<void> {
  try {
    await fs.mkdir(outDir, { recursive: true });
  } catch (err) {
    console.error(`failed to create output dir ${outDir}: ${errMsg(err)}`);
    return;
  }
  const base = path.join(outDir, `refresh-race-${report.runId}`);
  try {
    await fs.writeFile(`${base}.json`, JSON.stringify(report, null, 2), 'utf8');
    await fs.writeFile(`${base}.md`, renderMarkdownReport(report), 'utf8');
    console.log(`report written: ${base}.json / ${base}.md`);
  } catch (err) {
    console.error(`failed to write report: ${errMsg(err)}`);
    // The report is the whole point of the run; surface it so nothing is lost.
    console.error(JSON.stringify(report));
  }
}

async function main(): Promise<number> {
  const parsed = parseArgs(process.argv.slice(2), process.env);
  if (!parsed.ok) {
    console.error(`refresh-race-test: ${parsed.reason}`);
    return 1;
  }
  const options = parsed.options;
  printWarning(options);

  // Imported lazily so the safety checks above run before any DB/provider I/O.
  const { loadBootConfig } = await import('../src/index.js');
  const { runMigrations } = await import('../src/db/migrate.js');
  const { createFlyProvider } = await import('../src/sandboxes/providers/fly/fly-provider.js');
  const { createSandboxService } = await import('../src/sandboxes/service.js');
  const { createCredentialsService } = await import('../src/credentials/service.js');
  const { createSessionManager } = await import('../src/terminal/session-manager.js');
  const { findSandboxById } = await import('../src/sandboxes/sandboxes.repo.js');
  const { CLAUDE_CREDENTIALS_ENV } = await import('@outpost/claude-adapters');

  const runId = new Date().toISOString().replace(/[:.]/g, '-');
  const startedAt = new Date().toISOString();
  const errors: RaceReport['errors'] = [];
  const authFailures: RaceReport['authFailures'] = [];
  const credentialRotations: RaceReport['credentialRotations'] = [];
  const created: { id: string; name: string; client?: ScriptedClient }[] = [];
  let rotationCaptureSucceeded = false;
  let ranFullDuration = false;

  function recordError(stage: string, err: unknown): void {
    const message = errMsg(err);
    errors.push({ at: new Date().toISOString(), stage, message });
    console.error(`[${stage}] ${message}`);
  }

  const config = loadBootConfig();
  const db = runMigrations();
  const provider = createFlyProvider(config.fly);
  const credentialsService = createCredentialsService({ db, provider });
  const sessionManager = createSessionManager({
    provider,
    getTerminalToken: (id) => findSandboxById(db, id)?.terminalToken ?? null,
    getProviderRef: (id) => findSandboxById(db, id)?.providerRef ?? null,
    log: { warn: (m) => console.warn(m), error: (m) => console.error(m) },
  });
  const sandboxService = createSandboxService({
    db,
    provider,
    config: config.sandbox,
    onTeardown: (id) => sessionManager.destroy(id),
    credentialsService,
    limitsLogger: { warn: (m) => console.warn(m) },
  });

  // Fail fast if the account is not a subscription account with credentials —
  // an api_key account cannot exhibit the refresh race at all.
  const account = credentialsService.get(options.accountId);
  if (account.kind !== 'subscription') {
    console.error('refresh-race-test: --account-id must reference a subscription account');
    return 1;
  }
  if (!account.hasCredentials) {
    console.error(
      'refresh-race-test: the account has no captured credentials yet; log in once from a ' +
        'sandbox so the shared blob exists before running the race test',
    );
    return 1;
  }

  /** Read the current blob fingerprint through the credentials service only. */
  async function fingerprintNow(): Promise<string | null> {
    try {
      const env = await credentialsService.envForAccount(options.accountId);
      const blob = env[CLAUDE_CREDENTIALS_ENV];
      return blob ? credentialFingerprint(blob) : null;
    } catch (err) {
      recordError('fingerprint', err);
      return null;
    }
  }

  // ---- teardown (runs exactly once, from every exit path) ----
  const teardown: RaceReport['teardown'] = { destroyed: [], leaked: [] };
  let teardownDone = false;
  async function runTeardown(): Promise<void> {
    if (teardownDone) return;
    teardownDone = true;
    console.warn(`tearing down ${created.length} sandbox(es)...`);
    for (const sandbox of created) {
      try {
        sandbox.client?.close();
      } catch (err) {
        recordError('teardown.client', err);
      }
      let lastMessage = 'unknown';
      let ok = false;
      for (let attempt = 1; attempt <= 3 && !ok; attempt++) {
        try {
          await sandboxService.destroy(sandbox.id);
          ok = true;
        } catch (err) {
          lastMessage = errMsg(err);
          if (attempt < 3) await sleep(2000 * attempt);
        }
      }
      if (ok) {
        teardown.destroyed.push(sandbox.id);
      } else {
        teardown.leaked.push({ id: sandbox.id, message: lastMessage });
        console.error(
          `LEAKED SANDBOX ${sandbox.id} (${sandbox.name}): ${lastMessage} — destroy it by hand`,
        );
      }
    }
    try {
      sessionManager.destroyAll();
    } catch (err) {
      recordError('teardown.sessions', err);
    }
  }

  let interrupted = false;
  const onSignal = (signal: string) => {
    if (interrupted) return;
    interrupted = true;
    console.warn(`\nreceived ${signal}: stopping and tearing down...`);
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  try {
    const before = await fingerprintNow();
    if (before) credentialRotations.push({ at: new Date().toISOString(), fingerprint: before });
    let lastFingerprint = before;

    // ---- create N sandboxes, all bound to the same account (shared blob) ----
    for (let i = 0; i < options.sandboxCount; i++) {
      const name = `race-${runId.slice(0, 19).toLowerCase()}-${i}`.replace(/[^a-z0-9-]/g, '-');
      try {
        const sandbox = await sandboxService.create({ name, accountId: options.accountId });
        created.push({ id: sandbox.id, name: sandbox.name });
        console.log(`created ${sandbox.name} (${sandbox.id})`);
      } catch (err) {
        recordError('create', err);
      }
    }
    if (created.length === 0) {
      throw new Error('no sandboxes were created; aborting');
    }

    // ---- attach a scripted terminal client to each ----
    for (const sandbox of created) {
      const client = new ScriptedClient((text) => {
        const match = scanForAuthFailure(text);
        if (!match) return;
        authFailures.push({
          at: new Date().toISOString(),
          sandboxName: sandbox.name,
          pattern: match.pattern,
          snippet: match.snippet,
        });
        console.warn(`AUTH FAILURE on ${sandbox.name}: ${match.pattern}`);
      });
      try {
        await sessionManager.attach(sandbox.id, client);
        sandbox.client = client;
      } catch (err) {
        recordError(`attach:${sandbox.name}`, err);
      }
    }

    // ---- drive concurrent activity until the deadline ----
    const deadline = Date.now() + options.durationMs;
    const drivers = created.map(async (sandbox, index) => {
      // Stagger starts slightly so all N Claude processes overlap but do not
      // start in lockstep — the race needs concurrent, not identical, timing.
      await sleep(index * 1000);
      let turn = 0;
      while (Date.now() < deadline && !interrupted) {
        try {
          sandbox.client?.sendPrompt(PROMPTS[turn % PROMPTS.length] ?? PROMPTS[0]!);
        } catch (err) {
          recordError(`prompt:${sandbox.name}`, err);
        }
        turn++;
        await sleep(Math.min(options.promptIntervalMs, Math.max(0, deadline - Date.now())));
      }
    });

    const poller = (async () => {
      while (Date.now() < deadline && !interrupted) {
        await sleep(Math.min(options.pollIntervalMs, Math.max(0, deadline - Date.now())));
        for (const sandbox of created) {
          const row = findSandboxById(db, sandbox.id);
          if (!row) continue;
          try {
            // Persists any rotated blob through the credentials service. Returns
            // false when the provider cannot exec (Fly today) — recorded as a
            // degraded run rather than reaching into credential files.
            const captured = await credentialsService.captureFromSandbox({
              accountId: row.accountId,
              providerRef: row.providerRef,
              status: row.status,
            });
            if (captured) rotationCaptureSucceeded = true;
          } catch (err) {
            recordError(`capture:${sandbox.name}`, err);
          }
        }
        const current = await fingerprintNow();
        if (current && current !== lastFingerprint) {
          lastFingerprint = current;
          credentialRotations.push({ at: new Date().toISOString(), fingerprint: current });
          console.log(`credential blob rotated -> ${current}`);
        }
      }
    })();

    await Promise.all([...drivers, poller]);
    ranFullDuration = !interrupted;
  } catch (err) {
    recordError('run', err);
  } finally {
    await runTeardown();
  }

  const report: RaceReport = {
    runId,
    startedAt,
    finishedAt: new Date().toISOString(),
    options: {
      accountId: options.accountId,
      sandboxCount: options.sandboxCount,
      durationMs: options.durationMs,
      promptIntervalMs: options.promptIntervalMs,
      pollIntervalMs: options.pollIntervalMs,
    },
    sandboxes: created.map((s) => ({
      id: s.id,
      name: s.name,
      promptsSent: s.client?.promptsSent ?? 0,
      bytesReceived: s.client?.bytesReceived ?? 0,
    })),
    authFailures,
    credentialRotations,
    rotationDetectionDegraded: !rotationCaptureSucceeded,
    errors,
    teardown,
    verdict: computeVerdict({
      authFailures: authFailures.length,
      sandboxesWithOutput: created.filter((s) => (s.client?.bytesReceived ?? 0) > 0).length,
      sandboxCount: options.sandboxCount,
      ranFullDuration,
    }),
  };

  await writeReport(options.outDir, report);
  console.log(`verdict: ${report.verdict}`);

  if (report.teardown.leaked.length > 0) return 2;
  return report.errors.length > 0 ? 1 : 0;
}

const isDirectRun = process.argv[1]?.endsWith('refresh-race-test.ts') === true;

if (isDirectRun) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error('refresh-race-test failed:', errMsg(err));
      console.error('CHECK FOR LEAKED FLY MACHINES: fly machines list -a <sandbox app>');
      process.exit(1);
    });
}
