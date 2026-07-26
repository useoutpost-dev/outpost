# Rotating `OUTPOST_MASTER_KEY`

Rotation tooling exists: `apps/server/src/credentials/rotate.ts`
(`rotateMasterKey`) with a thin CLI wrapper at
`apps/server/scripts/rotate-master-key.ts`. It re-encrypts every stored
credential from an old key to a new one in a single transaction, verifying
each re-encrypted value before anything is committed.

`docs/deploy-fly.md` still says the key has no rotation path — that caveat is
now out of date for rotation (it remains true for *recovery*: a lost key is
still unrecoverable). Read this whole doc before touching
`OUTPOST_MASTER_KEY` on a live deployment.

## Why rotation is possible at all

Encryption is libsodium sealed box (`crypto_box_seal` /
`crypto_box_seal_open`), which is anonymous-sender: ciphertext only says which
public key it was sealed to, not who sealed it. Re-encrypting under a new key
means holding **both** keypairs at once — decrypt each secret with the old
seed's keypair, then re-seal it to the new seed's public key.

`crypto.ts` now exposes explicit-keypair primitives for exactly this:
`deriveKeyPair(base64Key, label)`, `sealWith(plaintext, keyPair)` and
`openWith(ciphertext, keyPair)`. The env-backed `encryptSecret` /
`decryptSecret` are thin wrappers over them and still cache one ambient
keypair. `_resetKeyCache()` remains **test-only** — it swaps which single key
is active and must never be used in a rotation path.

## Where that logic lives

CLAUDE.md's architecture boundary: only `apps/server/src/credentials/` may
read or write credential material. `apps/server/src/credentials/rotate.ts`
holds all dual-key derive/decrypt/re-seal/verify logic;
`apps/server/scripts/rotate-master-key.ts` only reads env vars, calls
`rotateMasterKey`, and prints counts.

## What's encrypted

Two columns on one table, `accounts` (`apps/server/src/db/schema.ts:32-48`):

| Column | Account kind | Contents |
|---|---|---|
| `encrypted_key` | `api_key` | Sealed Anthropic API key. Null for subscription accounts. |
| `encrypted_credentials` | `subscription` | Sealed Claude credential-file blob. Null until first capture. |

No other column, table, or file in the repo is encrypted with the master key.

## Procedure

The ordering below is load-bearing — do not reorder these steps.

1. **Back up first.** Follow `docs/backup-restore.md`. Rotation is
   irreversible without a backup taken before you start.

2. **Stop the server.** `flyctl machine stop <machine-id> --app
   <your-server-app-name>`. Rotation must run **offline**. A concurrent
   `captureFromSandbox` write (`apps/server/src/credentials/service.ts:165`)
   could seal a row under the old key after that row was already migrated to
   the new one, corrupting it.

3. **Generate the new key.** `openssl rand -base64 32`. Keep the old key
   around until step 6 passes — do not discard it early.

4. **Re-seal every `accounts` row.** Run the rotation tool against the
   database file, with both keys passed via env vars (never argv — argv is
   visible to other processes through `ps`):

   ```
    OUTPOST_MASTER_KEY_OLD='<old key>' \
    OUTPOST_MASTER_KEY_NEW='<new key>' \
    OUTPOST_DB_PATH=/data/outpost.db \
      pnpm --filter @outpost/server exec tsx scripts/rotate-master-key.ts
   ```

   **Note the leading space on each line.** Env vars keep both keys out of
   `ps`, but typing them still writes both plaintext master keys into your
   shell history file. A leading space suppresses that under
   `HISTCONTROL=ignorespace` (bash) or `setopt HIST_IGNORE_SPACE` (zsh) — if
   neither is set, the space does nothing and you must clear the entry
   yourself afterwards (`history -d <n>`, or edit `~/.zsh_history`). Check
   with `history | tail` before you move on; a rotation that leaks the old
   key into a dotfile has not improved anything.

   It prints `scanned N account(s), re-encrypted M value(s), skipped K null
   column(s)`. What it guarantees:

   - All writes happen in one transaction. Decrypt, re-seal and verify all
     run *before* that transaction opens, so a crypto failure modifies zero
     rows and an in-transaction failure rolls every row back. The mixed state
     (some rows old key, some new) is not reachable.
   - Every re-encrypted value is decrypted again under the **new** key and
     compared to the original plaintext before commit; a mismatch aborts.
   - A row that will not decrypt under the old key aborts the whole run
     rather than being skipped. The error names the account `label` only —
     never ciphertext, plaintext, or key material.
   - Null columns are skipped and counted; zero accounts is a valid no-op.
   - Old key == new key is **refused**, not treated as a no-op.
   - Each write is a compare-and-swap against the ciphertext that was read,
     so a concurrent writer aborts the rotation instead of being clobbered.
     That is a safety net, not a substitute for step 2 — with the server
     running, rotation will simply fail.

   Step 1 (backup) still exists for the case where the DB file itself is
   damaged, not for partial rotation.

5. **Roll the secret and start the machine.**
   `flyctl secrets set --app <your-server-app-name>
   OUTPOST_MASTER_KEY=<new-key>`, then `flyctl machine start <machine-id>
   --app <your-server-app-name>`.

6. **Verify.** Confirm `https://<your-server-app-name>.fly.dev/health`
   returns `200`. Then confirm an existing account still decrypts correctly
   by exercising the code path that calls `envForAccount`
   (`apps/server/src/credentials/service.ts:141`) — in practice, create a
   sandbox from an existing account and confirm its credentials come through.
   There is no separate verification command for this; it means exercising
   that real path, not inventing a standalone check.

7. **Destroy the old key only after step 6 passes.** Not before.

## Running sandboxes are unaffected

Credentials are decrypted at inject time only, when a sandbox is created
(`service.ts:139` comment) and handed to the sandbox as plain env vars. A
sandbox that's already running holds that plaintext in its own machine env
regardless of what happens to `OUTPOST_MASTER_KEY` afterward, so rotation
doesn't disturb it. The next `captureFromSandbox` call for that account will
re-seal under whatever key is active at the time — the new one, once step 5
has run.

The actual risk window is sandboxes created **between** step 5 and a failed
rotation: they'd be handed credentials decrypted with logic that assumed the
old key was still authoritative, which is exactly why rotation has to happen
with the server stopped.

## Scope note: this does not rotate the underlying secret

Rotating `OUTPOST_MASTER_KEY` only re-wraps the same secrets under a new seal
— it does not change the Anthropic API key or the Claude credential blob
themselves. If your actual concern is a **leaked** API key or credential
blob, rotating the master key does nothing for you: the leaked value is still
valid upstream. The real remedy is revoking that credential at the source
(Anthropic account settings / re-authenticating Claude Code), not rotating
the master key. Don't confuse the two.

## Related docs

- `docs/deploy-fly.md` sets `OUTPOST_MASTER_KEY` as a required secret at
  first deploy and repeats the "no rotation path" caveat — superseded by this
  doc for rotation; still accurate for key *loss*.
- `docs/env-reference.md` documents the same var, its format, and how boot
  validates it.
- `docs/backup-restore.md` — required reading before step 1 above.
