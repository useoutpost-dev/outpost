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
while the server keeps writing to the original DB. That call is checked in as
`apps/server/scripts/backup-db.ts` — use the script, not a hand-pasted snippet.

Open a shell on the machine and run it there:

```sh
flyctl ssh console --app <your-server-app-name>
```

Then, on the machine:

```sh
cd /app/apps/server
./node_modules/.bin/tsx scripts/backup-db.ts \
  --dest=/data/backup-$(date -u +%Y%m%dT%H%M%SZ).db
```

The source defaults to `OUTPOST_DB_PATH` (`/data/outpost.db` in `fly.toml`), so
only `--dest` is required. Flags:

| Flag | Meaning |
|---|---|
| `--dest=<path>` | Required. No default — guessing one is how backups land on the ephemeral filesystem instead of `/data`. |
| `--source=<path>` | Override `OUTPOST_DB_PATH`. |
| `--force` | Overwrite an existing destination. Without it, an existing file is a hard error. |
| `--allow-empty` | Accept a source with zero user tables. Without it that's an error, because "0 tables verified" is not evidence of a good backup. |

What it does beyond the raw `.backup()` call:

- Writes to a temp file in the destination directory and renames it into place
  only after verification. A failed run leaves **nothing** at `--dest`, so the
  presence of the file is itself the success signal.
- Reopens the finished file read-only and compares row counts per table against
  the live source. Any mismatch is a failure and exit 1, never a warning.
- Prints the backup size and the source's `-wal` size — the `-wal` number is how
  much data a `cp` would have silently dropped at that moment.
- Exit 0 only on a verified backup; exit 1 on every failure, with a message
  naming which check failed (`source-missing`, `dest-exists`,
  `row-count-mismatch`, …).

Notes:
- Use the interactive shell, **not** `flyctl ssh console -C "..."`. The `-C`
  form does not give you a remote shell to quote against, and quoting a command
  through it is easy to mangle silently. Two steps that work beat one line that
  might not.
- `tsx` is invoked by absolute-ish path out of the server package's own
  `node_modules/.bin`, which is exactly how the image starts the server
  (`Dockerfile` `CMD`). There is no compile step in the image, and pnpm's
  symlink farm is copied in intact so `better-sqlite3` resolves.
- Running the script checkpoints the source WAL as a side effect (normal,
  harmless SQLite maintenance). A second run therefore reports `source -wal:
  0 B`. That is expected, not a sign the first backup missed something.
- The backup file must land under `/data` (the mounted volume) — writing it
  anywhere else in the container puts it on the ephemeral machine filesystem.
- Locally, the same script runs as
  `pnpm --filter @outpost/server exec tsx scripts/backup-db.ts --dest=...`.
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
- `scripts/backup-db.ts` itself, under `vitest`
  (`apps/server/src/__tests__/backup-db.test.ts`): the live-writer case
  (writer connection deliberately left open, non-empty `-wal`, all rows
  recovered), destination-exists refusal and `--force`, missing/non-file/
  non-SQLite/zero-table sources, missing and unwritable destination
  directories, source-equals-destination including via symlink, and
  row-count mismatch detection.

How much the `-wal` holds depends on when SQLite last auto-checkpointed, so
the exact 493/500 split is a snapshot of one run, not a constant — a run where
the WAL happens to be checkpointed will let `cp` off the hook. That is the
trap, not a reason to trust `cp`.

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

The backup half is done: option (a) is now `apps/server/scripts/backup-db.ts`
with tests, rather than JavaScript pasted into a remote shell.

Still open:

- The script has never been run **on a Fly machine** — only locally and in
  CI-style tests. The image path, the `/data` mount, and the `flyctl ssh`
  round trip are reviewed-against-source, not exercised.
- The restore half has no script and no test; it needs a live deployment to
  validate against.
- Nothing schedules backups. This is a command an operator runs, not a cron.
