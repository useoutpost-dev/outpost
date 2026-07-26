# Rotating `OUTPOST_MASTER_KEY`

**There is no rotation tooling in the repo today.** This document is a
procedure to follow by hand (with one piece of code you'd have to write
first), not a script you can run. The tooling gap below is open work.

`apps/server/src/credentials/crypto.ts` says plainly in its own header
comment that key rotation is out of scope and that changing the key
invalidates all existing ciphertext, with intentionally no re-encrypt
migration (`crypto.ts:12-13`). `docs/deploy-fly.md` says the same: the key has
no rotation or recovery path. Read this whole doc before touching
`OUTPOST_MASTER_KEY` on a live deployment — a partial rotation can leave
credentials unreadable.

## Why rotation is possible at all

Encryption is libsodium sealed box (`crypto_box_seal` /
`crypto_box_seal_open`), which is anonymous-sender: ciphertext only says which
public key it was sealed to, not who sealed it. Re-encrypting under a new key
means holding **both** keypairs at once — decrypt each secret with the old
seed's keypair, then re-seal it to the new seed's public key.

`crypto.ts` as written cannot do this: it reads exactly one env var
(`OUTPOST_MASTER_KEY`) and caches exactly one derived keypair
(`cachedKeyPair`). The only way to swap keys today is `_resetKeyCache()`,
which is explicitly marked **test-only** — do not use it in a rotation path,
since it only lets you switch which single key is active, not hold two at
once. Rotation needs dual-key logic that doesn't exist in the codebase yet.

## Where that logic must live

CLAUDE.md's architecture boundary: only `apps/server/src/credentials/` may
read or write credential material. The recommended design — **not existing
code** — is a future `apps/server/src/credentials/rotate.ts` holding the
dual-key derive/decrypt/re-seal logic, with a thin script wrapper around it,
rather than a standalone script that reimplements key handling outside that
directory.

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
   `captureFromSandbox` write (`apps/server/src/credentials/service.ts:183`)
   could seal a row under the old key after that row was already migrated to
   the new one, corrupting it.

3. **Generate the new key.** `openssl rand -base64 32`. Keep the old key
   around until step 6 passes — do not discard it early.

4. **Re-seal every `accounts` row, in a single transaction.** For each row,
   decrypt `encrypted_key` / `encrypted_credentials` (whichever is non-null)
   with the old keypair, re-seal with the new keypair's public key, write the
   result back. Skip null columns. This must be one transaction: a partial
   run leaves the table in a mixed state — some rows sealed to the old key,
   some to the new — and nothing in the codebase today can read a mixed
   table, because `crypto.ts` only ever holds one active key at a time. That
   mixed state is exactly why step 1 (backup) exists: it's your way back out
   if this step fails partway.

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
  first deploy and repeats the "no rotation path" caveat.
- `docs/env-reference.md` documents the same var, its format, and how boot
  validates it.
- `docs/backup-restore.md` — required reading before step 1 above.
