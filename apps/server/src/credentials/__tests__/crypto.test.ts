import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  encryptSecret,
  decryptSecret,
  _resetKeyCache,
  deriveKeyPair,
  sealWith,
  openWith,
} from '../crypto.js';

// Two distinct valid 32-byte base64 seeds.
const KEY_A = Buffer.alloc(32, 1).toString('base64');
const KEY_B = Buffer.alloc(32, 2).toString('base64');

function setKey(k: string | undefined): void {
  if (k === undefined) delete process.env.OUTPOST_MASTER_KEY;
  else process.env.OUTPOST_MASTER_KEY = k;
  _resetKeyCache();
}

afterEach(() => setKey(undefined));

describe('credential crypto', () => {
  beforeEach(() => setKey(KEY_A));

  it('roundtrips plaintext through encrypt/decrypt', async () => {
    const secret = 'sk-ant-super-secret-123';
    const ct = await encryptSecret(secret);
    expect(ct).not.toContain(secret);
    expect(await decryptSecret(ct)).toBe(secret);
  });

  it('produces different ciphertext each call (sealed box is randomized)', async () => {
    const a = await encryptSecret('same');
    const b = await encryptSecret('same');
    expect(a).not.toBe(b);
  });

  it('decrypt with a different master key fails', async () => {
    const ct = await encryptSecret('payload');
    setKey(KEY_B);
    await expect(decryptSecret(ct)).rejects.toMatchObject({ code: 'INTERNAL', httpStatus: 500 });
  });

  it('missing master key throws INTERNAL and never echoes the key', async () => {
    setKey(undefined);
    await expect(encryptSecret('x')).rejects.toMatchObject({ code: 'INTERNAL', httpStatus: 500 });
  });

  it('malformed (wrong length) master key throws INTERNAL', async () => {
    setKey(Buffer.alloc(16, 9).toString('base64'));
    await expect(encryptSecret('x')).rejects.toMatchObject({ code: 'INTERNAL', httpStatus: 500 });
  });
});

describe('explicit-keypair primitives', () => {
  it('deriveKeyPair is deterministic for the same seed and differs across seeds', async () => {
    const a1 = await deriveKeyPair(KEY_A);
    const a2 = await deriveKeyPair(` ${KEY_A} `);
    const b = await deriveKeyPair(KEY_B);
    expect(Buffer.from(a1.publicKey).equals(Buffer.from(a2.publicKey))).toBe(true);
    expect(Buffer.from(a1.publicKey).equals(Buffer.from(b.publicKey))).toBe(false);
  });

  it('sealWith/openWith roundtrip, and two keypairs can be held at once', async () => {
    const a = await deriveKeyPair(KEY_A);
    const b = await deriveKeyPair(KEY_B);
    const secret = 'dual-key-secret';
    const underA = await sealWith(secret, a);
    // Re-seal to B without ever touching the env key or the module cache.
    const underB = await sealWith(await openWith(underA, a), b);
    expect(await openWith(underB, b)).toBe(secret);
    await expect(openWith(underB, a)).rejects.toMatchObject({ code: 'INTERNAL' });
  });

  it('deriveKeyPair validation errors use the label and never echo the key', async () => {
    for (const bad of [undefined, '', '   ', '!!!', Buffer.alloc(31, 3).toString('base64')]) {
      const err = await deriveKeyPair(bad, 'old master key').catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'INTERNAL', httpStatus: 500 });
      expect((err as Error).message).toContain('old master key');
      if (bad && bad.trim()) expect((err as Error).message).not.toContain(bad.trim());
    }
  });

  it('deriveKeyPair defaults its label to the env var name', async () => {
    await expect(deriveKeyPair(undefined)).rejects.toMatchObject({
      message: expect.stringContaining('OUTPOST_MASTER_KEY') as unknown as string,
    });
  });

  it('openWith rejects non-base64 and non-sealed-box input', async () => {
    const a = await deriveKeyPair(KEY_A);
    await expect(openWith('@@@not base64@@@', a)).rejects.toMatchObject({ code: 'INTERNAL' });
    await expect(
      openWith(Buffer.from('valid b64, not a sealed box').toString('base64'), a),
    ).rejects.toMatchObject({ code: 'INTERNAL' });
  });
});
