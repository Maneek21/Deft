// Who is told what an action holds. The rule is one (actionContentVisibleSql); the lists ask it of the rows they read,
// in statements of its own (action-content.ts). Both answer the same for every reader and every kind of action, and no
// statement of the action lists takes a connection more memory to plan than its limit here.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { and, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import pg from 'pg';
import { agentActions } from '@deft/db/schema';
import { contentVisibleActionIds, withContentVisible } from '../src/lib/action-content.js';
import { reviewableActionSql } from '../src/lib/agent-action-review-gate.js';
import { ensureActionApprovers } from '../src/lib/attention.js';
import { closeDb, db } from '../src/lib/db.js';
import { actionContentVisibleSql } from '../src/lib/module-action-visibility.js';
import { planningGrowth } from './fixtures/planning-growth.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set matching DATABASE_URL and DEFT_TEST_DATABASE_URL to a disposable test database';
const [orgId, otherOrg] = [randomUUID(), randomUUID()];
/** Ana and Lea ask, Ada and Rob are given actions to decide; Lea and Rob are no longer in the workspace. Cleo is in no room. */
const people = {
  ana: { id: randomUUID(), role: 'member', active: true }, lea: { id: randomUUID(), role: 'member', active: false },
  ada: { id: randomUUID(), role: 'admin', active: true }, rob: { id: randomUUID(), role: 'admin', active: false },
  olga: { id: randomUUID(), role: 'owner', active: true }, otto: { id: randomUUID(), role: 'owner', active: true },
  ben: { id: randomUUID(), role: 'member', active: true }, cleo: { id: randomUUID(), role: 'member', active: true },
  gus: { id: randomUUID(), role: 'guest', active: true },
};
type Person = keyof typeof people;
const names = Object.keys(people) as Person[];
/** Otto and Cleo are in no private room. */
const seated = names.filter((name) => name !== 'otto' && name !== 'cleo');
const rooms = { hall: randomUUID(), desk: randomUUID(), closed: randomUUID() };
const scout = { employee: randomUUID(), user: randomUUID() };
const pages = { opened: randomUUID(), whole: randomUUID() };
const slug = (page: keyof typeof pages) => `content-rule-${pages[page]}`;
const day = (n: number) => new Date(Date.UTC(2026, 9, 1) + n * 86_400_000).toISOString().replace('Z', '');
/** `opened` was opened to the workspace on day 3. */
const about = { nothing: 1, before: 1, since: 4, whole: 1 } as const;

type Kind = { from: 'person' | 'capture' | 'agent'; asker: 'ana' | 'lea' | null; given: 'ada' | 'rob' | 'ben' | 'otto' | null; status: 'pending' | 'approved' | 'rejected'; page: keyof typeof about; room: keyof typeof rooms | null };
type Row = Kind & { id: string };
const rows: Row[] = [];
let client: pg.Client;
let seeded = false;
const q = (text: string, values: unknown[] = []) => client.query(text, values);
const viewer = (name: Person) => ({ id: people[name].id, org_id: orgId, role: people[name].role });

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  for (const id of [orgId, otherOrg]) await q("INSERT INTO orgs(id,name,slug) VALUES($1,'Content rule',$2)", [id, `content-rule-${id}`]);
  seeded = true;
  for (const [name, { id, role, active }] of Object.entries(people)) {
    await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)", [id, `${id}@example.test`, name]);
    await q('INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,$5)', [randomUUID(), orgId, id, role, active]);
  }
  await q("INSERT INTO users(id,email,name,kind,is_agent,agent_employee_id) VALUES($1,$2,'Scout','agent',true,$3)", [scout.user, `${scout.user}@example.test`, scout.employee]);
  await q(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,trust_level,is_active,is_byoa,runtime_kind,created_by)
    VALUES($1,$2,$3,'Scout',$4,'custom','Made-up agent.','standard',true,true,'custom_mcp',$5)`, [scout.employee, orgId, scout.user, `scout-${scout.employee}`, people.ana.id]);
  for (const [name, id] of Object.entries(rooms)) {
    await q('INSERT INTO spaces(id,org_id,name,type,created_by,is_archived) VALUES($1,$2,$3,$4,$5,$6)', [id, orgId, name, name === 'hall' ? 'public' : 'private', people.ana.id, name === 'closed']);
    for (const person of seated) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), id, people[person].id]);
    await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), id, scout.user]);
    await q("INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'Please.')", [`${id}-m`, orgId, id, people.ana.id]);
  }
  for (const page of ['opened', 'whole'] as const) await q(`INSERT INTO wiki_pages(id,org_id,slug,title,content,version,scope,type,created_via,origin_space_id,created_at,updated_at)
    VALUES($1,$2,$3,'Office hours','Text.',5,'org','fact','manual',$4,$5,$6)`, [pages[page], orgId, slug(page), rooms.desk, day(0), day(3)]);
  await q(`INSERT INTO wiki_ops_log(id,org_id,operation,page_id,details,performed_by,created_at) VALUES($1,$2,'update',$3,'{"changed_fields":["scope","space_id"],"version":4}'::jsonb,'system',$4)`,
    [randomUUID(), orgId, pages.opened, day(3)]);
  for (const from of ['person', 'capture', 'agent'] as const) for (const asker of from === 'agent' ? [null] as const : ['ana', 'lea'] as const) {
    for (const given of [null, 'ada', 'rob', 'ben', 'otto'] as const) for (const status of ['pending', 'approved', 'rejected'] as const) {
      for (const page of Object.keys(about) as Array<keyof typeof about>) for (const room of from === 'capture' ? ['hall', 'desk', 'closed'] as const : [null, 'hall', 'desk', 'closed'] as const) {
        rows.push({ id: randomUUID(), from, asker, given, status, page, room });
      }
    }
  }
  await q(`INSERT INTO agent_actions(id,org_id,user_id,agent_employee_id,source,action,params,approval_tier,approval_status,created_at,conversation_id,message_id)
    SELECT id,$1,user_id,employee,source,action,params,'full',status::approval_status,at::timestamp,NULL,message
    FROM jsonb_to_recordset($2::jsonb) AS r(id text,user_id text,employee text,source text,action text,params jsonb,status text,at text,message text)`,
  [orgId, JSON.stringify(rows.map(({ id, from, asker, status, page, room }) => ({
    id, status, at: day(about[page]), user_id: asker ? people[asker].id : scout.user, employee: from === 'agent' ? scout.employee : null,
    source: { person: 'chat', capture: 'defty_capture', agent: 'mcp' }[from], action: 'wiki_update',
    message: room && `${rooms[room]}-m`,
    params: {
      patch: { content: 'Words' }, ...(page === 'nothing' ? {} : { slug: slug(page === 'whole' ? 'whole' : 'opened') }),
      ...(from === 'capture' ? { source_space_id: rooms[room!], source_message_id: `${rooms[room!]}-m`, source_user_id: people[asker!].id } : {}),
    },
  })))]);
  await q(`INSERT INTO agent_action_approvers(id,org_id,action_id,user_id,decision)
    SELECT gen_random_uuid()::text,$1,r.id,r.person,'pending' FROM jsonb_to_recordset($2::jsonb) AS r(id text,person text)`,
  [orgId, JSON.stringify(rows.filter((row) => row.given).map((row) => ({ id: row.id, person: people[row.given!].id })))]);
});

after(async () => {
  if (seeded) {
    await q('DELETE FROM space_members WHERE space_id=ANY($1::text[])', [Object.values(rooms)]);
    for (const table of ['attention_items', 'agent_action_approvers', 'wiki_ops_log', 'agent_actions', 'agent_plans', 'wiki_pages', 'notifications', 'messages', 'spaces', 'org_members', 'agent_employees']) {
      await q(`DELETE FROM ${table} WHERE org_id=ANY($1::text[])`, [[orgId, otherOrg]]);
    }
    await q('DELETE FROM orgs WHERE id=ANY($1::text[])', [[orgId, otherOrg]]);
    await q('DELETE FROM users WHERE id=ANY($1::text[])', [[...names.map((name) => people[name].id), scout.user]]);
  }
  await client?.end();
  await closeDb();
});

const label = ({ id: _id, ...kind }: Row) => JSON.stringify(kind);
const find = (kind: Kind) => rows.find((row) => label(row) === label({ id: '', ...kind }))!.id;

test('the check of its own tells each reader the same as the rule in one statement', { skip }, async (t) => {
  const ids = rows.map((row) => row.id);
  const decided = new Set<string>();
  for (const name of names) await t.test(name, async () => {
    const rule = await db.select({ id: agentActions.id, told: actionContentVisibleSql(people[name].role, { userId: people[name].id, orgId }) })
      .from(agentActions).where(and(eq(agentActions.org_id, orgId), inArray(agentActions.id, ids)));
    const expected = new Set(rule.filter((row) => row.told).map((row) => row.id));
    assert.equal(rule.length, rows.length);
    const actual = await contentVisibleActionIds(viewer(name), ids);
    assert.deepEqual(rows.filter((row) => actual.has(row.id) !== expected.has(row.id)).map(label), []);
    // The list of what waits for this reader has asked who decides already.
    const waiting = (await db.select({ id: agentActions.id }).from(agentActions).where(and(eq(agentActions.org_id, orgId), eq(agentActions.approval_status, 'pending'),
      reviewableActionSql(viewer(name))))).map((row) => row.id);
    assert.deepEqual([...await contentVisibleActionIds(viewer(name), waiting, { reviewed: true })].sort(), waiting.filter((id) => expected.has(id)).sort());
    for (const id of waiting) decided.add(id);
    assert.ok(expected.size > 0 && expected.size < rows.length, 'some are told and some are not');
  });
  assert.ok(decided.size > 0);
});

test('who decides an action is told all of it; outside its private room only who asked is told', { skip }, async () => {
  let [decided, outside] = [0, 0];
  // Lea left. An owner or admin who reads what waits for them is assigned what nobody else decides any more (ensureAttentionBackfillForUser).
  const unassigned = rows.filter((row) => row.asker === 'lea' && row.status === 'pending' && row.room === null && !['ada', 'otto'].includes(row.given!)).map((row) => row.id);
  const waitingForSomeone = await db.select().from(agentActions).where(inArray(agentActions.id, unassigned));
  for (const action of waitingForSomeone) assert.deepEqual((await ensureActionApprovers(action)).sort(), [people.ada.id, people.olga.id, people.otto.id].sort());
  assert.ok(waitingForSomeone.length > 0);
  for (const name of names) {
    const told = await contentVisibleActionIds(viewer(name), rows.map((row) => row.id));
    const waiting = new Set((await db.select({ id: agentActions.id }).from(agentActions).where(and(eq(agentActions.org_id, orgId),
      eq(agentActions.approval_status, 'pending'), reviewableActionSql(viewer(name))))).map((row) => row.id));
    assert.deepEqual(rows.filter((row) => waiting.has(row.id) && !told.has(row.id)).map(label), [], `${name} decides`);
    decided += waiting.size;
    // What an outside agent did follows its own source, not the room of its message.
    const closed = rows.filter((row) => row.from !== 'agent' && (row.room === 'desk' || row.room === 'closed') && row.asker !== name && !seated.includes(name));
    assert.deepEqual(closed.filter((row) => told.has(row.id) || waiting.has(row.id)).map(label), [], `${name} is not in the room`);
    outside += closed.filter((row) => row.given === name).length;
  }
  assert.ok(decided > 0 && outside > 0);
  // Who is assigned is looked up, whatever role the request came with, and reads it with a page only Ben opens. A guest is never assigned.
  const change = find({ from: 'capture', asker: 'lea', given: 'ada', status: 'pending', page: 'whole', room: 'desk' });
  await q("UPDATE wiki_pages SET scope = 'user', user_id = $2 WHERE id = $1", [pages.whole, people.ben.id]);
  await q('INSERT INTO agent_action_approvers(id,org_id,action_id,user_id) VALUES($1,$2,$3,$4)', [randomUUID(), orgId, change, people.gus.id]);
  const told = async (who: Parameters<typeof contentVisibleActionIds>[0]) => (await contentVisibleActionIds(who, [change])).has(change);
  assert.deepEqual([await told({ ...viewer('ada'), role: undefined }), await told(viewer('olga')), await told(viewer('gus'))], [true, false, false]);
  await q("UPDATE wiki_pages SET scope = 'org', user_id = NULL WHERE id = $1", [pages.whole]);
  await q('DELETE FROM agent_action_approvers WHERE action_id = $1 AND user_id = $2', [change, people.gus.id]);
  // Ana leaves the private room: what she asked for there is still hers to read, waiting or decided.
  await q('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [rooms.desk, people.ana.id]);
  const hers = rows.filter((row) => row.asker === 'ana' && row.room === 'desk').map((row) => row.id);
  assert.deepEqual([...await contentVisibleActionIds(viewer('ana'), hers)].sort(), [...hers].sort());
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), rooms.desk, people.ana.id]);
  await q('DELETE FROM agent_action_approvers WHERE action_id = ANY($1::text[]) AND user_id = ANY($2::text[])', [unassigned, [people.ada.id, people.olga.id, people.otto.id]]);
});

test('who is told an action about a page, by name', { skip }, async () => {
  const told = async (kind: Kind) => {
    const id = find(kind);
    const present = names.filter((name) => people[name].active);
    const answers = await Promise.all(present.map(async (name) => (await contentVisibleActionIds(viewer(name), [id])).has(id)));
    return present.filter((_, i) => answers[i]);
  };
  const asked: Kind = { from: 'person', asker: 'ana', given: null, status: 'pending', page: 'before', room: 'desk' };
  assert.deepEqual(await told(asked), ['ana'], 'the asker decides');
  assert.deepEqual(await told({ ...asked, status: 'approved' }), ['ana']);
  assert.deepEqual(await told({ ...asked, room: 'closed' }), ['ana'], 'an archived room');
  assert.deepEqual(await told({ ...asked, page: 'since' }), ['ana', 'ada', 'olga', 'ben', 'gus'], 'who reads the room');
  assert.deepEqual(await told({ ...asked, asker: 'lea' }), ['ada', 'olga'], 'the asker left: the owner and the admins in the room decide');
  assert.deepEqual(await told({ ...asked, asker: 'lea', given: 'ada' }), ['ada']);
  assert.deepEqual(await told({ ...asked, asker: 'lea', given: 'rob' }), ['ada', 'olga'], 'who it was given to left');
  assert.deepEqual(await told({ ...asked, asker: 'lea', room: 'closed' }), [], 'nobody decides in an archived room');
  assert.deepEqual(await told({ ...asked, asker: 'lea', status: 'approved' }), []);
});

test('an action the check does not name is held back', { skip }, async () => {
  const [mine] = rows.filter((row) => row.asker === 'ana');
  const [first, second] = await withContentVisible(viewer('ana'), [{ id: mine!.id }, { id: randomUUID() }]);
  assert.deepEqual([first!.content_visible, second!.content_visible], [true, false]);
  assert.deepEqual([...await contentVisibleActionIds({ ...viewer('ana'), org_id: otherOrg }, [mine!.id])], [], 'read for another workspace');
  assert.deepEqual([...await contentVisibleActionIds(viewer('ana'), [])], []);
});

/** The statements a request runs on the actions, each planned by a new connection; the largest is what a connection keeps. */
async function largestPlan(path: string): Promise<number> {
  const seen = new Map<string, unknown[]>();
  const { agentRoutes } = await import('../src/routes/agent.js');
  const app = new Hono();
  app.use('*', async (c, next) => { c.set('user' as never, { ...viewer('olga'), email: 'olga@example.test' } as never); await next(); });
  app.route('/', agentRoutes);
  const query = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
    const text = typeof args[0] === 'string' ? args[0] : args[0]?.text;
    if (/^\s*(select|with)\b/i.test(text ?? '') && text.includes('agent_actions')) seen.set(text, (typeof args[0] === 'string' ? args[1] : args[0].values ?? args[1]) ?? []);
    return (query as any).apply(this, args);
  } as any;
  try { assert.equal((await app.request(path)).status, 200); } finally { pg.Client.prototype.query = query; }
  const sizes: number[] = [];
  for (const [sql, params] of [...seen].sort((a, b) => b[0].length - a[0].length).slice(0, 4)) sizes.push((await planningGrowth({ sql, params }))!.anon / 1024);
  return Math.max(...sizes);
}

test('what a connection keeps after it planned the action lists', { skip }, async (t) => {
  if (await planningGrowth({ sql: 'SELECT 1', params: [] }) === null) return t.skip('this test database does not let a session read /proc/self/status');
  // Steps of a plan: without one the lists leave out what they ask about plans.
  const plan = randomUUID();
  await q(`INSERT INTO agent_plans(id,org_id,user_id,conversation_id,title,steps,status,current_step,context) VALUES($1,$2,$3,$4,'A plan','[]','paused',0,'{"created_via":"api"}')`,
    [plan, orgId, people.lea.id, rooms.hall]);
  for (const status of ['pending', 'approved']) await q(`INSERT INTO agent_actions(id,org_id,user_id,conversation_id,source,plan_id,plan_step_id,action,params,approval_tier,approval_status)
    VALUES($1,$2,$3,$4,'plan',$5,$6,'create_task','{"title":"Words"}','quick',$7)`, [randomUUID(), orgId, people.lea.id, rooms.hall, plan, status, status]);
  for (const [path, limit] of [['/actions', 45], ['/actions/pending', 33]] as const) {
    const size = await largestPlan(path);
    t.diagnostic(`${path}: ${size.toFixed(1)} MB`);
    assert.ok(size > 1 && size < limit, `${path} took ${size.toFixed(1)} MB to plan, the limit is ${limit}`);
  }
});
