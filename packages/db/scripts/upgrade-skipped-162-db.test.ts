import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import pg from 'pg';
import { main as runUpgrade, migrationDirectory, sha256, tailMigrations } from './upgrade.ts';
import { upgradeManifest } from '../upgrades/manifest.ts';

/**
 * A database released at 166 has upgrade .163 in its ledger but not .162: .162 (a project's Docs tab and a
 * task's linked docs) was numbered before .163 and shipped after it. This builds that state and upgrades it
 * with this checkout: past the reviewed head, the upgrader applies every tail migration the ledger lacks,
 * whatever its place, so .162 must be applied once, after .163, and the ledger must then validate.
 *
 * The 166 state is made from a fresh install of this checkout (db:push-full, which records every manifest
 * migration) by removing what .162 creates and its ledger row. Before removing them, the definitions of
 * .162's tables, triggers and functions are read, and the upgrade must produce the same ones.
 *
 * DEFT_TEST_UPGRADE_ADMIN_URL names a maintenance database on a disposable local server whose role can
 * create databases (CI: the Versioned Upgrade job's Postgres). The test makes its own database there,
 * named deft_skip162_<random>, and drops it at the end. Without the variable the test is skipped.
 */
const admin = process.env.DEFT_TEST_UPGRADE_ADMIN_URL;
const safe = (() => {
  if (!admin) return false;
  const url = new URL(admin);
  return ['127.0.0.1', 'localhost'].includes(url.hostname);
})();

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const V162 = '0.3.0-preview.162';
const V163 = '0.3.0-preview.163';
const LINK_TABLES = ['project_drive_links', 'project_document_links', 'task_document_links'];
const LINK_FUNCTIONS = ['project_link_org_check', 'document_link_member_check'];
const created: string[] = [];

const withDatabase = (url: string, name: string) => {
  const next = new URL(url);
  next.pathname = `/${name}`;
  return next.toString();
};

async function withClient<T>(url: string, work: (client: pg.Client) => Promise<T>) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try { return await work(client); } finally { await client.end(); }
}

async function pushFull(url: string) {
  const windows = process.platform === 'win32';
  const result = await new Promise<{ code: number; output: string }>((done, reject) => {
    const child = spawn(windows ? process.env.ComSpec || 'cmd.exe' : 'pnpm',
      windows ? ['/d', '/s', '/c', 'pnpm push-full'] : ['push-full'],
      { cwd: packageDir, env: { ...process.env, DATABASE_URL: url }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    child.once('error', reject);
    child.once('close', (code) => done({ code: code ?? 1, output }));
  });
  assert.equal(result.code, 0, `push-full failed:\n${result.output.slice(-4000)}`);
}

/** The definitions .162 creates: each table's constraints and indexes, its triggers, and the two functions. */
async function linkDefinitions(client: pg.Client) {
  const tables = await client.query(`SELECT c.relname AS name,
      (SELECT string_agg(conname || ': ' || pg_get_constraintdef(oid), ' | ' ORDER BY conname) FROM pg_constraint WHERE conrelid = c.oid) AS constraints,
      (SELECT string_agg(pg_get_indexdef(indexrelid), ' | ' ORDER BY indexrelid::regclass::text) FROM pg_index WHERE indrelid = c.oid) AS indexes,
      (SELECT string_agg(tgname || ': ' || pg_get_triggerdef(t.oid), ' | ' ORDER BY tgname) FROM pg_trigger t WHERE tgrelid = c.oid AND NOT tgisinternal) AS triggers
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = ANY($1::text[]) ORDER BY c.relname`, [LINK_TABLES]);
  const functions = await client.query(`SELECT p.proname AS name, md5(pg_get_functiondef(p.oid)) AS body
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = ANY($1::text[]) ORDER BY p.proname`, [LINK_FUNCTIONS]);
  return { tables: tables.rows, functions: functions.rows };
}

async function ledger(client: pg.Client) {
  return (await client.query('SELECT version, checksum, kind, applied_at FROM deft_schema_migrations ORDER BY version')).rows;
}

/** Runs the upgrader against `url` (it reads DATABASE_URL) and returns what it printed. */
async function upgrade(url: string, args: string[]) {
  const saved = { url: process.env.DATABASE_URL, log: console.log };
  const lines: string[] = [];
  process.env.DATABASE_URL = url;
  console.log = (...parts: unknown[]) => { lines.push(parts.map(String).join(' ')); };
  try {
    await runUpgrade(args);
  } finally {
    console.log = saved.log;
    if (saved.url === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved.url;
  }
  return lines.join('\n');
}

const checkoutChecksum = (version: string) => {
  const migration = upgradeManifest.migrations.find((item) => item.version === version);
  assert.ok(migration, `${version} is in the manifest`);
  return sha256(readFileSync(resolve(migrationDirectory(), migration.file), 'utf8'));
};

after(async () => {
  if (!safe) return;
  for (const name of created) {
    await withClient(admin!, (client) => client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`));
  }
});

test('a 166 database (.163 applied, .162 not) gets .162 once from db:upgrade, and the ledger then validates',
  { skip: !safe && 'Set DEFT_TEST_UPGRADE_ADMIN_URL to a maintenance database on a disposable local server', timeout: 600_000 }, async () => {
    const versions = upgradeManifest.migrations.map((migration) => migration.version);
    assert.ok(versions.indexOf(V162) >= 0 && versions.indexOf(V162) < versions.indexOf(V163), '.162 sits before .163 in the manifest');

    const name = `deft_skip162_${randomBytes(6).toString('hex')}`;
    await withClient(admin!, (client) => client.query(`CREATE DATABASE "${name}"`));
    created.push(name);
    const url = withDatabase(admin!, name);
    await withClient(url, (client) => client.query('CREATE EXTENSION IF NOT EXISTS vector'));
    await pushFull(url);

    await withClient(url, async (client) => {
      // A fresh install has both, and .162's objects.
      const fresh = await linkDefinitions(client);
      assert.equal(fresh.tables.length, 3, 'a fresh install has the three link tables');
      assert.equal(fresh.functions.length, 2, 'and the two check functions');
      const freshVersions = (await ledger(client)).map((row) => row.version);
      assert.ok(freshVersions.includes(V162) && freshVersions.includes(V163));

      // The 166 state: everything through .163 except .162, ledger to match.
      await client.query('BEGIN');
      await client.query(`DROP TABLE ${LINK_TABLES.join(', ')}`);
      await client.query(`DROP FUNCTION ${LINK_FUNCTIONS.map((fn) => `${fn}()`).join(', ')}`);
      await client.query('DELETE FROM deft_schema_migrations WHERE version = $1', [V162]);
      await client.query('COMMIT');
      const at166 = { ledger: await ledger(client), links: await linkDefinitions(client) };
      assert.ok(at166.ledger.some((row) => row.version === V163) && !at166.ledger.some((row) => row.version === V162), 'the 166 ledger has .163 and not .162');
      assert.deepEqual(at166.links, { tables: [], functions: [] }, 'no .162 object is left');

      // --status and --dry-run change nothing, and both report .162 as the one pending migration.
      for (const flag of ['--status', '--dry-run']) {
        const printed = await upgrade(url, [flag]);
        assert.match(printed, /tail migrations: 1 pending/, `${flag} reports one pending migration`);
        assert.ok(printed.includes(`- ${V162}:`), `${flag} names ${V162}`);
        assert.ok(!printed.includes('Database is current'), `${flag} does not say that the database is current`);
        assert.deepEqual({ ledger: await ledger(client), links: await linkDefinitions(client) }, at166, `${flag} changes nothing`);
      }

      // A real upgrade applies .162 once, with the same definitions as a fresh install.
      const printed = await upgrade(url, []);
      assert.ok(printed.includes(`[OK] Applied ${V162}`), 'the upgrade applies .162');
      const savedUrl = process.env.DATABASE_URL;
      const current = `[OK] Database is current at ${versions.at(-1)}.`;
      assert.equal(printed.split('\n').at(-1), current, 'the upgrade ends by naming the version it reached');
      const upgraded = await ledger(client);
      assert.equal(upgraded.filter((row) => row.version === V162).length, 1, '.162 is recorded once');
      assert.equal(upgraded.length, at166.ledger.length + 1, 'nothing else was applied');
      assert.deepEqual(await linkDefinitions(client), fresh, 'the tables, triggers and functions match a fresh install');

      // The ledger carries this checkout's checksums for .162 and .163, and for every other migration after the reviewed head.
      for (const version of [V162, V163]) {
        assert.equal(upgraded.find((row) => row.version === version)?.checksum, checkoutChecksum(version), `${version} checksum`);
      }
      for (const migration of tailMigrations()) {
        assert.equal(upgraded.find((row) => row.version === migration.version)?.checksum, checkoutChecksum(migration.version), `${migration.version} recorded with this checkout's checksum`);
      }

      // A second run is a no-op.
      const again = await upgrade(url, []);
      assert.ok(!again.includes('[OK] Applied'), 'the second run applies nothing');
      assert.deepEqual(await ledger(client), upgraded, 'the second run changes no ledger row');
      assert.equal(again, current, 'a run with nothing to apply says so in one line');

      // A refused upgrade never says that the database is current.
      await client.query("UPDATE deft_schema_migrations SET checksum = 'changed' WHERE version = $1", [V163]);
      const said: string[] = [];
      const log = console.log;
      console.log = (...parts: unknown[]) => { said.push(parts.map(String).join(' ')); };
      try {
        process.env.DATABASE_URL = url;
        await assert.rejects(runUpgrade([]), /Checksum mismatch/);
      } finally {
        console.log = log;
        if (savedUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = savedUrl;
      }
      assert.deepEqual(said, []);
    });
  });
