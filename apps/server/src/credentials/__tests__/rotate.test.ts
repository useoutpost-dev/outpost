import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { accounts } from '../../db/schema.js';
import { makeTestDb } from '../../__tests__/helpers.js';
import { rotateMasterKey } from '../rotate.js';
import { _resetKeyCache, deriveKeyPair, openWith, sealWith } from '../crypto.js';

// Distinct valid 32-byte base64 seeds. These are test constants, not real keys.
const KEY_A = Buffer.alloc(32, 0xa1).toString('base64');
const KEY_B = Buffer.alloc(32, 0xb2).toString('base64');
const KEY_C = Buffer.alloc(32, 0xc3).toString('base64');

const API_KEY = 'sk-ant-rotate-me-0001';
const BLOB = JSON.stringify({ claudeAiOauth: { accessToken: 'at-1', refreshToken: 'rt-1' } });

beforeEach(() => {
  delete process.env.OUTPOST_MASTER_KEY;
  _resetKeyCache();
});
afterEach(() => {
  delete process.env.OUTPOST_MASTER_KEY;
  _resetKeyCache();
});

async function seedAccount(
  db: ReturnType<typeof makeTestDb>,
  opts: { id: string; label: string; key?: string; creds?: string; underKey?: string },
): Promise<void> {
  const pair = await deriveKeyPair(opts.underKey ?? KEY_A, 'test key');
  db.insert(accounts)
    .values({
      id: opts.id,
      label: opts.label,
      kind: opts.key ? 'api_key' : 'subscription',
      encryptedKey: opts.key ? await sealWith(opts.key, pair) : null,
      encryptedCredentials: opts.creds ? await sealWith(opts.creds, pair) : null,
    })
    .run();
}

function row(db: ReturnType<typeof makeTestDb>, id: string) {
  const r = db.select().from(accounts).where(eq(accounts.id, id)).get();
  if (!r) throw new Error(`test row ${id} missing`);
  return r;
}

describe('rotateMasterKey — round trip', () => {
  it('re-encrypts both columns; new key opens them, old key no longer does', async () => {
    const db = makeTestDb();
    await seedAccount(db, { id: 'a1', label: 'work', key: API_KEY });
    await seedAccount(db, { id: 'a2', label: 'sub', creds: BLOB });

    const before = { a1: row(db, 'a1').encryptedKey, a2: row(db, 'a2').encryptedCredentials };

    const summary = await rotateMasterKey({ db, oldKey: KEY_A, newKey: KEY_B });
    expect(summary).toEqual({ accountsScanned: 2, valuesReEncrypted: 2, valuesSkippedNull: 2 });

    const a1 = row(db, 'a1');
    const a2 = row(db, 'a2');
    expect(a1.encryptedKey).not.toBe(before.a1);
    expect(a2.encryptedCredentials).not.toBe(before.a2);

    const newPair = await deriveKeyPair(KEY_B, 'test key');
    expect(await openWith(a1.encryptedKey!, newPair)).toBe(API_KEY);
    expect(await openWith(a2.encryptedCredentials!, newPair)).toBe(BLOB);

    const oldPair = await deriveKeyPair(KEY_A, 'test key');
    await expect(openWith(a1.encryptedKey!, oldPair)).rejects.toMatchObject({ code: 'INTERNAL' });
    await expect(openWith(a2.encryptedCredentials!, oldPair)).rejects.toMatchObject({
      code: 'INTERNAL',
    });

    // Ciphertext columns never contain the plaintext.
    expect(a1.encryptedKey).not.toContain(API_KEY);
    expect(JSON.stringify(summary)).not.toContain(API_KEY);
  });

  it('rotates a row that carries both columns', async () => {
    const db = makeTestDb();
    await seedAccount(db, { id: 'b1', label: 'both', key: API_KEY, creds: BLOB });

    const summary = await rotateMasterKey({ db, oldKey: KEY_A, newKey: KEY_B });
    expect(summary).toEqual({ accountsScanned: 1, valuesReEncrypted: 2, valuesSkippedNull: 0 });

    const pair = await deriveKeyPair(KEY_B, 'test key');
    const r = row(db, 'b1');
    expect(await openWith(r.encryptedKey!, pair)).toBe(API_KEY);
    expect(await openWith(r.encryptedCredentials!, pair)).toBe(BLOB);
  });

  it('rotates twice in sequence (A -> B -> C)', async () => {
    const db = makeTestDb();
    await seedAccount(db, { id: 'c1', label: 'chain', key: API_KEY });

    await rotateMasterKey({ db, oldKey: KEY_A, newKey: KEY_B });
    await rotateMasterKey({ db, oldKey: KEY_B, newKey: KEY_C });

    const pair = await deriveKeyPair(KEY_C, 'test key');
    expect(await openWith(row(db, 'c1').encryptedKey!, pair)).toBe(API_KEY);
  });
});

describe('rotateMasterKey — nothing to do', () => {
  it('zero accounts: succeeds with all-zero summary', async () => {
    const db = makeTestDb();
    expect(await rotateMasterKey({ db, oldKey: KEY_A, newKey: KEY_B })).toEqual({
      accountsScanned: 0,
      valuesReEncrypted: 0,
      valuesSkippedNull: 0,
    });
  });

  it('both columns null: counted as skipped, row untouched', async () => {
    const db = makeTestDb();
    await seedAccount(db, { id: 'n1', label: 'empty' });

    expect(await rotateMasterKey({ db, oldKey: KEY_A, newKey: KEY_B })).toEqual({
      accountsScanned: 1,
      valuesReEncrypted: 0,
      valuesSkippedNull: 2,
    });
    const r = row(db, 'n1');
    expect(r.encryptedKey).toBeNull();
    expect(r.encryptedCredentials).toBeNull();
  });

  it('mixed table: only the non-null column is rotated', async () => {
    const db = makeTestDb();
    await seedAccount(db, { id: 'm1', label: 'k-only', key: API_KEY });
    await seedAccount(db, { id: 'm2', label: 'nothing' });

    const summary = await rotateMasterKey({ db, oldKey: KEY_A, newKey: KEY_B });
    expect(summary).toEqual({ accountsScanned: 2, valuesReEncrypted: 1, valuesSkippedNull: 3 });
    expect(row(db, 'm2').encryptedKey).toBeNull();
  });
});

describe('rotateMasterKey — key validation', () => {
  const cases: Array<[string, string | undefined, string | undefined]> = [
    ['old key unset', undefined, KEY_B],
    ['old key empty', '   ', KEY_B],
    ['old key not base64', '!!!not-base64!!!', KEY_B],
    ['old key wrong length', Buffer.alloc(16, 1).toString('base64'), KEY_B],
    ['new key unset', KEY_A, undefined],
    ['new key empty', KEY_A, ''],
    ['new key not base64', KEY_A, '@@@@'],
    ['new key wrong length', KEY_A, Buffer.alloc(64, 2).toString('base64')],
  ];

  for (const [name, oldKey, newKey] of cases) {
    it(`${name}: rejects and modifies nothing`, async () => {
      const db = makeTestDb();
      await seedAccount(db, { id: 'v1', label: 'v', key: API_KEY });
      const before = row(db, 'v1').encryptedKey;

      const err = await rotateMasterKey({ db, oldKey, newKey }).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'INTERNAL', httpStatus: 500 });
      // Error text must never echo key material.
      const msg = (err as Error).message;
      for (const k of [oldKey, newKey]) {
        if (k && k.trim().length > 0) expect(msg).not.toContain(k.trim());
      }
      expect(row(db, 'v1').encryptedKey).toBe(before);
    });
  }

  it('identical keys: refuses with BAD_REQUEST, modifies nothing', async () => {
    const db = makeTestDb();
    await seedAccount(db, { id: 's1', label: 'same', key: API_KEY });
    const before = row(db, 's1').encryptedKey;

    const err = await rotateMasterKey({ db, oldKey: KEY_A, newKey: KEY_A }).catch(
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ code: 'BAD_REQUEST', httpStatus: 400 });
    expect((err as Error).message).not.toContain(KEY_A);
    expect(row(db, 's1').encryptedKey).toBe(before);
  });

  it('identical keys differing only in surrounding whitespace: still refused', async () => {
    const db = makeTestDb();
    await expect(
      rotateMasterKey({ db, oldKey: KEY_A, newKey: `  ${KEY_A}  ` }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});

describe('rotateMasterKey — abort paths', () => {
  it('row sealed under a different key: aborts, leaves every row untouched', async () => {
    const db = makeTestDb();
    await seedAccount(db, { id: 'x1', label: 'good', key: API_KEY });
    await seedAccount(db, { id: 'x2', label: 'stranger', key: 'other-secret', underKey: KEY_C });
    const before = { x1: row(db, 'x1').encryptedKey, x2: row(db, 'x2').encryptedKey };

    const err = await rotateMasterKey({ db, oldKey: KEY_A, newKey: KEY_B }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'INTERNAL', httpStatus: 500 });
    const msg = (err as Error).message;
    expect(msg).toContain('stranger');
    // Never reveals the ciphertext, the plaintext, or either key.
    expect(msg).not.toContain(before.x2);
    expect(msg).not.toContain('other-secret');
    expect(msg).not.toContain(KEY_A);
    expect(msg).not.toContain(KEY_B);

    expect(row(db, 'x1').encryptedKey).toBe(before.x1);
    expect(row(db, 'x2').encryptedKey).toBe(before.x2);
  });

  it('ciphertext that is valid base64 but not a sealed box: aborts', async () => {
    const db = makeTestDb();
    db.insert(accounts)
      .values({
        id: 'g1',
        label: 'garbage',
        kind: 'api_key',
        encryptedKey: Buffer.from('not a sealed box at all').toString('base64'),
      })
      .run();
    const before = row(db, 'g1').encryptedKey;

    await expect(rotateMasterKey({ db, oldKey: KEY_A, newKey: KEY_B })).rejects.toMatchObject({
      code: 'INTERNAL',
    });
    expect(row(db, 'g1').encryptedKey).toBe(before);
  });

  it('ciphertext that is not base64 at all: aborts', async () => {
    const db = makeTestDb();
    db.insert(accounts)
      .values({ id: 'g2', label: 'notb64', kind: 'api_key', encryptedKey: '@@@ nope @@@' })
      .run();

    await expect(rotateMasterKey({ db, oldKey: KEY_A, newKey: KEY_B })).rejects.toMatchObject({
      code: 'INTERNAL',
    });
    expect(row(db, 'g2').encryptedKey).toBe('@@@ nope @@@');
  });

  it('failure mid-transaction rolls back: DB stays entirely under the old key', async () => {
    const db = makeTestDb();
    await seedAccount(db, { id: 'r1', label: 'one', key: API_KEY });
    await seedAccount(db, { id: 'r2', label: 'two', creds: BLOB });
    await seedAccount(db, { id: 'r3', label: 'three', key: 'sk-ant-third' });
    const before = {
      r1: row(db, 'r1').encryptedKey,
      r2: row(db, 'r2').encryptedCredentials,
      r3: row(db, 'r3').encryptedKey,
    };

    await expect(
      rotateMasterKey({
        db,
        oldKey: KEY_A,
        newKey: KEY_B,
        _beforeCommit: () => {
          throw new Error('simulated crash before commit');
        },
      }),
    ).rejects.toMatchObject({ code: 'INTERNAL', httpStatus: 500 });

    expect(row(db, 'r1').encryptedKey).toBe(before.r1);
    expect(row(db, 'r2').encryptedCredentials).toBe(before.r2);
    expect(row(db, 'r3').encryptedKey).toBe(before.r3);

    // And the whole table is still readable under the OLD key — no mixed state.
    const oldPair = await deriveKeyPair(KEY_A, 'test key');
    expect(await openWith(row(db, 'r1').encryptedKey!, oldPair)).toBe(API_KEY);
    expect(await openWith(row(db, 'r2').encryptedCredentials!, oldPair)).toBe(BLOB);
    expect(await openWith(row(db, 'r3').encryptedKey!, oldPair)).toBe('sk-ant-third');
  });

  it('concurrent change to a row between read and commit: aborts with CONFLICT, rolls back', async () => {
    const db = makeTestDb();
    await seedAccount(db, { id: 'k1', label: 'racer', key: API_KEY });
    await seedAccount(db, { id: 'k2', label: 'bystander', key: 'sk-ant-bystander' });
    const bystanderBefore = row(db, 'k2').encryptedKey;

    // An interleaved writer re-seals k1 after rotation read it but before the
    // write transaction opens — exactly the window the compare-and-swap guard
    // exists for. Injected deterministically via the test-only seam.
    const oldPair = await deriveKeyPair(KEY_A, 'test key');
    const interloper = await sealWith(API_KEY, oldPair);

    const err = await rotateMasterKey({
      db,
      oldKey: KEY_A,
      newKey: KEY_B,
      _beforeTransaction: () => {
        db.update(accounts)
          .set({ encryptedKey: interloper })
          .where(eq(accounts.id, 'k1'))
          .run();
      },
    }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'CONFLICT', httpStatus: 409 });
    expect((err as Error).message).toContain('racer');
    expect(row(db, 'k2').encryptedKey).toBe(bystanderBefore);
    expect(await openWith(row(db, 'k2').encryptedKey!, oldPair)).toBe('sk-ant-bystander');
  });
});
