// Thin CLI over credentials/rotate.ts. New file: docs/key-rotation.md step 4 was
// a hand-written procedure with no runnable tooling; this is that runnable entry
// point. All crypto and DB work stays inside src/credentials/ — this file only
// reads env, calls rotateMasterKey, and prints counts.
//
// Keys are taken from env vars, never argv: argv is visible to other processes
// via `ps`.
//
//   OUTPOST_MASTER_KEY_OLD=... OUTPOST_MASTER_KEY_NEW=... \
//     OUTPOST_DB_PATH=/data/outpost.db pnpm --filter @outpost/server exec \
//     tsx scripts/rotate-master-key.ts
//
// Run OFFLINE (server stopped) and only after a backup — see docs/key-rotation.md.
import { createDb, DB_PATH } from '../src/db/client.js';
import { rotateMasterKey } from '../src/credentials/rotate.js';

async function main(): Promise<void> {
  const oldKey = process.env.OUTPOST_MASTER_KEY_OLD;
  const newKey = process.env.OUTPOST_MASTER_KEY_NEW;

  if (!oldKey || !newKey) {
    console.error(
      'rotate-master-key: set OUTPOST_MASTER_KEY_OLD and OUTPOST_MASTER_KEY_NEW ' +
        '(base64, 32 bytes each). Do not pass keys as CLI arguments.',
    );
    process.exitCode = 2;
    return;
  }

  let db: ReturnType<typeof createDb>;
  try {
    db = createDb();
  } catch (err) {
    console.error(`rotate-master-key: cannot open database at ${DB_PATH}:`, describe(err));
    process.exitCode = 1;
    return;
  }

  try {
    const summary = await rotateMasterKey({ db, oldKey, newKey });
    console.log(
      `rotate-master-key: OK — scanned ${summary.accountsScanned} account(s), ` +
        `re-encrypted ${summary.valuesReEncrypted} value(s), ` +
        `skipped ${summary.valuesSkippedNull} null column(s).`,
    );
    console.log(
      'Next: set OUTPOST_MASTER_KEY to the new key, restart, verify, THEN destroy the old key.',
    );
  } catch (err) {
    // rotateMasterKey never puts key or plaintext material into its messages.
    console.error('rotate-master-key: FAILED, no rows were modified:', describe(err));
    process.exitCode = 1;
  }
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

main().catch((err: unknown) => {
  console.error('rotate-master-key: unexpected failure:', describe(err));
  process.exitCode = 1;
});
