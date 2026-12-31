/**
 * A query that names its workspace reads the reader's role once
 * (visibleTaskSql, visibleTaskCondition with a known workspace), and a list of
 * projects collects a guest's projects once (visibleListedProjectSql). Both
 * must answer for every task, project and reader exactly as the rule written
 * per row, which is kept below, in this file only.
 *
 * A random workspace with fixed seeds: open, restricted, deleted and unassigned
 * tasks; live, archived and deleted projects, some linked to rooms, archived
 * rooms and a room of another workspace; and owners, admins, members, guests,
 * removed and deactivated people and agents. The routes that count tasks per
 * project are compared with the counts the rule per row gives.
 *
 * Run alone against a disposable database:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/listed-visibility-same-answer-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { Hono } from 'hono';
import pg from 'pg';
import { projects, savedViews, tasks } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { listedProjectHiddenFromGuestSql, projectAliasColumns, projectHiddenFromGuestSql, visibleListedProjectSql, visibleProjectSql } from '../src/lib/project-visibility.js';
import { visibleSavedViewSql } from '../src/lib/saved-view-visibility.js';
import { calendarDayInZone } from '../src/lib/task-dates.js';
import { taskAliasColumns, visibleTaskCondition, visibleTaskSql } from '../src/lib/task-visibility.js';
import { dashboardRoutes } from '../src/routes/dashboard.js';
import { projectRoutes } from '../src/routes/projects.js';
import { teamRoutes } from '../src/routes/teams.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// ── The rules per row ─────────────────────────────────────────────────────

const fullViewPerRow = (user: string, org: string) => sql`COALESCE(
  (SELECT m.role IN ('owner', 'admin', 'member') FROM org_members m
    WHERE m.org_id = ${sql.raw(org)} AND m.user_id = ${user} AND m.is_active = true),
  (SELECT u.kind = 'agent' OR COALESCE((SELECT true FROM agent_employees e
      WHERE e.user_id = u.id AND e.org_id = ${sql.raw(org)} LIMIT 1), false) FROM users u WHERE u.id = ${user}),
  false)`;

function taskPerRow(user: string, t: string): SQL {
  const col = (name: string) => sql.raw(`${t}.${name}`);
  const named = sql`(COALESCE(${col('assignee_id')} = ${user}, false) OR COALESCE(${col('created_by')} = ${user}, false)
    OR coalesce(${col('metadata')}->'visible_user_ids', '[]'::jsonb) ? ${user}
    OR COALESCE((SELECT true FROM task_assignees a WHERE a.task_id = ${col('id')} AND a.user_id = ${user} LIMIT 1), false))`;
  const led = sql`COALESCE((SELECT true FROM projects lp WHERE lp.id = ${col('project_id')} AND lp.lead_id = ${user}), false)`;
  const open = sql`coalesce(${col('metadata')}->>'visibility', 'org') != 'restricted'`;
  return sql`COALESCE(((${open} OR ${named} OR ${led})
    AND (${fullViewPerRow(user, `${t}.org_id`)} OR ${named} OR ${led}
      OR (COALESCE((SELECT true FROM project_spaces ps
          JOIN space_members sm ON sm.space_id = ps.space_id AND sm.user_id = ${user}
          JOIN spaces s ON s.id = ps.space_id AND s.org_id = ${col('org_id')}
          WHERE ps.project_id = ${col('project_id')} LIMIT 1), false) AND ${open}))), false)`;
}

/** Shared with them: a guest leads it, or is in a room linked to it. */
function sharedProjectPerRow(user: string, p: string): SQL {
  const col = (name: string) => sql.raw(`${p}.${name}`);
  return sql`COALESCE((${fullViewPerRow(user, `${p}.org_id`)}
    OR COALESCE(${col('lead_id')} = ${user}, false)
    OR COALESCE((SELECT true FROM project_spaces cl
        JOIN space_members cm ON cm.space_id = cl.space_id AND cm.user_id = ${user}
        JOIN spaces cs ON cs.id = cl.space_id AND cs.org_id = ${col('org_id')}
        WHERE cl.project_id = ${col('id')} LIMIT 1), false)), false)`;
}

/** Seen: shared with them, or a task in it that they see. */
function projectPerRow(user: string, p: string): SQL {
  const col = (name: string) => sql.raw(`${p}.${name}`);
  return sql`COALESCE((${sharedProjectPerRow(user, p)}
    OR COALESCE((SELECT true FROM tasks ct WHERE ct.project_id = ${col('id')} AND ct.org_id = ${col('org_id')} AND ct.is_deleted = false
        AND ${taskPerRow(user, 'ct')} LIMIT 1), false)), false)`;
}

function savedViewPerRow(user: string, org: string, project = sharedProjectPerRow): SQL {
  const refShown = (ref: SQL) => sql`NOT COALESCE((SELECT rp.is_deleted OR NOT ${project(user, 'rp')}
    FROM projects rp WHERE rp.id = ${ref} AND rp.org_id = v.org_id), false)`;
  return sql`(v.org_id = ${org} AND (v.user_id = ${user} OR (v.is_shared = true
    AND CASE WHEN v.project_id IS NULL THEN ${fullViewPerRow(user, 'v.org_id')}
      ELSE COALESCE((SELECT NOT vp.is_deleted AND ${project(user, 'vp')} FROM projects vp WHERE vp.id = v.project_id AND vp.org_id = v.org_id), false) END
    AND ${refShown(sql`v.config->>'projectId'`)} AND ${refShown(sql`v.config->'filters'->>'projectId'`)})))`;
}

// ── The world ─────────────────────────────────────────────────────────────

const url = safeTestDatabaseUrl();
const unavailable = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const run = randomUUID().slice(0, 8);
const org = `lvs-org-${run}`, otherOrg = `lvs-other-${run}`;
const id = (name: string) => `lvs-${name}-${run}`;

/** [name, role here or null, active, kind, agent employee of] */
const PEOPLE: ReadonlyArray<readonly [string, string | null, boolean, 'human' | 'agent', string | null]> = [
  ['owner', 'owner', true, 'human', null],
  ['admin', 'admin', true, 'human', null],
  ['member', 'member', true, 'human', null],
  ['busy', 'member', true, 'human', null],
  ['guest-rooms', 'guest', true, 'human', null],
  ['guest-left', 'guest', true, 'human', null],
  ['guest-tasks', 'guest', true, 'human', null],
  ['guest-watcher', 'guest', true, 'human', null],
  ['guest-leads', 'guest', true, 'human', null],
  ['guest-new', 'guest', true, 'human', null],
  ['removed', null, true, 'human', null],
  ['inactive-owner', 'owner', false, 'human', null],
  ['inactive-guest', 'guest', false, 'human', null],
  ['agent-user', null, true, 'agent', null],
  ['agent-guest', 'guest', true, 'agent', null],
  ['agent-inactive', 'member', false, 'agent', null],
  ['employee', null, true, 'human', org],
  ['employee-guest', 'guest', true, 'human', org],
  ['employee-elsewhere', null, true, 'human', otherOrg],
];
const READERS = [...PEOPLE.map(([name]) => id(name)), id('nobody')];
/** People tasks name at random; the watcher only ever watches, and the rest are named nowhere. */
const NAMED = ['member', 'busy', 'guest-rooms', 'guest-left', 'guest-tasks', 'removed', 'inactive-guest', 'agent-user', 'agent-guest', 'employee-guest'].map(id);
const PROJECTS = 60, TASKS = 1500, TEAM = id('team');
let client: pg.Client;

/** mulberry32: the same world on every run. */
function randomOf(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6D2B79F5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const random = randomOf(172);
const chance = (p: number) => random() < p;
const pick = <T,>(from: readonly T[]) => from[Math.floor(random() * from.length)]!;

async function insert(table: string, rows: Array<Record<string, unknown>>) {
  if (rows.length === 0) return;
  const columns = Object.keys(rows[0]!);
  await client.query(`INSERT INTO ${table} (${columns.join(',')}) SELECT ${columns.join(',')} FROM jsonb_populate_recordset(NULL::${table}, $1::jsonb)`, [JSON.stringify(rows)]);
}

const now = new Date().toISOString();
const stamps = { created_at: now, updated_at: now };

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  for (const orgId of [org, otherOrg]) await client.query('INSERT INTO orgs (id, name, slug) VALUES ($1, $1, $1)', [orgId]);
  for (const [name, role, active, kind, employeeOf] of PEOPLE) {
    await client.query('INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, $1, $3, $4)', [id(name), `${id(name)}@test.local`, kind, kind === 'agent']);
    if (role) await client.query('INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, $4, $5)', [randomUUID(), org, id(name), role, active]);
    if (employeeOf) await client.query("INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, created_by) VALUES ($1, $2, $3, $4, $4, 'superintendent', '', $5)", [randomUUID(), employeeOf, id(name), id(name), id('owner')]);
  }
  // A guest here who owns the other workspace: that role says nothing here.
  await client.query("INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, 'owner', true)", [randomUUID(), otherOrg, id('guest-tasks')]);
  const room = (name: string, orgId = org, archived = false) => client.query(
    "INSERT INTO spaces (id, org_id, name, type, created_by, is_archived) VALUES ($1, $2, $1, 'private', $3, $4)", [id(name), orgId, id('owner'), archived]);
  await room('room'); await room('left-room'); await room('old-room', org, true); await room('other-room', otherOrg);
  for (const [space, people] of Object.entries({
    room: ['guest-rooms', 'member', 'agent-guest', 'inactive-guest'], 'left-room': ['member'], 'old-room': ['guest-rooms', 'employee-guest'],
    'other-room': ['guest-new', 'guest-tasks'],
  })) for (const name of people) await client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), id(space), id(name)]);

  await insert('projects', Array.from({ length: PROJECTS }, (_, n) => ({
    id: id(`project-${n}`), org_id: n % 12 === 11 ? otherOrg : org, name: `Project ${n}`, prefix: `LV${n}`, task_counter: 0,
    lead_id: n % 9 === 4 ? id('guest-leads') : chance(0.5) ? pick(NAMED) : null,
    is_archived: n % 7 === 3, is_deleted: n % 8 === 5, deleted_at: n % 8 === 5 ? now : null, ...stamps,
  })));
  await insert('project_spaces', Array.from({ length: PROJECTS }, (_, n) => n).filter((n) => n % 5 < 3).map((n) => ({
    id: randomUUID(), project_id: id(`project-${n}`), space_id: id(pick(['room', 'left-room', 'old-room', 'other-room'])),
  })));
  const taskRows = Array.from({ length: TASKS }, (_, n) => {
    // Every other project gets few tasks, or none: many are tied to a guest by one task or not at all.
    const at = chance(0.9) ? Math.floor(random() * (PROJECTS / 2)) : Math.floor(random() * (PROJECTS - 5));
    const viewers = chance(0.5) ? [pick(NAMED)] : { [pick(NAMED)]: true };
    const metadata = chance(0.3) ? { visibility: 'restricted', ...(chance(0.5) ? { visible_user_ids: viewers } : {}) }
      : chance(0.1) ? { visible_user_ids: viewers } : chance(0.1) ? { visible_user_ids: null, visibility: null } : null;
    return {
      id: id(`task-${n}`), org_id: at % 12 === 11 ? otherOrg : org, project_id: id(`project-${at}`), number: n + 1, title: `Task ${n}`,
      status: pick(['backlog', 'todo', 'in_progress', 'in_review', 'done', 'cancelled']), priority: 'p2',
      assignee_id: chance(0.04) ? pick(NAMED) : chance(0.5) ? id('busy') : null,
      created_by: chance(0.03) ? pick(NAMED) : id('owner'), due_date: chance(0.6) ? new Date(Date.now() + (Math.floor(random() * 30) - 15) * 86_400_000).toISOString() : null,
      is_deleted: chance(0.2), is_template: false, sort_order: n, metadata, ...stamps,
    };
  });
  await insert('tasks', taskRows);
  const link = (share: number) => taskRows.filter(() => chance(share)).map((task) => ({ id: randomUUID(), task_id: task.id, user_id: pick(NAMED), created_at: now }));
  await insert('task_assignees', link(0.03));
  await insert('task_watchers', [...link(0.1), ...taskRows.filter(() => chance(0.2)).map((task) => ({ id: randomUUID(), task_id: task.id, user_id: id('guest-watcher'), created_at: now }))]);
  const someProject = () => id(`project-${Math.floor(random() * PROJECTS)}`);
  await insert('saved_views', Array.from({ length: 200 }, (_, n) => ({
    id: id(`view-${n}`), org_id: n % 20 === 19 ? otherOrg : org, user_id: n % 10 === 0 ? id('guest-rooms') : id('owner'), name: `View ${n}`,
    project_id: chance(0.6) ? someProject() : null, is_shared: chance(0.85),
    config: { ...(chance(0.3) ? { projectId: someProject() } : {}), ...(chance(0.3) ? { filters: { projectId: chance(0.9) ? someProject() : 'gone' } } : {}) }, ...stamps,
  })));
  await client.query("INSERT INTO teams (id, org_id, name, handle, visibility, created_by) VALUES ($1, $2, 'Team', $1, 'org', $3)", [TEAM, org, id('owner')]);
  // A guest is told of a team they are in.
  await insert('team_members', ['guest-rooms', 'guest-left', 'guest-tasks', 'guest-leads', 'guest-watcher', 'agent-guest']
    .map((name) => ({ id: randomUUID(), org_id: org, team_id: TEAM, user_id: id(name) })));
  await insert('team_resources', Array.from({ length: PROJECTS }, (_, n) => n).filter((n) => n % 2 === 0).map((n) => ({
    id: randomUUID(), org_id: org, team_id: TEAM, resource_type: 'project', resource_id: id(`project-${n}`), created_at: now,
  })));
});

after(async () => {
  if (client) {
    const orgs = [org, otherOrg];
    for (const [table, where] of [
      ['team_resources', 'org_id = ANY($1::text[])'], ['team_members', 'org_id = ANY($1::text[])'], ['teams', 'org_id = ANY($1::text[])'], ['saved_views', 'org_id = ANY($1::text[])'],
      ['task_assignees', 'task_id IN (SELECT id FROM tasks WHERE org_id = ANY($1::text[]))'], ['task_watchers', 'task_id IN (SELECT id FROM tasks WHERE org_id = ANY($1::text[]))'],
      ['tasks', 'org_id = ANY($1::text[])'], ['project_spaces', 'project_id IN (SELECT id FROM projects WHERE org_id = ANY($1::text[]))'],
      ['projects', 'org_id = ANY($1::text[])'], ['space_members', 'space_id IN (SELECT id FROM spaces WHERE org_id = ANY($1::text[]))'],
      ['spaces', 'org_id = ANY($1::text[])'], ['agent_employees', 'org_id = ANY($1::text[])'], ['org_members', 'org_id = ANY($1::text[])'],
    ] as const) await client.query(`DELETE FROM ${table} WHERE ${where}`, [orgs]);
    await client.query('DELETE FROM users WHERE id = ANY($1::text[])', [READERS]);
    await client.query('DELETE FROM orgs WHERE id = ANY($1::text[])', [orgs]);
    await client.end();
  }
  await closeDb();
});

// ── The comparisons ───────────────────────────────────────────────────────

type Answers = Record<string, boolean | null> & { id: string };
/** Every answer beside the rule per row: the same, and never NULL. Returns how many rows the reader sees. */
function same(rows: Answers[], reader: string, what: string): number {
  assert.ok(rows.length > 0, what);
  for (const { id: row, wanted, ...answers } of rows) {
    assert.equal(typeof wanted, 'boolean');
    for (const [form, answer] of Object.entries(answers)) assert.equal(answer, wanted, `${what} ${row}, ${form}, for ${reader}`);
  }
  return rows.filter((row) => row.wanted).length;
}
const rowsOf = async (query: SQL) => (await db.execute(query)).rows as Answers[];

async function compareAll(reader: string) {
  const tasksSeen = same(await db.select({
    id: tasks.id, wanted: sql<boolean>`${taskPerRow(reader, 'tasks')}`,
    known: sql<boolean>`${visibleTaskSql(reader, undefined, org)}`, joined: sql<boolean>`${visibleTaskCondition(reader, org)}`,
    row: sql<boolean>`${visibleTaskSql(reader)}`,
  }).from(tasks).innerJoin(projects, eq(projects.id, tasks.project_id)).where(eq(tasks.org_id, org)) as Answers[], reader, 'task');
  same(await rowsOf(sql`SELECT t.id, ${taskPerRow(reader, 't')} AS wanted, ${visibleTaskSql(reader, taskAliasColumns('t'), org)} AS known
    FROM tasks t WHERE t.org_id = ${org}`), reader, 'task by alias');
  const projectsSeen = same(await db.select({
    id: projects.id, wanted: sql<boolean>`${projectPerRow(reader, 'projects')}`,
    listed: sql<boolean>`${visibleListedProjectSql(reader, org)}`, single: sql<boolean>`${visibleProjectSql(reader)}`,
  }).from(projects).where(eq(projects.org_id, org)) as Answers[], reader, 'project');
  same(await rowsOf(sql`SELECT p.id, ${projectPerRow(reader, 'p')} AS wanted, ${visibleListedProjectSql(reader, org, projectAliasColumns('p'))} AS listed
    FROM projects p WHERE p.org_id = ${org}`), reader, 'project by alias');
  // By id, as a team's links name projects: one of another workspace, or none at all, is not hidden.
  same(await rowsOf(sql`SELECT named.id, ${projectHiddenFromGuestSql(reader, sql`named.id`, sql`${org}`)} AS wanted,
    ${listedProjectHiddenFromGuestSql(reader, sql`named.id`, org)} AS listed
    FROM (SELECT id FROM projects WHERE org_id IN (${org}, ${otherOrg}) UNION ALL SELECT 'gone') named(id)`), reader, 'hidden project');
  const seenViews = async (query: Promise<Array<{ id: string }>>) => (await query).map((row) => row.id).sort();
  assert.deepEqual(
    await seenViews(db.select({ id: savedViews.id }).from(savedViews).where(visibleSavedViewSql(reader, org))),
    await seenViews(rowsOf(sql`SELECT v.id FROM saved_views v WHERE ${savedViewPerRow(reader, org)}`)), `saved views for ${reader}`);
  return { tasksSeen, projectsSeen };
}

test('every reader sees the same tasks, projects and saved views as by the rule per row', { skip: unavailable }, async () => {
  const seen = new Map<string, { tasksSeen: number; projectsSeen: number }>();
  for (const reader of READERS) seen.set(reader, await compareAll(reader));
  // The world is worth comparing: some see everything, guests see some, strangers little or nothing.
  const all = seen.get(id('owner'))!.projectsSeen;
  for (const name of ['admin', 'member', 'agent-user', 'agent-inactive', 'employee']) assert.equal(seen.get(id(name))!.projectsSeen, all, name);
  for (const name of ['guest-rooms', 'guest-tasks', 'guest-leads', 'agent-guest', 'employee-guest']) {
    const { projectsSeen } = seen.get(id(name))!;
    assert.ok(projectsSeen > 0 && projectsSeen < all, `${name}: ${projectsSeen} of ${all}`);
  }
  for (const name of ['guest-watcher', 'guest-new', 'inactive-owner', 'employee-elsewhere', 'nobody']) {
    assert.deepEqual(seen.get(id(name)), { tasksSeen: 0, projectsSeen: 0 }, name);
  }
});

test('of the shared views of the projects they see, a guest is shown all but those of a project they see only through a task; nobody else misses one', { skip: unavailable }, async () => {
  const views = (await client.query('SELECT id, user_id, project_id, config FROM saved_views WHERE org_id = $1 ORDER BY id', [org])).rows;
  const ids = async (query: SQL) => new Set((await rowsOf(query)).map((row) => row.id));
  const shownTo = (reader: string, ...only: SQL[]) => db.select({ id: savedViews.id }).from(savedViews).where(and(visibleSavedViewSql(reader, org), ...only));
  const missing = new Map<string, number>();
  for (const reader of READERS) {
    const seen = await ids(sql`SELECT p.id FROM projects p WHERE p.org_id = ${org} AND ${projectPerRow(reader, 'p')}`);
    const shared = await ids(sql`SELECT p.id FROM projects p WHERE p.org_id = ${org} AND ${sharedProjectPerRow(reader, 'p')}`);
    const ofSeen = await ids(sql`SELECT v.id FROM saved_views v WHERE ${savedViewPerRow(reader, org, projectPerRow)}`);
    const shown = new Set((await shownTo(reader)).map((row) => row.id));
    const throughATask = views.filter((view) => ofSeen.has(view.id) && view.user_id !== reader
      && [view.project_id, view.config.projectId, view.config.filters?.projectId].some((project) => seen.has(project) && !shared.has(project)));
    assert.deepEqual([...ofSeen].filter((view) => !shown.has(view)).sort(), throughATask.map((view) => view.id).sort(), `missing for ${reader}`);
    assert.deepEqual([...shown].filter((view) => !ofSeen.has(view)), [], `too many for ${reader}`);
    missing.set(reader, throughATask.length);
  }
  for (const name of ['owner', 'admin', 'member', 'busy', 'agent-user', 'agent-inactive', 'employee', 'guest-leads']) assert.equal(missing.get(id(name)), 0, name);
  for (const name of ['guest-rooms', 'guest-tasks']) assert.ok(missing.get(id(name))! > 0, name);
  // One view asked for by itself is answered as in the list.
  for (const reader of ['member', 'guest-rooms', 'guest-tasks'].map(id)) {
    const listed = (await shownTo(reader)).map((row) => row.id).sort(), single: string[] = [];
    for (const view of views) single.push(...(await shownTo(reader, eq(savedViews.id, view.id))).map((row) => row.id));
    assert.deepEqual(single.sort(), listed, reader);
  }
});

test('a person who is removed, or becomes a guest, loses the view at the next read', { skip: unavailable }, async () => {
  const reader = id('member');
  const role = (set: string) => client.query(`UPDATE org_members SET ${set} WHERE org_id = $1 AND user_id = $2`, [org, reader]);
  const { projectsSeen: whole } = await compareAll(reader);
  try {
    await role("role = 'guest'");
    assert.ok((await compareAll(reader)).projectsSeen < whole);
    await role("role = 'member'");
    assert.equal((await compareAll(reader)).projectsSeen, whole);
    await role('is_active = false');
    assert.ok((await compareAll(reader)).projectsSeen < whole);
  } finally {
    await role("role = 'member', is_active = true");
  }
});

/** How often a plan read the table aliased `alias`, over all its scans. */
async function readsOf(query: SQL, alias: string): Promise<number> {
  const explained = await db.execute(sql`EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${query}`);
  let reads = 0;
  const walk = (node: any) => { if (node.Alias === alias) reads += node['Actual Loops']; (node.Plans ?? []).forEach(walk); };
  walk((explained.rows[0] as any)['QUERY PLAN'][0].Plan);
  return reads;
}

test('a statement that names its workspace reads the role once', { skip: unavailable }, async () => {
  for (const reader of ['owner', 'guest-tasks'].map(id)) {
    const query = db.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.org_id, org), visibleTaskSql(reader, undefined, org)));
    assert.equal(await readsOf(query.getSQL(), 'full_view_member'), 1, reader);
  }
});

test('a list of projects collects the tasks that name a guest once, and never for a member', { skip: unavailable }, async () => {
  const list = (reader: string) => db.select({ id: projects.id }).from(projects).where(and(eq(projects.org_id, org), visibleListedProjectSql(reader, org))).getSQL();
  assert.equal(await readsOf(list(id('guest-tasks')), 'named_task'), 1);
  assert.equal(await readsOf(list(id('member')), 'named_task'), 0);
  assert.equal(await readsOf(list(id('member')), 'full_view_member'), 1);
});

const app = (reader: string) => {
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    // The session claims a member for everybody but the owner: only org_members decides.
    c.set('user', { id: reader, org_id: org, email: `${reader}@test.local`, sid: 's', role: reader === id('owner') ? 'owner' : 'member' } as never);
    await next();
  });
  hono.route('/projects', projectRoutes);
  hono.route('/dashboard', dashboardRoutes);
  hono.route('/teams', teamRoutes);
  return hono;
};
async function read(reader: string, path: string) {
  const answer = await app(reader).request(path);
  assert.equal(answer.status, 200, `${path} for ${reader}`);
  return await answer.json() as any;
}

test('the projects list, Home and a team count the tasks the rule per row allows', { skip: unavailable }, async () => {
  for (const reader of ['owner', 'busy', 'guest-rooms', 'guest-left', 'guest-tasks', 'guest-leads', 'guest-watcher', 'agent-guest'].map(id)) {
    const counted = await db.execute(sql`SELECT p.id, p.is_archived,
        (SELECT count(*)::int FROM tasks t WHERE t.project_id = p.id AND t.is_deleted = false AND t.is_template = false AND ${taskPerRow(reader, 't')}) AS total,
        (SELECT count(*)::int FROM tasks t WHERE t.project_id = p.id AND t.is_deleted = false AND t.is_template = false AND t.status = 'done' AND ${taskPerRow(reader, 't')}) AS done,
        (SELECT count(*)::int FROM tasks t WHERE t.project_id = p.id AND t.is_deleted = false AND t.is_template = false AND (t.assignee_id = ${reader} OR EXISTS (SELECT 1 FROM task_assignees a WHERE a.task_id = t.id AND a.user_id = ${reader})) AND ${taskPerRow(reader, 't')}) AS mine
      FROM projects p WHERE p.org_id = ${org} AND p.is_deleted = false AND ${projectPerRow(reader, 'p')}`);
    const wanted = (counted.rows as Array<{ id: string; is_archived: boolean; total: number; done: number; mine: number }>).sort((a, b) => a.id.localeCompare(b.id));
    const byId = (rows: Array<{ id: string }>) => [...rows].sort((a, b) => a.id.localeCompare(b.id));
    const listed = byId(await read(reader, '/projects?include_archived=true')) as any[];
    assert.deepEqual(listed.map((p) => [p.id, p.total_tasks, p.done_tasks]), wanted.map((p) => [p.id, p.total, p.done]), `projects for ${reader}`);
    if (reader === id('guest-watcher')) assert.deepEqual(listed, []);
    if (reader === id('owner')) assert.ok(listed.some((p) => p.total_tasks === 0 && p.done_tasks === 0));
    const live = wanted.filter((p) => !p.is_archived);
    const home = byId((await read(reader, '/dashboard?tz=UTC')).projects) as any[];
    assert.deepEqual(home.map((p) => [p.id, p.total_tasks, p.done_tasks, p.my_tasks]), live.map((p) => [p.id, p.total, p.done, p.mine]), `Home for ${reader}`);

    const today = calendarDayInZone('UTC', 0), week = calendarDayInZone('UTC', 7);
    const [team] = (await db.execute(sql`SELECT count(*)::int AS open,
        (count(*) FILTER (WHERE t.due_date::date < ${today}::date))::int AS overdue,
        (count(*) FILTER (WHERE t.due_date::date BETWEEN ${today}::date AND ${week}::date))::int AS due_soon,
        (count(*) FILTER (WHERE t.status = 'in_review'))::int AS in_review
      FROM tasks t WHERE t.org_id = ${org} AND t.is_deleted = false AND t.status NOT IN ('done', 'cancelled') AND ${taskPerRow(reader, 't')}
        AND t.project_id IN (SELECT r.resource_id FROM team_resources r JOIN projects p ON p.id = r.resource_id
          WHERE r.team_id = ${TEAM} AND ${projectPerRow(reader, 'p')})`)).rows as any[];
    const { attention, workload } = await read(reader, `/teams/${TEAM}/dashboard?tz=UTC`);
    assert.deepEqual({ open: workload.open_tasks, overdue: attention.overdue_tasks, due_soon: attention.due_soon_tasks, in_review: attention.in_review_tasks }, team, `team for ${reader}`);
    assert.equal(Object.values<number>(workload.by_status).reduce((sum, n) => sum + n, 0), team.open);
  }
});

test('a workspace without projects lists none', { skip: unavailable }, async () => {
  await client.query('UPDATE projects SET is_deleted = NOT is_deleted WHERE org_id = $1 AND is_deleted = false', [org]);
  assert.deepEqual(await read(id('owner'), '/projects'), []);
});
