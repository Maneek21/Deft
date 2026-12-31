/**
 * W1-NOTIF-002: generate a fresh digest for its recipient's current wiki audience.
 * Uses real SQL, generator and worker; model/config and socket delivery are mocked.
 * Worker org discovery is scoped to fixture orgs so canonical CI seeds are untouched.
 * Existing stored digests and worker scheduling are deliberately out of scope.
 *
 * With DATABASE_URL and DEFT_TEST_DATABASE_URL set to the disposable database:
 * pnpm --filter @deft/api exec tsx --experimental-test-module-mocks --test \
 *   --test-concurrency=1 --test-force-exit test/weekly-digest-wiki-visibility-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, mock, test } from 'node:test';
import pg from 'pg';
import { inArray } from 'drizzle-orm';
import { orgs } from '@deft/db/schema';
import { processTestDatabaseUrl } from './fixtures/safe-test-database-target.js';

type DigestData = { decisions: Array<{ decision: string; by: string | null }> };
type Mode = 'ai' | 'throw' | 'empty';
let mode: Mode = 'ai';
const calls: DigestData[] = [];
const sentinel = 'TEST-WEEKLY-DECISIONS:';
const config = { weeklyDigestFixture: true };
type DeliveredNotification = { metadata: { digest_full: string } };
const deliveries: Array<{ orgId: string; userId: string; event: string; notification: DeliveredNotification }> = [];
mock.module(new URL('../src/socket.ts', import.meta.url).href, { namedExports: {
  emitToUser: (orgId: string, userId: string, event: string, notification: DeliveredNotification) => {
    // Its Inbox entry has a live event of its own.
    if (!event.startsWith('attention:')) deliveries.push({ orgId, userId, event, notification });
  },
  getIO: () => null,
} });

const actualLlm = await import('../src/lib/llm.js');
mock.module(new URL('../src/lib/llm.ts', import.meta.url).href, { namedExports: {
  ...actualLlm,
  llm: async (params: { orgConfig: unknown; messages: Array<{ content: string }> }) => {
    assert.equal(params.orgConfig, config, 'the generator uses the mocked org config');
    const content = params.messages[0]!.content;
    const data = JSON.parse(content.slice(content.indexOf('{'))) as DigestData;
    calls.push(data);
    if (mode === 'throw') throw new Error('deliberate offline model');
    return { text: mode === 'empty' ? '' : sentinel + JSON.stringify(data.decisions.map((d) => d.decision)) };
  },
} });
const actualConfig = await import('../src/lib/org-ai-config.js');
mock.module(new URL('../src/lib/org-ai-config.ts', import.meta.url).href, { namedExports: {
  ...actualConfig,
  getOrgAIConfig: async () => config,
  hasAnyAIProvider: async () => true,
} });

const { generateWeeklyDigest } = await import('../src/services/weekly-digest.js');
const { handleWeeklyDigest } = await import('../src/workers/handlers/weekly-digest.js');
const { closeDb, db } = await import('../src/lib/db.js');
after(closeDb);

type Fixture = {
  c: pg.Client; org: string; otherOrg: string; owner: string; admin: string;
  author: string; guest: string; room: string; foreignRoom: string;
};
type Page = {
  scope?: 'user' | 'space' | 'org'; user?: string | null; space?: string | null;
  org?: string; deleted?: boolean; type?: string; createdVia?: string | null; old?: boolean;
};

async function withFixture(run: (f: Fixture) => Promise<void>) {
  assert.ok(processTestDatabaseUrl(), 'matching explicit disposable database required');
  const c = new pg.Client({ connectionString: process.env.DEFT_TEST_DATABASE_URL });
  await c.connect();
  const f: Fixture = {
    c, org: randomUUID(), otherOrg: randomUUID(), owner: randomUUID(), admin: randomUUID(),
    author: randomUUID(), guest: randomUUID(), room: randomUUID(), foreignRoom: randomUUID(),
  };
  try {
    for (const org of [f.org, f.otherOrg]) {
      await c.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1)', [org]);
    }
    for (const [id, role] of [[f.owner, 'owner'], [f.admin, 'admin'], [f.author, 'member'], [f.guest, 'guest']]) {
      await c.query("INSERT INTO users(id,email,name) VALUES($1,$1||'@digest.test',$2)", [id, `Digest ${role}`]);
      await c.query('INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,true)',
        [randomUUID(), f.org, id, role]);
    }
    for (const [id, org] of [[f.room, f.org], [f.foreignRoom, f.otherOrg]]) {
      await c.query("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$1,'private',$3)", [id, org, f.author]);
    }
    calls.length = 0;
    await run(f);
  } finally {
    // Only this fixture's rows, including when a red assertion interrupts the test.
    try {
      await c.query('DELETE FROM notifications WHERE org_id = ANY($1::text[])', [[f.org, f.otherOrg]]);
      await c.query('DELETE FROM manager_settings WHERE org_id = ANY($1::text[])', [[f.org, f.otherOrg]]);
      await c.query('DELETE FROM wiki_pages WHERE org_id = ANY($1::text[])', [[f.org, f.otherOrg]]);
      await c.query('DELETE FROM space_members WHERE space_id = ANY($1::text[])', [[f.room, f.foreignRoom]]);
      await c.query('DELETE FROM spaces WHERE id = ANY($1::text[])', [[f.room, f.foreignRoom]]);
      await c.query('DELETE FROM org_members WHERE org_id = ANY($1::text[])', [[f.org, f.otherOrg]]);
      await c.query('DELETE FROM orgs WHERE id = ANY($1::text[])', [[f.org, f.otherOrg]]);
      await c.query('DELETE FROM users WHERE id = ANY($1::text[])', [[f.owner, f.admin, f.author, f.guest]]);
    } finally { await c.end(); }
  }
}

async function page(f: Fixture, label: string, shape: Page = {}) {
  const id = randomUUID();
  const title = `${label}-${id}`;
  await f.c.query(
    `INSERT INTO wiki_pages(id,org_id,title,slug,content,type,scope,user_id,space_id,is_deleted,created_via,created_at)
     VALUES($1,$2,$3,$1,'fixture content',$4,$5,$6,$7,$8,$9,$10)`,
    [id, shape.org ?? f.org, title, shape.type ?? 'decision', shape.scope ?? 'org',
      shape.user === undefined ? f.author : shape.user, shape.space ?? null, shape.deleted ?? false,
      shape.createdVia ?? null, new Date(Date.now() - (shape.old ? 14 : 1) * 24 * 60 * 60 * 1000)],
  );
  return { id, title };
}

async function join(f: Fixture, user: string, room = f.room) {
  await f.c.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room, user]);
}

// CI has canonical orgs. Scope only the worker's org discovery to these fixtures;
// all recipient reads, digest generation and writes still execute against SQL.
async function runWorker(f: Fixture, id = randomUUID(), attempts = [1]) {
  const select = db.select.bind(db);
  const stub = mock.method(db, 'select', ((...args: any[]) => {
    const query = (select as any)(...args);
    const from = query.from.bind(query);
    query.from = (table: unknown) => {
      const rows = from(table);
      return table === orgs ? rows.where(inArray(orgs.id, [f.org, f.otherOrg])) : rows;
    };
    return query;
  }) as typeof db.select);
  try {
    await Promise.all(attempts.map((attempt) => handleWeeklyDigest({ id, name: 'weekly-digest', data: {}, attempts: attempt })));
  } finally { stub.mock.restore(); }
}

test('overlapping retries deliver once per manager and workspace, including anyone missed the first time', async () => {
  await withFixture(async (f) => {
    const run = randomUUID();
    await f.c.query("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'owner',true)",
      [randomUUID(), f.otherOrg, f.owner]);
    await f.c.query('UPDATE org_members SET is_active=false WHERE org_id=$1 AND user_id=$2', [f.org, f.admin]);
    deliveries.length = 0;
    await runWorker(f, run);
    assert.equal(deliveries.length, 2);
    await f.c.query('UPDATE org_members SET is_active=true WHERE org_id=$1 AND user_id=$2', [f.org, f.admin]);
    await runWorker(f, run, [2, 3]);
    const recipients = async () => (await f.c.query(
      'SELECT org_id, user_id FROM notifications WHERE org_id = ANY($1::text[])', [[f.org, f.otherOrg]],
    )).rows.map((row) => [row.org_id, row.user_id]).sort();
    const expected = [[f.org, f.owner], [f.otherOrg, f.owner], [f.org, f.admin]].sort();
    assert.deepEqual(await recipients(), expected);
    assert.deepEqual(deliveries.map((d) => [d.orgId, d.userId]).sort(), expected);
    await runWorker(f);
    assert.deepEqual(await recipients(), [...expected, ...expected].sort());
  });
});

test('a repeated run writes no digest again and only completes a missing Inbox entry', async () => {
  await withFixture(async (f) => {
    const run = randomUUID();
    await runWorker(f, run);
    const [written, told] = [calls.length, deliveries.length];
    assert.ok(written > 0);
    await f.c.query('DELETE FROM attention_items WHERE org_id=$1 AND user_id=$2', [f.org, f.owner]);
    await runWorker(f, run, [2]);
    assert.deepEqual([calls.length, deliveries.length], [written, told]);
    const entries = await f.c.query('SELECT user_id FROM attention_items WHERE org_id=$1 ORDER BY user_id', [f.org]);
    assert.deepEqual(entries.rows.map((row) => row.user_id), [f.owner, f.admin].sort());
  });
});

async function digest(f: Fixture, recipient: string, expected: string[]) {
  const before = calls.length;
  const output = await generateWeeklyDigest(recipient, f.org);
  assert.equal(calls.length, before + 1, 'real generator reached the mocked model exactly once');
  const inputTitles = calls[before]!.decisions.map((d) => d.decision).sort();
  // Check delivered output first so fallback leakage is demonstrated independently
  // of the model-input assertion. Fixtures stay below the fallback's five-title cap.
  const delivered = mode === 'ai'
    ? (() => { assert.ok(output.startsWith(sentinel), 'the AI sentinel was returned'); return JSON.parse(output.slice(sentinel.length)) as string[]; })()
    : output.split('\n').filter((line) => /^- .* \(by /.test(line)).map((line) => line.slice(2, line.lastIndexOf(' (by ')));
  if (mode !== 'ai') assert.ok(output.startsWith('## Weekly Digest'), 'real deterministic fallback was returned');
  assert.deepEqual(delivered.sort(), [...expected].sort(), `${mode}: delivered decisions match this recipient's current audience`);
  assert.deepEqual(inputTitles, [...expected].sort(), `${mode}: private decisions never enter AI digestData`);
}

for (const path of ['ai', 'throw', 'empty'] as const) {
  const check = (name: string, run: (f: Fixture) => Promise<void>) =>
    test(`W1-NOTIF-002 ${path}: ${name}`, { concurrency: false }, async () => {
      mode = path;
      await withFixture(run);
    });

  check('nonowner admin cannot read another user\'s private decision', async (f) => {
    await page(f, 'PRIVATE-OWNER', { scope: 'user', user: f.owner });
    const org = await page(f, 'ORG');
    await digest(f, f.admin, [org.title]);
  });

  check('owner recipient keeps their own private decision', async (f) => {
    const own = await page(f, 'PRIVATE-OWNER', { scope: 'user', user: f.owner });
    const org = await page(f, 'ORG');
    await digest(f, f.owner, [own.title, org.title]);
  });

  check('joined admin receives a space decision', async (f) => {
    await join(f, f.admin);
    const shared = await page(f, 'SPACE', { scope: 'space', space: f.room });
    const org = await page(f, 'ORG');
    await digest(f, f.admin, [shared.title, org.title]);
  });

  check('unjoined owner cannot read another author\'s space decision', async (f) => {
    await page(f, 'UNJOINED-SPACE', { scope: 'space', space: f.room });
    const org = await page(f, 'ORG');
    await digest(f, f.owner, [org.title]);
  });

  // A space page belongs to its space: its author reads it as a member, and
  // not from outside the space (lib/wiki-visibility.ts).
  check('an author outside the space does not get their own space decision', async (f) => {
    await page(f, 'OWNED-SPACE', { scope: 'space', space: f.room, user: f.owner });
    await digest(f, f.owner, []);
  });

  check('an author in the space gets their own space decision', async (f) => {
    await join(f, f.owner);
    const own = await page(f, 'OWNED-SPACE', { scope: 'space', space: f.room, user: f.owner });
    await digest(f, f.owner, [own.title]);
  });

  check('a room member does not receive another author\'s private decision still linked to the room', async (f) => {
    await join(f, f.admin);
    await page(f, 'ROOM-LINKED-USER', { scope: 'user', space: f.room });
    await digest(f, f.admin, []);
  });

  check('fresh generation rechecks scope narrowed from org to user', async (f) => {
    const narrowed = await page(f, 'NARROWED', { user: f.owner });
    await digest(f, f.admin, [narrowed.title]);
    await f.c.query("UPDATE wiki_pages SET scope='user',updated_at=NOW() WHERE id=$1", [narrowed.id]);
    await digest(f, f.admin, []);
  });

  check('deleted, foreign-org, old and nondecision pages are excluded; agent-authored org decision stays', async (f) => {
    await page(f, 'DELETED', { deleted: true });
    await page(f, 'FOREIGN', { org: f.otherOrg });
    await page(f, 'OLD', { old: true });
    await page(f, 'FACT', { type: 'fact' });
    const org = await page(f, 'AGENT-ORG', { user: null });
    await digest(f, f.admin, [org.title]);
  });

  check('membership in a foreign-org room cannot reveal a local page linked to it', async (f) => {
    await join(f, f.admin, f.foreignRoom);
    await page(f, 'FOREIGN-ROOM', { scope: 'space', space: f.foreignRoom });
    await digest(f, f.admin, []);
  });

  check('direct guest recipient gets company decisions only from their rooms, plus personal and room ones', async (f) => {
    await join(f, f.guest);
    // A company decision from outside the guest's rooms is not theirs to read.
    await page(f, 'GUEST-ORG-ELSEWHERE');
    const orgFromRoom = await page(f, 'GUEST-ORG-ROOM', { space: f.room });
    const own = await page(f, 'GUEST-OWN', { scope: 'user', user: f.guest });
    const room = await page(f, 'GUEST-ROOM', { scope: 'space', space: f.room });
    await page(f, 'GUEST-PRIVATE-OTHER', { scope: 'user', user: f.owner });
    await digest(f, f.guest, [orgFromRoom.title, own.title, room.title]);
  });

  check('invisible newest decisions cannot consume the ten-row SQL limit', async (f) => {
    const visible = await page(f, 'OLDER-VISIBLE');
    await f.c.query("UPDATE wiki_pages SET created_at=NOW()-INTERVAL '2 days' WHERE id=$1", [visible.id]);
    for (let i = 0; i < 12; i++) await page(f, 'NEWER-PRIVATE', { scope: 'user', user: f.owner });
    await digest(f, f.admin, [visible.title]);
  });

  check('ordinary room membership removal is rechecked for the next recipient generation', async (f) => {
    await join(f, f.admin);
    const shared = await page(f, 'REMOVED-ROOM', { scope: 'space', space: f.room });
    await digest(f, f.admin, [shared.title]);
    await f.c.query('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [f.room, f.admin]);
    await digest(f, f.admin, []);
  });

  check('worker persists and emits a separate audience for each active enabled manager', async (f) => {
    await join(f, f.admin);
    const owner = await page(f, 'OWNER-ONLY', { scope: 'user', user: f.owner });
    const admin = await page(f, 'ADMIN-ROOM', { scope: 'space', space: f.room });
    const common = await page(f, 'COMMON');
    // Foreign manager, inactive local admin, guest and opted-out owner must get no local digest.
    await f.c.query('INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,\'admin\',true)',
      [randomUUID(), f.otherOrg, f.guest]);
    await f.c.query("UPDATE org_members SET role='admin',is_active=false WHERE org_id=$1 AND user_id=$2", [f.org, f.author]);
    deliveries.length = 0;
    await runWorker(f);
    const rows = await f.c.query("SELECT user_id,body,metadata FROM notifications WHERE org_id=$1 AND title='Weekly Team Digest'", [f.org]);
    assert.deepEqual(rows.rows.map((r) => r.user_id).sort(), [f.owner, f.admin].sort());
    for (const [user, allowed, forbidden] of [[f.owner, owner.title, admin.title], [f.admin, admin.title, owner.title]]) {
      const row = rows.rows.find((r) => r.user_id === user)!;
      for (const text of [row.body, row.metadata.digest_full]) {
        assert.ok(text.includes(allowed), 'recipient-specific decision delivered');
        assert.ok(text.includes(common.title), 'org decision delivered');
        assert.ok(!text.includes(forbidden), 'other recipient decision excluded');
      }
      const emitted = deliveries.filter((d) => d.orgId === f.org && d.userId === user);
      assert.equal(emitted.length, 1);
      assert.equal(emitted[0]!.event, 'notification:new');
      assert.equal(emitted[0]!.notification.metadata.digest_full, row.metadata.digest_full);
    }
    assert.equal(calls.length, 3, 'two local managers and one foreign manager generated independently');
    assert.deepEqual(calls.map((call) => call.decisions.map((d) => d.decision).sort().join('|')).sort(),
      ['', [owner.title, common.title].sort().join('|'), [admin.title, common.title].sort().join('|')].sort(),
      'worker AI prompts contain exactly each audience, including the empty foreign audience');
    const foreign = deliveries.filter((d) => d.orgId === f.otherOrg);
    assert.equal(foreign.length, 1);
    assert.equal(foreign[0]!.userId, f.guest);
    for (const title of [owner.title, admin.title, common.title]) {
      assert.ok(!foreign[0]!.notification.metadata.digest_full.includes(title), 'foreign digest contains no local decisions');
    }
    await f.c.query('INSERT INTO manager_settings(id,org_id,user_id,weekly_digest_enabled) VALUES($1,$2,$3,false)', [randomUUID(), f.org, f.owner]);
    await f.c.query("UPDATE org_members SET is_active=false WHERE org_id=$1 AND user_id=$2", [f.org, f.admin]);
    await f.c.query('DELETE FROM notifications WHERE org_id = ANY($1::text[])', [[f.org, f.otherOrg]]);
    deliveries.length = 0;
    await runWorker(f);
    assert.equal(deliveries.filter((d) => d.orgId === f.org).length, 0, 'opted-out and inactive managers get no delivery');
  });

  for (const createdVia of ['email_knowledge_auto', 'app_integration_capture', 'app_integration_transfer']) {
    check(`${createdVia}: archived destination and inactive org membership deny retained author`, async (f) => {
      await join(f, f.owner);
      const routed = await page(f, 'ROUTED-BOUNDARY', { scope: 'space', user: f.owner, space: f.room, createdVia });
      await digest(f, f.owner, [routed.title]);
      await f.c.query('UPDATE spaces SET is_archived=true WHERE id=$1', [f.room]);
      await digest(f, f.owner, []);
      await f.c.query('UPDATE spaces SET is_archived=false WHERE id=$1', [f.room]);
      await f.c.query('UPDATE org_members SET is_active=false WHERE org_id=$1 AND user_id=$2', [f.org, f.owner]);
      await digest(f, f.owner, []);
    });
    check(`${createdVia}: destination removal overrides retained author ownership`, async (f) => {
      await join(f, f.owner);
      const routed = await page(f, 'ROUTED', { scope: 'space', user: f.owner, space: f.room, createdVia });
      await digest(f, f.owner, [routed.title]);
      await f.c.query('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [f.room, f.owner]);
      await digest(f, f.owner, []);
    });
  }
}
