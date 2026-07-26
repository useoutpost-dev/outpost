# Backing up and restoring the SQLite volume

The complete recoverable state of an Outpost deployment is two things: the
SQLite file on the `outpost_data` volume, and `OUTPOST_MASTER_KEY`. Nothing
else needs backing up.

Sandboxes are Fly Machines, not files — they are NOT backed up by this
procedure. What's backed up is the `sandboxes` table rows that describe them,
not the machines themselves.

## Scope

| In scope | Not in scope |
|---|---|
| `/data/outpost.db` (path from `OUTPOST_DB_PATH`, `fly.toml [env]`) | Sandbox Fly Machines, their volumes, their filesystems |
| `OUTPOST_MASTER_KEY` (needed to decrypt what's in the DB) | Sandbox process state, running terminal sessions |

## The WAL trap

The DB runs in WAL mode (`sqlite.pragma('journal_mode = WAL')`,
`apps/server/src/db/client.ts:9`). That means recent commits can live in
`outpost.db-wal`, not in `outpost.db` itself. Copying `outpost.db` alone while
the server is live produces a silently incomplete backup.

This was measured, not assumed. With a writer holding the DB open — the live
server situation — 500 rows inserted, 36 KB in `outpost.db` and 4.1 MB still
in `outpost.db-wal`:

| Method | Rows recovered |
|---|---|
| `cp outpost.db` | **493 / 500** |
| `.backup()` (option (a) below) | 500 / 500 |

The dangerous part is that the `cp` copy **opens fine and reads without
error**. There is no corruption warning — you just quietly get an older
database, and you don't find out until you need it.

Note the trap hides in casual testing: if the writer has exited cleanly, SQLite
checkpoints the WAL into the main file and `cp` then captures everything. A
`cp` backup you test by hand on a stopped server will look like it works, and
still lose data against a live one.

There are two correct ways to avoid this. Prefer (a); only fall back to (b) if
(a) fails.

### (a) Online backup via better-sqlite3 (preferred, no downtime)

The runtime image (`node:22-bookworm-slim`) has no `sqlite3` CLI installed —
the C toolchain only exists in the Dockerfile's build stage. Any on-machine DB
operation has to go through Node, where `better-sqlite3` (the driver Outpost
already uses) is present.

better-sqlite3's `.backup(path)` produces a single consistent file, safely,
while the server keeps writing to the original DB.

Open a shell on the machine and run it there:

```sh
flyctl ssh console --app <your-server-app-name>
```

Then, on the machine:

```sh
node -e "
const Database = require('/app/apps/server/node_modules/better-sqlite3');
const out = '/data/backup-' + new Date().toISOString().replace(/[:.]/g, '-') + '.db';
new Database('/data/outpost.db').backup(out)
  .then(() => { console.log('backup ok:', out); process.exit(0); })
  .catch((e) => { console.error(e); process.exit(1); });
"
```

Notes:
- Use the interactive shell, **not** `flyctl ssh console -C "..."`. The `-C`
  form does not give you a remote shell to quote against, and a `node -e`
  script containing spaces and nested quotes is easy to mangle silently. Two
  steps that work beat one line that might not.
- The timestamp is computed in JS rather than by `$(date)` for the same
  reason — no shell interpolation to get wrong, and no ambiguity about which
  machine (local or remote) would have expanded it.
- `require` uses an absolute path into the app tree. `better-sqlite3` is a
  direct dependency of `apps/server` (`package.json`), and pnpm's
  `apps/server/node_modules/better-sqlite3` symlink into `.pnpm` is copied
  into the image intact — the Dockerfile copies the whole tree specifically to
  preserve that symlink farm.
- The backup file must land under `/data` (the mounted volume) — writing it
  anywhere else in the container puts it on the ephemeral machine filesystem.
- Pull the resulting file off the machine with `flyctl ssh sftp get`:

```sh
flyctl ssh sftp get /data/backup-<timestamp>.db ./backup-<timestamp>.db \
  --app <your-server-app-name>
```

### (b) Stop-the-machine copy (downtime, fallback only)

If (a) fails for some reason, stop the machine first so nothing is writing to
the DB, then copy all three SQLite files together — `outpost.db`,
`outpost.db-wal`, and `outpost.db-shm`:

```sh
flyctl machine stop <machine-id> --app <your-server-app-name>
flyctl ssh sftp get /data/outpost.db ./outpost.db --app <your-server-app-name>
flyctl ssh sftp get /data/outpost.db-wal ./outpost.db-wal --app <your-server-app-name>
flyctl ssh sftp get /data/outpost.db-shm ./outpost.db-shm --app <your-server-app-name>
```

This is downtime for the whole app (single-machine deploy, `fly.toml
min_machines_running = 1`) for as long as the copy takes. Don't use this path
unless (a) has failed.

## The backup is useless without the master key

The `accounts` table stores two encrypted columns —
`encrypted_key` (API-key accounts) and `encrypted_credentials` (subscription
accounts) — sealed under `OUTPOST_MASTER_KEY`
(`apps/server/src/credentials/crypto.ts`). A `.db` backup restores fine on its
own, but if the key it was sealed under is lost, every credential in that
backup is **permanently undecryptable**. There is no recovery path
(`crypto.ts:9-11`).

Treat the DB backup and the master key as a pair:

- Keep both, every time you take a backup.
- Store them in **different places** — the key in a password manager or
  secrets vault, not next to the `.db` file dump. A backup and its key sitting
  in the same location is a single point of failure for both.

See `docs/key-rotation.md` if you need to change the key itself (a separate,
much more involved procedure — this doc is about the DB file only).

## Restore

1. `flyctl machine stop <machine-id> --app <your-server-app-name>`
2. Replace `/data/outpost.db` (and remove any stray `-wal`/`-shm` files from a
   type-(b) backup) with the backup file, via `flyctl ssh sftp shell`.
3. Ensure the file is owned by `node:node` — the Dockerfile chowns `/data` to
   `node:node` at build time and `docker-entrypoint.sh` re-asserts that
   ownership on every boot (Fly remounts the volume over the chowned
   directory, so the build-time chown alone doesn't survive). In practice the
   entrypoint should fix ownership for you at the next boot, but check if the
   server fails to open the DB.
4. `flyctl machine start <machine-id> --app <your-server-app-name>`
5. Confirm `https://<your-server-app-name>.fly.dev/health` returns `200`.
   This check is meaningful, not cosmetic: `/health` is in `PUBLIC_PATHS`
   (`apps/server/src/auth/middleware.ts`), and per the `fly.toml` comment on
   the health check, a `200` there means routing, boot, **and migrations**
   all succeeded against the restored file.

A restored DB may be older than the code currently deployed. Migrations run
at boot (`apps/server/src/db/migrate.ts`, invoked from `index.ts`) and roll an
older schema forward automatically. The reverse — a backup **newer** than the
deployed code — is not supported.

## Drift warning: sandbox rows vs. real machines

Restoring an old DB brings back `sandboxes` rows for machines that may no
longer exist (destroyed after the backup was taken), and it will be missing
rows for any sandboxes created since. This is a real problem after any
restore that isn't a same-instant snapshot, and there is no reconciliation
command in the repo to fix it automatically. Treat mismatched
`sandboxes` rows vs. actual Fly Machines as a known rough edge to check for
by hand (e.g. compare the table against `flyctl machines list --app
<your-sandbox-app-name>`) after every restore.

## Verification status

Be precise about which parts of this doc have actually been run.

**Tested** (locally, against `better-sqlite3` 11.10.0 — the version in
`apps/server/package.json` — on a WAL-mode DB with a live writer holding it
open):

- `.backup()` recovers a complete, consistent DB while a writer is active:
  500/500 rows.
- `cp` of the main DB file under the same conditions loses data silently:
  493/500 rows, with the truncated copy opening without error.
- The absolute-path `require` of `better-sqlite3` from the app tree resolves
  through pnpm's symlink.

**Not tested — reviewed against source only:**

- Everything above running *on a Fly machine* rather than locally. The Node
  API is the same; what's unverified is the image, the volume, and the SSH
  path.
- The full restore sequence (stop → replace → ownership → start → `/health`
  200) end to end.
- Migrations rolling forward an intentionally-stale restored DB.
- The ownership/chown behaviour in restore step 3.

Treat the second list as reviewed-but-unrun until a real pass confirms it.

## Open work

The option-(a) snippet should become a checked-in script
(`apps/server/scripts/backup-db.ts`, alongside the existing
`refresh-race-test.ts`) so the backup path is a tested code path rather than a
block of JSON-encoded JavaScript pasted into a remote shell. Not done yet —
doing it properly means a test, and the restore half needs a live deployment
to validate against.
