import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RawData } from 'ws';
import { createSessionManager, type ClientSocket, type SessionManager } from '../session-manager.js';
import { makeFakeProvider, startFakeDaemon, type FakeDaemon } from '../../__tests__/helpers.js';

const TOKEN = 'a'.repeat(64);
const SANDBOX = 'sbx-1';
const OPEN = 1;
const CLOSED = 3;

/**
 * A test double for a browser socket. `bufferedAmount` is controllable so a
 * "slow client" (one that has stopped draining) can be simulated deterministically
 * without a real congested TCP connection.
 */
class FakeClient implements ClientSocket {
  readyState = OPEN;
  bufferedAmount = 0;
  received: Array<string | Buffer> = [];
  closes: Array<{ code?: number; reason?: string }> = [];
  private handlers: Record<string, Array<(...args: never[]) => void>> = {};

  send(data: string | Buffer): void {
    this.received.push(data);
  }

  on(event: 'message' | 'close' | 'error', cb: (...args: never[]) => void): void {
    (this.handlers[event] ??= []).push(cb as (...args: never[]) => void);
  }

  close(code?: number, reason?: string): void {
    this.closes.push({ code, reason });
    this.readyState = CLOSED;
    for (const cb of this.handlers.close ?? []) (cb as () => void)();
  }

  emitMessage(data: RawData, isBinary: boolean): void {
    for (const cb of this.handlers.message ?? []) {
      (cb as unknown as (d: RawData, b: boolean) => void)(data, isBinary);
    }
  }

  /** Binary frames only, decoded, ignoring JSON control frames. */
  binaryText(): string[] {
    return this.received.filter((d): d is Buffer => Buffer.isBuffer(d)).map((b) => b.toString('utf-8'));
  }
}

let daemon: FakeDaemon;
let manager: SessionManager;
const warnings: string[] = [];

beforeEach(async () => {
  warnings.length = 0;
  daemon = await startFakeDaemon({ token: TOKEN, echo: false });
  manager = createSessionManager({
    provider: makeFakeProvider({ terminalUrl: () => daemon.url }),
    getTerminalToken: () => TOKEN,
    getProviderRef: (id) => id,
    log: { warn: (m) => warnings.push(m), error: (m) => warnings.push(m) },
    // Tiny ceiling so a single frame can push a fake client over it.
    maxClientBufferedBytes: 1024,
  });
});

afterEach(async () => {
  manager.destroyAll();
  await daemon.close();
});

/** Wait until `check()` is true or the deadline passes. */
async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('terminal fan-out backpressure', () => {
  it('closes a client whose outbound buffer exceeds the ceiling', async () => {
    const slow = new FakeClient();
    await manager.attach(SANDBOX, slow);

    daemon.emit('hello');
    await waitFor(() => slow.binaryText().includes('hello'));

    // Client stops draining: its buffer is now over the ceiling.
    slow.bufferedAmount = 2048;
    daemon.emit('more output');

    await waitFor(() => slow.closes.length > 0);
    expect(slow.closes[0]?.code).toBe(1013);
    expect(slow.binaryText()).toEqual(['hello']); // the over-limit frame was dropped
    expect(warnings.some((w) => w.includes('slow client'))).toBe(true);
  });

  it('leaves healthy clients untouched and keeps mirroring the same PTY', async () => {
    const a = new FakeClient();
    const b = new FakeClient();
    await manager.attach(SANDBOX, a);
    await manager.attach(SANDBOX, b);

    daemon.emit('shared');
    await waitFor(() => a.binaryText().includes('shared') && b.binaryText().includes('shared'));

    expect(a.closes).toEqual([]);
    expect(b.closes).toEqual([]);
  });

  it('one slow client does not starve the others', async () => {
    const slow = new FakeClient();
    const fast1 = new FakeClient();
    const fast2 = new FakeClient();
    await manager.attach(SANDBOX, slow);
    await manager.attach(SANDBOX, fast1);
    await manager.attach(SANDBOX, fast2);

    slow.bufferedAmount = 100_000;
    daemon.emit('burst-1');
    await waitFor(() => slow.closes.length > 0);

    daemon.emit('burst-2');
    await waitFor(
      () => fast1.binaryText().includes('burst-2') && fast2.binaryText().includes('burst-2'),
    );

    expect(fast1.binaryText()).toEqual(['burst-1', 'burst-2']);
    expect(fast2.binaryText()).toEqual(['burst-1', 'burst-2']);
    expect(slow.binaryText()).toEqual([]);
    // The dropped client is out of the fan-out set, so it is never retried.
    expect(slow.closes).toHaveLength(1);
  });

  it('a dropped client can reattach and replay scrollback from the ring', async () => {
    const slow = new FakeClient();
    await manager.attach(SANDBOX, slow);
    daemon.emit('line-1');
    await waitFor(() => slow.binaryText().includes('line-1'));

    slow.bufferedAmount = 100_000;
    daemon.emit('line-2');
    await waitFor(() => slow.closes.length > 0);

    const rejoined = new FakeClient();
    await manager.attach(SANDBOX, rejoined);
    // Ring still holds everything the session saw, including the frame the slow
    // client missed — a reconnecting browser loses nothing.
    expect(rejoined.binaryText()).toEqual(['line-1', 'line-2']);
    expect(rejoined.closes).toEqual([]);
  });

  it('does not add a client to fan-out when it is already over the ceiling at replay', async () => {
    const first = new FakeClient();
    await manager.attach(SANDBOX, first);
    daemon.emit('scrollback');
    await waitFor(() => first.binaryText().includes('scrollback'));

    const overloaded = new FakeClient();
    overloaded.bufferedAmount = 100_000;
    await manager.attach(SANDBOX, overloaded);
    expect(overloaded.closes[0]?.code).toBe(1013);

    daemon.emit('after');
    await waitFor(() => first.binaryText().includes('after'));
    expect(overloaded.binaryText()).toEqual([]);
  });
});
