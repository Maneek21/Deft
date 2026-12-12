/**
 * Who hears that a hosted workspace's file storage is full (169 L-115): its
 * owners and admins, once an hour however many uploads are refused. Members,
 * guests, agents and people who left hear nothing from the notice; the person
 * uploading sees the refusal itself (workspace-limits.test.ts has the rule,
 * drive-upload-queue-mounted.test.ts what the page shows).
 *
 * Run: DEFT_TEST_DATABASE_URL=<disposable test db> pnpm --filter @deft/api test test/workspace-limit-notice-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { noticeWorkspaceAdmins } from '../src/lib/workspace-limit-notice.js';
import {
  DEFAULT_WORKSPACE_LIMITS, WorkspaceLimitError, _setVolumeStatsForTest, _setWorkspaceLimitsForTest, reserveStorage, setWorkspaceLimitNotifier,
} from '../src/lib/workspace-limits.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const org = randomUUID();
const people = { owner: randomUUID(), admin: randomUUID(), member: randomUUID(), guest: randomUUID(), formerAdmin: randomUUID(), adminAgent: randomUUID() };
let client: pg.Client | undefined;

const NOTICE = `metadata->>'kind' = 'workspace_limit' AND metadata->>'limit' = 'storage'`;

before(async () => {
  if (!url) return;
  client = new pg.Client({ connectionString: url });
  await client.connect();
  await client.query('INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3)', [org, 'Full Storage', `full-storage-${org}`]);
  for (const [who, id] of Object.entries(people)) {
    await client.query(`INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, $3, $4, $5)`,
      [id, `${who}-${id}@storage.test`, who, who === 'adminAgent' ? 'agent' : 'human', who === 'adminAgent']);
    await client.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, $4)`,
      [org, id, who === 'formerAdmin' || who === 'adminAgent' ? 'admin' : who, who !== 'formerAdmin']);
  }
});

after(async () => {
  _setVolumeStatsForTest(null);
  _setWorkspaceLimitsForTest(undefined);
  if (client) {
    // A hosted server holds one workspace, so the notice goes to every workspace's admins in this shared test database.
    await client.query(`DELETE FROM attention_items WHERE source_id IN (SELECT id FROM notifications WHERE ${NOTICE})`);
    await client.query(`DELETE FROM notifications WHERE ${NOTICE}`);
    await client.query('DELETE FROM org_members WHERE org_id = $1', [org]);
    await client.query('DELETE FROM attention_items WHERE org_id = $1', [org]);
    await client.query('DELETE FROM orgs WHERE id = $1', [org]);
    await client.query('DELETE FROM users WHERE id = ANY($1::text[])', [Object.values(people)]);
    await client.end();
  }
  await closeDb();
});

test('full file storage: owners and admins get one notice for several refused uploads; members, guests, agents and former admins get none', { skip: !url && 'needs DEFT_TEST_DATABASE_URL' }, async () => {
  let noticed: Promise<void> = Promise.resolve();
  setWorkspaceLimitNotifier((kind, notice) => (noticed = noticeWorkspaceAdmins(kind, notice)));
  _setWorkspaceLimitsForTest(DEFAULT_WORKSPACE_LIMITS);
  // A 10 GB volume with 5% free: past the 90% limit.
  const blocks = (10 * 1024 ** 3) / 4096;
  _setVolumeStatsForTest(async () => ({ bsize: 4096, blocks, bfree: blocks * 0.05, bavail: blocks * 0.05 }));
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(reserveStorage('/uploads', 1024), (error: unknown) => error instanceof WorkspaceLimitError && error.code === 'WORKSPACE_STORAGE_FULL');
  }
  await noticed;
  const { rows } = await client!.query(`SELECT user_id, title, body FROM notifications WHERE org_id = $1 AND ${NOTICE}`, [org]);
  assert.deepEqual(rows.map((row) => row.user_id).sort(), [people.owner, people.admin].sort());
  for (const row of rows) {
    assert.equal(row.title, 'File storage is full');
    assert.match(row.body, /^This workspace's file storage [(]10 GB[)] is full, so new files are refused[.]/);
  }
});

test('the server sends that notice: it is hooked up when the server starts', () => {
  const server = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  assert.match(server, /^setWorkspaceLimitNotifier[(]noticeWorkspaceAdmins[)];$/m);
});
