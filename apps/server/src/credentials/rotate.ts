// OUTPOST_MASTER_KEY rotation — re-encrypt every stored credential from an old
// master key to a new one. Lives in credentials/ because it is the only place
// (besides crypto.ts) allowed to hold key material or plaintext secrets; the
// script wrapper in apps/server/scripts/ is a thin CLI over this module.
//
// Sealed box (crypto_box_seal) is anonymous-sender, so re-encryption needs BOTH
// keypairs live at once: open with the old secret key, re-seal to the new public
// key. That is why this module derives keypairs explicitly (crypto.deriveKeyPair)
// instead of going through the env-cached single key.
//
// SCOPE: exactly two nullable columns on `accounts` — encrypted_key and
// encrypted_credentials (db/schema.ts). Nothing else in the repo is encrypted at
// rest.
//
// ATOMICITY (the single most important property): all writes happen in one
// SQLite transaction. Every decrypt / re-seal / verify runs BEFORE the
// transaction opens, so any crypto failure aborts with zero rows modified; any
// failure inside the transaction rolls back all of them. A partial rotation —
// some rows under the old key, some under the new — is never a reachable state.
//
// CONCURRENCY: the transaction guarantees the write phase is all-or-nothing and,
// via a compare-and-swap on the ciphertext we read, that no row silently
// overwrites a concurrent write (a changed row aborts the whole rotation). It
// does NOT serialize the read phase against the running server: a write landing
// between read and commit causes an abort, not corruption, but the operator
// still has to stop the server (docs/key-rotation.md step 2) for the rotation to
// actually succeed.
//
// SECRECY: plaintext credentials and both master keys exist in memory here (that
// is unavoidable) but never appear in a return value, log line, or error
// message. Errors identify a failing row by `label` only — per db/schema.ts the
// label is the sole account field allowed into logs — and never echo ciphertext.
import { and, eq } from 'drizzle-orm';
import { OutpostError } from '@outpost/shared-api';
import type { Db } from '../db/client.js';
import { accounts } from '../db/schema.js';
import { deriveKeyPair, openWith, sealWith, type KeyPair } from './crypto.js';

/** Encrypted columns, in the order they are processed per row. */
const ENCRYPTED_COLUMNS = ['encryptedKey', 'encryptedCredentials'] as const;
type EncryptedColumn = (typeof ENCRYPTED_COLUMNS)[number];

export interface RotationSummary {
  /** Rows read from `accounts`. */
  accountsScanned: number;
  /** Non-null encrypted values decrypted, re-sealed, verified and written. */
  valuesReEncrypted: number;
  /** Null encrypted columns left untouched (max 2 per row). */
  valuesSkippedNull: number;
}

export interface RotateMasterKeyOptions {
  db: Db;
  /** Current base64 master key, the one the DB is sealed under. */
  oldKey: string | undefined;
  /** Replacement base64 master key. */
  newKey: string | undefined;
  /**
   * Test-only seam: invoked after the decrypt/re-seal/verify phase and before
   * the write transaction opens. Simulates an interleaved writer landing in
   * exactly the window the compare-and-swap guard exists to catch.
   */
  _beforeTransaction?: () => void;
  /**
   * Test-only seam: invoked inside the transaction after all updates and before
   * commit. Throwing from it must leave the DB entirely under the old key.
   */
  _beforeCommit?: () => void;
}

interface PendingWrite {
  id: string;
  label: string;
  column: EncryptedColumn;
  /** Value read before the transaction; used as the compare-and-swap guard. */
  oldCiphertext: string;
  newCiphertext: string;
}

/**
 * Re-encrypt all stored credentials from `oldKey` to `newKey`.
 *
 * Both keys are validated (base64, 32 bytes, derivable) before any DB access.
 * Every re-sealed value is verified to decrypt back to the exact original
 * plaintext under the NEW key before anything is written. Returns counts only —
 * never plaintext, never key material.
 */
export async function rotateMasterKey(opts: RotateMasterKeyOptions): Promise<RotationSummary> {
  const { db, oldKey, newKey } = opts;

  // Validates unset/empty, non-base64, wrong length, underivable — same error
  // text as the env path, with a label that says which key was bad.
  const oldPair = await deriveKeyPair(oldKey, 'old master key');
  const newPair = await deriveKeyPair(newKey, 'new master key');

  // Identical keys: refuse rather than no-op. A silent success would let an
  // operator believe they had rotated (and then destroy "the old key", which is
  // also the live one). Public keys are not secret, so comparing them is safe
  // and catches whitespace/padding variants of the same seed.
  if (sameKey(oldPair, newPair)) {
    throw new OutpostError(
      'BAD_REQUEST',
      400,
      'old and new master keys are identical; refusing to rotate',
    );
  }

  let rows: Array<{ id: string; label: string } & Record<EncryptedColumn, string | null>>;
  try {
    rows = db
      .select({
        id: accounts.id,
        label: accounts.label,
        encryptedKey: accounts.encryptedKey,
        encryptedCredentials: accounts.encryptedCredentials,
      })
      .from(accounts)
      .all();
  } catch (err) {
    throw new OutpostError('INTERNAL', 500, 'failed to read accounts for key rotation', {
      cause: err,
    });
  }

  const summary: RotationSummary = {
    accountsScanned: rows.length,
    valuesReEncrypted: 0,
    valuesSkippedNull: 0,
  };
  const pending: PendingWrite[] = [];

  for (const row of rows) {
    for (const column of ENCRYPTED_COLUMNS) {
      const oldCiphertext = row[column];
      // Both columns null (subscription account with nothing captured yet) just
      // contributes 2 skips and no work.
      if (oldCiphertext === null || oldCiphertext === '') {
        summary.valuesSkippedNull += 1;
        continue;
      }

      // Undecryptable: already rotated, corrupt, valid base64 but not a sealed
      // box, or plain wrong key. All of them abort — skipping would produce the
      // mixed-key table this module exists to prevent.
      let plaintext: string;
      try {
        plaintext = await openWith(oldCiphertext, oldPair);
      } catch {
        // Deliberately no `cause`: the underlying error is generic, and dropping
        // it removes any chance of ciphertext reaching a log via error chaining.
        throw new OutpostError(
          'INTERNAL',
          500,
          `account "${row.label}": ${column} could not be decrypted with the old master key ` +
            '(wrong key, already rotated, or corrupt); rotation aborted, no rows were modified',
        );
      }

      const newCiphertext = await sealWith(plaintext, newPair);

      // Verify before we are willing to write anything.
      let verified: string;
      try {
        verified = await openWith(newCiphertext, newPair);
      } catch {
        throw new OutpostError(
          'INTERNAL',
          500,
          `account "${row.label}": re-encrypted ${column} failed verification under the new ` +
            'master key; rotation aborted, no rows were modified',
        );
      }
      if (verified !== plaintext) {
        throw new OutpostError(
          'INTERNAL',
          500,
          `account "${row.label}": re-encrypted ${column} did not round-trip to the original ` +
            'value; rotation aborted, no rows were modified',
        );
      }

      pending.push({ id: row.id, label: row.label, column, oldCiphertext, newCiphertext });
    }
  }

  // Zero accounts, or every column null: nothing to write, so don't open a
  // transaction at all.
  if (pending.length === 0) return summary;

  opts._beforeTransaction?.();

  try {
    db.transaction(
      (tx) => {
        for (const write of pending) {
          const guard = and(
            eq(accounts.id, write.id),
            write.column === 'encryptedKey'
              ? eq(accounts.encryptedKey, write.oldCiphertext)
              : eq(accounts.encryptedCredentials, write.oldCiphertext),
          );
          const result =
            write.column === 'encryptedKey'
              ? tx.update(accounts).set({ encryptedKey: write.newCiphertext }).where(guard).run()
              : tx
                  .update(accounts)
                  .set({ encryptedCredentials: write.newCiphertext })
                  .where(guard)
                  .run();

          if (result.changes !== 1) {
            // Row vanished or its ciphertext changed since we read it — a
            // concurrent write. Abort so we never clobber it.
            throw new OutpostError(
              'CONFLICT',
              409,
              `account "${write.label}": ${write.column} changed during rotation ` +
                '(is the server still running?); rotation rolled back',
            );
          }
        }
        opts._beforeCommit?.();
      },
      { behavior: 'immediate' },
    );
  } catch (err) {
    if (OutpostError.is(err)) throw err;
    throw new OutpostError('INTERNAL', 500, 'key rotation transaction failed and was rolled back', {
      cause: err,
    });
  }

  summary.valuesReEncrypted = pending.length;
  return summary;
}

function sameKey(a: KeyPair, b: KeyPair): boolean {
  if (a.publicKey.length !== b.publicKey.length) return false;
  let diff = 0;
  for (let i = 0; i < a.publicKey.length; i++) diff |= a.publicKey[i]! ^ b.publicKey[i]!;
  return diff === 0;
}
