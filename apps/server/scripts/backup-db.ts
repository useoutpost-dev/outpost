/**
 * backup-db — consistent online backup of the Outpost SQLite database.
 *
 * WHY THIS EXISTS
 * ---------------
 * The DB runs in WAL mode (`apps/server/src/db/client.ts`). Recent commits can
 * live in `outpost.db-wal` rather than `outpost.db`, so `cp outpost.db` against a
 * live server silently produces an OLDER database — measured at 493/500 rows with
 * 4.1 MB still in the WAL, and the truncated copy OPENS WITHOUT ERROR. There is no
 * corruption signal; you find out when you need the backup.
 *
 * better-sqlite3's `.backup()` takes a consistent snapshot while the server keeps
 * writing (500/500 under the same conditions). This script is that call, plus the
 * checks an operator cannot do by eye from a remote shell.
 *
 * WHAT IT GUARANTEES
 * ------------------
 * - Never `fs.copyFile`. Always `.backup()`.
 * - The backup is written to a temp file in the destination directory and only
 *   renamed into place after per-table row counts match the source. A failed or
 *   partial run never leaves a file at the destination that looks successful.
 *   Because rename is atomic within a directory, the destination is either absent
 *   or a verified backup.
 * - An existing destination is never overwritten without `--force`.
 * - A source with no user tables is a failure unless `--allow-empty`, because
 *   "0 tables matched" is not evidence of a good backup.
 *
 * WHERE IT RUNS
 * -------------
 * The Fly runtime image (`node:22-bookworm-slim`) has no `sqlite3` CLI, so
 * on-machine DB work goes through Node + better-sqlite3. Open an interactive shell
 * (`flyctl ssh console --app <server-app>`) and run it there; the destination must
 * land under `/data`, the mounted volume.
 *
 * USAGE
 *   pnpm --filter @outpost/server exec tsx scripts/backup-db.ts \
 *     --dest=/data/backup-2026-07-26.db [--source=/data/outpost.db] [--force]
 *
 * Exit codes: 0 verified backup, 1 any failure (nothing written to --dest).
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import Database from 'better-sqlite3';

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface BackupOptions {
  sourcePath: string;
  destPath: string;
  /** Overwrite an existing destination file. */
  force: boolean;
  /** Accept a source with zero user tables (verification is vacuous). */
  allowEmpty: boolean;
}

export type ParseArgsResult =
  | { ok: true; options: BackupOptions }
  | { ok: false; reason: string };

/** Mirrors `DB_PATH` in `apps/server/src/db/client.ts`. */
const DEFAULT_SOURCE = 'outpost.db';

/**
 * Parse CLI args. Pure — no I/O, no env mutation — so it is unit-testable.
 * `env` is passed in so `OUTPOST_DB_PATH` can be exercised in tests.
 */
export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = {}): ParseArgsResult {
  const flags = new Map<string, string>();
  for (const arg of argv) {
    if (!arg.startsWith('--')) {
      return { ok: false, reason: `unexpected positional argument "${arg}"; use --dest=<path>` };
    }
    const eq = arg.indexOf('=');
    if (eq === -1) {
      flags.set(arg.slice(2), '');
      continue;
    }
    flags.set(arg.slice(2, eq), arg.slice(eq + 1));
  }

  const destPath = flags.get('dest')?.trim();
  if (!destPath) {
    // Guessing a destination is how backups end up on the ephemeral container
    // filesystem instead of the mounted volume. Refuse instead.
    return {
      ok: false,
      reason:
        '--dest=<path> is required (no default: on Fly the backup must land under /data, ' +
        'the mounted volume — anywhere else is the ephemeral machine filesystem)',
    };
  }

  const sourcePath =
    flags.get('source')?.trim() || env.OUTPOST_DB_PATH?.trim() || DEFAULT_SOURCE;

  return {
    ok: true,
    options: {
      sourcePath,
      destPath,
      force: flags.has('force'),
      allowEmpty: flags.has('allow-empty'),
    },
  };
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type BackupFailure =
  | 'source-missing'
  | 'source-not-a-file'
  | 'source-not-a-database'
  | 'source-empty'
  | 'dest-exists'
  | 'dest-dir-missing'
  | 'same-path'
  | 'backup-failed'
  | 'verify-failed'
  | 'row-count-mismatch'
  | 'publish-failed';

/** Every failure path throws this, so the CLI can name what failed. */
export class BackupError extends Error {
  constructor(
    readonly failure: BackupFailure,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'BackupError';
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Result
// ---------------------------------------------------------------------------

export interface TableComparison {
  table: string;
  /** -1 means the table is absent from that side. */
  sourceRows: number;
  backupRows: number;
}

export interface BackupResult {
  sourcePath: string;
  destPath: string;
  sourceBytes: number;
  /** Bytes sitting in `<source>-wal` at backup time — what `cp` would have lost. */
  walBytes: number;
  destBytes: number;
  tables: TableComparison[];
  totalRows: number;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

/** Human-readable report. Pure, so tests can assert on it. */
export function formatReport(result: BackupResult): string {
  const lines: string[] = [];
  lines.push(`source:      ${result.sourcePath} (${formatBytes(result.sourceBytes)})`);
  lines.push(
    `source -wal: ${formatBytes(result.walBytes)}` +
      (result.walBytes > 0
        ? '  <- data a plain `cp outpost.db` would have silently dropped'
        : '  (empty: already checkpointed into the main file — SQLite does this on its own, ' +
          'and a previous backup run also triggers it, so 0 B here is normal on a re-run)'),
  );
  lines.push(`backup:      ${result.destPath} (${formatBytes(result.destBytes)})`);
  lines.push('');
  lines.push(`verified ${result.tables.length} table(s), ${result.totalRows} row(s):`);
  for (const t of result.tables) {
    const source = t.sourceRows === -1 ? 'ABSENT' : String(t.sourceRows);
    const backup = t.backupRows === -1 ? 'ABSENT' : String(t.backupRows);
    const mark = t.sourceRows === t.backupRows ? 'ok' : 'MISMATCH';
    lines.push(`  ${mark.padEnd(8)} ${t.table}: source=${source} backup=${backup}`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// SQLite helpers
// ---------------------------------------------------------------------------

type Db = InstanceType<typeof Database>;

/** Quote a SQLite identifier (table names come from sqlite_master, not user input). */
function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * User tables only. `sqlite_%` internal tables (sequences, stat tables) are
 * excluded because they are implementation detail, not recoverable state.
 */
export function listUserTables(db: Db): string[] {
  const rows = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as { name: string }[];
  return rows.map((r) => r.name);
}

function countRows(db: Db, table: string): number {
  const row = db.prepare(`SELECT count(*) AS n FROM ${quoteIdent(table)}`).get() as
    | { n: number }
    | undefined;
  return row?.n ?? 0;
}

/** Row count per user table. Throws if the file is not a readable SQLite DB. */
export function tableCounts(db: Db): Map<string, number> {
  const counts = new Map<string, number>();
  for (const table of listUserTables(db)) {
    counts.set(table, countRows(db, table));
  }
  return counts;
}

/**
 * Compare source and backup counts. Pure, so the mismatch path is testable
 * without corrupting a real file. A table present on only one side counts as a
 * mismatch with -1 on the missing side.
 */
export function compareCounts(
  source: Map<string, number>,
  backup: Map<string, number>,
): { tables: TableComparison[]; mismatches: TableComparison[]; totalRows: number } {
  const names = [...new Set([...source.keys(), ...backup.keys()])].sort();
  const tables: TableComparison[] = names.map((table) => ({
    table,
    sourceRows: source.get(table) ?? -1,
    backupRows: backup.get(table) ?? -1,
  }));
  return {
    tables,
    mismatches: tables.filter((t) => t.sourceRows !== t.backupRows),
    totalRows: tables.reduce((sum, t) => sum + Math.max(0, t.backupRows), 0),
  };
}

function closeQuietly(db: Db | null): void {
  if (!db) return;
  try {
    db.close();
  } catch {
    // Closing is best-effort cleanup; a failure here must not mask the real error.
  }
}

async function removeQuietly(filePath: string): Promise<void> {
  try {
    await fs.rm(filePath, { force: true });
  } catch {
    // Best-effort cleanup of a temp artifact; the caller is already failing.
  }
}

async function sizeOf(filePath: string): Promise<number> {
  try {
    const stat = await fs.stat(filePath);
    return stat.size;
  } catch (err) {
    // A missing -wal/-shm is normal (checkpointed or non-WAL DB) -> 0 bytes.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw new BackupError('verify-failed', `cannot stat ${filePath}: ${errMsg(err)}`, {
      cause: err,
    });
  }
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

/**
 * Open a written backup read-only and compare its per-table row counts against
 * the live source. Throws {@link BackupError} on any mismatch — a mismatch is a
 * failure, never a warning, because the whole failure mode this script exists to
 * prevent is a backup that looks fine and isn't.
 *
 * Exported so the mismatch path can be tested against two real files without
 * having to corrupt one mid-backup.
 */
export function verifyBackupFile(args: {
  /** Open handle on the live source DB. */
  source: Db;
  /** Path of the just-written snapshot. */
  backupPath: string;
  /** Where the snapshot would land; only used in the error message. */
  destPath: string;
  /** Source counts taken before `.backup()`, used to tell churn from data loss. */
  countsBefore: Map<string, number>;
}): { tables: TableComparison[]; totalRows: number } {
  let backup: Db | null = null;
  try {
    try {
      backup = new Database(args.backupPath, { readonly: true, fileMustExist: true });
    } catch (err) {
      throw new BackupError(
        'verify-failed',
        `backup file written but cannot be opened for verification (${args.backupPath}): ${errMsg(err)}`,
        { cause: err },
      );
    }

    let backupCounts: Map<string, number>;
    try {
      backupCounts = tableCounts(backup);
    } catch (err) {
      throw new BackupError(
        'verify-failed',
        `cannot read tables from the backup (${args.backupPath}): ${errMsg(err)}`,
        { cause: err },
      );
    }

    // Re-read the source now rather than reusing countsBefore: `.backup()`
    // finishes at a later point in time, so a stale count would false-alarm on a
    // live server.
    let sourceCountsAfter: Map<string, number>;
    try {
      sourceCountsAfter = tableCounts(args.source);
    } catch (err) {
      throw new BackupError('verify-failed', `cannot re-read source counts: ${errMsg(err)}`, {
        cause: err,
      });
    }

    const comparison = compareCounts(sourceCountsAfter, backupCounts);
    if (comparison.mismatches.length > 0) {
      const detail = comparison.mismatches
        .map((m) => `${m.table} source=${m.sourceRows} backup=${m.backupRows}`)
        .join(', ');
      const churned = compareCounts(args.countsBefore, sourceCountsAfter).mismatches.length > 0;
      throw new BackupError(
        'row-count-mismatch',
        `row counts differ between source and backup: ${detail}. ` +
          (churned
            ? 'The source also changed during the run (a writer is active), so this may be ' +
              'ordinary churn — re-run; a repeated mismatch means the backup is bad.'
            : 'The source did not change during the run, so the backup is incomplete.') +
          ` Nothing was written to ${args.destPath}.`,
      );
    }

    return { tables: comparison.tables, totalRows: comparison.totalRows };
  } finally {
    // Closed before the caller renames: SQLite drops the snapshot's -wal/-shm
    // siblings on last close, and renaming the main file alone would strand them.
    closeQuietly(backup);
  }
}

// ---------------------------------------------------------------------------
// Backup
// ---------------------------------------------------------------------------

/**
 * Take and verify a backup. Throws {@link BackupError} on every failure path;
 * on failure nothing is left at `destPath`.
 */
export async function runBackup(options: BackupOptions): Promise<BackupResult> {
  const sourcePath = path.resolve(options.sourcePath);
  const destPath = path.resolve(options.destPath);

  // ---- source must exist and be a regular file ----
  let sourceStat;
  try {
    sourceStat = await fs.stat(sourcePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new BackupError('source-missing', `source database not found: ${sourcePath}`, {
        cause: err,
      });
    }
    throw new BackupError('source-missing', `cannot stat source ${sourcePath}: ${errMsg(err)}`, {
      cause: err,
    });
  }
  if (!sourceStat.isFile()) {
    throw new BackupError('source-not-a-file', `source is not a regular file: ${sourcePath}`);
  }

  // ---- destination directory must exist ----
  const destDir = path.dirname(destPath);
  try {
    const dirStat = await fs.stat(destDir);
    if (!dirStat.isDirectory()) {
      throw new BackupError('dest-dir-missing', `destination parent is not a directory: ${destDir}`);
    }
  } catch (err) {
    if (err instanceof BackupError) throw err;
    throw new BackupError(
      'dest-dir-missing',
      `destination directory does not exist (create it first): ${destDir}`,
      { cause: err },
    );
  }

  // ---- destination must not already exist unless --force ----
  let destExists = false;
  try {
    const destStat = await fs.stat(destPath);
    destExists = true;
    if (!destStat.isFile()) {
      throw new BackupError('dest-exists', `destination exists and is not a regular file: ${destPath}`);
    }
    if (!options.force) {
      throw new BackupError(
        'dest-exists',
        `destination already exists: ${destPath} (pass --force to overwrite)`,
      );
    }
  } catch (err) {
    if (err instanceof BackupError) throw err;
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new BackupError('dest-exists', `cannot stat destination ${destPath}: ${errMsg(err)}`, {
        cause: err,
      });
    }
  }

  // ---- source and destination must not be the same file ----
  // path.resolve is not enough: symlinks and hardlink-free bind mounts can make
  // two different strings the same inode, and backing a DB up onto itself
  // destroys it.
  if (sourcePath === destPath) {
    throw new BackupError('same-path', `source and destination are the same path: ${sourcePath}`);
  }
  if (destExists) {
    try {
      const [sourceReal, destReal] = await Promise.all([
        fs.realpath(sourcePath),
        fs.realpath(destPath),
      ]);
      if (sourceReal === destReal) {
        throw new BackupError(
          'same-path',
          `source and destination resolve to the same file: ${sourceReal}`,
        );
      }
    } catch (err) {
      if (err instanceof BackupError) throw err;
      throw new BackupError(
        'same-path',
        `cannot resolve real paths for ${sourcePath} / ${destPath}: ${errMsg(err)}`,
        { cause: err },
      );
    }
  }

  // ---- open the source and prove it is a SQLite DB ----
  // Opened read-write (like a normal server connection) so SQLite can read the
  // WAL; a read-only connection can fail to recover it.
  let source: Db | null = null;
  let sourceCounts: Map<string, number>;
  try {
    source = new Database(sourcePath, { fileMustExist: true });
  } catch (err) {
    throw new BackupError(
      'source-not-a-database',
      `cannot open source database ${sourcePath}: ${errMsg(err)}`,
      { cause: err },
    );
  }

  // Temp file lives in the destination directory so the final rename is atomic
  // (same filesystem). Dotfile-prefixed so a partial artifact is visibly not a backup.
  const tempPath = path.join(
    destDir,
    `.${path.basename(destPath)}.partial-${process.pid}-${Date.now()}`,
  );
  const cleanupTemp = async (): Promise<void> => {
    // A WAL-mode snapshot can spawn siblings when the file is opened for verify.
    await Promise.all([
      removeQuietly(tempPath),
      removeQuietly(`${tempPath}-wal`),
      removeQuietly(`${tempPath}-shm`),
    ]);
  };

  let walBytes = 0;
  try {
    // sqlite_master is readable on any valid DB and errors ("file is not a
    // database") on anything else, so this is the validity probe. better-sqlite3
    // opens lazily, so a non-DB file only fails here, not at `new Database()`.
    try {
      sourceCounts = tableCounts(source);
    } catch (err) {
      throw new BackupError(
        'source-not-a-database',
        `source ${sourcePath} is not a readable SQLite database: ${errMsg(err)}`,
        { cause: err },
      );
    }

    if (sourceCounts.size === 0 && !options.allowEmpty) {
      throw new BackupError(
        'source-empty',
        `source ${sourcePath} has no user tables — a backup of it would verify vacuously ` +
          '(0 tables compared). If that is genuinely expected, pass --allow-empty.',
      );
    }

    // Read the WAL size before the backup: the backup itself may checkpoint it,
    // and this number is the point of the script.
    walBytes = await sizeOf(`${sourcePath}-wal`);

    try {
      await source.backup(tempPath);
    } catch (err) {
      throw new BackupError(
        'backup-failed',
        `.backup() failed writing ${tempPath}: ${errMsg(err)}`,
        { cause: err },
      );
    }

    // ---- verify: reopen the snapshot read-only and compare row counts ----
    const comparison = verifyBackupFile({
      source,
      backupPath: tempPath,
      destPath,
      countsBefore: sourceCounts,
    });

    // The snapshot inherits the source's WAL journal mode, so opening it for
    // verification creates -wal/-shm siblings. A READ-ONLY connection cannot
    // checkpoint or delete them on close, so they must be removed here — the
    // snapshot's own pages are already complete in the main file, and renaming
    // the main file alone would otherwise strand two files in the destination
    // directory that look like part of a backup and aren't.
    await Promise.all([
      removeQuietly(`${tempPath}-wal`),
      removeQuietly(`${tempPath}-shm`),
    ]);

    const destBytes = await sizeOf(tempPath);
    try {
      await fs.rename(tempPath, destPath);
    } catch (err) {
      throw new BackupError(
        'publish-failed',
        `verified backup could not be moved into place (${tempPath} -> ${destPath}): ${errMsg(err)}`,
        { cause: err },
      );
    }

    return {
      sourcePath,
      destPath,
      sourceBytes: sourceStat.size,
      walBytes,
      destBytes,
      tables: comparison.tables,
      totalRows: comparison.totalRows,
    };
  } catch (err) {
    await cleanupTemp();
    throw err;
  } finally {
    closeQuietly(source);
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export async function main(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const parsed = parseArgs(argv, env);
  if (!parsed.ok) {
    console.error(`backup-db: ${parsed.reason}`);
    return 1;
  }

  try {
    const result = await runBackup(parsed.options);
    console.log(formatReport(result));
    console.log('');
    console.log(`backup ok: ${result.destPath}`);
    console.log(
      'Store OUTPOST_MASTER_KEY separately — without it every credential in this file ' +
        'is permanently undecryptable (docs/backup-restore.md).',
    );
    return 0;
  } catch (err) {
    if (err instanceof BackupError) {
      console.error(`backup-db: ${err.failure}: ${err.message}`);
    } else {
      console.error(`backup-db: unexpected failure: ${errMsg(err)}`);
    }
    return 1;
  }
}

const isDirectRun = process.argv[1]?.endsWith('backup-db.ts') === true;

if (isDirectRun) {
  main(process.argv.slice(2), process.env)
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`backup-db failed: ${errMsg(err)}`);
      process.exit(1);
    });
}
