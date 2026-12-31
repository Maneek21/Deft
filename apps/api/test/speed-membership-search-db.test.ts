// The people group of GET /api/search reads the caller's live workspace view
// inside its own statement (searchPeopleGroup), instead of a separate
// peopleViewer lookup first. The same people may be listed, with the same
// emails, by one statement fewer and without the row that lookup returned.
//
// `oldPeopleGroup` below is the code the route ran before (85688a3d3), kept
// verbatim (only its limit is a parameter), so every case runs old and new on
// identical fixtures.
//
// Neither statement has an ORDER BY: the order, and which five of more than
// five matches come back, is the plan's choice, and new table statistics may
// change it between two calls. `pair` compares what holds under every plan.
//
// Every session below claims a role; only org_members (and, with no active
// membership, the agent fallback) decides the view. Role changes, removal
// and a second workspace take effect on the very next request.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import pg from 'pg';
import { Hono } from 'hono';
import { and, eq, ilike, or } from 'drizzle-orm';
import { orgMembers, users } from '@deft/db/schema';
import { db } from '../src/lib/db.js';
import { emailFor, peopleViewer, personVisibleSql } from '../src/lib/people-visibility.js';
import { visibleLiveMemberForOrg } from '../src/lib/member-visibility.js';
import { escapeSearchLike } from '../src/lib/search-like.js';
import { PgDialect } from 'drizzle-orm/pg-core';
import { searchPeopleGroup, searchPeopleGroupStatement, searchRoutes } from '../src/routes/search.js';

const dialect = new PgDialect();
const newStatement = (viewer: string, q: string) =>
  dialect.sqlToQuery(searchPeopleGroupStatement({ orgId: org, userId: viewer, q }));

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const run = randomUUID().slice(0, 8);
const org = randomUUID(), otherOrg = randomUUID();

const owner = randomUUID(), admin = randomUUID(), sharer = randomUUID(), stranger = randomUUID();
const guest = randomUUID(), removed = randomUUID(), friend = randomUUID();
// Guest here, member in the other workspace.
const twoOrgGuest = randomUUID();
// Changes role or membership between requests, with the same session.
const shifter = randomUUID();
// An agent user with no membership here: the agent fallback (full view).
const looseAgent = randomUUID();
// A human user who is an agent employee here with no membership: full view.
const looseEmployee = randomUUID();
// An agent made a guest here: guest view.
const guestAgent = randomUUID(), guestAgentEmployee = randomUUID();
// A listed agent employee (active member), and its employee row.
const listedAgent = randomUUID(), listedAgentEmployee = randomUUID(), looseEmployeeRow = randomUUID();
// A session whose user row is gone: guest view.
const ghost = randomUUID();

const sharedRoom = randomUUID(), dmRoom = randomUUID(), strangerRoom = randomUUID(), otherOrgRoom = randomUUID();

// [id, name, kind, membership here (role, active) or null]
const people: Array<[string, string, 'human' | 'agent', [string, boolean] | null]> = [
  [owner, 'Olive Owner', 'human', ['owner', true]],
  [admin, 'Ada Admin', 'human', ['admin', true]],
  [sharer, 'Sam Sharer', 'human', ['member', true]],
  [stranger, 'Stella Stranger', 'human', ['member', true]],
  [guest, 'Gus Guest', 'human', ['guest', true]],
  [removed, 'Remy Removed', 'human', ['member', false]],
  [friend, 'Stella Friend', 'human', ['member', true]],
  [twoOrgGuest, 'Tess Twoorg', 'human', ['guest', true]],
  [shifter, 'Shay Shifter', 'human', ['member', true]],
  [looseAgent, 'Lou Agent', 'agent', null],
  [looseEmployee, 'Lena Employee', 'human', null],
  [guestAgent, 'Gail Agent', 'agent', ['guest', true]],
  [listedAgent, 'Lister Agent', 'agent', ['member', true]],
];
// More than five people match "Crowd": the limit cuts the list, so the five
// returned depend on the plan's order. Six share a room with the guest,
// three do not.
const crowdShared = Array.from({ length: 6 }, () => randomUUID());
const crowdHidden = Array.from({ length: 3 }, () => randomUUID());
crowdShared.forEach((id, n) => people.push([id, `Crowd Shared ${n}`, 'human', ['member', true]]));
crowdHidden.forEach((id, n) => people.push([id, `Crowd Hidden ${n}`, 'human', ['member', true]]));
// Twelve more match "Mob": their users rows are written in one order and
// their memberships in the reverse order, so a plan that reads users first
// and one that reads memberships first return different fives. Eight share a
// room with the guest.
const mob = Array.from({ length: 12 }, () => randomUUID());
const mobShared = mob.slice(0, 8);
mob.forEach((id, n) => people.push([id, `Mob ${String(n).padStart(2, '0')}`, 'human', null]));
const emailOf = (id: string) => `s3m-${run}-${id.slice(0, 8)}@test.local`;
const nameOf = (id: string) => `${people.find(([pid]) => pid === id)![1]} ${run}`;

before(async () => {
  await c.connect();
  await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Speed People', $2), ($3, 'Speed Other', $4)`,
    [org, `s3m-${run}`, otherOrg, `s3m-other-${run}`]);
  for (const [id, , kind, membership] of people) {
    await c.query(`INSERT INTO users (id, email, name, kind, is_agent, password_hash) VALUES ($1, $2, $3, $4, $5, 'hash')`,
      [id, emailOf(id), nameOf(id), kind, kind === 'agent']);
    if (membership) {
      await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, $4)`,
        [org, id, membership[0], membership[1]]);
    }
  }
  for (const id of [...mob].reverse()) {
    await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'member', true)`, [org, id]);
  }
  for (const id of [twoOrgGuest, stranger]) {
    await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'member', true)`, [otherOrg, id]);
  }
  for (const [rowId, userId, slug] of [
    [guestAgentEmployee, guestAgent, `s3m-guest-agent-${run}`],
    [listedAgentEmployee, listedAgent, `s3m-listed-agent-${run}`],
    [looseEmployeeRow, looseEmployee, `s3m-loose-employee-${run}`],
  ] as const) {
    await c.query(`INSERT INTO agent_employees (id, org_id, user_id, slug, name, system_prompt, is_byoa, trust_level, runtime_kind, role, created_by)
      VALUES ($1, $2, $3, $4, 'Speed Agent', 'test', true, 'standard', 'custom_mcp', 'custom', $5)`, [rowId, org, userId, slug, owner]);
  }
  await c.query(`INSERT INTO spaces (id, org_id, name, type, created_by, is_archived) VALUES
      ($1, $5, 's3m shared', 'private', $6, false), ($2, $5, 's3m dm', 'dm', $6, false),
      ($3, $5, 's3m stranger room', 'public', $6, false), ($4, $7, 's3m elsewhere', 'private', $8, false)`,
  [sharedRoom, dmRoom, strangerRoom, otherOrgRoom, org, owner, otherOrg, stranger]);
  for (const [room, user] of [
    [sharedRoom, guest], [sharedRoom, sharer], [sharedRoom, removed], [sharedRoom, guestAgent], [sharedRoom, listedAgent],
    [sharedRoom, shifter], [sharedRoom, twoOrgGuest],
    ...crowdShared.map((id) => [sharedRoom, id]),
    ...mobShared.map((id) => [sharedRoom, id]),
    [dmRoom, guest], [dmRoom, friend],
    [strangerRoom, stranger], [strangerRoom, owner],
    // In the other workspace the two-workspace guest shares a room with Stella:
    // that must not make Stella visible to them here.
    [otherOrgRoom, twoOrgGuest], [otherOrgRoom, stranger],
  ]) {
    await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [room, user]);
  }
});

after(async () => {
  const all = people.map(([id]) => id);
  await c.query(`DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = ANY($1::text[]))`, [[org, otherOrg]]);
  await c.query(`DELETE FROM spaces WHERE org_id = ANY($1::text[])`, [[org, otherOrg]]);
  await c.query(`DELETE FROM agent_employees WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM org_members WHERE org_id = ANY($1::text[])`, [[org, otherOrg]]);
  await c.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [all]);
  await c.query(`DELETE FROM orgs WHERE id = ANY($1::text[])`, [[org, otherOrg]]);
  await c.end();
});

/** GET /api/search's people group before this change (85688a3d3), verbatim; the limit was always 5. */
async function oldPeopleGroup(user: { id: string; org_id: string }, q: string, limit = 5) {
  const viewer = await peopleViewer(user.org_id, user.id);
  const peopleRows = await oldPeopleQuery(viewer, user.org_id, q, limit);
  return peopleRows.map((person) => ({ ...person, email: emailFor(viewer, person.id, person.email) }));
}
/** The old people statement itself, for a viewer already looked up. */
function oldPeopleQuery(viewer: Awaited<ReturnType<typeof peopleViewer>>, orgId: string, q: string, limit = 5) {
  const pattern = `%${escapeSearchLike(q)}%`;
  const user = { org_id: orgId };
  return db.select({
    id: users.id, name: users.name, email: users.email, avatar_url: users.avatar_url,
  })
    .from(users)
    .innerJoin(orgMembers, eq(users.id, orgMembers.user_id))
    .where(and(
      eq(orgMembers.org_id, user.org_id),
      eq(orgMembers.is_active, true),
      visibleLiveMemberForOrg(orgMembers.org_id),
      personVisibleSql(viewer, users.id),
      viewer.guest ? ilike(users.name, pattern) : or(ilike(users.name, pattern), ilike(users.email, pattern)),
    ))
    .limit(limit);
}

// Statement and returned-row counter on the app's pool (every query the
// people group sends goes through pool.query; neither side opens a transaction).
// `beforeStatement`, when set, runs before each counted statement is sent:
// the tests use it to change a membership between two statements of one request.
// `afterStatement`, when set, runs once a counted statement has returned and
// before its rows go back to the caller. The search route overlaps its reads,
// so "issued after" another statement does not mean "ran after" it.
type Tally = { statements: number; rows: number; ms: number };
const pool = (db as typeof db & { $client: pg.Pool }).$client;
let tally: Tally | null = null;
let beforeStatement: ((index: number, text: string) => Promise<void>) | null = null;
let afterStatement: ((text: string) => Promise<void>) | null = null;
const originalQuery = pool.query.bind(pool) as (...args: unknown[]) => Promise<pg.QueryResult>;
const statementText = (first: unknown) =>
  typeof first === 'string' ? first : String((first as { text?: unknown } | null)?.text ?? '');
(pool as unknown as { query: (...args: unknown[]) => Promise<pg.QueryResult> }).query = async (...args: unknown[]) => {
  if (tally && beforeStatement) await beforeStatement(tally.statements, statementText(args[0]));
  const started = performance.now();
  const result = await originalQuery(...args);
  if (tally) {
    tally.statements += 1;
    tally.rows += Array.isArray(result?.rows) ? result.rows.length : 0;
    tally.ms += performance.now() - started;
  }
  if (tally && afterStatement) await afterStatement(statementText(args[0]));
  return result;
};
async function counted<T>(work: () => Promise<T>): Promise<{ value: T; tally: Tally }> {
  const mine: Tally = { statements: 0, rows: 0, ms: 0 };
  tally = mine;
  try {
    return { value: await work(), tally: mine };
  } finally {
    tally = null;
  }
}

// The session claims a role that may be stale; the route must never use it.
function app(viewer: string, sessionRole: string) {
  const hono = new Hono();
  hono.use('*', async (ctx, next) => {
    ctx.set('user', { id: viewer, org_id: org, email: emailOf(viewer), sid: 's', role: sessionRole } as never);
    await next();
  });
  hono.route('/api/search', searchRoutes);
  return hono;
}
async function routePeople(viewer: string, sessionRole: string, q: string) {
  const res = await app(viewer, sessionRole).request(`/api/search?q=${encodeURIComponent(q)}`);
  assert.equal(res.status, 200);
  return ((await res.json()) as { people: unknown[] }).people;
}

/**
 * New against old on the same fixtures, and exactly one statement and one row
 * fewer. Under the limit: identical people and emails. Cut by the limit: five
 * different people each, every one exactly as the old code lists them for this
 * viewer when nothing is cut.
 */
async function pair(viewer: string, q: string, label: string, cutByLimit = false) {
  const user = { id: viewer, org_id: org };
  const oldRun = await counted(() => oldPeopleGroup(user, q));
  const newRun = await counted(() => searchPeopleGroup({ orgId: org, userId: viewer, q }));
  assert.equal(newRun.tally.statements, oldRun.tally.statements - 1, `${label}: one statement fewer`);
  // The old lookup returned the caller's row; a session with no user row got none.
  const viewerRows = viewer === ghost ? 0 : 1;
  assert.equal(newRun.tally.rows, oldRun.tally.rows - viewerRows, `${label}: the viewer row is no longer returned`);
  if (cutByLimit) {
    const all = new Map((await oldPeopleGroup(user, q, 1000)).map((row) => [row.id, row]));
    assert.ok(all.size > 5, `${label}: more than five match, so the limit cuts the list`);
    for (const [side, rows] of [['old', oldRun.value], ['new', newRun.value]] as const) {
      assert.equal(rows.length, 5, `${label}: ${side} returns five`);
      assert.equal(new Set(ids(rows)).size, 5, `${label}: ${side} returns nobody twice`);
      for (const row of rows) assert.deepEqual(row, all.get(row.id), `${label}: ${side} lists only this viewer's matches, same emails`);
    }
  } else {
    assert.ok(oldRun.value.length < 5, `${label}: fixture stays under the limit, so nothing is cut`);
    assert.deepEqual(byId(newRun.value), byId(oldRun.value), `${label}: same people and emails`);
  }
  return { oldRun, newRun };
}

const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id).sort();
const byId = <T extends { id: string }>(rows: T[]) => [...rows].sort((a, b) => (a.id < b.id ? -1 : 1));

test('old and new agree for every viewer and query, with one statement and one row fewer', async () => {
  const viewers = [owner, admin, sharer, stranger, guest, removed, twoOrgGuest, looseAgent, looseEmployee, guestAgent, listedAgent, ghost];
  const queries = [
    nameOf(sharer), nameOf(stranger), nameOf(removed), nameOf(listedAgent), nameOf(looseAgent),
    emailOf(sharer), emailOf(guest), emailOf(stranger), `Stella`, `Agent ${run}`, `zz-none-${run}`, `%`, `_`,
  ];
  for (const viewer of viewers) {
    for (const q of queries) await pair(viewer, q, `${viewer.slice(0, 8)} / ${q}`);
  }
});

test('the rules hold: guest name-only and no emails, removed hidden, agent fallback, second workspace', async () => {
  const group = (viewer: string, q: string) => searchPeopleGroup({ orgId: org, userId: viewer, q });
  // Removed members are found by nobody.
  for (const viewer of [owner, guest, looseAgent]) {
    assert.deepEqual(await group(viewer, nameOf(removed)), [], `removed hidden from ${viewer}`);
  }
  // A guest finds shared-space people by name only, with no email but their own.
  const seen = await group(guest, nameOf(sharer));
  assert.deepEqual(ids(seen), [sharer]);
  assert.equal(seen[0]!.email, null);
  assert.deepEqual(await group(guest, emailOf(sharer)), [], 'a guest cannot search by email');
  assert.deepEqual(await group(guest, nameOf(stranger)), [], 'a guest sees no stranger');
  assert.equal((await group(guest, nameOf(guest)))[0]?.email, emailOf(guest), 'a guest sees their own email');
  // An agent with no membership keeps the full view; one made a guest gets the guest view.
  assert.deepEqual(ids(await group(looseAgent, emailOf(stranger))), [stranger]);
  assert.equal((await group(looseAgent, emailOf(stranger)))[0]!.email, emailOf(stranger));
  assert.deepEqual(ids(await group(looseEmployee, emailOf(stranger))), [stranger]);
  assert.deepEqual(await group(guestAgent, nameOf(stranger)), []);
  assert.equal((await group(guestAgent, nameOf(sharer)))[0]!.email, null);
  // A member of another workspace is still a guest here.
  assert.deepEqual(await group(twoOrgGuest, nameOf(stranger)), [], 'a room elsewhere does not count');
  // A session with no user row gets the narrowest view.
  assert.deepEqual(await group(ghost, nameOf(sharer)), []);
});

test('the route answers the same as the old code, whatever role the session claims', async () => {
  for (const [viewer, claimed] of [
    [guest, 'owner'], [guest, 'member'], [removed, 'member'], [twoOrgGuest, 'admin'], [ghost, 'owner'],
    [guestAgent, 'member'], [owner, 'guest'], [looseAgent, 'member'],
  ] as const) {
    for (const q of [nameOf(sharer), nameOf(stranger), emailOf(stranger)]) {
      const expected = await oldPeopleGroup({ id: viewer, org_id: org }, q);
      assert.deepEqual(await routePeople(viewer, claimed, q), JSON.parse(JSON.stringify(expected)), `${viewer.slice(0, 8)} as ${claimed} / ${q}`);
    }
  }
});

test('role changes, removal and return take effect on the very next request, same session', async () => {
  const setMembership = (role: string, active: boolean) =>
    c.query(`UPDATE org_members SET role = $3, is_active = $4 WHERE org_id = $1 AND user_id = $2`, [org, shifter, role, active]);
  const strangerIds = async () => ids(await routePeople(shifter, 'member', nameOf(stranger)) as Array<{ id: string }>);
  const byEmail = async () => ids(await routePeople(shifter, 'member', emailOf(sharer)) as Array<{ id: string }>);
  try {
    assert.deepEqual(await strangerIds(), [stranger], 'member: full view');
    assert.deepEqual(await byEmail(), [sharer], 'member: email search');
    await setMembership('guest', true);
    assert.deepEqual(await strangerIds(), [], 'made a guest: next request narrows');
    assert.deepEqual(await byEmail(), [], 'made a guest: no email search');
    await setMembership('member', false);
    assert.deepEqual(await strangerIds(), [], 'removed: next request narrows');
    await setMembership('admin', true);
    assert.deepEqual(await strangerIds(), [stranger], 'back as admin: full view again');
    for (const [role, active] of [['guest', true], ['member', false], ['owner', true]] as const) {
      await setMembership(role, active);
      for (const q of [nameOf(stranger), emailOf(sharer), nameOf(sharer)]) await pair(shifter, q, `shifter ${role}/${active} / ${q}`);
    }
  } finally {
    await setMembership('member', true);
  }
});

test('per-call numbers (informational): statements, returned rows, DB time p50/p95', async () => {
  const rounds = 40;
  const summary: Record<string, unknown> = {};
  for (const [label, viewer] of [['member', sharer], ['guest', guest], ['agent', looseAgent]] as const) {
    const times = { old: [] as number[], new: [] as number[] };
    let oldTally: Tally | null = null, newTally: Tally | null = null;
    for (let i = 0; i < rounds; i += 1) {
      const { oldRun, newRun } = await pair(viewer, nameOf(sharer), `${label} round ${i}`);
      times.old.push(oldRun.tally.ms); times.new.push(newRun.tally.ms);
      oldTally = oldRun.tally; newTally = newRun.tally;
    }
    const pct = (values: number[], p: number) => {
      const sorted = [...values].sort((a, b) => a - b);
      return Number(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!.toFixed(3));
    };
    summary[label] = {
      old: { statements: oldTally!.statements, rows: oldTally!.rows, p50_ms: pct(times.old, 0.5), p95_ms: pct(times.old, 0.95) },
      new: { statements: newTally!.statements, rows: newTally!.rows, p50_ms: pct(times.new, 0.5), p95_ms: pct(times.new, 0.95) },
    };
  }
  console.log(`SPEED_S3_SEARCH_PEOPLE ${JSON.stringify(summary)}`);
});

test('the people statement looks the role up once, not once per use', () => {
  for (const viewer of [owner, guest, ghost]) {
    const text = newStatement(viewer, 'x').sql;
    const count = (needle: string) => text.split(needle).length - 1;
    assert.equal(count('FROM org_members full_view_member'), 1, 'one membership and role lookup');
    assert.equal(count('FROM users full_view_user'), 1, 'one agent fallback lookup');
    assert.equal(count('FROM agent_employees full_view_employee'), 1, 'one agent employee lookup');
  }
});

test('more than five matches: old and new both return five of the people the viewer may see', async () => {
  // Members, an agent with no membership, and owners see all nine; a guest and
  // an agent made a guest see the six who share their room.
  for (const viewer of [owner, sharer, stranger, looseAgent, guest, guestAgent]) {
    const { newRun } = await pair(viewer, 'Crowd', `${viewer.slice(0, 8)} / Crowd`, true);
    if (viewer === guest || viewer === guestAgent) {
      assert.ok(newRun.value.every((row) => crowdShared.includes(row.id)), 'a guest sees only people who share a room');
      assert.ok(newRun.value.every((row) => row.email === null), 'and no email');
    }
    await pair(viewer, 'Crowd Hidden', `${viewer.slice(0, 8)} / Crowd Hidden`);
  }
});

test('more than five matches where users order and membership order differ: five of the people the viewer may see', async () => {
  for (const viewer of [owner, sharer, stranger, looseAgent, looseEmployee, guest, guestAgent, twoOrgGuest]) {
    const { newRun } = await pair(viewer, 'Mob', `${viewer.slice(0, 8)} / Mob`, true);
    if (viewer === guest || viewer === guestAgent || viewer === twoOrgGuest) {
      assert.ok(newRun.value.every((row) => mobShared.includes(row.id)), 'a guest sees only people who share a room');
      assert.ok(newRun.value.every((row) => row.email === null), 'and no email');
    }
    // Every fixture person matches the run tag: a broad match, cut to five.
    await pair(viewer, run, `${viewer.slice(0, 8)} / broad`, true);
  }
});

// Plans. The shape is the plan's join and scan nodes, InitPlans and SubPlans
// left out, and the Result and Subquery Scan wrappers the new statement adds
// (its gate on the caller's view) passed through: the gate costs no other
// plan. New table statistics between two plans may change the second, so the
// old plans are read again after the new one and compared once they agree.
type PlanNode = {
  'Node Type': string; 'Relation Name'?: string; 'Index Name'?: string; 'Parent Relationship'?: string;
  'Actual Loops'?: number; Plans?: PlanNode[];
};
type Query = { sql: string; params: unknown[] };
async function plan(query: Query, analyze = false): Promise<PlanNode> {
  const res = await c.query(`EXPLAIN (FORMAT JSON, COSTS OFF${analyze ? ', ANALYZE, TIMING OFF' : ''}) ${query.sql}`, query.params);
  return (res.rows[0] as { 'QUERY PLAN': Array<{ Plan: PlanNode }> })['QUERY PLAN'][0]!.Plan;
}
const mainChildren = (node: PlanNode) =>
  (node.Plans ?? []).filter((child) => child['Parent Relationship'] !== 'InitPlan' && child['Parent Relationship'] !== 'SubPlan');
function shapeOf(node: PlanNode): string[] {
  const own = node['Node Type'] === 'Result' || node['Node Type'] === 'Subquery Scan'
    ? [] : [[node['Node Type'], node['Relation Name'] ?? '', node['Index Name'] ?? ''].join(':')];
  return [...own, ...mainChildren(node).flatMap(shapeOf)];
}
/** The new statement's two branches: [full view, guest view]. */
function branches(root: PlanNode): [PlanNode, PlanNode] {
  const find = (node: PlanNode): PlanNode | null =>
    node['Node Type'] === 'Append' ? node : mainChildren(node).map(find).find(Boolean) ?? null;
  const append = find(root);
  assert.ok(append, 'the new statement is a UNION ALL of two branches');
  const parts = mainChildren(append);
  assert.equal(parts.length, 2);
  return [parts[0]!, parts[1]!];
}
/** True when some scan in the subtree ran. */
const ran = (node: PlanNode): boolean =>
  (/Scan$/.test(node['Node Type']) && node['Node Type'] !== 'Subquery Scan' && (node['Actual Loops'] ?? 0) > 0)
  || mainChildren(node).some(ran);

test('each branch of the new statement is planned exactly like the old statement for that view', async () => {
  for (const viewer of [owner, guest, looseAgent, ghost]) {
    for (const q of ['Crowd', 'Mob', run, nameOf(sharer), emailOf(stranger)]) {
      const label = `${viewer.slice(0, 8)} / ${q}`;
      const oldShapes = async () => {
        const shapes: string[][] = [];
        for (const asGuest of [false, true]) {
          shapes.push(shapeOf(await plan(oldPeopleQuery({ orgId: org, userId: viewer, guest: asGuest }, org, q).toSQL())));
        }
        return shapes;
      };
      let old = await oldShapes(), fresh: string[][] = [], settled = false;
      for (let attempt = 0; attempt < 5 && !settled; attempt += 1) {
        fresh = branches(await plan(newStatement(viewer, q))).map(shapeOf);
        const again = await oldShapes();
        settled = isDeepStrictEqual(again, old);
        old = again;
      }
      assert.ok(settled, `${label}: the old plans stay the same around the new one`);
      assert.deepEqual(fresh[0], old[0], `${label}: full-view branch = old member statement`);
      assert.deepEqual(fresh[1], old[1], `${label}: guest branch = old guest statement`);
    }
  }
});

test('only the branch for the caller\'s live view reads any rows', async () => {
  for (const [viewer, isGuest] of [[owner, false], [sharer, false], [looseAgent, false], [guest, true], [guestAgent, true], [ghost, true]] as const) {
    const [full, guestView] = branches(await plan(newStatement(viewer, 'Mob'), true));
    assert.equal(ran(full), !isGuest, `${viewer.slice(0, 8)}: full-view branch ${isGuest ? 'skipped' : 'ran'}`);
    assert.equal(ran(guestView), isGuest, `${viewer.slice(0, 8)}: guest branch ${isGuest ? 'ran' : 'skipped'}`);
  }
});

test('no widening mid-request: role and list are read by one statement', async () => {
  const setMembership = (role: string, active: boolean) =>
    c.query(`UPDATE org_members SET role = $3, is_active = $4 WHERE org_id = $1 AND user_id = $2`, [org, shifter, role, active]);
  // Commits the change once, just before the first statement `when` picks;
  // the returned check says whether it ran and before which statement.
  const changeBefore = (when: (index: number, text: string) => boolean, role: string, active: boolean) => {
    const seen = { fired: false, index: -1, text: '' };
    beforeStatement = async (index, text) => {
      if (seen.fired || !when(index, text)) return;
      seen.fired = true; seen.index = index; seen.text = text;
      await setMembership(role, active);
    };
    return seen;
  };
  const isPeopleStatement = (text: string) => text.includes('search_people_viewer');
  try {
    for (const [role, active] of [['guest', true], ['member', false]] as const) {
      // Old code: the role was read by statement 0 and the list by statement 1.
      // A change committed between them still listed with the member view.
      await setMembership('member', true);
      const oldChange = changeBefore((index) => index === 1, role, active);
      const old = await counted(() => oldPeopleGroup({ id: shifter, org_id: org }, nameOf(stranger)));
      beforeStatement = null;
      assert.ok(oldChange.fired, 'the change ran between the old statements');
      assert.equal(old.tally.statements, 2);
      assert.deepEqual(ids(old.value), [stranger], `old (${role}/${active}): the stale view outlived the change`);

      // New: one statement, so there is no point between the role and the list.
      // A change committed just before it narrows it.
      await setMembership('member', true);
      const freshChange = changeBefore((_index, text) => isPeopleStatement(text), role, active);
      const fresh = await counted(() => searchPeopleGroup({ orgId: org, userId: shifter, q: nameOf(stranger) }));
      beforeStatement = null;
      assert.ok(freshChange.fired && freshChange.index === 0, 'the change ran just before the people statement');
      assert.equal(fresh.tally.statements, 1, 'role and list in one statement');
      assert.deepEqual(fresh.value, [], `new (${role}/${active}): the change narrows this very statement`);

      // Through the route, the session still claiming member, the change
      // committed after the route's earlier statements and just before the
      // people statement: the people group is narrowed.
      await setMembership('member', true);
      const routeChange = changeBefore((_index, text) => isPeopleStatement(text), role, active);
      const routed = await counted(() => routePeople(shifter, 'member', nameOf(stranger)));
      beforeStatement = null;
      assert.ok(routeChange.fired, 'the change ran inside the request');
      assert.ok(routeChange.index > 0, 'after other statements of the same request');
      assert.deepEqual(routed.value, [], `route (${role}/${active}): narrowed mid-request`);

      // And committed right after the people statement: that statement had
      // already read the member view, as one consistent snapshot; the next
      // request, same session, is narrowed.
      // The change is committed once the people statement has returned, so it
      // cannot land before that statement reads, whatever else is in flight.
      await setMembership('member', true);
      const afterChange = { fired: false };
      afterStatement = async (text) => {
        if (afterChange.fired || !isPeopleStatement(text)) return;
        afterChange.fired = true;
        await setMembership(role, active);
      };
      const late = await counted(() => routePeople(shifter, 'member', nameOf(stranger)));
      afterStatement = null;
      assert.ok(afterChange.fired, 'the route ran the people statement, and the change ran right after it, inside the request');
      assert.deepEqual(ids(late.value as Array<{ id: string }>), [stranger], 'read before the change: the member view');
      assert.deepEqual(await routePeople(shifter, 'member', nameOf(stranger)), [], 'next request: narrowed');
    }
  } finally {
    beforeStatement = null;
    afterStatement = null;
    await setMembership('member', true);
  }
});

test('route-level numbers (informational): statements and rows per GET /api/search', async () => {
  const summary: Record<string, unknown> = {};
  for (const [label, viewer] of [['member', sharer], ['guest', guest], ['agent', looseAgent]] as const) {
    const routeRun = await counted(async () => {
      const res = await app(viewer, 'member').request(`/api/search?q=${encodeURIComponent('Crowd')}`);
      assert.equal(res.status, 200);
      return res.json();
    });
    const group = await pair(viewer, 'Crowd', `${label} route`, true);
    summary[label] = {
      route_new: { statements: routeRun.tally.statements, rows: routeRun.tally.rows },
      // The old route ran the same statements except the people group's lookup.
      route_old_derived: {
        statements: routeRun.tally.statements + (group.oldRun.tally.statements - group.newRun.tally.statements),
        rows: routeRun.tally.rows + (group.oldRun.tally.rows - group.newRun.tally.rows),
      },
    };
  }
  console.log(`SPEED_S3_SEARCH_ROUTE ${JSON.stringify(summary)}`);
});

test('broad and cut matches (informational): statements, rows, DB time p50/p95, old and new', async () => {
  const rounds = 40;
  const pct = (values: number[], p: number) => {
    const sorted = [...values].sort((a, b) => a - b);
    return Number(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!.toFixed(3));
  };
  const summary: Record<string, unknown> = {};
  for (const [label, viewer] of [['member', sharer], ['guest', guest], ['agent', looseAgent]] as const) {
    for (const [qLabel, q] of [['broad', run], ['mob', 'Mob'], ['crowd', 'Crowd']] as const) {
      const times = { old: [] as number[], new: [] as number[] };
      let last: Awaited<ReturnType<typeof pair>> | null = null;
      for (let i = 0; i < rounds; i += 1) {
        last = await pair(viewer, q, `${label} ${qLabel} round ${i}`, true);
        times.old.push(last.oldRun.tally.ms); times.new.push(last.newRun.tally.ms);
      }
      summary[`${label}/${qLabel}`] = {
        old: { statements: last!.oldRun.tally.statements, rows: last!.oldRun.tally.rows, p50_ms: pct(times.old, 0.5), p95_ms: pct(times.old, 0.95) },
        new: { statements: last!.newRun.tally.statements, rows: last!.newRun.tally.rows, p50_ms: pct(times.new, 0.5), p95_ms: pct(times.new, 0.95) },
      };
    }
  }
  console.log(`SPEED_S3_SEARCH_PEOPLE_BROAD ${JSON.stringify(summary)}`);
});
