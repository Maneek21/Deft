/**
 * W1-NOTIF-002: generate a fresh digest for its recipient's current wiki audience.
 * Uses real SQL and the real generator; only model/config boundaries are mocked.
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
import { processTestDatabaseUrl } from './fixtures/safe-test-database-target.js';

type DigestData = { decisions: Array<{ decision: string; by: string | null }> };
type Mode = 'ai' | 'throw' | 'empty';
let mode: Mode = 'ai';
const calls: DigestData[] = [];
const sentinel = 'TEST-WEEKLY-DECISIONS:';
const config = { weeklyDigestFixture: true };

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
} });

const { generateWeeklyDigest } = await import('../src/services/weekly-digest.js');
const { closeDb } = await import('../src/lib/db.js');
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

  check('ordinary author branch keeps an owned space decision without joining', async (f) => {
    const own = await page(f, 'OWNED-SPACE', { scope: 'space', space: f.room, user: f.owner });
    await digest(f, f.owner, [own.title]);
  });

  check('ordinary membership branch applies even to a user-scoped page linked to that room', async (f) => {
    await join(f, f.admin);
    const shared = await page(f, 'ROOM-LINKED-USER', { scope: 'user', space: f.room });
    await digest(f, f.admin, [shared.title]);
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

  check('direct guest recipient follows the existing wiki org, personal and membership branches', async (f) => {
    await join(f, f.guest);
    const org = await page(f, 'GUEST-ORG');
    const own = await page(f, 'GUEST-OWN', { scope: 'user', user: f.guest });
    const room = await page(f, 'GUEST-ROOM', { scope: 'space', space: f.room });
    await page(f, 'GUEST-PRIVATE-OTHER', { scope: 'user', user: f.owner });
    await digest(f, f.guest, [org.title, own.title, room.title]);
  });

  for (const createdVia of ['email_knowledge_auto', 'app_integration_capture', 'app_integration_transfer']) {
    check(`${createdVia}: destination removal overrides retained author ownership`, async (f) => {
      await join(f, f.owner);
      const routed = await page(f, 'ROUTED', { scope: 'space', user: f.owner, space: f.room, createdVia });
      await digest(f, f.owner, [routed.title]);
      await f.c.query('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [f.room, f.owner]);
      await digest(f, f.owner, []);
    });
  }
}
