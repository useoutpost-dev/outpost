import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BackupError,
  compareCounts,
  formatReport,
  listUserTables,
  main,
  parseArgs,
  runBackup,
  tableCounts,
  verifyBackupFile,
  type BackupResult,
} from '../../scripts/backup-db.js';

// Every test writes into an OS temp dir it owns and removes afterwards; nothing
// is ever written into the repo.
let tmpDir: string;

beforeEach(async () => {
  tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'outpost-backup-test-'));
});

afterEach(async () => {
  await fsp.rm(tmpDir, { recursive: true, force: true });
});

/**
 * Create a WAL-mode DB and return the OPEN writer connection. Callers are
 * responsible for closing it — several tests depend on it staying open.
 */
function createSourceDb(file: string, rows: number): Database.Database {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
  const insert = db.prepare('INSERT INTO notes (id, body) VALUES (?, ?)');
  // Each row is padded so the WAL actually accumulates megabytes rather than a
  // few pages; the WAL trap only shows up once the WAL holds real data.
  const body = 'x'.repeat(4096);
  const insertMany = db.transaction((n: number) => {
    for (let i = 1; i <= n; i++) insert.run(i, `${body}-${i}`);
  });
  insertMany(rows);
  return db;
}

function countIn(file: string, table: string): number {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const row = db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number };
    return row.n;
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// parseArgs
// ---------------------------------------------------------------------------

describe('backup-db parseArgs', () => {
  it('refuses to run without a destination rather than guessing one', () => {
    const result = parseArgs([], {});
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('--dest');
  });

  it('refuses an empty --dest', () => {
    const result = parseArgs(['--dest=   '], {});
    expect(result.ok).toBe(false);
  });

  it('defaults the source to OUTPOST_DB_PATH', () => {
    const result = parseArgs(['--dest=/data/b.db'], { OUTPOST_DB_PATH: '/data/outpost.db' });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.options.sourcePath).toBe('/data/outpost.db');
  });

  it('falls back to the repo default source when the env var is unset', () => {
    const result = parseArgs(['--dest=/data/b.db'], {});
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.options.sourcePath).toBe('outpost.db');
  });

  it('lets --source override OUTPOST_DB_PATH', () => {
    const result = parseArgs(['--dest=/data/b.db', '--source=/other.db'], {
      OUTPOST_DB_PATH: '/data/outpost.db',
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.options.sourcePath).toBe('/other.db');
  });

  it('parses --force and --allow-empty as booleans, defaulting to false', () => {
    const plain = parseArgs(['--dest=/data/b.db'], {});
    expect(plain.ok && plain.options.force).toBe(false);
    expect(plain.ok && plain.options.allowEmpty).toBe(false);

    const flagged = parseArgs(['--dest=/data/b.db', '--force', '--allow-empty'], {});
    expect(flagged.ok && flagged.options.force).toBe(true);
    expect(flagged.ok && flagged.options.allowEmpty).toBe(true);
  });

  it('rejects positional arguments instead of silently ignoring them', () => {
    const result = parseArgs(['/data/backup.db'], {});
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('positional');
  });
});

// ---------------------------------------------------------------------------
// The WAL regression test — the reason this script exists
// ---------------------------------------------------------------------------

describe('backup-db runBackup — live writer (WAL regression)', () => {
  it('captures every row while a writer connection is STILL OPEN', async () => {
    const source = path.join(tmpDir, 'outpost.db');
    const dest = path.join(tmpDir, 'backup.db');
    const ROWS = 500;

    // The writer is deliberately NOT closed before the backup runs. Closing it
    // makes SQLite checkpoint the WAL into the main DB file, after which even a
    // plain `cp` would pass — a previous manual test was misleading for exactly
    // that reason. Holding it open is what reproduces the live-server condition
    // where data still sits in outpost.db-wal.
    const writer = createSourceDb(source, ROWS);
    try {
      const walBefore = fs.statSync(`${source}-wal`).size;
      // Guard the guard: if the WAL were empty this test would prove nothing.
      expect(walBefore).toBeGreaterThan(0);

      const result = await runBackup({
        sourcePath: source,
        destPath: dest,
        force: false,
        allowEmpty: false,
      });

      // Checked before anything opens the backup: a read-only open of a
      // WAL-mode file creates its own -wal/-shm, which would mask the check.
      expect(fs.existsSync(`${dest}-wal`)).toBe(false);
      expect(fs.existsSync(`${dest}-shm`)).toBe(false);
      expect(fs.readdirSync(tmpDir).filter((f) => f.includes('partial'))).toEqual([]);

      expect(countIn(dest, 'notes')).toBe(ROWS);
      expect(result.totalRows).toBe(ROWS);
      expect(result.tables).toEqual([{ table: 'notes', sourceRows: ROWS, backupRows: ROWS }]);
      expect(result.walBytes).toBeGreaterThan(0);
      expect(result.destBytes).toBeGreaterThan(0);

    } finally {
      writer.close();
    }
  });

  it('reports the -wal size so the operator sees what cp would have dropped', async () => {
    const source = path.join(tmpDir, 'outpost.db');
    const dest = path.join(tmpDir, 'backup.db');
    const writer = createSourceDb(source, 200);
    try {
      const result = await runBackup({
        sourcePath: source,
        destPath: dest,
        force: false,
        allowEmpty: false,
      });
      const report = formatReport(result);
      expect(report).toContain('source -wal:');
      expect(report).toContain('cp outpost.db');
      expect(report).toContain('ok       notes: source=200 backup=200');
    } finally {
      writer.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Destination handling
// ---------------------------------------------------------------------------

describe('backup-db runBackup — destination', () => {
  it('refuses to overwrite an existing destination', async () => {
    const source = path.join(tmpDir, 'outpost.db');
    const dest = path.join(tmpDir, 'backup.db');
    const writer = createSourceDb(source, 5);
    await fsp.writeFile(dest, 'do not clobber me', 'utf8');
    try {
      await expect(
        runBackup({ sourcePath: source, destPath: dest, force: false, allowEmpty: false }),
      ).rejects.toMatchObject({ failure: 'dest-exists' });
      // The pre-existing file is untouched.
      expect(await fsp.readFile(dest, 'utf8')).toBe('do not clobber me');
    } finally {
      writer.close();
    }
  });

  it('overwrites when --force is given', async () => {
    const source = path.join(tmpDir, 'outpost.db');
    const dest = path.join(tmpDir, 'backup.db');
    const writer = createSourceDb(source, 7);
    await fsp.writeFile(dest, 'stale backup', 'utf8');
    try {
      const result = await runBackup({
        sourcePath: source,
        destPath: dest,
        force: true,
        allowEmpty: false,
      });
      expect(result.totalRows).toBe(7);
      expect(countIn(dest, 'notes')).toBe(7);
    } finally {
      writer.close();
    }
  });

  it('fails when the destination directory does not exist', async () => {
    const source = path.join(tmpDir, 'outpost.db');
    const writer = createSourceDb(source, 3);
    try {
      await expect(
        runBackup({
          sourcePath: source,
          destPath: path.join(tmpDir, 'nope', 'backup.db'),
          force: false,
          allowEmpty: false,
        }),
      ).rejects.toMatchObject({ failure: 'dest-dir-missing' });
    } finally {
      writer.close();
    }
  });

  it('fails when the destination is not writable, leaving nothing behind', async () => {
    const source = path.join(tmpDir, 'outpost.db');
    const roDir = path.join(tmpDir, 'readonly');
    await fsp.mkdir(roDir);
    await fsp.chmod(roDir, 0o500);
    const writer = createSourceDb(source, 3);
    try {
      await expect(
        runBackup({
          sourcePath: source,
          destPath: path.join(roDir, 'backup.db'),
          force: false,
          allowEmpty: false,
        }),
        // Stands in for "disk full mid-backup": .backup() throws partway and the
        // temp file must not survive as something that looks like a backup.
      ).rejects.toMatchObject({ failure: 'backup-failed' });
      await fsp.chmod(roDir, 0o700);
      expect(await fsp.readdir(roDir)).toEqual([]);
    } finally {
      writer.close();
      await fsp.chmod(roDir, 0o700).catch(() => undefined);
    }
  });

  it('refuses when source and destination are the same path', async () => {
    const source = path.join(tmpDir, 'outpost.db');
    const writer = createSourceDb(source, 3);
    try {
      await expect(
        runBackup({ sourcePath: source, destPath: source, force: true, allowEmpty: false }),
      ).rejects.toMatchObject({ failure: 'same-path' });
      // The source survived.
      expect(countIn(source, 'notes')).toBe(3);
    } finally {
      writer.close();
    }
  });

  it('refuses when the destination is a symlink back to the source', async () => {
    const source = path.join(tmpDir, 'outpost.db');
    const link = path.join(tmpDir, 'link.db');
    const writer = createSourceDb(source, 3);
    await fsp.symlink(source, link);
    try {
      await expect(
        runBackup({ sourcePath: source, destPath: link, force: true, allowEmpty: false }),
      ).rejects.toMatchObject({ failure: 'same-path' });
      expect(countIn(source, 'notes')).toBe(3);
    } finally {
      writer.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Source handling
// ---------------------------------------------------------------------------

describe('backup-db runBackup — source', () => {
  it('fails when the source file does not exist', async () => {
    await expect(
      runBackup({
        sourcePath: path.join(tmpDir, 'missing.db'),
        destPath: path.join(tmpDir, 'backup.db'),
        force: false,
        allowEmpty: false,
      }),
    ).rejects.toMatchObject({ failure: 'source-missing' });
  });

  it('fails when the source is a directory, not a file', async () => {
    const dir = path.join(tmpDir, 'a-directory');
    await fsp.mkdir(dir);
    await expect(
      runBackup({
        sourcePath: dir,
        destPath: path.join(tmpDir, 'backup.db'),
        force: false,
        allowEmpty: false,
      }),
    ).rejects.toMatchObject({ failure: 'source-not-a-file' });
  });

  it('fails when the source is not a SQLite database', async () => {
    const source = path.join(tmpDir, 'not-a-db.db');
    await fsp.writeFile(source, 'this is plain text, not a database', 'utf8');
    await expect(
      runBackup({
        sourcePath: source,
        destPath: path.join(tmpDir, 'backup.db'),
        force: false,
        allowEmpty: false,
      }),
    ).rejects.toBeInstanceOf(BackupError);
    // No half-written backup left behind.
    expect(fs.existsSync(path.join(tmpDir, 'backup.db'))).toBe(false);
  });

  it('refuses a source with zero user tables instead of reporting success vacuously', async () => {
    const source = path.join(tmpDir, 'empty.db');
    const db = new Database(source);
    db.pragma('journal_mode = WAL');
    db.close();
    await expect(
      runBackup({
        sourcePath: source,
        destPath: path.join(tmpDir, 'backup.db'),
        force: false,
        allowEmpty: false,
      }),
    ).rejects.toMatchObject({ failure: 'source-empty' });
    expect(fs.existsSync(path.join(tmpDir, 'backup.db'))).toBe(false);
  });

  it('backs up a zero-table source when --allow-empty is explicit', async () => {
    const source = path.join(tmpDir, 'empty.db');
    const dest = path.join(tmpDir, 'backup.db');
    const db = new Database(source);
    db.pragma('journal_mode = WAL');
    db.close();
    const result = await runBackup({
      sourcePath: source,
      destPath: dest,
      force: false,
      allowEmpty: true,
    });
    expect(result.tables).toEqual([]);
    expect(result.totalRows).toBe(0);
    expect(fs.existsSync(dest)).toBe(true);
  });

  it('backs up tables that exist but hold zero rows', async () => {
    const source = path.join(tmpDir, 'outpost.db');
    const dest = path.join(tmpDir, 'backup.db');
    const db = new Database(source);
    db.pragma('journal_mode = WAL');
    db.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY)');
    try {
      const result = await runBackup({
        sourcePath: source,
        destPath: dest,
        force: false,
        allowEmpty: false,
      });
      expect(result.tables).toEqual([{ table: 'notes', sourceRows: 0, backupRows: 0 }]);
      expect(result.totalRows).toBe(0);
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Row-count verification
// ---------------------------------------------------------------------------

describe('backup-db verification', () => {
  it('compareCounts flags differing counts', () => {
    const result = compareCounts(
      new Map([['notes', 500]]),
      new Map([['notes', 493]]),
    );
    expect(result.mismatches).toEqual([{ table: 'notes', sourceRows: 500, backupRows: 493 }]);
  });

  it('compareCounts flags a table missing from the backup', () => {
    const result = compareCounts(
      new Map([
        ['notes', 1],
        ['accounts', 2],
      ]),
      new Map([['notes', 1]]),
    );
    expect(result.mismatches).toEqual([{ table: 'accounts', sourceRows: 2, backupRows: -1 }]);
  });

  it('compareCounts flags an extra table in the backup', () => {
    const result = compareCounts(new Map(), new Map([['ghost', 3]]));
    expect(result.mismatches).toEqual([{ table: 'ghost', sourceRows: -1, backupRows: 3 }]);
  });

  it('compareCounts reports no mismatch and the total when both sides agree', () => {
    const result = compareCounts(
      new Map([
        ['notes', 4],
        ['accounts', 2],
      ]),
      new Map([
        ['notes', 4],
        ['accounts', 2],
      ]),
    );
    expect(result.mismatches).toEqual([]);
    expect(result.totalRows).toBe(6);
  });

  it('verifyBackupFile fails when the backup has fewer rows than the source', () => {
    // Two real files that genuinely disagree — this is the shape a `cp` of a
    // WAL-mode DB produces (493/500), which is exactly what must not pass.
    const sourcePath = path.join(tmpDir, 'outpost.db');
    const stalePath = path.join(tmpDir, 'stale.db');
    const source = createSourceDb(sourcePath, 10);
    const stale = createSourceDb(stalePath, 7);
    stale.close();
    try {
      expect(() =>
        verifyBackupFile({
          source,
          backupPath: stalePath,
          destPath: path.join(tmpDir, 'backup.db'),
          countsBefore: new Map([['notes', 10]]),
        }),
      ).toThrowError(/row counts differ.*notes source=10 backup=7/s);
    } finally {
      source.close();
    }
  });

  it('verifyBackupFile says the source did not change when counts were stable', () => {
    const sourcePath = path.join(tmpDir, 'outpost.db');
    const stalePath = path.join(tmpDir, 'stale.db');
    const source = createSourceDb(sourcePath, 10);
    const stale = createSourceDb(stalePath, 7);
    stale.close();
    try {
      let caught: unknown;
      try {
        verifyBackupFile({
          source,
          backupPath: stalePath,
          destPath: path.join(tmpDir, 'backup.db'),
          countsBefore: new Map([['notes', 10]]),
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(BackupError);
      expect((caught as BackupError).failure).toBe('row-count-mismatch');
      expect((caught as BackupError).message).toContain('the backup is incomplete');
    } finally {
      source.close();
    }
  });

  it('verifyBackupFile blames writer churn when the source moved during the run', () => {
    const sourcePath = path.join(tmpDir, 'outpost.db');
    const stalePath = path.join(tmpDir, 'stale.db');
    const source = createSourceDb(sourcePath, 10);
    const stale = createSourceDb(stalePath, 7);
    stale.close();
    try {
      // countsBefore differs from the live source: a writer added rows mid-run.
      expect(() =>
        verifyBackupFile({
          source,
          backupPath: stalePath,
          destPath: path.join(tmpDir, 'backup.db'),
          countsBefore: new Map([['notes', 8]]),
        }),
      ).toThrowError(/a writer is active/);
    } finally {
      source.close();
    }
  });

  it('verifyBackupFile fails when the backup file is not a database', () => {
    const sourcePath = path.join(tmpDir, 'outpost.db');
    const junkPath = path.join(tmpDir, 'junk.db');
    fs.writeFileSync(junkPath, 'not a database');
    const source = createSourceDb(sourcePath, 3);
    try {
      expect(() =>
        verifyBackupFile({
          source,
          backupPath: junkPath,
          destPath: path.join(tmpDir, 'backup.db'),
          countsBefore: new Map([['notes', 3]]),
        }),
      ).toThrowError(BackupError);
    } finally {
      source.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Table introspection
// ---------------------------------------------------------------------------

describe('backup-db table introspection', () => {
  it('lists user tables and skips sqlite_ internals', () => {
    const file = path.join(tmpDir, 'outpost.db');
    const db = new Database(file);
    db.exec('CREATE TABLE zeta (id INTEGER PRIMARY KEY AUTOINCREMENT)');
    db.exec('CREATE TABLE alpha (id INTEGER PRIMARY KEY)');
    db.exec("INSERT INTO zeta DEFAULT VALUES");
    try {
      // AUTOINCREMENT creates sqlite_sequence; it must not appear.
      expect(listUserTables(db)).toEqual(['alpha', 'zeta']);
      expect([...tableCounts(db).entries()]).toEqual([
        ['alpha', 0],
        ['zeta', 1],
      ]);
    } finally {
      db.close();
    }
  });

  it('counts rows in tables whose names need quoting', () => {
    const file = path.join(tmpDir, 'outpost.db');
    const db = new Database(file);
    db.exec('CREATE TABLE "odd ""name" (id INTEGER PRIMARY KEY)');
    db.exec('INSERT INTO "odd ""name" (id) VALUES (1)');
    try {
      expect(tableCounts(db).get('odd "name')).toBe(1);
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// CLI wiring
// ---------------------------------------------------------------------------

describe('backup-db main', () => {
  it('exits non-zero when no destination is given', async () => {
    expect(await main([], {})).toBe(1);
  });

  it('exits non-zero when the source is missing', async () => {
    const code = await main([`--dest=${path.join(tmpDir, 'backup.db')}`], {
      OUTPOST_DB_PATH: path.join(tmpDir, 'missing.db'),
    });
    expect(code).toBe(1);
  });

  it('exits zero and writes a verified backup end to end', async () => {
    const source = path.join(tmpDir, 'outpost.db');
    const dest = path.join(tmpDir, 'backup.db');
    const writer = createSourceDb(source, 42);
    try {
      const code = await main([`--dest=${dest}`], { OUTPOST_DB_PATH: source });
      expect(code).toBe(0);
      expect(countIn(dest, 'notes')).toBe(42);
    } finally {
      writer.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

describe('backup-db formatReport', () => {
  const result: BackupResult = {
    sourcePath: '/data/outpost.db',
    destPath: '/data/backup.db',
    sourceBytes: 36864,
    walBytes: 4_300_000,
    destBytes: 4_200_000,
    tables: [{ table: 'notes', sourceRows: 500, backupRows: 500 }],
    totalRows: 500,
  };

  it('prints destination size and the source -wal size', () => {
    const report = formatReport(result);
    expect(report).toContain('4.1 MB');
    expect(report).toContain('/data/backup.db');
    expect(report).toContain('36.0 KB');
  });

  it('marks mismatched tables', () => {
    const report = formatReport({
      ...result,
      tables: [{ table: 'notes', sourceRows: 500, backupRows: 493 }],
    });
    expect(report).toContain('MISMATCH notes: source=500 backup=493');
  });

  it('renders an absent table rather than a bare -1', () => {
    const report = formatReport({
      ...result,
      tables: [{ table: 'accounts', sourceRows: 2, backupRows: -1 }],
    });
    expect(report).toContain('accounts: source=2 backup=ABSENT');
  });
});
