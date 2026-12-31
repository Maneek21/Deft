/**
 * A due date is a calendar day. A task is overdue only after that day has
 * ended where the person reading it is (lib/task-dates.ts), so Defty, the
 * manager's pulse and 1:1 prep, nudges, connected assistants and the task
 * list all give one answer. What is written for a whole workspace (the daily
 * standup, the weekly digest) counts in the workspace's time zone.
 *
 * Pago Pago (UTC-11) and Kiritimati (UTC+14) are 25 hours apart, so their
 * calendar days differ at every moment: a task due "today" for a person in
 * Pago Pago is already past for a workspace set to Kiritimati, whenever this
 * file runs.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/task-overdue-day-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import pg from 'pg';

// No model is called: every service falls back to the text it builds itself.
process.env.ANTHROPIC_API_KEY = '';

const WEST = 'Pacific/Pago_Pago';
const EAST = 'Pacific/Kiritimati';
const DAY = 86_400_000;

const { calendarDayInZone, resolveViewerTimezone } = await import('../src/lib/task-dates.js');
const { executeToolCall } = await import('../src/lib/agent-context.js');
const { humanAttentionDigest } = await import('../src/lib/mcp-tools/human.js');
const { queryCompactTasks } = await import('../src/lib/task-compact-query.js');
const { generateManagerPulse } = await import('../src/services/manager-pulse.js');
const { generateOneOnePrep } = await import('../src/services/oneone-prep.js');
const { generateWeeklyDigest } = await import('../src/services/weekly-digest.js');
const { detectTaskOverload } = await import('../src/services/burnout-detector.js');
const { generateDailyStandup } = await import('../src/lib/standup-automation.js');
const { handleNudgeCheck } = await import('../src/workers/handlers/nudge-check.js');
const { closeDb } = await import('../src/lib/db.js');

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });

type Workspace = { org: string; owner: string; member: string; unset: string; project: string; prefix: string; tasks: Record<string, string> };

/**
 * The owner and the member are in `personTz`; `unset` never chose a time zone.
 * Everyone has tasks due on the days given, stored as every writer stores
 * them: midnight UTC of the calendar date.
 */
async function workspace(orgTz: string, personTz: string, due: Record<string, string>): Promise<Workspace> {
  const w: Workspace = {
    org: randomUUID(), owner: randomUUID(), member: randomUUID(), unset: randomUUID(),
    project: randomUUID(), prefix: `D${randomUUID().slice(0, 4).toUpperCase()}`, tasks: {},
  };
  await c.query('INSERT INTO orgs(id,name,slug,timezone) VALUES($1,$1,$1,$2)', [w.org, orgTz]);
  for (const [id, role, tz] of [[w.owner, 'owner', personTz], [w.member, 'member', personTz], [w.unset, 'member', null]] as const) {
    // A person who never chose a time zone keeps the column's default, 'UTC'.
    await c.query(`INSERT INTO users(id,email,name,password_hash,email_verified,timezone) VALUES($1,$1||'@overdue-day.test',$1,'hash',true,COALESCE($2,'UTC'))`, [id, tz]);
    await c.query('INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,true)', [randomUUID(), w.org, id, role]);
  }
  await c.query('INSERT INTO projects(id,org_id,name,prefix) VALUES($1,$2,$1,$3)', [w.project, w.org, w.prefix]);
  let number = 0;
  for (const [title, day] of Object.entries(due)) {
    number += 1;
    const id = randomUUID();
    w.tasks[title] = id;
    await c.query(
      `INSERT INTO tasks(id,org_id,project_id,number,title,status,assignee_id,created_by,due_date,metadata,updated_at)
       VALUES($1,$2,$3,$4,$5,'todo',$6,$7,$8,'{}'::jsonb,NOW() - INTERVAL '3 days')`,
      [id, w.org, w.project, number, title, w.member, w.owner, `${day}T00:00:00.000Z`],
    );
  }
  return w;
}

const westDay = (offset: number) => calendarDayInZone(WEST, offset);
const eastDay = (offset: number) => calendarDayInZone(EAST, offset);

let mixed: Workspace; // people in Pago Pago, the workspace set to Kiritimati
let west: Workspace;  // the workspace set to Pago Pago

before(async () => {
  await c.connect();
  mixed = await workspace(EAST, WEST, { yesterday: westDay(-1), today: westDay(0), 'workspace today': eastDay(0) });
  west = await workspace(WEST, WEST, { yesterday: westDay(-1), today: westDay(0) });
});

after(async () => {
  for (const w of [mixed, west].filter(Boolean)) {
    for (const table of ['agent_nudges', 'notifications', 'oneone_preps', 'manager_pulses', 'standups', 'automation_runs', 'tasks', 'projects', 'org_members']) {
      await c.query(`DELETE FROM ${table} WHERE org_id=$1`, [w.org]).catch(() => undefined);
    }
    await c.query('DELETE FROM orgs WHERE id=$1', [w.org]).catch(() => undefined);
    await c.query('DELETE FROM users WHERE id=ANY($1)', [[w.owner, w.member, w.unset]]).catch(() => undefined);
  }
  await c.end();
  await closeDb();
});

const titles = (rows: Array<{ title: string }>) => rows.map((row) => row.title).sort();

test('a person who never chose a time zone gets the workspace\'s', async () => {
  assert.equal(await resolveViewerTimezone({ userId: mixed.member, orgId: mixed.org }), WEST);
  assert.equal(await resolveViewerTimezone({ userId: mixed.unset, orgId: mixed.org }), EAST);
  assert.equal(await resolveViewerTimezone({ requestedTz: 'UTC', userId: mixed.member, orgId: mixed.org }), 'UTC', 'the browser\'s own zone wins');
});

test('Defty: overdue tasks, a project\'s overdue count and team health count from the asker\'s day', async () => {
  const search = await executeToolCall('search_tasks', { overdue: true }, mixed.org, mixed.owner);
  assert.deepEqual(titles(search.result), ['yesterday']);

  const status = await executeToolCall('get_project_progress', { project_identifier: mixed.prefix }, mixed.org, mixed.owner);
  assert.equal(status.result.overdue_count, 1, JSON.stringify(status.result));

  const health = await executeToolCall('get_team_health', {}, mixed.org, mixed.owner);
  const card = health.result.cards.find((entry: { user_id: string }) => entry.user_id === mixed.member);
  assert.equal(card.overdue_tasks, 1, JSON.stringify(card));
});

test('connected assistants: the attention digest and the task query count from the reader\'s day', async () => {
  const digest = await humanAttentionDigest({ include_calendar: false } as never, {
    org_id: mixed.org, user_id: mixed.member, role: 'member', scopes: ['read:tasks'],
  });
  const body = JSON.parse(digest.content[0]!.text!) as { assigned_tasks: Array<{ title: string }>; overdue_tasks: Array<{ title: string }> };
  assert.equal(body.assigned_tasks.length, 3);
  assert.deepEqual(titles(body.overdue_tasks), ['yesterday']);

  const query = async (userId: string, due: 'overdue' | 'today' | 'this_week') =>
    titles(await queryCompactTasks({ due }, { orgId: mixed.org, userId }));
  assert.deepEqual(await query(mixed.member, 'overdue'), ['yesterday']);
  assert.ok((await query(mixed.member, 'today')).includes('today'));
  assert.deepEqual(await query(mixed.member, 'this_week'), ['today', 'workspace today']);
  // Without a zone of their own, a person's day is the workspace's.
  assert.deepEqual(await query(mixed.unset, 'overdue'), ['today', 'yesterday']);
  assert.deepEqual(await query(mixed.unset, 'today'), ['workspace today']);
});

test('the manager\'s pulse counts from the workspace\'s day, and the 1:1 prep from the manager\'s', async () => {
  // The pulse stands beside the Team card's numbers, which go by the workspace: in Kiritimati both tasks are past.
  const pulse = await generateManagerPulse(mixed.owner, mixed.org);
  assert.equal(pulse.healthCards.find((card) => card.userId === mixed.member)?.overdueTasks, 2);

  const { prep } = await generateOneOnePrep(mixed.owner, mixed.member, mixed.org);
  const text = JSON.stringify(prep);
  assert.ok(text.includes('Overdue: yesterday'), text);
  assert.ok(!text.includes('Overdue: today'), text);
});

test('the weekly digest and the daily standup count from the workspace\'s day', async () => {
  assert.match(await generateWeeklyDigest(west.owner, west.org), /\*\*1 tasks overdue\*\*/);
  // The same two tasks are both past in Kiritimati; its own today is not.
  assert.match(await generateWeeklyDigest(mixed.owner, mixed.org), /\*\*2 tasks overdue\*\*/);

  const overdueIn = async (w: Workspace) => {
    const { standup } = await generateDailyStandup({ orgId: w.org });
    const evidence = (standup!.raw_data as { evidence: Array<{ kind: string; source_id: string }> }).evidence;
    return evidence.filter((entry) => entry.kind === 'overdue_task').map((entry) => entry.source_id).sort();
  };
  assert.deepEqual(await overdueIn(west), [`task:${west.tasks.yesterday}`]);
  assert.deepEqual(await overdueIn(mixed), [`task:${mixed.tasks.today}`, `task:${mixed.tasks.yesterday}`].sort());
});

test('the workload signal counts tasks due through the 14th day from the person\'s today', async () => {
  const w = await workspace(EAST, WEST, { 'day 14': westDay(14), 'day 15': westDay(15), 'day 16': westDay(16) });
  try {
    assert.equal((await detectTaskOverload(w.member, w.org, w.owner)).detail.active_due_soon_count, 1);
  } finally {
    await c.query('DELETE FROM tasks WHERE org_id=$1', [w.org]);
  }
});

test('nudges: a task is called overdue after its day ends for the person told, and due tomorrow the day before', async () => {
  const w = await workspace(EAST, WEST, {
    'two days ago': westDay(-2), yesterday: westDay(-1), today: westDay(0), tomorrow: westDay(1), 'in two days': westDay(2),
  });
  try {
    await handleNudgeCheck({ id: 'overdue-day', name: 'nudge-check', data: {} } as never);
    const sent = async (type: string) => Object.fromEntries((await c.query(
      `SELECT t.title, n.message, n.user_id FROM agent_nudges n JOIN tasks t ON t.id=n.task_id WHERE n.org_id=$1 AND n.nudge_type=$2`,
      [w.org, type],
    )).rows.map((row) => { assert.equal(row.user_id, w.member); return [row.title, row.message.replace(/^\S+ /, '')]; }));
    assert.deepEqual(await sent('overdue'), { 'two days ago': 'is overdue by 2 days', yesterday: 'is overdue by 1 day' });
    assert.deepEqual(await sent('upcoming_due'), { tomorrow: 'is due tomorrow' });
  } finally {
    for (const table of ['agent_nudges', 'notifications', 'tasks']) await c.query(`DELETE FROM ${table} WHERE org_id=$1`, [w.org]).catch(() => undefined);
  }
});

test('the rule holds at both ends of the day, at a clock change, and for a due date stored with a time', async () => {
  const { isOverdue, isDueToday, isDueWithinDays } = await import('../src/lib/task-dates.js');
  const due = new Date('2026-03-08T00:00:00.000Z'); // the day US clocks go forward
  const ny = 'America/New_York';
  const at = (iso: string) => new Date(iso);
  assert.equal(isOverdue(due, ny, at('2026-03-08T05:00:00Z')), false, 'the day starts');
  assert.equal(isDueToday(due, ny, at('2026-03-08T05:00:00Z')), true);
  assert.equal(isOverdue(due, ny, at('2026-03-09T03:59:59Z')), false, 'its last second');
  assert.equal(isOverdue(due, ny, at('2026-03-09T04:00:00Z')), true, 'the next day starts');
  assert.equal(isDueToday(due, ny, at('2026-03-08T04:59:59Z')), false, 'the day before');
  assert.equal(isDueWithinDays(due, ny, 1, at('2026-03-08T04:59:59Z')), true);
  const timed = new Date(due.getTime() + DAY - 1); // the same date, 23:59:59 UTC
  assert.equal(isOverdue(timed, 'Asia/Kolkata', at('2026-03-08T19:00:00Z')), true, '9 March in India');
  assert.equal(isDueToday(timed, 'Asia/Kolkata', at('2026-03-08T12:00:00Z')), true);
});
