/**
 * Defty in @-mention search from a workspace's first minute.
 *
 * searchNativeMentions lists an agent only when it has an active
 * agent_employees row. Defty's row is internal (soft-hidden from the Agent
 * Employees list) and used to be made only by the first Defty capture, so a
 * brand-new workspace typed "@Def" and got "No matching references". This file
 * checks that:
 *
 *   - a workspace made through POST /api/auth/signup lists Defty at once,
 *     self-hosted (first-run setup) and hosted (setup link) alike, for the
 *     owner and for an admin;
 *   - the startup backfill gives the row to a workspace made before that, only
 *     when it has none: running it twice changes nothing, and it never turns
 *     back on a Defty that was turned off or removed from the workspace;
 *   - other agents and guests are listed exactly as before.
 *
 * Signup only does anything on an install with no workspace, so, as in
 * signup-first-workspace-db.test.ts, this process gets empty copies of the
 * tables it touches in a throwaway schema placed first on the search path.
 *
 * Run: pnpm --filter @deft/api test test/defty-mention-search-db.test.ts
 */
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { Hono } from 'hono';
import { ensureTwoStepTables } from './fixtures/two-step-tables.js';

const target = process.env.DEFT_TEST_DATABASE_URL;
const safe = (() => {
  if (!target || target !== process.env.DATABASE_URL) return false;
  try {
    const url = new URL(target);
    return ['postgres:', 'postgresql:'].includes(url.protocol)
      && ['127.0.0.1', 'localhost'].includes(url.hostname) && !url.search && !url.hash;
  } catch { return false; }
})();

const TABLES = ['users', 'orgs', 'org_members', 'spaces', 'space_members', 'onboarding_state', 'web_sessions',
  'user_two_step', 'two_step_challenges', 'agent_employees'];
const HOSTED_KEYS = ['DEFT_HOSTED', 'DEFT_SETUP_TOKEN_SHA256', 'DEFT_SETUP_TOKEN_EXPIRES_AT'] as const;
const TOKEN = randomBytes(32).toString('base64url');
const HASH = createHash('sha256').update(TOKEN, 'utf8').digest('hex');

type Found = { ref: { resource_type: string; resource_id: string }; group?: string; label?: string };

test('Defty is found by @-mention search in a new workspace', { skip: !safe, timeout: 180_000 }, async (t) => {
  const schema = `defty_search_${randomUUID().replaceAll('-', '')}`;
  await ensureTwoStepTables(target!);
  const admin = new pg.Pool({ connectionString: target, max: 1 });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  for (const table of TABLES) {
    await admin.query(`CREATE TABLE "${schema}".${table} (LIKE public.${table} INCLUDING ALL)`);
  }

  const savedOptions = process.env.PGOPTIONS;
  const savedHosted = Object.fromEntries(HOSTED_KEYS.map((key) => [key, process.env[key]]));
  process.env.PGOPTIONS = `-c search_path=${schema},public`;
  const { authRoutes } = await import('../src/routes/auth.js');
  const { closeDb } = await import('../src/lib/db.js');
  const { searchNativeMentions } = await import('../src/lib/native-mentions.js');
  const { DEFTY_EMAIL, DEFTY_SYSTEM_EMPLOYEE_SLUG } = await import('../src/lib/defty-identity.js');
  const membership = await import('../src/lib/ensure-defty-membership.js') as Record<string, unknown>;
  const { setupTokenUseStore } = await import('../src/lib/setup-token-use.js');
  const app = new Hono().route('/api/auth', authRoutes);
  const volume = await mkdtemp(join(tmpdir(), 'deft-defty-search-volume-'));
  const savedMarkerDir = setupTokenUseStore.dir;
  setupTokenUseStore.dir = join(volume, 'uploads', '.setup-token-used');

  t.after(async () => {
    await closeDb();
    if (savedOptions === undefined) delete process.env.PGOPTIONS; else process.env.PGOPTIONS = savedOptions;
    setHostedEnv(savedHosted);
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.end();
    setupTokenUseStore.dir = savedMarkerDir;
    await rm(volume, { recursive: true, force: true });
  });

  function setHostedEnv(values: Record<string, string | undefined>) {
    for (const key of HOSTED_KEYS) {
      const value = values[key];
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
  async function freshInstall(values: Record<string, string | undefined> = {}) {
    await admin.query(`TRUNCATE ${TABLES.map((table) => `"${schema}".${table}`).join(', ')}`);
    await rm(setupTokenUseStore.dir, { recursive: true, force: true });
    setHostedEnv(values);
  }
  let people = 0;
  /** A new workspace through the real signup route; its owner and org. */
  async function signup(extra: Record<string, unknown> = {}) {
    people += 1;
    const res = await app.request('/api/auth/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: `Owner ${people}`, email: `owner-${people}-${schema}@defty-search.test`,
        password: 'correct-horse-battery-staple', org_name: `Workspace ${people}`, ...extra,
      }),
    });
    const text = await res.text();
    assert.equal(res.status, 201, text);
    const json = JSON.parse(text) as { user: { id: string }; org: { id: string } };
    return { ownerId: json.user.id, orgId: json.org.id };
  }
  const q = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    (await admin.query<T>(sql, params)).rows;
  const deftyUserId = async () => (await q<{ id: string }>(`SELECT id FROM "${schema}".users WHERE email = $1`, [DEFTY_EMAIL]))[0]?.id;
  const deftyRows = (orgId: string) => q(`SELECT * FROM "${schema}".agent_employees WHERE org_id = $1 AND slug = $2`, [orgId, DEFTY_SYSTEM_EMPLOYEE_SLUG]);
  /** The ids of the people and agents `userId` finds by typing `query` after "@". */
  async function found(orgId: string, userId: string, query: string) {
    const items = await searchNativeMentions({ orgId, userId }, query) as Found[];
    return items.filter((item) => item.ref.resource_type === 'person').map((item) => item.ref.resource_id);
  }
  async function addPerson(orgId: string, role: 'admin' | 'member' | 'guest', kind: 'human' | 'agent' = 'human', name?: string) {
    const id = randomUUID();
    await admin.query(`INSERT INTO "${schema}".users (id, name, email, kind, is_agent, email_verified) VALUES ($1, $2, $3, $4, $5, true)`,
      [id, name ?? `${role} ${id.slice(0, 6)}`, `${id}@defty-search.test`, kind, kind === 'agent']);
    await admin.query(`INSERT INTO "${schema}".org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)`,
      [randomUUID(), orgId, id, role]);
    return id;
  }
  async function addEmployee(orgId: string, userId: string, ownerId: string, flags: { is_active: boolean; is_deleted: boolean }) {
    await admin.query(`INSERT INTO "${schema}".agent_employees (id, org_id, user_id, name, slug, role, system_prompt, created_by, is_active, is_deleted)
      VALUES ($1, $2, $3, 'agent', $4, 'engineering_lead', 'prompt', $5, $6, $7)`,
    [randomUUID(), orgId, userId, `agent-${userId.slice(0, 8)}`, ownerId, flags.is_active, flags.is_deleted]);
  }
  /** The startup backfill (ensure-defty-membership.ts); the number of rows it made. */
  async function backfill(): Promise<number> {
    const run = membership.backfillDeftyEmployeeRows;
    assert.equal(typeof run, 'function', 'the startup backfill exists');
    return (run as () => Promise<number>)();
  }

  await t.test('first-run setup (self-hosted): the owner and an admin find Defty by typing "Def"', async () => {
    await freshInstall({});
    const { ownerId, orgId } = await signup();
    const defty = await deftyUserId();
    assert.ok(defty, 'signup makes the Defty user');
    assert.ok((await found(orgId, ownerId, 'Def')).includes(defty!), 'the owner finds Defty');
    const adminId = await addPerson(orgId, 'admin');
    assert.ok((await found(orgId, adminId, 'def')).includes(defty!), 'an admin finds Defty');
    const items = await searchNativeMentions({ orgId, userId: ownerId }, 'Def') as Found[];
    assert.equal(items.find((item) => item.ref.resource_id === defty)?.group, 'Agents');
    assert.equal((await deftyRows(orgId)).length, 1, 'exactly one Defty employee row');
  });

  await t.test('hosted sign-up through the setup link: the owner finds Defty by typing "Def"', async () => {
    await freshInstall({ DEFT_HOSTED: 'true', DEFT_SETUP_TOKEN_SHA256: HASH, DEFT_SETUP_TOKEN_EXPIRES_AT: new Date(Date.now() + 3_600_000).toISOString() });
    const { ownerId, orgId } = await signup({ setup_token: TOKEN });
    const defty = await deftyUserId();
    assert.ok(defty);
    assert.ok((await found(orgId, ownerId, 'Def')).includes(defty!), 'the hosted owner finds Defty');
    setHostedEnv({});
  });

  await t.test('backfill: a workspace without the row gets it; a second run changes nothing', async () => {
    await freshInstall({});
    const { ownerId, orgId } = await signup();
    // A workspace made before signup made the row.
    await admin.query(`DELETE FROM "${schema}".agent_employees WHERE org_id = $1`, [orgId]);
    const defty = (await deftyUserId())!;
    assert.equal((await found(orgId, ownerId, 'Def')).includes(defty), false, 'without the row Defty is not found');

    assert.equal(await backfill(), 1, 'the backfill makes one row');
    assert.ok((await found(orgId, ownerId, 'Def')).includes(defty), 'after the backfill Defty is found');
    const before = await deftyRows(orgId);
    assert.equal(before.length, 1);

    assert.equal(await backfill(), 0, 'a second run makes nothing');
    assert.deepEqual(await deftyRows(orgId), before, 'and changes nothing');
  });

  await t.test('backfill: a Defty that was turned off stays off and is not found', async () => {
    await freshInstall({});
    const { ownerId, orgId } = await signup();
    const defty = (await deftyUserId())!;
    await backfill();
    await admin.query(`UPDATE "${schema}".agent_employees SET is_active = false WHERE org_id = $1 AND slug = $2`, [orgId, DEFTY_SYSTEM_EMPLOYEE_SLUG]);
    const off = await deftyRows(orgId);
    assert.equal(off.length, 1);
    assert.equal((await found(orgId, ownerId, 'Def')).includes(defty), false, 'a Defty turned off is not found');

    assert.equal(await backfill(), 0, 'the backfill makes nothing');
    assert.deepEqual(await deftyRows(orgId), off, 'and does not turn it back on');
    assert.equal((await found(orgId, ownerId, 'Def')).includes(defty), false);
  });

  await t.test('backfill: a Defty removed from the workspace is not given a row', async () => {
    await freshInstall({});
    const { ownerId, orgId } = await signup();
    const defty = (await deftyUserId())!;
    await admin.query(`DELETE FROM "${schema}".agent_employees WHERE org_id = $1`, [orgId]);
    await admin.query(`UPDATE "${schema}".org_members SET is_active = false WHERE org_id = $1 AND user_id = $2`, [orgId, defty]);

    assert.equal(await backfill(), 0, 'nothing is made for a Defty no longer in the workspace');
    assert.equal((await deftyRows(orgId)).length, 0);
    const [member] = await q<{ is_active: boolean }>(`SELECT is_active FROM "${schema}".org_members WHERE org_id = $1 AND user_id = $2`, [orgId, defty]);
    assert.equal(member?.is_active, false, 'its membership stays off');
    assert.equal((await found(orgId, ownerId, 'Def')).includes(defty), false);
  });

  await t.test('other agents and guests are listed as before', async () => {
    await freshInstall({});
    const { ownerId, orgId } = await signup();
    const defty = (await deftyUserId())!;

    // Other agents still need an active employee row that is not deleted.
    const active = await addPerson(orgId, 'member', 'agent', 'Defender active');
    await addEmployee(orgId, active, ownerId, { is_active: true, is_deleted: false });
    const off = await addPerson(orgId, 'member', 'agent', 'Defender off');
    await addEmployee(orgId, off, ownerId, { is_active: false, is_deleted: false });
    const deleted = await addPerson(orgId, 'member', 'agent', 'Defender deleted');
    await addEmployee(orgId, deleted, ownerId, { is_active: true, is_deleted: true });
    await addPerson(orgId, 'member', 'agent', 'Defender rowless');
    assert.deepEqual((await found(orgId, ownerId, 'Defender')).sort(), [active].sort(),
      'only the active, undeleted agent is listed');

    // A guest sees only the people they share a chat with: Defty is in no chat with them.
    const guest = await addPerson(orgId, 'guest', 'human', 'Visitor');
    assert.deepEqual(await found(orgId, guest, 'Def'), [], 'a guest in no chat with Defty finds nothing');
    const room = randomUUID();
    await admin.query(`INSERT INTO "${schema}".spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'launch', 'public', $3)`, [room, orgId, ownerId]);
    await admin.query(`INSERT INTO "${schema}".space_members (id, space_id, user_id) VALUES ($1, $2, $3), ($4, $2, $5)`,
      [randomUUID(), room, guest, randomUUID(), defty]);
    assert.deepEqual(await found(orgId, guest, 'Def'), [defty], 'a guest who shares a chat with Defty finds it, as for any person');
  });
});
