import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { convergeReviewedRelease, loadReviewedPlan, sameLedger } from './lineage-convergence.mjs';
import { loadRootEnv, maskDatabaseUrl, resolveDatabaseUrl } from './db-url.ts';
import { upgradeManifest, type SchemaRequirement, type UpgradeMigration } from '../upgrades/manifest.ts';

const { Client } = pg;
export const LOCK_ID = 7_314_029_421;
const LEDGER_TABLE = 'deft_schema_migrations';
const UNTRACKED_ADVANCED_ERROR =
  'This database has post-baseline schema but no migration history. Refusing to adopt the v0.2.0-preview.1 baseline or replay historical migrations. Restore a known release backup or use a reviewed, exact-release adoption procedure.';

type AppliedMigration = {
  version: string;
  description?: string;
  checksum: string;
  kind: 'baseline' | 'migration';
};

type UpgradeOptions = {
  status: boolean;
  dryRun: boolean;
};

export function parseUpgradeArgs(argv: string[]): UpgradeOptions {
  const options: UpgradeOptions = { status: false, dryRun: false };
  for (const arg of argv) {
    if (arg === '--status') options.status = true;
    else if (arg === '--dry-run' || arg === '--check-only') options.dryRun = true;
    else if (arg === '--help' || arg === '-h') {
      console.log(`Deft database upgrade

Usage:
  pnpm db:upgrade
  pnpm db:upgrade --status
  pnpm db:upgrade --dry-run

The first supported baseline is v0.2.0-preview.1. Fresh databases should use
pnpm db:push-full instead.`);
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function baselineChecksum(): string {
  return sha256(JSON.stringify(upgradeManifest.baseline));
}

function assertKnownVersions(
  applied: AppliedMigration[],
  migrations: ReadonlyArray<UpgradeMigration>,
) {
  const knownVersions = new Set([
    upgradeManifest.baseline.version,
    ...migrations.map((migration) => migration.version),
  ]);
  const unknown = applied.filter((row) => !knownVersions.has(row.version));
  if (unknown.length > 0) {
    throw new Error(
      `This database is newer than this Deft build. Unknown applied version(s): ${unknown.map((row) => row.version).join(', ')}.`,
    );
  }
}

function firstChecksumMismatch(
  applied: AppliedMigration[],
  migrationChecksums: Map<string, string>,
): AppliedMigration | undefined {
  return applied.find((row) => {
    const expected = row.kind === 'baseline'
      ? baselineChecksum()
      : migrationChecksums.get(row.version);
    return Boolean(expected) && row.checksum !== expected;
  });
}

function checksumMismatchError(row: AppliedMigration): Error {
  return new Error(`Checksum mismatch for applied schema version ${row.version}. Refusing to continue.`);
}

export function validateAppliedMigrations(
  applied: AppliedMigration[],
  migrations: ReadonlyArray<UpgradeMigration>,
  migrationChecksums: Map<string, string>,
) {
  assertKnownVersions(applied, migrations);
  const mismatch = firstChecksumMismatch(applied, migrationChecksums);
  if (mismatch) throw checksumMismatchError(mismatch);
}

export function describeMissingRequirements(
  requirements: ReadonlyArray<SchemaRequirement>,
  present: Set<string>,
): string[] {
  return requirements
    .map((requirement) => requirement.column ? `${requirement.table}.${requirement.column}` : requirement.table)
    .filter((key) => !present.has(key));
}

async function ledgerExists(client: InstanceType<typeof Client>): Promise<boolean> {
  const result = await client.query<{ exists: boolean }>(
    `SELECT to_regclass('public.${LEDGER_TABLE}') IS NOT NULL AS exists`,
  );
  return result.rows[0]?.exists === true;
}

async function hasPostBaselineSchema(client: InstanceType<typeof Client>): Promise<boolean> {
  // The first migration after v0.2.0-preview.1 creates this retained table.
  // A ledgerless database with it is not the baseline, even if it satisfies
  // every baseline-presence requirement. Never replay history over that state.
  const result = await client.query<{ present: boolean }>(
    "SELECT to_regclass('public.automation_runs') IS NOT NULL AS present",
  );
  return result.rows[0]?.present === true;
}

async function countPublicTables(client: InstanceType<typeof Client>): Promise<number> {
  const result = await client.query<{ count: string }>(
    `SELECT count(*)::text AS count
       FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
  );
  return Number(result.rows[0]?.count || 0);
}

async function inspectBaseline(client: InstanceType<typeof Client>) {
  const present = new Set<string>();
  for (const requirement of upgradeManifest.baseline.requirements) {
    if (requirement.column) {
      const result = await client.query<{ exists: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2
         ) AS exists`,
        [requirement.table, requirement.column],
      );
      if (result.rows[0]?.exists) present.add(`${requirement.table}.${requirement.column}`);
    } else {
      const result = await client.query<{ exists: boolean }>(
        `SELECT to_regclass($1) IS NOT NULL AS exists`,
        [`public.${requirement.table}`],
      );
      if (result.rows[0]?.exists) present.add(requirement.table);
    }
  }

  const extensionResult = await client.query<{ extname: string }>(
    `SELECT extname FROM pg_extension WHERE extname = ANY($1::text[])`,
    [upgradeManifest.baseline.requiredExtensions],
  );
  const extensions = new Set(extensionResult.rows.map((row) => row.extname));

  const indexResult = await client.query<{ indexname: string }>(
    `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = ANY($1::text[])`,
    [upgradeManifest.baseline.requiredIndexes],
  );
  const indexes = new Set(indexResult.rows.map((row) => row.indexname));

  return {
    missingSchema: describeMissingRequirements(upgradeManifest.baseline.requirements, present),
    missingExtensions: upgradeManifest.baseline.requiredExtensions.filter((name) => !extensions.has(name)),
    missingIndexes: upgradeManifest.baseline.requiredIndexes.filter((name) => !indexes.has(name)),
  };
}

function assertCompatibleBaseline(inspection: Awaited<ReturnType<typeof inspectBaseline>>) {
  const missing = [
    ...inspection.missingSchema,
    ...inspection.missingExtensions.map((name) => `extension:${name}`),
    ...inspection.missingIndexes.map((name) => `index:${name}`),
  ];
  if (missing.length > 0) {
    throw new Error(
      `Database does not match the supported ${upgradeManifest.baseline.releaseTag} baseline. Missing: ${missing.join(', ')}. ` +
      'Restore a backup and upgrade from a documented release; do not run schema push against important data.',
    );
  }
}

export function migrationDirectory(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', 'upgrades');
}

function loadMigrationChecksums(): Map<string, string> {
  return new Map(
    upgradeManifest.migrations.map((migration) => [
      migration.version,
      sha256(readFileSync(resolve(migrationDirectory(), migration.file), 'utf8')),
    ]),
  );
}

async function readApplied(client: InstanceType<typeof Client>): Promise<AppliedMigration[]> {
  if (!(await ledgerExists(client))) return [];
  const result = await client.query<AppliedMigration>(
    `SELECT version, description, checksum, kind FROM ${LEDGER_TABLE}`,
  );
  // A fresh initializer records the whole manifest in one transaction, so
  // applied_at can tie. Display and validation must follow manifest order,
  // not lexical preview version order (where .7 sorts after .37).
  const rank = new Map([
    upgradeManifest.baseline.version,
    ...upgradeManifest.migrations.map((migration) => migration.version),
  ].map((version, index) => [version, index]));
  return result.rows.sort((a, b) =>
    (rank.get(a.version) ?? Number.MAX_SAFE_INTEGER)
    - (rank.get(b.version) ?? Number.MAX_SAFE_INTEGER));
}

async function ensureLedger(client: InstanceType<typeof Client>) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${LEDGER_TABLE} (
      version text PRIMARY KEY,
      description text NOT NULL,
      checksum text NOT NULL,
      kind text NOT NULL CHECK (kind IN ('baseline', 'migration')),
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
}

async function adoptBaseline(client: InstanceType<typeof Client>) {
  await client.query(
    `INSERT INTO ${LEDGER_TABLE} (version, description, checksum, kind)
     VALUES ($1, $2, $3, 'baseline')
     ON CONFLICT (version) DO NOTHING`,
    [
      upgradeManifest.baseline.version,
      `Supported schema baseline ${upgradeManifest.baseline.releaseTag}`,
      baselineChecksum(),
    ],
  );
}

async function applyMigration(
  client: InstanceType<typeof Client>,
  migration: UpgradeMigration,
  checksum: string,
) {
  const sql = readFileSync(resolve(migrationDirectory(), migration.file), 'utf8');
  await client.query('BEGIN');
  try {
    await client.query(sql);
    await client.query(
      `INSERT INTO ${LEDGER_TABLE} (version, description, checksum, kind)
       VALUES ($1, $2, $3, 'migration')`,
      [migration.version, migration.description, checksum],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

/** The last migration applied by the reviewed-release convergence path. Every
 * manifest migration after it is a "tail" migration applied by this runner with
 * checksum validation, idempotently, for both fresh installs and upgrades. */
export const CONVERGE_HEAD_VERSION = '0.3.0-preview.131';

export function tailMigrations(): UpgradeMigration[] {
  const index = upgradeManifest.migrations.findIndex((migration) => migration.version === CONVERGE_HEAD_VERSION);
  if (index < 0) throw new Error('Reviewed converge head migration is missing from the manifest.');
  return upgradeManifest.migrations.slice(index + 1);
}

/** Every complete ledger the reviewed-release convergence can leave at its
 * head: a reviewed variant's original ledger, its reviewed appends, and the two
 * forward function upgrades (.128, .131). Some supported public releases
 * recorded different checksums for historical files (for example the
 * publicLF61 line-ending lineage keeps `.2` as `ed5ae4…`), so a converged
 * history is valid when it is exactly one of these reviewed ledgers. */
export function reviewedHeadLedgers(
  migrationChecksums: Map<string, string> = loadMigrationChecksums(),
): AppliedMigration[][] {
  const forward = ['0.3.0-preview.128', CONVERGE_HEAD_VERSION].map((version) => {
    const migration = upgradeManifest.migrations.find((item) => item.version === version);
    const checksum = migrationChecksums.get(version);
    if (!migration || !checksum) throw new Error(`Reviewed forward migration ${version} is missing from the manifest.`);
    return { version, description: migration.description, checksum, kind: 'migration' as const };
  });
  return loadReviewedPlan().variants.map((variant) => {
    const rows: AppliedMigration[] = [...variant.ledger, ...variant.append].map((row) => ({
      version: row.version,
      description: row.description,
      checksum: row.checksum,
      kind: row.kind,
    }));
    for (const row of forward) {
      if (!rows.some((item) => item.version === row.version)) rows.push(row);
    }
    return rows;
  });
}

/** Lineage-aware validation for a ledger at or past the reviewed head. Tail
 * rows (after CONVERGE_HEAD_VERSION) must carry this checkout's exact
 * checksums. Historical rows must either all carry this checkout's checksums
 * (unchanged behaviour) or be, as a whole, exactly one reviewed head ledger.
 * Mixing rows from different lineages, or any other drift, still fails closed. */
export function validateLedgeredHistory(
  applied: AppliedMigration[],
  migrationChecksums: Map<string, string>,
) {
  assertKnownVersions(applied, upgradeManifest.migrations);
  const tailVersions = new Set(tailMigrations().map((migration) => migration.version));
  const tailMismatch = firstChecksumMismatch(
    applied.filter((row) => tailVersions.has(row.version)), migrationChecksums);
  if (tailMismatch) throw checksumMismatchError(tailMismatch);
  const historical = applied.filter((row) => !tailVersions.has(row.version));
  const historicalMismatch = firstChecksumMismatch(historical, migrationChecksums);
  if (historicalMismatch
    && !reviewedHeadLedgers(migrationChecksums).some((ledger) => sameLedger(historical, ledger))) {
    throw checksumMismatchError(historicalMismatch);
  }
}

function pendingTail(applied: AppliedMigration[]): UpgradeMigration[] {
  return tailMigrations().filter(
    (migration) => !applied.some((row) => row.version === migration.version),
  );
}

export async function applyManifestTailMigrations(
  client: InstanceType<typeof Client>,
  options: Partial<UpgradeOptions> = {},
): Promise<number> {
  const migrationChecksums = loadMigrationChecksums();
  if (options.status || options.dryRun) {
    // Strictly read-only: no lock, no DDL, no ledger writes.
    const applied = await readApplied(client);
    const tailVersions = new Set(tailMigrations().map((migration) => migration.version));
    // Before the head, convergence has already matched the ledger exactly to a
    // reviewed variant; past it, convergence is skipped, so validate here.
    if (applied.some((row) => tailVersions.has(row.version))) {
      validateLedgeredHistory(applied, migrationChecksums);
    }
    const pending = pendingTail(applied);
    console.log(`  tail migrations: ${pending.length} pending`);
    for (const migration of pending) console.log(`  - ${migration.version}: ${migration.description}`);
    return pending.length;
  }
  // Session advisory locks are re-entrant, so callers that already hold
  // LOCK_ID (push-full, runLedgeredUpgrade) keep one critical section. The
  // ledger is read only after the lock is held, so two upgraders can never
  // both apply the same pending tail migration.
  await client.query('SELECT pg_advisory_lock($1)', [LOCK_ID]);
  try {
    const applied = await readApplied(client);
    // Validate the whole history before committing anything new.
    validateLedgeredHistory(applied, migrationChecksums);
    const pending = pendingTail(applied);
    for (const migration of pending) {
      const checksum = migrationChecksums.get(migration.version);
      if (!checksum) throw new Error(`Missing checksum for migration ${migration.version}.`);
      await applyMigration(client, migration, checksum);
      console.log(`[OK] Applied ${migration.version}: ${migration.description}`);
    }
    validateLedgeredHistory(await readApplied(client), migrationChecksums);
    return pending.length;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]);
  }
}

/** Ledgered releases converge through the reviewed head, then reconcile the
 * tail. A database that already carries a tail row extends past that head, so
 * its ledger can no longer match a reviewed variant; skip convergence and
 * reconcile only the remaining tail (an idempotent no-op once current).
 * `--status` and `--dry-run` are strictly read-only. A real upgrade holds
 * LOCK_ID across the head decision, convergence and the tail, so concurrent
 * upgraders serialize on one consistent ledger. */
export async function runLedgeredUpgrade(
  client: InstanceType<typeof Client>,
  options: UpgradeOptions,
) {
  const tailVersions = new Set(tailMigrations().map((migration) => migration.version));
  const isPastHead = (applied: AppliedMigration[]) => applied.some((row) => tailVersions.has(row.version));
  if (options.status || options.dryRun) {
    if (!isPastHead(await readApplied(client))) {
      await convergeReviewedRelease(client, { status: options.status, dryRun: options.dryRun });
    }
    await applyManifestTailMigrations(client, { status: options.status, dryRun: options.dryRun });
    return;
  }
  await client.query('SELECT pg_advisory_lock($1)', [LOCK_ID]);
  try {
    if (!isPastHead(await readApplied(client))) {
      await convergeReviewedRelease(client);
    }
    const waiting = pendingTail(await readApplied(client)).length;
    if (waiting > 0) {
      console.log(`${waiting} to apply. Each is applied as a whole: if this is stopped, nothing of the unfinished one is kept. Run pnpm db:upgrade again to go on.`);
    }
    await applyManifestTailMigrations(client);
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]);
  }
}

async function printStatus(client: InstanceType<typeof Client>, applied: AppliedMigration[]) {
  const tableCount = await countPublicTables(client);
  const inspection = tableCount > 0 ? await inspectBaseline(client) : null;
  const untrackedAdvanced = applied.length === 0 && tableCount > 0
    && await hasPostBaselineSchema(client);
  const compatible = inspection
    ? inspection.missingSchema.length === 0 &&
      inspection.missingExtensions.length === 0 &&
      inspection.missingIndexes.length === 0 && !untrackedAdvanced
    : false;
  console.log('Deft database upgrade status');
  console.log(`  public tables: ${tableCount}`);
  console.log(`  ledger: ${applied.length > 0 ? `${applied.length} applied version(s)` : 'not initialized'}`);
  console.log(`  baseline: ${untrackedAdvanced ? 'untracked post-baseline schema; reviewed adoption required'
    : compatible ? `${upgradeManifest.baseline.releaseTag} compatible` : 'not compatible'}`);
  console.log(`  pending: ${untrackedAdvanced ? 'unknown (ledger missing)'
    : upgradeManifest.migrations.filter((item) => !applied.some((row) => row.version === item.version)).length}`);
}

export async function main(argv = process.argv.slice(2)) {
  loadRootEnv(import.meta.url);
  const options = parseUpgradeArgs(argv);
  const databaseUrl = resolveDatabaseUrl();
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();

  try {
    const appliedBefore = await readApplied(client);
    if (appliedBefore.length > 0) {
      await runLedgeredUpgrade(client, options);
      if (!options.status && !options.dryRun) {
        console.log(`[OK] Database is current at ${(await readApplied(client)).at(-1)?.version || upgradeManifest.baseline.version}.`);
      }
      return;
    }
    const migrationChecksums = loadMigrationChecksums();
    validateAppliedMigrations(appliedBefore, upgradeManifest.migrations, migrationChecksums);

    if (options.status) {
      await printStatus(client, appliedBefore);
      return;
    }

    const tableCount = await countPublicTables(client);
    if (tableCount === 0) {
      throw new Error('Database is empty. Use pnpm db:push-full for a fresh install; db:upgrade is for existing supported releases.');
    }

    const inspection = await inspectBaseline(client);
    assertCompatibleBaseline(inspection);
    if (appliedBefore.length === 0 && await hasPostBaselineSchema(client)) {
      throw new Error(UNTRACKED_ADVANCED_ERROR);
    }
    const hasBaseline = appliedBefore.some((row) => row.version === upgradeManifest.baseline.version);
    const pending = upgradeManifest.migrations.filter(
      (migration) => !appliedBefore.some((row) => row.version === migration.version),
    );

    console.log('Deft database upgrade');
    console.log(`  database: ${maskDatabaseUrl(databaseUrl)}`);
    console.log(`  baseline: ${hasBaseline ? 'already adopted' : `adopt ${upgradeManifest.baseline.releaseTag}`}`);
    console.log(`  migrations: ${pending.length} pending`);
    if (options.dryRun) {
      for (const migration of pending) console.log(`  - ${migration.version}: ${migration.description}`);
      console.log('[OK] Dry run complete. No database changes were made.');
      return;
    }

    await client.query('SELECT pg_advisory_lock($1)', [LOCK_ID]);
    try {
      const appliedLocked = await readApplied(client);
      validateAppliedMigrations(appliedLocked, upgradeManifest.migrations, migrationChecksums);
      if (appliedLocked.length === 0 && await hasPostBaselineSchema(client)) {
        throw new Error(UNTRACKED_ADVANCED_ERROR);
      }
      await ensureLedger(client);
      const hasLockedBaseline = appliedLocked.some((row) => row.version === upgradeManifest.baseline.version);
      const lockedPending = upgradeManifest.migrations.filter(
        (migration) => !appliedLocked.some((row) => row.version === migration.version),
      );
      if (!hasLockedBaseline) {
        await adoptBaseline(client);
        console.log(`[OK] Adopted baseline ${upgradeManifest.baseline.releaseTag}`);
      }
      for (const migration of lockedPending) {
        const checksum = migrationChecksums.get(migration.version);
        if (!checksum) throw new Error(`Missing checksum for migration ${migration.version}.`);
        await applyMigration(client, migration, checksum);
        console.log(`[OK] Applied ${migration.version}: ${migration.description}`);
      }
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]);
    }

    const appliedAfter = await readApplied(client);
    validateAppliedMigrations(appliedAfter, upgradeManifest.migrations, migrationChecksums);
    console.log(`[OK] Database is current at ${appliedAfter.at(-1)?.version || upgradeManifest.baseline.version}.`);
  } finally {
    await client.end();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((error) => {
    console.error('[FAIL]', error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
