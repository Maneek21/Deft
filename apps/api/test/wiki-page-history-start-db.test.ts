// The history of a page starts with the first version its present readers could
// read. The entry in wiki_ops_log names it; upgrade 171.4 adds missing starting
// entries, and without one the history starts at the present version. A page
// made for the workspace has its whole history.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test, { after, before } from 'node:test';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import pg from 'pg';
import { upgradeManifest } from '../../../packages/db/upgrades/manifest.ts';
import { closeDb, db } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set matching DATABASE_URL and DEFT_TEST_DATABASE_URL to a disposable test database';
const orgId = randomUUID();
const otherOrg = randomUUID();
const room = randomUUID();
/** A room everyone reads, and the message there that the agent answers. */
const hall = { room: randomUUID(), message: randomUUID() };
/** A private room with the owner in it too, and the message there that Defty made a proposal from. */
const desk = { room: randomUUID(), message: randomUUID() };
const ana = randomUUID();
const ben = randomUUID();
/** A member of the workspace who is not in the room, a guest who is, and an owner who is not. */
const cleo = randomUUID();
const gus = randomUUID();
const olga = randomUUID();
/** An admin who is in the room. */
const ada = randomUUID();
const roles = new Map([[ana, 'member'], [ben, 'member'], [cleo, 'member'], [gus, 'guest'], [olga, 'owner'], [ada, 'admin']]);
const scout = { employee: randomUUID(), user: randomUUID(), slug: `scout-${randomUUID()}` };
let client: pg.Client;
let seeded = false;
let routes: Hono;
const q = (text: string, values: unknown[] = []) => client.query(text, values);

async function call(user: string, method: string, path: string, body?: unknown) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: user, org_id: orgId, role: roles.get(user), email: `${user}@example.test` } as any);
    await next();
  });
  app.route('/', routes);
  const response = await app.request(path, { method, ...(body === undefined ? {} : {
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }) });
  const text = await response.text();
  return { status: response.status, body: (text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : text) as any };
}

/** Day `n` of a page: version n was replaced on day n, and the page is at version 5 since day 4. */
const day = (n: number, ms = 0) => new Date(Date.UTC(2026, 9, 1) + n * 86_400_000 + ms).toISOString().replace('Z', '');
/** Day `n`, a millisecond later for each one made: the lists hold the newest hundred, and those of one time come in any order. */
let made = 0;
const next = (n: number) => day(n, ++made);

type Page = { id: string; slug: string };
type Log = { operation?: string; details: unknown; day: number };
type Opened = {
  action?: string; guard?: number; day: number; promoted?: boolean;
  /** When the action says it was done, by the clock of the app; its day when left out. */
  executed?: number;
  receipts?: Array<{ day: number; decision?: string; signature?: string; failed?: boolean }>;
};
type Seed = {
  row?: Record<string, unknown>; kept?: number[]; log?: Log[]; opened?: Opened[]; cited?: string;
  /** Versions a reader sees, newest first: without the upgrade, and after it. */
  rule: number[]; upgraded?: number[];
  /** The entry the upgrade adds; none when left out. */
  entry?: { version: number; day: number };
};
const everything = [4, 3, 2, 1];
const roomPage = { user_id: ana, origin_space_id: room, created_via: 'space_knowledge_panel' };
const roomKept = [1, 3, 4];
const created = (scope: string, operation = 'create') => ({ operation, details: { title: 'Office hours', type: 'fact', scope }, day: 0 });
/** The two forms of an entry: of a page update by an agent, and a starting entry. */
const update = (fields: string[], version: unknown, at = Number(version) - 1) => ({
  operation: 'update', day: at,
  details: { changed_fields: fields, previous_version: 1, version, source_message_id: null, source_space_id: null, action_id: null, capture_reason: null },
});
const start = (version: number) => ({ operation: 'update', day: version - 1, details: { changed_fields: ['scope', 'space_id'], previous_version: version - 1, version } });
const both = ['scope', 'space_id'];
const present = { version: 5, day: 4 };
const done = (at: number) => [{ day: at }];

const cases: Record<string, Seed> = {
  // No starting entry, and nothing names the first version: the present one.
  'a page from a channel panel': { row: roomPage, kept: roomKept, rule: [], entry: present },
  'a page that still names its room': { row: { ...roomPage, space_id: room }, kept: roomKept, rule: [], entry: present },
  'a page a person made in a room': { row: { ...roomPage, created_via: null }, kept: roomKept, rule: [], entry: present },
  'an agent memory': { row: { created_via: 'hermes_memory_sync' }, kept: roomKept, rule: [], entry: present },
  'a page an agent made for a room': { row: { created_via: 'wiki_create', user_id: 'scout', origin_space_id: room }, kept: roomKept, rule: [], entry: present },
  'an own page': { row: { created_via: 'manual', user_id: ana }, kept: roomKept, log: [created('user')], rule: [], entry: present },
  'an own page of a connected assistant': { row: { user_id: ana }, kept: roomKept, log: [created('user', 'human_mcp_upsert_create')], rule: [], entry: present },
  'a page with a knowledge entry as its source': { row: { created_via: 'manual' }, cited: 'knowledge_entry', kept: roomKept, rule: [], entry: present },
  'a page with only its action': { row: {}, kept: roomKept, opened: [{ day: 2 }], rule: [], entry: present },
  'a page with an entry of another room only': { row: roomPage, kept: roomKept, log: [update(['space_id'], 2)], rule: [], entry: present },
  'a deleted page': { row: { ...roomPage, is_deleted: true }, kept: roomKept, rule: [], entry: present },
  'a page last changed by a clock behind the database': { row: { ...roomPage, updated_at: day(3.8) }, kept: roomKept, rule: [], entry: present },
  // No starting entry, and the action names the version or the time.
  'an approval that names the version': { row: roomPage, kept: roomKept, opened: [{ guard: 2, day: 2 }], rule: [], upgraded: [4, 3], entry: { version: 3, day: 3 } },
  'an approval that names the version, the next kept one later': { row: roomPage, kept: [1, 4], opened: [{ guard: 2, day: 2 }], rule: [], upgraded: [4], entry: { version: 3, day: 4 } },
  'an approval that names the last version': { row: roomPage, kept: [1], opened: [{ guard: 4, day: 4 }], rule: [], entry: present },
  'an approval that names the version, with its receipt': { row: roomPage, kept: roomKept, opened: [{ guard: 2, day: 2, receipts: done(2) }], rule: [], upgraded: [4, 3], entry: { version: 3, day: 2 } },
  'a receipt': { row: roomPage, kept: roomKept, opened: [{ day: 2, receipts: [{ day: 2, decision: 'auto_executed' }] }], rule: [], upgraded: [4, 3], entry: { version: 3, day: 2 } },
  'two receipts': { row: roomPage, kept: roomKept, opened: [{ day: 2, receipts: [{ day: 2, decision: 'auto_executed' }, { day: 3 }] }], rule: [], upgraded: [4], entry: { version: 4, day: 3 } },
  'a receipt after the last kept version': { row: roomPage, kept: [1, 2], opened: [{ day: 4, receipts: done(4) }], rule: [], entry: present },
  'a receipt added by a migration': { row: roomPage, kept: roomKept, opened: [{ day: 2, receipts: [{ day: 1, signature: 'backfill' }] }], rule: [], entry: present },
  'a receipt of a failed attempt': { row: roomPage, kept: roomKept, opened: [{ day: 2, receipts: [{ day: 1, failed: true }] }], rule: [], entry: present },
  // An action newer than the last entry.
  'an approval that names a version after the last entry': { row: roomPage, kept: roomKept, log: [update(both, 3)], opened: [{ guard: 1, day: 1 }, { guard: 3, day: 3, receipts: done(3) }], rule: [], upgraded: [4], entry: { version: 4, day: 3 } },
  'a receipt after the last entry': { row: roomPage, kept: roomKept, log: [update(both, 3)], opened: [{ day: 3, receipts: done(3) }], rule: [], upgraded: [4], entry: { version: 4, day: 3 } },
  'an action after the last entry, no receipt': { row: roomPage, kept: roomKept, log: [update(both, 3)], opened: [{ day: 3 }], rule: [], entry: present },
  'an action after the last entry, its clock hours behind': { row: roomPage, kept: roomKept, log: [update(both, 3, 2.9)], opened: [{ day: 3, executed: 2.6 }], rule: [], entry: present },
  'an approval that names a version later than the present one': { row: roomPage, kept: roomKept, log: [update(both, 3)], opened: [{ guard: 40, day: 3 }], rule: [], entry: present },
  // The last entry is the newest: nothing to add.
  'an action long before the last entry, no receipt': { row: roomPage, kept: roomKept, log: [update(both, 4, 3.5)], opened: [{ day: 1 }], rule: [4] },
  'a receipt before the last entry': { row: roomPage, kept: roomKept, log: [update(both, 4, 2.5)], opened: [{ day: 2, receipts: done(2) }], rule: [4] },
  'an entry with a later version than the present one': { row: roomPage, kept: roomKept, log: [update(both, 40, 2)], opened: [{ guard: 1, day: 1 }], rule: [4, 3] },
  'a page back in its room': { row: { ...roomPage, scope: 'space', space_id: room }, kept: roomKept, log: [update(both, 4)], opened: [{ guard: 2, day: 2, receipts: done(2) }], rule: [4] },
  'a second entry': { row: roomPage, kept: roomKept, log: [update(both, 3), update(['scope'], 4)], opened: [{ day: 1, receipts: done(1) }], rule: [4] },
  'a starting entry': { row: roomPage, kept: roomKept, log: [start(3)], opened: [{ guard: 2, day: 2, receipts: done(2) }], rule: [4, 3] },
  'a starting entry, no approval': { row: roomPage, kept: roomKept, log: [start(3)], opened: [{ day: 2, receipts: [{ day: 2.1, decision: 'auto_executed' }] }], rule: [4, 3] },
  'an entry with a later version than the present one, and an action after it': { row: roomPage, kept: roomKept, log: [update(both, 40, 2)], opened: [{ day: 3 }], rule: [], entry: present },
  'the same, with its receipt': { row: roomPage, kept: roomKept, log: [update(both, 40, 2)], opened: [{ day: 3, receipts: done(3) }], rule: [], upgraded: [4], entry: { version: 4, day: 3 } },
  'an entry whose version is no number': { row: roomPage, kept: roomKept, log: [update(both, 'three', 2)], rule: [4, 3] },
  'an entry without a version': { row: roomPage, kept: roomKept, log: [update(both, null, 2)], rule: [4, 3] },
  'an entry without a version, nothing kept after it': { row: roomPage, kept: [1, 2], log: [update(both, null, 4)], rule: [] },
  // The whole history.
  'a room page': { row: { ...roomPage, scope: 'space', space_id: room }, log: [created('space')], rule: everything },
  'made for the workspace': { row: { created_via: 'manual' }, log: [created('org')], rule: everything },
  'made for the workspace, no log': { row: {}, rule: everything },
  'made for the workspace by an agent': { row: { created_via: 'wiki_create', user_id: 'scout', agent_employee_id: scout.employee, origin_space_id: room }, rule: everything },
  'made for the workspace from a note': { row: { user_id: ana }, opened: [{ action: 'note_to_wiki', day: 0 }], rule: everything },
  'made for the workspace from a note, with an origin room': { row: { user_id: ana, created_via: 'manual', origin_space_id: room }, opened: [{ action: 'note_to_wiki', day: 0 }], rule: everything },
  'made for the workspace out of a chat': { row: { created_via: 'memory_extract', space_id: room, origin_space_id: room }, cited: 'message', log: [created('org')], rule: everything },
  'made for the workspace by a connected assistant': { row: { created_via: 'human_mcp' }, log: [created('org', 'human_mcp_upsert_create')], rule: everything },
  'made for the workspace, with entries that are no objects': { row: { created_via: 'manual' }, log: [[], null, 'scope'].map((details) => ({ details, day: 2 })), rule: everything },
  'changed by an agent, the readers the same': { row: { created_via: 'manual' }, log: [update(['content'], 3)], opened: [{ guard: 2, day: 2, promoted: false, receipts: done(2) }], rule: everything },
};
const pages = new Map<string, Page>();

async function log(pageId: string, { operation = 'update', details, day: at }: Log) {
  await q(`INSERT INTO wiki_ops_log(id,org_id,operation,page_id,details,performed_by,created_at) VALUES($1,$2,$3,$4,$5::jsonb,'system',$6)`,
    [randomUUID(), orgId, operation, pageId, JSON.stringify(details), day(at)]);
}

async function seed({ row = {}, kept = everything, log: entries = [], opened = [], cited }: Seed): Promise<Page> {
  const id = randomUUID();
  const page = { id, slug: `history-start-${id}` };
  const values = { scope: 'org', space_id: null, origin_space_id: null, user_id: null, agent_employee_id: null, created_via: null, type: 'fact', is_deleted: false, updated_at: day(4), ...row } as Record<string, unknown>;
  if (values.user_id === 'scout') values.user_id = scout.user;
  await q(`INSERT INTO wiki_pages(id,org_id,slug,title,content,version,created_at,${Object.keys(values).join(',')})
    VALUES($1,$2,$3,'Office hours','Text 5.',5,$4,${Object.keys(values).map((_, i) => `$${i + 5}`).join(',')})`,
  [id, orgId, page.slug, day(0), ...Object.values(values)]);
  for (const version of kept) {
    await q(`INSERT INTO wiki_page_versions(id,page_id,version,title,content,created_at) VALUES($1,$2,$3,'Office hours',$4,$5)`,
      [randomUUID(), id, version, `Text ${version}.`, day(version)]);
  }
  if (cited) await q('INSERT INTO wiki_citations(id,org_id,page_id,source_type,source_id) VALUES($1,$2,$3,$4,$5)', [randomUUID(), orgId, id, cited, randomUUID()]);
  for (const entry of entries) await log(id, entry);
  for (const { action: name = 'memory_update', guard, day: at, executed = at, receipts = [], promoted = true } of opened) {
    const action = randomUUID();
    const params = name === 'note_to_wiki' ? { note_id: randomUUID() }
      : { slug: page.slug, patch: { scope: 'org' }, ...(guard ? { _approval_guard: { page_id: id, version: guard } } : {}) };
    const result = name === 'note_to_wiki' ? { wiki_page_id: id, slug: page.slug } : { slug: page.slug, updated: true, promoted };
    // Asked for two days before.
    await q(`INSERT INTO agent_actions(id,org_id,user_id,agent_employee_id,source,action,params,result,approval_tier,approval_status,created_at,executed_at)
      VALUES($1,$2,$3,$4,'mcp',$5,$6::jsonb,$7::jsonb,'full','approved',$8,$9)`,
    [action, orgId, scout.user, scout.employee, name, JSON.stringify(params), JSON.stringify(result), day(at - 2), day(executed)]);
    for (const { day: written, decision = 'approved', signature = 'signed', failed } of receipts) {
      await q(`INSERT INTO action_receipts(id,org_id,action_id,employee_id,proposer,decision,action_name,action_params_json,result_json,signature_hmac,created_at)
        VALUES($1,$2,$3,$4,'employee',$5,$6,'{}'::jsonb,$7::jsonb,$8,$9)`,
      [randomUUID(), orgId, action, scout.employee, decision, name, failed ? null : JSON.stringify(result), signature, day(written)]);
    }
  }
  return page;
}

/** Who opens the page: everyone in the workspace, a guest only one that came out of the room. */
const readers = ({ row = {} }: Seed) => row.scope === 'space' ? [ana, ben, gus]
  : [ana, ben, cleo, ...(row.origin_space_id === room ? [gus] : [])];

const versions = async (user: string, page: Page) => {
  const { status, body } = await call(user, 'GET', `/api/wiki/${page.slug}/history`);
  assert.equal(status, 200);
  return body.versions.map((v: any) => v.version) as number[];
};
const entriesOf = async (page: Page) => (await q(
  'SELECT operation, details, performed_by, created_at::text AS at, org_id FROM wiki_ops_log WHERE page_id=$1 ORDER BY created_at, id', [page.id])).rows;

async function upgrade() {
  const migration = upgradeManifest.migrations.find(({ version }) => version === '0.3.0-preview.171.4');
  assert.ok(migration, 'the upgrade is in the manifest');
  const text = readFileSync(new URL(`../../../packages/db/upgrades/${migration.file}`, import.meta.url), 'utf8');
  await q('BEGIN');
  try { await q(text); await q('COMMIT'); } catch (error) { await q('ROLLBACK'); throw error; }
}

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  for (const [id, name] of [[orgId, 'Page history'], [otherOrg, 'Another workspace']]) await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [id, name, `page-history-${id}`]);
  seeded = true;
  for (const [id, name, role] of [[ana, 'Ana', 'member'], [ben, 'Ben', 'member'], [cleo, 'Cleo', 'member'], [gus, 'Gus', 'guest'], [olga, 'Olga', 'owner'], [ada, 'Ada', 'admin']]) {
    await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)", [id, `${id}@example.test`, name]);
    await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,true)", [randomUUID(), orgId, id, role]);
  }
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'Office room','private',$3)", [room, orgId, ana]);
  for (const id of [ana, ben, gus, ada]) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room, id]);
  await q("INSERT INTO users(id,email,name,kind,is_agent,agent_employee_id) VALUES($1,$2,'Scout','agent',true,$3)", [scout.user, `${scout.user}@example.test`, scout.employee]);
  await q(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,trust_level,is_active,is_byoa,runtime_kind,created_by)
    VALUES($1,$2,$3,'Scout',$4,'custom','Made-up agent.','standard',true,true,'custom_mcp',$5)`, [scout.employee, orgId, scout.user, scout.slug, ana]);
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'Hall','public',$3)", [hall.room, orgId, ana]);
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), hall.room, scout.user]);
  await q("INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'Please look at the office hours.')", [hall.message, orgId, hall.room, ana]);
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'Desk','private',$3)", [desk.room, orgId, ana]);
  for (const id of [ana, ben, gus, olga, ada]) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), desk.room, id]);
  await q("INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'Please add this to the office hours.')", [desk.message, orgId, desk.room, ana]);
  routes = new Hono();
  routes.route('/api/wiki', (await import('../src/routes/wiki.js')).wikiRoutes);
  routes.route('/api/audit', (await import('../src/routes/audit.js')).auditRoutes);
  routes.route('/api/decisions', (await import('../src/routes/decisions.js')).decisionRoutes);
  routes.route('/api/agent', (await import('../src/routes/agent.js')).agentRoutes);
  routes.route('/api/work-intents', (await import('../src/routes/work-intents.js')).workIntentRoutes);
  for (const [name, page] of Object.entries(cases)) pages.set(name, await seed(page));
  // JSON that is no object says nothing about any page.
  for (const value of ['[]', 'null', '"promoted"', '["promoted"]']) for (const name of ['memory_update', 'note_to_wiki']) {
    const action = randomUUID();
    await q(`INSERT INTO agent_actions(id,org_id,user_id,source,action,params,result,approval_tier,approval_status,executed_at) VALUES($1,$2,$3,'mcp',$4,$5::jsonb,$5::jsonb,'full','approved',now())`,
      [action, orgId, scout.user, name, value]);
    await q(`INSERT INTO action_receipts(id,org_id,action_id,proposer,decision,action_name,action_params_json,result_json,signature_hmac) VALUES($1,$2,$3,'employee','approved',$4,$5::jsonb,$5::jsonb,'signed')`,
      [randomUUID(), orgId, action, name, value]);
  }
});

after(async () => {
  if (seeded) {
    await q('DELETE FROM wiki_page_versions WHERE page_id IN (SELECT id FROM wiki_pages WHERE org_id=ANY($1::text[]))', [[orgId, otherOrg]]);
    await q('DELETE FROM space_members WHERE space_id=ANY($1::text[])', [[room, hall.room, desk.room]]);
    for (const table of ['work_intents', 'tasks', 'projects', 'action_receipts', 'attention_items', 'agent_action_approvers', 'audit_log', 'wiki_citations', 'wiki_links', 'wiki_ops_log', 'agent_actions', 'agent_plans', 'wiki_pages', 'notifications', 'messages', 'spaces', 'org_members', 'agent_employees']) {
      await q(`DELETE FROM ${table} WHERE org_id=ANY($1::text[])`, [[orgId, otherOrg]]);
    }
    await q('DELETE FROM orgs WHERE id=ANY($1::text[])', [[orgId, otherOrg]]);
    await q('DELETE FROM users WHERE id=ANY($1::text[])', [[ana, ben, cleo, gus, olga, ada, scout.user]]);
  }
  await client?.end();
  await closeDb();
});

test('without the upgrade the history of a page with no starting entry starts at the present version', { skip }, async (t) => {
  for (const [name, seeded] of Object.entries(cases)) await t.test(name, async () => {
    const page = pages.get(name)!;
    if (seeded.row?.is_deleted) {
      for (const user of readers(seeded)) assert.equal((await call(user, 'GET', `/api/wiki/${page.slug}/history`)).status, 404);
    } else {
      for (const user of readers(seeded)) assert.deepEqual(await versions(user, page), seeded.rule);
    }
    for (const version of everything) {
      assert.equal((await call(ben, 'GET', `/api/wiki/${page.slug}/history/${version}`)).status, seeded.rule.includes(version) ? 200 : 404, `version ${version}`);
    }
  });
});

const get = async (user: string, path: string) => {
  const { status, body } = await call(user, 'GET', path);
  assert.equal(status, 200, path);
  return body;
};
const counted = async (user: string) => Number((await get(user, '/api/wiki/stats')).recent_ops.contradiction ?? 0);

/** What the log and the audit list tell of a page on a day: `shown` says for which pages and days. */
async function entriesFollowTheHistory(shown: (name: string, at: number) => boolean) {
  const named: Array<[string, (page: Page) => object]> = [
    ['its own', () => ({})],
    ['by id', (page) => ({ page_a: { id: page.id, slug: page.slug }, page_b: null })],
    ['by slug', (page) => ({ page_a: null, page_b: page.slug })],
  ];
  const open = pages.get('made for the workspace, no log')!;
  const events: Array<[string, string, string, boolean]> = [];
  const words: Array<{ word: string; page: string; how: string; shown: boolean }> = [];
  for (const name of ['a page from a channel panel', 'a receipt', 'a receipt after the last entry', 'made for the workspace', 'made for the workspace from a note, with an origin room']) {
    const page = pages.get(name)!;
    for (const at of [1, 3.5, 4.5]) {
      for (const [how, details] of named) {
        const word = `${name}, ${how}, day ${at}.`;
        await log(how === 'its own' ? page.id : open.id, { operation: 'contradiction', details: { ...details(page), description: word }, day: at });
        words.push({ word, page: name, how, shown: shown(name, at) });
      }
      for (const type of ['wiki_page', 'decision', 'knowledge']) {
        const id = randomUUID();
        await q(`INSERT INTO audit_log(id,org_id,actor_type,actor_id,action,entity_type,entity_id,before_state,after_state,metadata,created_at)
          VALUES($1,$2,'agent',$3,'wiki_write',$4,$5,'{"content":"Text before."}'::jsonb,'{"title":"Office hours","space":"Office room"}'::jsonb,'{"slug":"office-hours"}'::jsonb,$6)`,
        [id, orgId, ana, type, page.id, day(at)]);
        events.push([id, `${name}, ${type}, day ${at}`, page.id, shown(name, at)]);
      }
    }
  }
  for (const user of [ana, cleo, gus]) {
    // A guest opens only the pages out of the room; the open page is not one of them.
    const expected = words.filter((entry) => entry.shown && readers(cases[entry.page]!).includes(user) && (user !== gus || entry.how === 'its own'))
      .map(({ word }) => word).sort();
    const who = user === ana ? 'author' : user === cleo ? 'member' : 'guest';
    const described = (rows: any[]) => rows.map((row) => row.details.description).sort();
    assert.deepEqual(described((await get(user, '/api/wiki/log?limit=100&operation=contradiction')).entries), expected, `activity, ${who}`);
    assert.deepEqual(described((await get(user, '/api/wiki/contradictions')).contradictions), expected, `contradictions, ${who}`);
    const doctor = await get(user, '/api/wiki/doctor');
    assert.equal(doctor.summary.contradictions, expected.length, `health check, ${who}`);
    const text = JSON.stringify(doctor);
    assert.deepEqual(words.filter(({ word }) => text.includes(word) && !expected.includes(word)), [], `health check, ${who}`);
  }
  await q("DELETE FROM wiki_ops_log WHERE org_id=$1 AND operation='contradiction'", [orgId]);
  const { status, body } = await call(olga, 'GET', '/api/audit?limit=200');
  assert.equal(status, 200);
  for (const [id, what, pageId, whole] of events) {
    const event = body.find((row: any) => row.id === id);
    assert.deepEqual([event.entity_id, event.action, event.content_omitted ?? false], [pageId, 'wiki_write', !whole], what);
    assert.deepEqual([event.before_state, event.after_state, event.metadata].map((state) => state !== null), [whole, whole, whole], what);
  }
  assert.equal((await call(cleo, 'GET', '/api/audit')).status, 403, 'the audit list is for owners and admins');
  await q('DELETE FROM audit_log WHERE org_id=$1', [orgId]);
}

test('without the upgrade the log and the audit list start with the last change of such a page', { skip }, () =>
  entriesFollowTheHistory((name, at) => name.startsWith('made for') || at > 4));

test('the counts leave out what the activity leaves out', { skip }, async () => {
  const page = await seed({ row: roomPage, kept: roomKept, rule: [] });
  await q('UPDATE wiki_pages SET updated_at = now() - interval \'2 days\' WHERE id=$1', [page.id]);
  await q("UPDATE wiki_page_versions SET created_at = now() - interval '2 days' WHERE page_id=$1", [page.id]);
  for (const age of [3, 1]) {
    const before = await Promise.all([ana, cleo, gus].map(counted));
    await q(`INSERT INTO wiki_ops_log(id,org_id,operation,page_id,details,created_at) VALUES($1,$2,'contradiction',$3,'{}'::jsonb,now() - $4 * interval '1 day')`, [randomUUID(), orgId, page.id, age]);
    assert.deepEqual(await Promise.all([ana, cleo, gus].map(counted)), before.map((n) => n + (age === 1 ? 1 : 0)), `${age} days old`);
  }
  await q('DELETE FROM wiki_ops_log WHERE page_id=$1', [page.id]);
  await q('DELETE FROM wiki_page_versions WHERE page_id=$1', [page.id]);
  await q('DELETE FROM wiki_pages WHERE id=$1', [page.id]);
});

test('a save is compared only with a version its reader may see', { skip }, async () => {
  const page = await seed({ row: roomPage, kept: [], log: [start(3)], rule: [] });
  // The same text as now, in a version before and in one after the start.
  for (const version of [2, 4]) await q("INSERT INTO wiki_page_versions(id,page_id,version,title,content) VALUES($1,$2,$3,'Office hours','Text 5.')", [randomUUID(), page.id, version]);
  const save = (base: number) => call(cleo, 'PATCH', `/api/wiki/${page.slug}`, { tags: [`from-${base}`], base_version: base });
  assert.equal((await save(2)).body.code, 'PAGE_CHANGED');
  assert.equal((await save(4)).status, 200);
});

test('the upgrade adds the missing starting entries, once', { skip }, async (t) => {
  // The same action in another workspace says nothing about the pages here.
  const kept = pages.get('made for the workspace')!;
  await q(`INSERT INTO agent_actions(id,org_id,user_id,action,params,result,approval_tier,approval_status) VALUES($1,$2,$3,'memory_update',$4::jsonb,'{"promoted":true}'::jsonb,'full','approved')`,
    [randomUUID(), otherOrg, scout.user, JSON.stringify({ slug: kept.slug, _approval_guard: { page_id: kept.id, version: 3 } })]);
  // So does a note there that names a page here.
  await q(`INSERT INTO agent_actions(id,org_id,user_id,action,params,result,approval_tier,approval_status) VALUES($1,$2,$3,'note_to_wiki','{}'::jsonb,$4::jsonb,'full','approved')`,
    [randomUUID(), otherOrg, scout.user, JSON.stringify({ wiki_page_id: pages.get('a page a person made in a room')!.id })]);
  // A page of that workspace with the slug of one here goes by its own signs.
  const twin = randomUUID();
  await q(`INSERT INTO wiki_pages(id,org_id,slug,title,content,type,version,scope,user_id,origin_space_id,created_at,updated_at) VALUES($1,$2,$3,'Office hours','Text 7.','fact',7,'org',$4,$5,$6,$7)`,
    [twin, otherOrg, pages.get('an approval that names the version')!.slug, ana, room, day(0), day(6)]);
  const earlier = new Map(await Promise.all([...pages].map(async ([name, page]) => [name, await entriesOf(page)] as const)));
  await upgrade();
  const added = new Map(await Promise.all([...pages].map(async ([name, page]) => [name, await entriesOf(page)] as const)));
  await upgrade();
  await upgrade();
  assert.deepEqual((await entriesOf({ id: twin, slug: '' })).map((row) => [row.org_id, row.details.version, row.at]), [[otherOrg, 7, day(6).replace('T', ' ').replace('.000', '')]]);
  for (const [name, seeded] of Object.entries(cases)) await t.test(name, async () => {
    const { rule, upgraded = rule, entry } = seeded;
    const page = pages.get(name)!;
    const old = earlier.get(name)!.map((row) => JSON.stringify(row));
    const now = added.get(name)!;
    assert.deepEqual(old.filter((row) => !now.some((other) => JSON.stringify(other) === row)), [], 'the entries there were stay as they are');
    assert.deepEqual(now.filter((row) => !old.includes(JSON.stringify(row))), entry ? [{
      operation: 'update', performed_by: 'system', org_id: orgId, at: day(entry.day).replace('T', ' ').replace('.000', ''),
      details: { changed_fields: ['scope', 'space_id'], previous_version: entry.version - 1, version: entry.version },
    }] : []);
    assert.deepEqual(await entriesOf(page), now, 'a second and a third run add nothing');
    if (seeded.row?.is_deleted) {
      for (const user of readers(seeded)) assert.equal((await call(user, 'GET', `/api/wiki/${page.slug}/history`)).status, 404);
    } else {
      for (const user of readers(seeded)) assert.deepEqual(await versions(user, page), upgraded);
    }
  });
});

test('after the upgrade the log and the audit list start with the entry', { skip }, () =>
  entriesFollowTheHistory((name, at) => name.startsWith('made for') || at > (name === 'a page from a channel panel' ? 4 : name === 'a receipt' ? 2 : 3)));

test('after the upgrade a page has a history again', { skip }, async () => {
  const page = pages.get('a page from a channel panel')!;
  assert.equal((await call(ben, 'PATCH', `/api/wiki/${page.slug}`, { content: 'Text 6.' })).status, 200);
  assert.deepEqual(await versions(cleo, page), [5]);
  const back = (await call(ben, 'GET', `/api/wiki/${page.slug}/history/5`)).body;
  for (const version of ['nonsense', '0', '99999999999', '5abc', '5.5', '0x5', '+5']) assert.equal((await call(ben, 'GET', `/api/wiki/${page.slug}/history/${version}`)).status, 404, version);
  assert.equal(back.content, 'Text 5.');
  // Restored: a new version with the text of the old one.
  assert.equal((await call(ben, 'PATCH', `/api/wiki/${page.slug}`, { content: back.content })).status, 200);
  assert.deepEqual(await versions(gus, page), [6, 5]);
});

test('the start of a page stays where it is when the page is edited', { skip }, async () => {
  for (const [name, expected] of [['the same, with its receipt', [5, 4]], ['an entry with a later version than the present one, and an action after it', [5]], ['an entry without a version, nothing kept after it', [5]]] as const) {
    const page = pages.get(name)!;
    assert.equal((await call(ben, 'PATCH', `/api/wiki/${page.slug}`, { content: 'Text 6.' })).status, 200);
    assert.deepEqual(await versions(cleo, page), expected, name);
    const now = await entriesOf(page);
    await upgrade();
    await upgrade();
    assert.deepEqual(await entriesOf(page), now, name);
    assert.deepEqual(await versions(cleo, page), expected, name);
  }
});

type Action = { by?: string; employee?: string | null; name?: string; params?: object; result?: object | null; before?: object | null; after?: object | null; day: number; status?: string; tier?: string; place?: string };
async function act({ by = scout.user, employee = scout.employee, name = 'wiki_update', params = {}, result = null, before = null, after = null, day: at, status = 'approved', tier = 'full', place }: Action) {
  const id = randomUUID();
  const time = next(at);
  const json = (value: unknown) => value === null ? null : JSON.stringify(value);
  await q(`INSERT INTO agent_actions(id,org_id,user_id,agent_employee_id,source,action,params,result,before_state,after_state,approval_tier,approval_status,created_at,executed_at,conversation_id,message_id)
    VALUES($1,$2,$3,$4,'mcp',$5,$6::jsonb,$7::jsonb,$8::jsonb,$9::jsonb,$10,$11,$12,$13,$14,$15)`,
  [id, orgId, by, employee, name, json(params), json(result), json(before), json(after), tier, status, time, status === 'approved' ? time : null, place ?? null, place ? null : hall.message]);
  if (status === 'approved') await q(`INSERT INTO action_receipts(id,org_id,action_id,employee_id,proposer,decision,action_name,action_params_json,result_json,signature_hmac) VALUES($1,$2,$3,$4,'employee','approved',$5,$6::jsonb,$7::jsonb,'signed')`,
    [randomUUID(), orgId, id, employee, name, json(params), json(result)]);
  return id;
}
/** Whether a reader is shown what an action holds: in the list, alone, and in its receipt. */
async function holds(user: string, id: string, receipt = true): Promise<boolean> {
  const listed = (await get(user, '/api/agent/actions')).find((row: any) => row.id === id);
  assert.ok(listed, 'the action is on the list');
  const alone = await get(user, `/api/agent/actions/${id}`);
  const recent = (await get(user, '/api/agent/actions/recent?limit=50')).actions.find((row: any) => row.id === id);
  const shown = [listed, alone, ...(recent ? [recent] : [])].map((row) => row.params.redacted !== true);
  if (receipt) shown.push((await get(user, `/api/agent/actions/${id}/receipt`)).receipt.action_params_json.redacted !== true);
  for (const row of [listed, alone]) if (row.params.redacted) assert.equal(/Words/.test(JSON.stringify(row)), false, 'no field tells it');
  assert.equal(new Set(shown).size, 1, `the same everywhere: ${shown}`);
  return shown[0]!;
}

test('an action that names a page is told in full since the page has its readers', { skip }, async (t) => {
  await q("DELETE FROM action_receipts WHERE org_id=$1", [orgId]);
  await q("DELETE FROM agent_actions WHERE org_id=$1", [orgId]);
  const page = await seed({ row: roomPage, kept: roomKept, log: [start(4)], rule: [4] });
  const whole = await seed({ row: { created_via: 'manual' }, rule: everything });
  const target = (of: object) => ({ wiki_proposal_target: { v: 1, mode: 'update', ...of } });
  const names: Record<string, (page: Page) => Partial<Action>> = {
    'its slug': ({ slug }) => ({ params: { slug, patch: { body: 'Words' } } }),
    'its id': ({ id }) => ({ params: { page_id: id, body: 'Words' } }),
    'the slug in the result': ({ slug }) => ({ name: 'memory_write', params: { title: 'Words' }, result: { slug } }),
    'the slug it was proposed for': ({ slug }) => ({ params: { content: 'Words' }, before: target({ slug }) }),
    'the id it was proposed for': ({ id }) => ({ params: { content: 'Words' }, before: target({ page_id: id }) }),
    'the id in the state after': ({ id }) => ({ params: { content: 'Words' }, after: { page_id: id } }),
    'the page made from knowledge': ({ id }) => ({ name: 'add_knowledge', params: { content: 'Words' }, result: { knowledge_id: id } }),
    'the page made from a note': ({ id }) => ({ name: 'note_to_wiki', params: { content: 'Words' }, result: { wiki_page_id: id } }),
    'the page its approval names': ({ id }) => ({ name: 'memory_update', params: { patch: { body: 'Words' }, _approval_guard: { page_id: id, version: 2 } } }),
    'the decision': ({ id }) => ({ name: 'link_decision_to_tasks', params: { decision_id: id, context: 'Words' } }),
  };
  const told = async (reader: string, named: (page: Page) => Partial<Action>, expected: boolean[]) => {
    assert.equal(await holds(reader, await act({ ...named(page), day: 1 })), expected[0], 'from before');
    assert.equal(await holds(reader, await act({ ...named(page), day: 3.5 })), expected[1], 'since');
    assert.equal(await holds(reader, await act({ ...named(whole), day: 1 })), expected[2], 'a page made for the workspace');
  };
  for (const [how, named] of Object.entries(names)) await t.test(how, async () => {
    for (const reader of [olga, ada]) await told(reader, named, [false, true, true]);
    // A member who did not ask reads what an agent did to a page only when its result says which page it was.
    assert.equal(await holds(cleo, await act({ ...named(whole), day: 1 })), false, 'a member, for a page everybody reads');
  });
  const done: Record<string, (page: Page) => Partial<Action>> = {
    'made, with the slug in the result': ({ slug }) => ({ name: 'wiki_create', params: { title: 'Words' }, result: { slug } }),
    'changed, with the id in the result': ({ id, slug }) => ({ params: { slug, patch: { body: 'Words' } }, result: { page_id: id } }),
    'changed over the memory tool': ({ slug }) => ({ name: 'memory_update', params: { slug, patch: { body: 'Words' } }, result: { slug } }),
  };
  for (const [how, named] of Object.entries(done)) await t.test(`for a member too: ${how}`, async () => {
    await told(cleo, named, [false, true, true]);
  });
  await t.test('no object, and no page', async () => {
    for (const [reader, expected] of [[olga, true], [cleo, false]] as const) {
      for (const value of [[], null, 'slug']) assert.equal(await holds(reader, await act({ params: value ?? {}, result: value as object, before: value as object, after: value as object, day: 1 })), expected);
      assert.equal(await holds(reader, await act({ params: { slug: 'no-such-page' }, day: 1 })), expected);
    }
  });
  await t.test('without a starting entry', async () => {
    const { slug } = await seed({ row: roomPage, kept: roomKept, rule: [] });
    assert.equal(await holds(cleo, await act({ params: { slug }, result: { slug }, day: 3.5 })), false);
    assert.equal(await holds(cleo, await act({ params: { slug }, result: { slug }, day: 4.5 })), true);
  });
  await t.test('the person who asked for it, and a reviewer it was given to', async () => {
    const id = await act({ by: ana, employee: null, name: 'wiki_write', params: { slug: page.slug, content: 'Words' }, day: 1, place: room });
    assert.equal(await holds(ana, id), true);
    assert.equal(await holds(ada, id), false);
    const given = await act({ params: { slug: page.slug, patch: { body: 'Words' } }, day: 1 });
    await q('INSERT INTO agent_action_approvers(id,org_id,action_id,user_id,decision) VALUES($1,$2,$3,$4,$5)', [randomUUID(), orgId, given, ada, 'approved']);
    assert.equal(await holds(ada, given), true);
    assert.equal(await holds(olga, given), false);
  });
});

test('a pending action from before is shown to who decides it, and can be decided', { skip }, async () => {
  const page = await seed({ row: roomPage, kept: roomKept, log: [start(4)], rule: [4] });
  const pending = (more: Partial<Action> = {}) => act({ name: 'memory_update', status: 'pending', day: 1, ...more,
    params: { caller_employee_slug: scout.slug, slug: page.slug, patch: { title: 'Words' }, _approval_guard: { page_id: page.id, version: 5 } } });
  const id = await pending();
  // No person asked for it and nobody was given it: the owner and the admins decide.
  for (const reviewer of [olga, ada]) {
    const waiting = (await get(reviewer, '/api/agent/actions/pending')).actions.find((row: any) => row.id === id);
    assert.deepEqual([waiting?.params.patch, waiting?.content_redacted ?? false, waiting?.viewer_can_approve], [{ title: 'Words' }, false, true]);
    assert.equal(await holds(reviewer, id, false), true);
  }
  assert.equal(await holds(cleo, id, false), false);
  const decided = await call(ada, 'POST', `/api/agent/actions/${id}/approve`, {});
  assert.equal(decided.status, 200, JSON.stringify(decided.body));
  assert.equal((await q('SELECT title FROM wiki_pages WHERE id=$1', [page.id])).rows[0].title, 'Words');
  assert.equal(await holds(olga, id, false), false, 'decided: the rule of every other action');
  const other = await pending();
  assert.equal((await call(olga, 'POST', `/api/agent/actions/${other}/reject`, {})).status, 200);
  // Asked for by a person: theirs to decide, before and after.
  const own = await act({ by: ana, employee: null, name: 'wiki_write', params: { slug: page.slug, content: 'Words' }, status: 'pending', day: 1, place: room });
  const waiting = (await get(ana, '/api/agent/actions/pending')).actions.find((row: any) => row.id === own);
  assert.deepEqual([waiting?.params.content, waiting?.viewer_can_approve], ['Words', true]);
  assert.equal((await call(ana, 'POST', `/api/agent/actions/${own}/reject`, {})).status, 200);
  assert.equal(await holds(ana, own, false), true);
});

test('a pending action given to a reviewer is shown to that reviewer only', { skip }, async () => {
  const page = await seed({ row: roomPage, kept: roomKept, log: [start(4)], rule: [4] });
  const given = async (at: number) => {
    const id = await act({ name: 'memory_update', status: 'pending', day: at,
      params: { caller_employee_slug: scout.slug, slug: page.slug, patch: { title: 'Words' }, _approval_guard: { page_id: page.id, version: 5 } } });
    await q("INSERT INTO agent_action_approvers(id,org_id,action_id,user_id,decision) VALUES($1,$2,$3,$4,'pending')", [randomUUID(), orgId, id, ada]);
    return id;
  };
  const id = await given(1);
  const waiting = async (user: string) => (await get(user, '/api/agent/actions/pending')).actions.some((row: any) => row.id === id);
  assert.deepEqual([await holds(ada, id, false), await waiting(ada)], [true, true]);
  assert.deepEqual([await holds(olga, id, false), await waiting(olga)], [false, false]);
  assert.equal(await holds(olga, await given(3.5), false), true, 'since the page has its readers');
  // The reviewer is no longer in the workspace: the owner decides.
  await q('UPDATE org_members SET is_active=false WHERE org_id=$1 AND user_id=$2', [orgId, ada]);
  try {
    assert.deepEqual([await holds(olga, id, false), await waiting(olga)], [true, true]);
    const decided = await call(olga, 'POST', `/api/agent/actions/${id}/approve`, {});
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    assert.equal((await q('SELECT title FROM wiki_pages WHERE id=$1', [page.id])).rows[0].title, 'Words');
  } finally {
    await q('UPDATE org_members SET is_active=true WHERE org_id=$1 AND user_id=$2', [orgId, ada]);
  }
});

type Intent = { by?: string; action?: string; params?: object; day: number; status?: string; linked?: boolean; approver?: string };
/** A proposal Defty made from a message at the desk, and its action. */
async function propose({ by = ana, action: name = 'wiki_update', params = {}, day: at, status = 'approved', linked = true, approver }: Intent) {
  const id = randomUUID();
  const action = randomUUID();
  const time = next(at);
  const proposed = JSON.stringify({ ...params, source_message_id: desk.message, source_space_id: desk.room, source_user_id: by });
  await q(`INSERT INTO agent_actions(id,org_id,user_id,message_id,source,action,params,approval_tier,approval_status,created_at) VALUES($1,$2,$3,$4,'defty_capture',$5,$6::jsonb,'quick',$7,$8)`,
    [action, orgId, by, desk.message, name, JSON.stringify({ ...JSON.parse(proposed), work_intent_id: id }), status, time]);
  await q(`INSERT INTO work_intents(id,org_id,space_id,source_message_id,source_user_id,kind,status,title,summary,proposed_action,proposed_params,dedupe_key,metadata,converted_action_id,created_at)
    VALUES($1,$2,$3,$4,$5,'note_candidate',$6,'Words of the title','Words of the summary',$7,$8::jsonb,$9,'{"target":"Words"}'::jsonb,$10,$11)`,
  [id, orgId, desk.room, desk.message, by, status === 'pending' ? 'proposed' : 'converted', name, proposed, `intent:${id}`, linked ? action : null, time]);
  if (approver) await q("INSERT INTO agent_action_approvers(id,org_id,action_id,user_id,decision) VALUES($1,$2,$3,$4,'pending')", [randomUUID(), orgId, action, approver]);
  return id;
}
/** Whether a reader is told what a proposal holds, in the list and alone. Who reads its room always sees that there is one. */
async function told(user: string, id: string): Promise<boolean> {
  const listed = (await get(user, '/api/work-intents?limit=100')).intents.find((row: any) => row.id === id);
  const alone = (await get(user, `/api/work-intents/${id}`)).intent;
  const shown = [listed, alone].map((row) => {
    assert.deepEqual([row.id, row.kind, row.source_message_id, row.space_id], [id, 'note_candidate', desk.message, desk.room]);
    const whole = ['title', 'summary', 'proposed_action', 'proposed_params', 'metadata'].map((field) => field in row);
    assert.equal(new Set(whole).size, 1, 'all fields or none');
    if (!whole[0]) assert.equal(/Words/.test(JSON.stringify(row)), false, 'no field tells it');
    return whole[0]!;
  });
  assert.equal(shown[0], shown[1], 'the same in the list and alone');
  return shown[0]!;
}

test('a proposal made from a message is told as its action is', { skip }, async (t) => {
  const page = await seed({ row: roomPage, kept: roomKept, log: [start(4)], rule: [4] });
  const whole = await seed({ row: { created_via: 'manual' }, rule: everything });
  const change = (of: Page) => ({ page_id: of.id, slug: of.slug, patch: { content: 'Words' }, target_wiki_title: 'Words' });
  const all = async (id: string) => Promise.all([ana, olga, ada, ben, gus].map((user) => told(user, id)));
  await t.test('for a page', async () => {
    for (const linked of [true, false]) {
      assert.deepEqual(await all(await propose({ params: change(page), day: 1, linked })), [true, false, false, false, false], 'from before');
      assert.deepEqual(await all(await propose({ params: change(page), day: 3.5, linked })), [true, true, true, false, false], 'since');
      assert.deepEqual(await all(await propose({ params: change(whole), day: 1, linked })), [true, true, true, false, false], 'a page made for the workspace');
    }
  });
  await t.test('waiting for the person who asked', async () => {
    assert.deepEqual(await all(await propose({ params: change(page), day: 1, status: 'pending' })), [true, false, false, false, false]);
  });
  await t.test('for a new page and for a task', async () => {
    for (const status of ['pending', 'approved']) for (const action of ['wiki_create', 'task_create', 'task_update']) {
      assert.deepEqual(await all(await propose({ action, params: { title: 'Words' }, day: 1, status })), [true, true, true, false, false], `${action}, ${status}`);
    }
    const [project, task] = [randomUUID(), randomUUID()];
    await q("INSERT INTO projects(id,org_id,name,prefix) VALUES($1,$2,'Office','OFF')", [project, orgId]);
    await q("INSERT INTO tasks(id,org_id,project_id,number,title,status,created_by) VALUES($1,$2,$3,1,'Words','todo',$4)", [task, orgId, project, ana]);
    const named = await propose({ action: 'task_update', params: { task_id: task, title: 'Words' }, day: 1 });
    assert.deepEqual(await all(named), [true, true, true, false, false], 'a task');
    await q(`UPDATE tasks SET metadata='{"visibility":"restricted"}'::jsonb WHERE id=$1`, [task]);
    assert.deepEqual(await all(named), [true, false, false, false, false], 'a task the owner and the admin cannot open');
  });
  await t.test('the person who asked is no longer in the workspace', async () => {
    const open = await propose({ params: change(page), day: 1, status: 'pending' });
    const given = await propose({ params: change(page), day: 1, status: 'pending', approver: ada });
    const done = await propose({ params: change(page), day: 1 });
    await q('UPDATE org_members SET is_active=false WHERE org_id=$1 AND user_id=$2', [orgId, ana]);
    try {
      const seen = async (id: string) => Promise.all([olga, ada, ben].map((user) => told(user, id)));
      assert.deepEqual(await seen(open), [true, true, false], 'the owner and the admins decide');
      assert.deepEqual(await seen(given), [false, true, false], 'the reviewer it was given to decides');
      assert.deepEqual(await seen(done), [false, false, false], 'decided');
    } finally {
      await q('UPDATE org_members SET is_active=true WHERE org_id=$1 AND user_id=$2', [orgId, ana]);
    }
  });
});

test('a pending action from before, in a room that was archived, is read by who asked for it', { skip }, async () => {
  const page = await seed({ row: roomPage, kept: roomKept, log: [start(4)], rule: [4] });
  const closed = randomUUID();
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'Closed','private',$3)", [closed, orgId, ana]);
  for (const id of [ana, olga]) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), closed, id]);
  const id = await act({ by: ana, employee: null, name: 'wiki_write', params: { slug: page.slug, content: 'Words' }, status: 'pending', day: 1, place: closed });
  await q('UPDATE spaces SET is_archived=true WHERE id=$1', [closed]);
  try {
    assert.deepEqual([await holds(ana, id, false), await holds(olga, id, false)], [true, false]);
    for (const user of [ana, olga]) {
      const decided = await call(user, 'POST', `/api/agent/actions/${id}/approve`, {});
      assert.equal(decided.status, 404, JSON.stringify(decided.body));
      assert.equal(/Words/.test(JSON.stringify(decided.body)), false);
    }
    assert.equal((await q('SELECT approval_status FROM agent_actions WHERE id=$1', [id])).rows[0].approval_status, 'pending');
  } finally {
    await q('DELETE FROM space_members WHERE space_id=$1', [closed]);
  }
});

test('an action made by a step of a plan has the words of the plan', { skip }, async () => {
  const { executePlan } = await import('../src/lib/agent-plans.js');
  const opened = await seed({ row: roomPage, kept: roomKept, log: [start(4)], rule: [4] });
  const whole = await seed({ row: { created_via: 'manual' }, rule: everything });
  for (const [page, at, told] of [[opened, 1, false], [opened, 3.5, true], [whole, 1, true]] as const) {
    const plan = randomUUID();
    const steps = [{ id: 'write', tool: 'wiki_write', description: 'Write it down', status: 'pending', params: { slug: page.slug, content: 'Words' } },
      { id: 'then', tool: 'wiki_write', description: 'And more', status: 'pending', depends_on: ['write'], params: { slug: page.slug, content: 'Words' } }];
    await q(`INSERT INTO agent_plans(id,org_id,user_id,conversation_id,title,steps,context,status,created_at,updated_at)
      VALUES($1,$2,$3,$4,'Office hours',$5::jsonb,'{}'::jsonb,'executing',$6,$6)`, [plan, orgId, ana, desk.room, JSON.stringify(steps), day(at)]);
    await executePlan(plan, orgId, ana);
    const { rows: [step] } = await q("SELECT id, approval_status, created_at > now() - interval '1 hour' AS new FROM agent_actions WHERE plan_id=$1", [plan]);
    assert.deepEqual([step.approval_status, step.new], ['pending', true]);
    assert.deepEqual([await holds(ana, step.id, false), await holds(olga, step.id, false), await holds(ada, step.id, false)], [true, told, told]);
  }
});

/** A proposal that could not be carried out, as Defty queued it: with the page and the revision it was made for. */
async function failed({ page, action = 'wiki_update', params = {}, day: at, retryOf }: { page?: Page; action?: string; params?: object; day: number; retryOf?: string }) {
  const { ensureDeftyEmployee } = await import('../src/lib/ensure-defty-membership.js');
  const { employeeId } = await ensureDeftyEmployee(orgId);
  const id = await propose({ action, params: { ...(page ? { page_id: page.id, slug: page.slug, patch: { content: 'Words' } } : {}), ...params }, day: at });
  await q("UPDATE work_intents SET status='failed', failure_reason='Not applied', agent_employee_id=$2, metadata=metadata || $3::jsonb WHERE id=$1",
    [id, employeeId, JSON.stringify(retryOf ? { retry_of_work_intent_id: retryOf } : {})]);
  await q("UPDATE agent_actions SET agent_employee_id=$2, before_state=$3::jsonb, error='Not applied' WHERE org_id=$4 AND params->>'work_intent_id'=$1",
    [id, employeeId, page ? JSON.stringify({ wiki_proposal_target: { v: 1, mode: 'update', page_id: page.id, slug: page.slug, revision: 'then' } }) : null, orgId]);
  return id;
}
/** Everything a retry could write to. */
const written = async () => (await q(`SELECT ${['work_intents', 'agent_actions', 'messages', 'notifications', 'attention_items', 'agent_action_approvers', 'tasks'].map((table) => `(SELECT count(*)::int FROM ${table} WHERE org_id=$1) AS ${table}`).join(', ')}`, [orgId])).rows[0];
async function retry(user: string, id: string) {
  const earlier = await written();
  const { status, body } = await call(user, 'POST', `/api/work-intents/${id}/retry`, {});
  if (status !== 200) {
    assert.deepEqual(await written(), earlier, 'nothing is written');
    assert.deepEqual(Object.keys(body).sort(), ['code', 'error'], 'nothing is told');
  }
  return status === 200 ? 200 : `${status} ${body.code}`;
}

test('a failed proposal is repeated by who is told it, unless its page got its readers later', { skip }, async (t) => {
  const page = await seed({ row: roomPage, kept: roomKept, log: [start(4)], rule: [4] });
  const whole = await seed({ row: { created_via: 'manual' }, rule: everything });
  const unavailable = '409 RETRY_UNAVAILABLE';
  await t.test('made before the page had its readers', async () => {
    for (const [user, answer] of [[ana, unavailable], [olga, '404 NOT_FOUND'], [ada, '404 NOT_FOUND'], [ben, '404 NOT_FOUND'], [gus, '403 FORBIDDEN']] as const) {
      const id = await failed({ page, day: 1 });
      assert.equal(await retry(user, id), answer);
      assert.equal(await told(olga, id), false);
    }
  });
  await t.test('made since, or for a page of the workspace', async () => {
    for (const [of, at] of [[page, 3.5], [whole, 1]] as const) for (const [user, answer] of [[ana, 200], [olga, 200], [ada, 200], [ben, '404 NOT_FOUND'], [gus, '403 FORBIDDEN']] as const) {
      assert.equal(await retry(user, await failed({ page: of, day: at })), answer);
    }
  });
  await t.test('for a task', async () => {
    for (const [user, answer] of [[ana, 200], [olga, 200], [ada, 200], [ben, '404 NOT_FOUND'], [gus, '403 FORBIDDEN']] as const) {
      assert.equal(await retry(user, await failed({ action: 'task_create', params: { title: 'Words' }, day: 1 })), answer);
    }
  });
  await t.test('a proposal that repeats another one', async () => {
    const chain = async (of: Page, first: number) => failed({ page: of, day: 3.7, retryOf: await failed({ page: of, day: 3.6, retryOf: await failed({ page: of, day: first }) }) });
    assert.equal(await retry(ana, await chain(page, 1)), unavailable);
    assert.equal(await retry(olga, await chain(page, 1)), unavailable);
    assert.equal(await retry(ana, await chain(page, 3.5)), 200);
    assert.equal(await retry(ana, await chain(whole, 1)), 200);
    const circle = await failed({ page: whole, day: 1 });
    await q('UPDATE work_intents SET metadata=metadata || $2::jsonb WHERE id=$1', [circle, JSON.stringify({ retry_of_work_intent_id: circle })]);
    assert.equal(await retry(ana, circle), 200, 'one that names itself');
  });
  await t.test('one that is not there', async () => {
    assert.equal(await retry(ana, randomUUID()), '404 NOT_FOUND');
    // A guest is answered before anything is looked up: the same words as for one that is there.
    assert.equal(await retry(gus, randomUUID()), '403 FORBIDDEN');
  });
});

test('an entry without a time is not told once a page it names has a start', { skip }, async () => {
  const { sql } = await import('drizzle-orm');
  const { db } = await import('../src/lib/db.js');
  const { sinceWikiReadersChangedSql } = await import('../src/lib/wiki-visibility.js');
  const since = async (page: Page, at: string | null) => (await db.execute(sql`SELECT ${sinceWikiReadersChangedSql(orgId, sql`${at}::timestamp`, [sql`${page.id}::text`], [])} AS since`)).rows[0]!.since;
  const page = await seed({ row: roomPage, kept: roomKept, log: [start(4)], rule: [4] });
  assert.deepEqual([await since(page, null), await since(page, day(1)), await since(page, day(3.5))], [false, false, true]);
  assert.equal(await since(await seed({ row: { created_via: 'manual' }, rule: everything }), null), true, 'no start');
});

test('a source of a page is told since the page has its readers', { skip }, async () => {
  const page = await seed({ row: roomPage, kept: roomKept, log: [start(4)], rule: [4] });
  const message = randomUUID();
  await q("INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'Words in the room')", [message, orgId, room, ana]);
  const cite = (type: string, at: number, excerpt: string | null, source: string = randomUUID()) => q(
    'INSERT INTO wiki_citations(id,org_id,page_id,source_type,source_id,excerpt,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)', [randomUUID(), orgId, page.id, type, source, excerpt, day(at)]);
  const types = ['knowledge_entry', 'task', 'url', 'session', 'artifact', 'email'];
  for (const type of types) { await cite(type, 1, 'before'); await cite(type, 3.5, 'since'); }
  await cite('task', 1, null);
  await cite('message', 1, 'room', message);
  const cited = async (user: string) => (await get(user, `/api/wiki/${page.slug}`)).citations.map((row: any) => `${row.source_type} ${row.excerpt}`).sort();
  const expected = [...types.map((type) => `${type} since`), 'task null'].sort();
  assert.deepEqual(await cited(cleo), expected);
  // A message is told to who reads its room, whenever it was cited.
  assert.deepEqual(await cited(ana), [...expected, 'message room'].sort());
  const { readNativeWiki, resolveNativeWikiReader } = await import('../src/lib/native-wiki-owner.js');
  const reader = await resolveNativeWikiReader({ orgId, userId: cleo });
  assert.deepEqual((await readNativeWiki(reader!, page.slug))?.citations.map((row) => `${row.source_type} ${row.excerpt}`), ['email since']);
});

test('an audit entry about knowledge follows the room the page names, and the start of its history', { skip }, async () => {
  const page = await seed({ row: { ...roomPage, space_id: room }, kept: roomKept, log: [start(4)], rule: [4] });
  const events = [1, 3.5].map((at) => ({ id: randomUUID(), at }));
  for (const { id, at } of events) await q(`INSERT INTO audit_log(id,org_id,actor_type,actor_id,action,entity_type,entity_id,after_state,created_at)
    VALUES($1,$2,'agent',$3,'add_knowledge','knowledge',$4,'{"title":"Words"}'::jsonb,$5)`, [id, orgId, ana, page.id, day(at)]);
  const told = async (user: string) => {
    const rows = await get(user, '/api/audit?limit=200');
    return events.map(({ id }) => rows.find((row: any) => row.id === id).after_state !== null);
  };
  assert.deepEqual(await told(ada), [false, true]);
  assert.deepEqual(await told(olga), [false, false], 'not in the room');
});

test('a page of the workspace keeps its history when a version is restored or a decision reversed', { skip }, async () => {
  const page = await seed({ row: { created_via: 'manual', type: 'decision' }, log: [created('org')], rule: everything });
  assert.equal((await call(ana, 'PATCH', `/api/decisions/${page.id}`, { is_reversed: true })).status, 200);
  assert.deepEqual(await versions(cleo, page), everything);
  const first = (await call(ben, 'GET', `/api/wiki/${page.slug}/history/1`)).body;
  assert.equal((await call(ben, 'PATCH', `/api/wiki/${page.slug}`, { content: first.content })).status, 200);
  await upgrade();
  assert.deepEqual(await versions(cleo, page), [5, ...everything]);
});

const routed = ['email_knowledge_auto', 'app_integration_capture', 'app_integration_transfer'];

test('a routed capture of the whole workspace has no readers, and the upgrade adds no entry for its kind', { skip }, async () => {
  const { firstReadableWikiVersionSql } = await import('../src/lib/wiki-visibility.js');
  for (const via of routed) {
    const page = await seed({ row: { user_id: ana, created_via: via }, rule: [] });
    // One that names its room as well has a sign of its own, as any other page.
    const named = await seed({ row: { ...roomPage, created_via: via }, rule: [] });
    const closed = async () => {
      for (const user of roles.keys()) for (const { slug } of [page, named]) assert.equal((await call(user, 'GET', `/api/wiki/${slug}/history`)).status, 404, via);
      // The rule knows the start without an entry.
      for (const { id } of [page, named]) assert.equal((await db.execute(sql`SELECT ${firstReadableWikiVersionSql(orgId, id)} AS start`)).rows[0]!.start, 5, via);
    };
    await closed();
    await upgrade();
    await closed();
    assert.deepEqual(await entriesOf(page), [], via);
    assert.deepEqual((await entriesOf(named)).map((row) => row.details.version), [5], via);
  }
});

test('a routed capture that gets readers later starts with the version it got them with', { skip }, async (t) => {
  const { executeWikiUpdate } = await import('../src/lib/mcp-tools/wiki-create.js');
  const ctx = { org_id: orgId, employee_id: scout.employee, employee_slug: scout.slug, trust_level: 'standard' } as any;
  const den = randomUUID();
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'Den','private',$3)", [den, orgId, ben]);
  try {
    for (const user of [scout.user, ben, gus]) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), den, user]);
    const moves: Record<string, { patch: object; opens: string[] }> = {
      'to a room': { patch: { scope: 'space', space_id: den }, opens: [ben, gus] },
      'to its author': { patch: { scope: 'user' }, opens: [ana] },
    };
    for (const [where, { patch, opens }] of Object.entries(moves)) for (const when of ['never', 'before', 'after', 'before and after']) for (const via of routed) await t.test(`${where}, the upgrade ${when}, ${via}`, async () => {
      const page = await seed({ row: { user_id: ana, created_via: via }, rule: [] });
      const word = `Words of ${page.id}`;
      await log(page.id, { operation: 'contradiction', details: { description: word }, day: 3.5 });
      if (when.startsWith('before')) await upgrade();
      const moved = await executeWikiUpdate({ caller_employee_slug: scout.slug, page_id: page.id, patch } as any, ctx, { skipReceipt: true });
      assert.ok(!moved.isError, moved.content[0]?.text);
      if (when.endsWith('after')) await upgrade();
      for (const user of roles.keys()) {
        if (!opens.includes(user)) assert.equal((await call(user, 'GET', `/api/wiki/${page.slug}/history`)).status, 404);
        else {
          assert.deepEqual(await versions(user, page), [], 'nothing from before the move');
          for (const version of [...everything, 5]) assert.equal((await call(user, 'GET', `/api/wiki/${page.slug}/history/${version}`)).status, 404, `version ${version}`);
        }
        assert.equal(JSON.stringify(await get(user, '/api/wiki/log?limit=100&operation=contradiction')).includes(word), false, 'no activity from before the move');
      }
      assert.equal((await call(opens[0]!, 'PATCH', `/api/wiki/${page.slug}`, { content: 'Text 7.' })).status, 200);
      for (const user of opens) assert.deepEqual(await versions(user, page), [6], 'its history since the move');
      const added = (await entriesOf(page)).filter((row) => row.details.changed_fields);
      assert.deepEqual(added.map((row) => row.details.version), [6], 'the entry of the move, and no other');
    });
  } finally {
    await q('DELETE FROM space_members WHERE space_id=$1', [den]);
  }
});
