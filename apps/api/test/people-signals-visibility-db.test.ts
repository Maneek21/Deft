/**
 * Team health, 1:1 prep and the People Graph read only what their reader can read.
 *
 * Defty's get_team_health tool and the 1:1 prep go to one owner or admin:
 * every count, space name, pattern and model prompt in them comes only from
 * content that person can read (readableSpaceSql, visibleTaskSql,
 * visibleWikiPageCondition). The People Graph tables (people_interactions,
 * people_expertise, people_patterns, people_relationships) are shared with the
 * whole workspace (find_expert, get_team_dynamics, the 1:1 prep, team
 * health), so they are built only from content every member can read: public,
 * unarchived rooms (workspaceReadableSpaceSql), unrestricted tasks
 * (unrestrictedTaskCondition) and org wiki pages (workspaceWikiPageSql).
 *
 * A private room, a DM, a group DM and an archived public room the reader is
 * not in, a private wiki page and a restricted task contribute nothing, on
 * the AI path and on the fallback paths (model error, unparseable model
 * reply). A person's own dashboard still counts their own activity.
 *
 * Each case builds the readable content first, runs, then adds the unreadable
 * content and runs again: the second result, the stored graph and the model
 * prompts must be identical to the first.
 *
 * Real SQL and services; the model, org AI config and socket are mocked.
 * With DATABASE_URL and DEFT_TEST_DATABASE_URL set to the disposable database:
 * pnpm --filter @deft/api exec tsx --experimental-test-module-mocks --test \
 *   --test-concurrency=1 --test-force-exit test/people-signals-visibility-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, mock, test } from 'node:test';
import pg from 'pg';
import { Hono } from 'hono';
import { processTestDatabaseUrl } from './fixtures/safe-test-database-target.js';

type Mode = 'ai' | 'throw' | 'unparseable';
let mode: Mode = 'ai';
const calls: Array<{ task: string; content: string }> = [];
const config = { peopleSignalsFixture: true };
// Every unreadable row carries this marker; no model prompt may contain it.
const HIDDEN = 'HIDDEN-CONTENT';
const AI_PREP = { summary: 'AI-PREP', wins: [], currentFocus: [], concerns: [], talkingPoints: [], commitments: [] };

const actualSocket = await import('../src/socket.js');
mock.module(new URL('../src/socket.ts', import.meta.url).href, { namedExports: {
  ...actualSocket,
  emitToUser: () => {},
} });

/** One topic per numbered line: "secret-topic" for unreadable text, else "visible-topic". */
function topicsFor(prompt: string): string {
  const lines = prompt.split('\n').filter((line) => /^\[\d+\] /.test(line));
  return JSON.stringify(lines.map((line) => ({
    idx: Number(line.slice(1, line.indexOf(']'))),
    topics: [line.includes(HIDDEN) ? 'secret-topic' : 'visible-topic'],
  })));
}

const actualLlm = await import('../src/lib/llm.js');
mock.module(new URL('../src/lib/llm.ts', import.meta.url).href, { namedExports: {
  ...actualLlm,
  llm: async (params: { task: string; orgConfig: unknown; messages: Array<{ content: string }> }) => {
    assert.equal(params.orgConfig, config, 'the service uses the mocked org config');
    const content = params.messages[0]!.content;
    calls.push({ task: params.task, content });
    if (mode === 'throw') throw new Error('deliberate offline model');
    if (params.task === 'extract') return { text: mode === 'unparseable' ? 'not json' : topicsFor(content) };
    if (mode === 'unparseable') return { text: 'not json' };
    return { text: JSON.stringify(AI_PREP) };
  },
} });
const actualConfig = await import('../src/lib/org-ai-config.js');
mock.module(new URL('../src/lib/org-ai-config.ts', import.meta.url).href, { namedExports: {
  ...actualConfig,
  getOrgAIConfig: async () => config,
  hasAnyAIProvider: async () => true,
} });

const { runFullPeopleGraph } = await import('../src/services/people-graph.js');
const { generateOneOnePrep } = await import('../src/services/oneone-prep.js');
const { executeToolCall } = await import('../src/lib/agent-context.js');
const { dashboardRoutes } = await import('../src/routes/dashboard.js');
const { closeDb } = await import('../src/lib/db.js');
after(closeDb);

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

type Fixture = {
  c: pg.Client; org: string; project: string; taskNumber: number;
  owner: string; admin: string; subject: string; peer1: string; peer2: string; bystander: string;
  pub: string; pub2: string; joined: string; priv: string; dm: string; gdm: string; arch: string;
};

const GRAPH_TABLES = ['people_interactions', 'people_expertise', 'people_patterns', 'people_relationships'];

async function withFixture(run: (f: Fixture) => Promise<void>) {
  assert.ok(processTestDatabaseUrl(), 'matching explicit disposable database required');
  const c = new pg.Client({ connectionString: process.env.DEFT_TEST_DATABASE_URL });
  await c.connect();
  const f: Fixture = {
    c, org: randomUUID(), project: randomUUID(), taskNumber: 0,
    owner: randomUUID(), admin: randomUUID(), subject: randomUUID(), peer1: randomUUID(), peer2: randomUUID(), bystander: randomUUID(),
    pub: randomUUID(), pub2: randomUUID(), joined: randomUUID(), priv: randomUUID(), dm: randomUUID(),
    gdm: randomUUID(), arch: randomUUID(),
  };
  const people = [f.owner, f.admin, f.subject, f.peer1, f.peer2, f.bystander];
  const roomIds = [f.pub, f.pub2, f.joined, f.priv, f.dm, f.gdm, f.arch];
  try {
    await c.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1)', [f.org]);
    const roles: Array<[string, string, string]> = [
      [f.owner, 'owner', 'Signals Owner'], [f.admin, 'admin', 'Signals Admin'],
      [f.subject, 'member', 'Signals Subject'], [f.peer1, 'member', 'Signals Peer One'], [f.peer2, 'member', 'Signals Peer Two'],
      // A member in none of the rooms, for the member's view.
      [f.bystander, 'member', 'Signals Bystander'],
    ];
    for (const [id, role, name] of roles) {
      await c.query("INSERT INTO users(id,email,name,timezone) VALUES($1,$1||'@people-signals.test',$2,'UTC')", [id, name]);
      await c.query('INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,true)',
        [randomUUID(), f.org, id, role]);
    }
    // Rooms start empty; each seed step adds its own members, so a membership
    // in an unreadable room only exists once the unreadable content does.
    const rooms: Array<[string, string, string, boolean]> = [
      [f.pub, 'public', `signals-pub-${f.pub}`, false],
      [f.pub2, 'public', `signals-pub2-${f.pub2}`, false],
      [f.joined, 'private', `signals-joined-${f.joined}`, false],
      [f.priv, 'private', `${HIDDEN}-priv-${f.priv}`, false],
      [f.dm, 'dm', `${HIDDEN}-dm-${f.dm}`, false],
      [f.gdm, 'group_dm', `${HIDDEN}-gdm-${f.gdm}`, false],
      [f.arch, 'public', `${HIDDEN}-arch-${f.arch}`, true],
    ];
    for (const [id, type, name, archived] of rooms) {
      await c.query('INSERT INTO spaces(id,org_id,name,type,created_by,is_archived) VALUES($1,$2,$3,$4,$5,$6)',
        [id, f.org, name, type, f.subject, archived]);
    }
    await c.query('INSERT INTO projects(id,org_id,name,prefix) VALUES($1,$2,$3,$4)', [f.project, f.org, 'Signals Project', 'PSV']);
    calls.length = 0;
    await run(f);
  } finally {
    // Only this fixture's rows, including when a red assertion interrupts the test.
    try {
      for (const table of [...GRAPH_TABLES, 'oneone_preps', 'notifications', 'wiki_links', 'messages']) {
        await c.query(`DELETE FROM ${table} WHERE org_id = $1`, [f.org]);
      }
      await c.query('DELETE FROM wiki_pages WHERE org_id = $1', [f.org]);
      await c.query('DELETE FROM task_activity WHERE org_id = $1', [f.org]);
      await c.query('DELETE FROM task_assignees WHERE task_id IN (SELECT id FROM tasks WHERE org_id = $1)', [f.org]);
      await c.query('DELETE FROM tasks WHERE org_id = $1', [f.org]);
      await c.query('DELETE FROM projects WHERE org_id = $1', [f.org]);
      await c.query('DELETE FROM space_members WHERE space_id = ANY($1::text[])', [roomIds]);
      await c.query('DELETE FROM spaces WHERE id = ANY($1::text[])', [roomIds]);
      await c.query('DELETE FROM org_members WHERE org_id = $1', [f.org]);
      await c.query('DELETE FROM orgs WHERE id = $1', [f.org]);
      await c.query('DELETE FROM users WHERE id = ANY($1::text[])', [people]);
    } finally { await c.end(); }
  }
}

function ago(ms: number): string {
  return new Date(Date.now() - ms).toISOString();
}

async function join(f: Fixture, room: string, users: string[]) {
  for (const user of users) {
    await f.c.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room, user]);
  }
}

async function message(f: Fixture, space: string, user: string, content: string, at: string, parentId?: string) {
  const id = randomUUID();
  await f.c.query('INSERT INTO messages(id,org_id,space_id,user_id,content,created_at,parent_id) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [id, f.org, space, user, content, at, parentId ?? null]);
  return id;
}

/**
 * One room's worth of conversation: the peer mentions the subject (by id, as
 * the editor stores it), the subject replies in the thread 10 minutes later,
 * and posts twice more.
 */
async function conversation(f: Fixture, room: string, text: string, startMinutesAgo: number) {
  const root = await message(f, room, f.peer1, `${text} question for @${f.subject}`, ago(startMinutesAgo * MINUTE));
  await message(f, room, f.subject, `${text} thread answer`, ago((startMinutesAgo - 10) * MINUTE), root);
  await message(f, room, f.subject, `${text} update one`, ago((startMinutesAgo - 20) * MINUTE));
  await message(f, room, f.subject, `${text} update two`, ago((startMinutesAgo - 30) * MINUTE));
}

async function task(f: Fixture, shape: { restricted?: boolean; deleted?: boolean; status?: string; dueInDays?: number }) {
  f.taskNumber += 1;
  const id = randomUUID();
  const due = shape.dueInDays === undefined ? null : new Date(Date.now() + shape.dueInDays * DAY).toISOString();
  await f.c.query(
    `INSERT INTO tasks(id,org_id,project_id,number,title,status,assignee_id,created_by,due_date,metadata,is_deleted)
     VALUES($1,$2,$3,$4,$5,$6,$7,$7,$8,$9,$10)`,
    [id, f.org, f.project, f.taskNumber, `${shape.restricted || shape.deleted ? HIDDEN : 'VISIBLE'} task ${f.taskNumber}`,
      shape.status ?? 'todo', f.subject, due, shape.restricted ? { visibility: 'restricted' } : {}, shape.deleted ?? false],
  );
  if (shape.status === 'done') {
    await f.c.query(
      "INSERT INTO task_activity(id,org_id,task_id,user_id,action,old_value,new_value) VALUES($1,$2,$3,$4,'status_changed','in_progress','done')",
      [randomUUID(), f.org, id, f.subject]);
  }
}

async function wiki(f: Fixture, shape: { scope: 'org' | 'user'; author: string; tags?: string[]; commitmentFor?: string }) {
  const id = randomUUID();
  const text = shape.scope === 'org' ? 'VISIBLE' : HIDDEN;
  await f.c.query(
    `INSERT INTO wiki_pages(id,org_id,title,slug,content,type,scope,user_id,tags,referenced_user_ids)
     VALUES($1,$2,$3,$1,$4,'decision',$5,$6,$7::text[],$8::text[])`,
    [id, f.org, `${text} page ${id}`, `${text} page content`, shape.scope, shape.author,
      [...(shape.tags ?? []), ...(shape.commitmentFor ? ['commitment'] : [])],
      shape.commitmentFor ? [shape.commitmentFor] : []],
  );
  return id;
}

async function link(f: Fixture, from: string, to: string) {
  await f.c.query('INSERT INTO wiki_links(id,org_id,source_page_id,target_page_id) VALUES($1,$2,$3,$4)',
    [randomUUID(), f.org, from, to]);
}

/** What every member can read: two public rooms, an unrestricted task, org wiki pages. */
async function seedWorkspaceReadable(f: Fixture) {
  await join(f, f.pub, [f.subject, f.peer1, f.peer2]);
  await join(f, f.pub2, [f.subject, f.peer1]);
  await conversation(f, f.pub, 'VISIBLE public', 300);
  await message(f, f.pub2, f.peer2, 'VISIBLE second room note', ago(200 * MINUTE));
  await task(f, { status: 'in_progress' });
  await task(f, { status: 'done' });
  await wiki(f, { scope: 'org', author: f.subject, tags: ['visible-wiki'] });
  await wiki(f, { scope: 'org', author: f.peer1, commitmentFor: f.subject });
  const cited = [await wiki(f, { scope: 'org', author: f.peer1 }), await wiki(f, { scope: 'org', author: f.peer1 })];
  const citing = await wiki(f, { scope: 'org', author: f.subject });
  for (const target of cited) await link(f, citing, target);
}

/** Readable by the owner but not by every member: a private room the owner is in. */
async function seedOwnerJoined(f: Fixture) {
  await join(f, f.joined, [f.subject, f.owner]);
  await message(f, f.joined, f.subject, 'VISIBLE joined room update', ago(100 * MINUTE));
}

/**
 * Content the owner and the admin cannot read: a private room, a DM, a group
 * DM and an archived public room they are not in, a restricted task, private
 * wiki pages (a commitment, an authored topic, and citations).
 */
async function seedUnreadable(f: Fixture) {
  await join(f, f.priv, [f.subject, f.peer1]);
  await join(f, f.dm, [f.subject, f.peer1]);
  await join(f, f.gdm, [f.subject, f.peer1, f.peer2]);
  await join(f, f.arch, [f.subject, f.peer1]);
  for (const [room, start] of [[f.priv, 290], [f.dm, 280], [f.gdm, 270], [f.arch, 260]] as const) {
    await conversation(f, room, `${HIDDEN} ${room}`, start);
  }
  await message(f, f.gdm, f.peer2, `${HIDDEN} group reply for @${f.subject}`, ago(90 * MINUTE));
  // Late at night, so a leak moves the active-hours pattern too.
  const now = new Date();
  await message(f, f.dm, f.subject, `${HIDDEN} late night`,
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 2, 23, 30)).toISOString());
  for (let i = 0; i < 3; i++) await task(f, { restricted: true, status: 'in_progress', dueInDays: -3 });
  await task(f, { restricted: true, status: 'done' });
  // Completed, then deleted: no longer anyone's to read.
  await task(f, { deleted: true, status: 'done' });
  await wiki(f, { scope: 'user', author: f.peer1, commitmentFor: f.subject });
  await wiki(f, { scope: 'user', author: f.subject, tags: ['secret-wiki'] });
  const cited = [await wiki(f, { scope: 'org', author: f.peer2 }), await wiki(f, { scope: 'org', author: f.peer2 })];
  const citing = await wiki(f, { scope: 'user', author: f.subject });
  for (const target of cited) await link(f, citing, target);
}

function assertNoHiddenInPrompts(from: number) {
  for (const call of calls.slice(from)) {
    assert.ok(!call.content.includes(HIDDEN), `${mode}: no ${call.task} prompt carries unreadable content`);
  }
}

/** Rebuild the People Graph from scratch (its counts accumulate, so start empty). */
async function rebuildGraph(f: Fixture) {
  for (const table of GRAPH_TABLES) await f.c.query(`DELETE FROM ${table} WHERE org_id = $1`, [f.org]);
  const before = calls.length;
  await runFullPeopleGraph(f.org);
  assertNoHiddenInPrompts(before);
}

/** The stored People Graph, by person name, without ids or timestamps. */
async function graph(f: Fixture) {
  const name = (column: string) => `(SELECT name FROM users WHERE id = ${column})`;
  const rows = async (q: string) => (await f.c.query(q, [f.org])).rows;
  return {
    interactions: await rows(`SELECT ${name('user_a_id')} a, ${name('user_b_id')} b, interaction_count, dm_count,
      mention_count, thread_co_participation, recency_weighted_score FROM people_interactions WHERE org_id = $1 ORDER BY 1, 2`),
    expertise: await rows(`SELECT ${name('user_id')} who, topic, message_count, tasks_completed_count, expertise_score
      FROM people_expertise WHERE org_id = $1 ORDER BY 1, 2`),
    patterns: await rows(`SELECT ${name('user_id')} who, pattern_type, pattern_data, baseline_data, confidence
      FROM people_patterns WHERE org_id = $1 ORDER BY 1, 2`),
    relationships: await rows(`SELECT ${name('user_a_id')} a, ${name('user_b_id')} b, relationship_type, strength, direction, evidence
      FROM people_relationships WHERE org_id = $1 ORDER BY 1, 2, 3`),
  };
}

type Graph = Awaited<ReturnType<typeof graph>>;

function pattern(g: Graph, type: string) {
  const row = g.patterns.find((p) => p.who === 'Signals Subject' && p.pattern_type === type);
  assert.ok(row, `the subject has a ${type} pattern`);
  return row.pattern_data;
}

// ─── The People Graph (shared with every member) ─────────────────────────────

for (const path of ['ai', 'throw', 'unparseable'] as const) test(`people graph ${path}: built only from content every member can read`, { concurrency: false }, async () => {
  mode = path;
  await withFixture(async (f) => {
    await seedWorkspaceReadable(f);
    await rebuildGraph(f);
    const first = await graph(f);
    // Both tools order by score only; sort ties so the comparison is stable.
    const sorted = (result: Record<string, unknown>) => Object.fromEntries(Object.entries(result).map(([key, value]) =>
      [key, Array.isArray(value) ? value.map((v) => JSON.stringify(v)).sort() : value]));
    const experts = async (topic: string, user: string) =>
      sorted((await executeToolCall('find_expert', { topic }, f.org, user)).result);
    const dynamics = async (user: string) => sorted((await executeToolCall('get_team_dynamics', {}, f.org, user)).result);
    const firstTools = {
      visible: await experts('visible-topic', f.peer2), secret: await experts('secret-topic', f.peer2), dynamics: await dynamics(f.peer2),
    };

    // Positive controls: public rooms, unrestricted tasks and org pages count.
    assert.equal(pattern(first, 'activity_trend').recent_messages, 3, 'three subject messages in the public room');
    assert.equal(pattern(first, 'response_time').sample_count, 1, 'one public mention answered');
    assert.equal(pattern(first, 'collaboration_preference').channels_active, 1);
    assert.deepEqual(first.expertise.filter((e) => e.who === 'Signals Subject').map((e) => e.topic).sort(),
      path === 'ai' ? ['visible-topic', 'visible-wiki'] : ['visible-wiki'], 'extracted topics only when the model answers');
    assert.ok(first.interactions.some((i) => [i.a, i.b].includes('Signals Subject') && [i.a, i.b].includes('Signals Peer One')
      && i.thread_co_participation === 1 && i.mention_count === 1), 'the public thread and mention count');
    assert.ok(first.relationships.some((r) => r.relationship_type === 'knowledge_dependency'
      && r.a === 'Signals Subject' && r.b === 'Signals Peer One'), 'org-page citations count');
    assert.equal(JSON.stringify(firstTools.visible).includes('Signals Subject'), path === 'ai', 'find_expert finds the public topic');
    assert.ok(calls.some((c) => c.task === 'extract' && c.content.includes('VISIBLE public')), 'public messages reach extraction');

    await seedUnreadable(f);
    await rebuildGraph(f);
    const second = await graph(f);
    assert.deepEqual(second.interactions, first.interactions, 'unreadable rooms add no interaction, DM count, mention or thread');
    assert.deepEqual(second.expertise, first.expertise, 'unreadable messages and private pages add no expertise');
    assert.deepEqual(second.patterns, first.patterns, 'unreadable messages change no stored pattern');
    assert.deepEqual(second.relationships, first.relationships, 'unreadable rooms and private pages add no relationship');
    assert.deepEqual({
      visible: await experts('visible-topic', f.peer2), secret: await experts('secret-topic', f.peer2), dynamics: await dynamics(f.peer2),
    }, firstTools, 'find_expert and get_team_dynamics are unchanged');
  });
});

test('people graph: patterns stored before the fix are replaced at the next run', { concurrency: false }, async () => {
  mode = 'ai';
  await withFixture(async (f) => {
    await seedWorkspaceReadable(f);
    // Rows as an earlier graph run wrote them from private rooms and DMs.
    for (const type of ['active_hours', 'response_time', 'activity_trend', 'collaboration_preference']) {
      await f.c.query(
        'INSERT INTO people_patterns(id,org_id,user_id,pattern_type,pattern_data,baseline_data) VALUES($1,$2,$3,$4,$5,$6)',
        [randomUUID(), f.org, f.subject, type, { stale: HIDDEN }, { stale: HIDDEN }]);
    }
    await runFullPeopleGraph(f.org);
    const rows = await f.c.query('SELECT pattern_type, pattern_data, baseline_data FROM people_patterns WHERE org_id = $1 AND user_id = $2',
      [f.org, f.subject]);
    assert.equal(rows.rowCount, 4);
    for (const row of rows.rows) {
      assert.ok(!JSON.stringify(row).includes(HIDDEN), `${row.pattern_type}: no stored data or baseline survives the rebuild`);
    }

    // A removed member is not rebuilt, so their old rows are never served:
    // Defty's 1:1 prep finds only active members, as the manager route does.
    await f.c.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [f.org, f.peer2]);
    await f.c.query('UPDATE people_patterns SET pattern_data = $3, baseline_data = $3 WHERE org_id = $1 AND user_id = $2',
      [f.org, f.peer2, { stale: HIDDEN }]);
    await runFullPeopleGraph(f.org);
    const before = calls.length;
    const prep = await executeToolCall('prep_oneone', { person: 'Signals Peer Two' }, f.org, f.owner);
    assertNoHiddenInPrompts(before);
    assert.ok(!JSON.stringify(prep.result).includes(HIDDEN), 'no prep of a removed member');
    assert.match(String((prep.result as { error?: string }).error), /not found/);
  });
});

// ─── get_team_health (one owner or admin) ────────────────────────────────────

test('get_team_health: each owner or admin counts only what they can read', { concurrency: false }, async () => {
  mode = 'ai';
  await withFixture(async (f) => {
    await seedWorkspaceReadable(f);
    await seedOwnerJoined(f);
    await rebuildGraph(f);
    const health = async (user: string) => {
      const result = (await executeToolCall('get_team_health', {}, f.org, user)).result as { cards: Array<Record<string, any>> };
      const card = result.cards.find((c) => c.user_id === f.subject);
      assert.ok(card, 'the subject has a card');
      return card;
    };
    const owner1 = await health(f.owner);
    const admin1 = await health(f.admin);
    const self1 = await health(f.subject);

    // Positive controls: rooms each reader can read still count.
    assert.equal(owner1.messages_7d, 4, 'owner: public room (3) + the private room they are in (1)');
    assert.equal(admin1.messages_7d, 3, 'admin: the public room only');
    assert.equal(owner1.activity_trend.recent_messages, 3, 'the shared trend counts public rooms only');
    assert.equal(self1.messages_7d, 4, 'the subject sees their own activity');

    await seedUnreadable(f);
    await rebuildGraph(f);
    assert.deepEqual(await health(f.owner), owner1, 'owner: unreadable content changes nothing');
    assert.deepEqual(await health(f.admin), admin1, 'admin: unreadable content changes nothing');
    const self2 = await health(f.subject);
    assert.equal(self2.messages_7d, 17, 'the subject still sees every message of their own');
  });
});

// ─── get_user_activity and get_workspace_stats (any member) ──────────────────

test("get_user_activity and get_workspace_stats: count only the asker's readable rooms", { concurrency: false }, async () => {
  mode = 'ai';
  await withFixture(async (f) => {
    await seedWorkspaceReadable(f);
    await seedOwnerJoined(f);
    const activity = async (user: string) => (await executeToolCall('get_user_activity',
      { user_name: 'Signals Subject', days: 7 }, f.org, user)).result as Record<string, any>;
    const stats = async (user: string) => (await executeToolCall('get_workspace_stats',
      { time_range: '7d', metric: 'all' }, f.org, user)).result as Record<string, any>;
    const readers = [f.owner, f.admin, f.bystander];
    const first = await Promise.all(readers.map(async (user) => ({ activity: await activity(user), stats: await stats(user) })));

    // Positive controls: rooms each asker can read still count.
    const counts = (r: Record<string, any>) => JSON.stringify(r).match(/"signals-[a-z0-9]+-[^"]+":\d+/g)?.sort() ?? [];
    assert.deepEqual(counts(first[0]!.activity), [`"signals-joined-${f.joined}":1`, `"signals-pub-${f.pub}":3`].sort(),
      'owner: the public room and the private room they are in');
    assert.deepEqual(counts(first[2]!.activity), [`"signals-pub-${f.pub}":3`], 'a member: the public room only');
    assert.equal(first[0]!.stats.messages_sent, 6, 'owner: public rooms (5) + their private room (1)');
    assert.equal(first[2]!.stats.messages_sent, 5, 'a member: the public rooms');
    assert.equal(first[2]!.stats.active_users, 3);

    await seedUnreadable(f);
    const second = await Promise.all(readers.map(async (user) => ({ activity: await activity(user), stats: await stats(user) })));
    assert.deepEqual(second, first, 'unreadable rooms change no count, space name or total');
    assert.ok(!JSON.stringify(second).includes(HIDDEN), 'no unreadable room is named');
  });
});

// ─── The subject's own dashboard ─────────────────────────────────────────────

test("people signals: the subject's own dashboard still counts their own private activity", { concurrency: false }, async () => {
  mode = 'ai';
  await withFixture(async (f) => {
    await seedWorkspaceReadable(f);
    await seedOwnerJoined(f);
    await seedUnreadable(f);
    const app = new Hono();
    app.use('*', async (ctx, next) => {
      ctx.set('user', { id: f.subject, org_id: f.org, email: `${f.subject}@people-signals.test`, sid: 's', role: 'member' } as never);
      await next();
    });
    app.route('/api/dashboard', dashboardRoutes);
    const res = await app.request('/api/dashboard/my-insights');
    assert.equal(res.status, 200);
    const body = await res.json() as { activity: { messages_sent: number; spaces_active: string[] } };
    assert.equal(body.activity.messages_sent, 17, 'every message the subject sent this week');
    // Archived rooms (f.arch) are excluded from active spaces; the 5 unarchived member rooms remain.
    assert.equal(body.activity.spaces_active.length, 5, 'every active unarchived room the subject posted in');
  });
});

// ─── 1:1 prep (one owner or admin) ───────────────────────────────────────────

for (const path of ['ai', 'throw', 'unparseable'] as const) {
  test(`1:1 prep ${path}: built only from what the manager can read`, { concurrency: false }, async () => {
    mode = path;
    await withFixture(async (f) => {
      await seedWorkspaceReadable(f);
      await seedOwnerJoined(f);
      await rebuildGraph(f);

      const prep = async () => {
        // Each prep looks back to the previous one; start from the same window.
        await f.c.query('DELETE FROM oneone_preps WHERE org_id = $1', [f.org]);
        const before = calls.length;
        const { prep: result } = await generateOneOnePrep(f.owner, f.subject, f.org);
        const made = calls.slice(before);
        assert.equal(made.length, 1, 'the prep reached the mocked model exactly once');
        assert.equal(made[0]!.task, 'reason');
        assertNoHiddenInPrompts(before);
        const { id: _id, ...content } = result as Record<string, unknown>;
        return { content, prompt: made[0]!.content };
      };

      const first = await prep();
      // Positive controls: rooms, tasks and pages the owner can read count.
      assert.ok(first.prompt.includes('"totalMessages": 4'), 'public room (3) + the private room the owner is in (1)');
      assert.ok(first.prompt.includes(`signals-joined-${f.joined}`), 'the owner\'s private room is named');
      assert.ok(first.prompt.includes(`signals-pub-${f.pub}`));
      assert.ok(first.prompt.includes('VISIBLE task'), 'a visible task is in the prompt');
      assert.ok(first.prompt.includes('VISIBLE page'), 'the org commitment is in the prompt');
      assert.ok(first.prompt.includes('"recent_messages": 3'), 'the shared trend counts public rooms only');
      assert.equal((first.content.rawData as { totalMessages: number }).totalMessages, 4);

      await seedUnreadable(f);
      await rebuildGraph(f);
      const second = await prep();
      assert.equal(second.prompt, first.prompt, `${path}: the model prompt is unchanged`);
      assert.deepEqual(second.content, first.content, `${path}: the prep and its fallback are unchanged`);
      assert.ok(!JSON.stringify(second.content).includes(HIDDEN), `${path}: the prep names nothing unreadable`);
      if (path === 'ai') assert.equal(second.content.summary, 'AI-PREP');
    });
  });
}
