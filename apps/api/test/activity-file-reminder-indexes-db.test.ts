import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test, { after, before } from 'node:test';
import { and, asc, between, desc, eq, gte, inArray, isNull, lt, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  agentActions,
  attachmentDerivatives,
  files,
  messageVersions,
  projects,
  reminders,
  taskActivity,
  tasks,
  users,
} from '@deft/db/schema';
import pg from 'pg';
import { closeDb, db } from '../src/lib/db.js';
import { fullWorkspaceViewSql } from '../src/lib/people-visibility-sql.js';
import { PICTURE_PREVIEW_KIND } from '../src/lib/picture-preview.js';
import { toldTaskActivitySql, visibleTaskCondition } from '../src/lib/task-visibility.js';
import { interruptedApprovalsDueSql } from '../src/routes/agent.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// Run: pnpm --filter @deft/api test test/activity-file-reminder-indexes-db.test.ts
const EXPECTED = [
  "CREATE INDEX agent_action_approved_waiting_idx ON public.agent_actions USING btree (org_id) WHERE ((approval_status = 'approved'::approval_status) AND (executed_at IS NULL))",
  'CREATE INDEX file_message_idx ON public.files USING btree (message_id) WHERE (message_id IS NOT NULL)',
  'CREATE INDEX message_version_message_idx ON public.message_versions USING btree (message_id)',
  'CREATE INDEX reminder_open_user_due_idx ON public.reminders USING btree (user_id, remind_at) WHERE (is_sent = false)',
  'CREATE INDEX task_activity_org_created_idx ON public.task_activity USING btree (org_id, created_at DESC)',
];
const NAMES = EXPECTED.map((definition) => definition.split(' ')[2]!);
const url = safeTestDatabaseUrl();
const orgId = randomUUID();
const userId = randomUUID();
const otherUserId = randomUUID();
let client: pg.Client;

before(async () => {
  if (!url) return;
  client = new pg.Client({ connectionString: url });
  await client.connect();
  await client.query('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$1)', [orgId, 'ReadIndexes']);
  await client.query("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$1||'@example.test','Mia','human',false),($2,$2||'@example.test','Leo','human',false)", [userId, otherUserId]);
  await client.query("INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,'member'),($4,$2,$5,'member')", [randomUUID(), orgId, userId, randomUUID(), otherUserId]);
});

after(async () => {
  if (url) {
    await client.query('DELETE FROM org_members WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM orgs WHERE id=$1', [orgId]);
    await client.query('DELETE FROM users WHERE id = ANY($1::text[])', [[userId, otherUserId]]);
    await client.end();
  }
  await closeDb();
});

test('a fresh install has the valid activity, file and reminder indexes', { skip: !url }, async () => {
  const { rows } = await client.query<{ indexdef: string; valid: boolean; ready: boolean }>(`
    SELECT pg_get_indexdef(i.indexrelid) AS indexdef, i.indisvalid AS valid, i.indisready AS ready
    FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = ANY($1::text[]) ORDER BY c.relname`, [NAMES]);
  assert.deepEqual(rows, EXPECTED.map((indexdef) => ({ indexdef, valid: true, ready: true })));
});

test('the upgrade builds the index on agent_actions last, so agent writes wait for that one only', () => {
  const file = new URL('../../../packages/db/upgrades/0.3.0-preview.179-activity-file-and-reminder-indexes.sql', import.meta.url);
  const built = [...readFileSync(file, 'utf8').matchAll(/^CREATE INDEX (\w+)\s+ON public\.(\w+)/gm)].map((match) => match[1]);
  assert.deepEqual([...built].sort(), NAMES);
  assert.equal(built.at(-1), 'agent_action_approved_waiting_idx');
});

/**
 * Runs setup inside a transaction, explains each query, and rolls everything
 * back. Whole-table reads are off, so other rows in a shared test database
 * don't decide the plan: an index is named only when the query can use it.
 */
async function explainInRollback(
  setup: () => Promise<void>,
  queries: Array<{ sql: string; params?: unknown[] }>,
): Promise<string[]> {
  await client.query('BEGIN');
  try {
    await client.query('SET LOCAL enable_seqscan = off');
    await setup();
    const plans: string[] = [];
    for (const query of queries) {
      const { rows } = await client.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${query.sql}`, query.params);
      plans.push(rows.map((row) => row['QUERY PLAN']).join('\n'));
    }
    return plans;
  } finally {
    await client.query('ROLLBACK');
  }
}

test('Home activity and My insights pace read task_activity through its index', { skip: !url }, async () => {
  const projectId = randomUUID();
  // Anchor past any pre-existing rows in the shared test database so the 4-week window stays selective.
  const now = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
  const weekStart = (weeksAgo: number) => new Date(now.getTime() - weeksAgo * 7 * 24 * 60 * 60 * 1000);
  const oneWeekAgo = weekStart(1);
  const completed = (start: Date, end?: Date) => sql<number>`count(*) filter (where ${and(
    gte(taskActivity.created_at, start),
    end && lt(taskActivity.created_at, end),
  )})::int`;

  const homeActivity = db.select({
    id: taskActivity.id,
    action: taskActivity.action,
    field: taskActivity.field,
    old_value: taskActivity.old_value,
    new_value: taskActivity.new_value,
    created_at: taskActivity.created_at,
    user_name: users.name,
    user_kind: users.kind,
    task_id: taskActivity.task_id,
    task_number: tasks.number,
    task_title: tasks.title,
    task_prefix: projects.prefix,
  })
    .from(taskActivity)
    .leftJoin(users, eq(taskActivity.user_id, users.id))
    .innerJoin(tasks, eq(taskActivity.task_id, tasks.id))
    .innerJoin(projects, eq(tasks.project_id, projects.id))
    .where(and(
      eq(taskActivity.org_id, orgId),
      eq(tasks.org_id, orgId),
      eq(tasks.is_deleted, false),
      eq(projects.is_deleted, false),
      eq(projects.is_archived, false),
      visibleTaskCondition(userId, orgId),
      toldTaskActivitySql([fullWorkspaceViewSql(userId, sql`${orgId}`)]),
    ))
    .orderBy(desc(taskActivity.created_at))
    .limit(15)
    .toSQL();

  const insightsPace = db.select({
    first: completed(weekStart(4), weekStart(3)),
    second: completed(weekStart(3), weekStart(2)),
    third: completed(weekStart(2), oneWeekAgo),
    last: completed(oneWeekAgo),
  })
    .from(taskActivity)
    .innerJoin(tasks, eq(taskActivity.task_id, tasks.id))
    .where(and(
      eq(taskActivity.org_id, orgId),
      eq(tasks.org_id, orgId),
      eq(taskActivity.user_id, userId),
      eq(taskActivity.action, 'status_changed'),
      sql`${taskActivity.new_value} = 'done'`,
      gte(taskActivity.created_at, weekStart(4)),
    ))
    .toSQL();

  const [homePlan, pacePlan] = await explainInRollback(async () => {
    await client.query('INSERT INTO projects(id,org_id,name,prefix) VALUES($1,$2,$3,$4)', [projectId, orgId, 'Core', 'COR']);
    await client.query(`INSERT INTO tasks(id,org_id,project_id,number,title,created_by)
      SELECT $1||'-t-'||g,$1,$2,g,'Task '||g,$3 FROM generate_series(1,200) g`, [orgId, projectId, userId]);
    await client.query(`INSERT INTO task_activity(id,org_id,task_id,user_id,action,field,old_value,new_value,created_at)
      SELECT $1||'-a-'||g,$1,$1||'-t-'||((g % 200) + 1),$2,'status_changed','status','in_progress','done',
        $3::timestamp - (g * interval '12 hours')
      FROM generate_series(1,3000) g`, [orgId, userId, now]);
    await client.query('ANALYZE projects');
    await client.query('ANALYZE tasks');
    await client.query('ANALYZE task_activity');
  }, [homeActivity, insightsPace]);

  assert.match(homePlan!, /task_activity_org_created_idx/);
  assert.match(pacePlan!, /task_activity_org_created_idx/);
});

test('the upkeep check and approval sweep find waiting approved actions through their partial index', { skip: !url }, async () => {
  const upkeepQuery = new PgDialect().sqlToQuery(sql`SELECT ${interruptedApprovalsDueSql()} AS approvals`.inlineParams()).sql;
  const sweepQuery = db.select({ id: agentActions.id, org_id: agentActions.org_id })
    .from(agentActions)
    .where(and(
      eq(agentActions.approval_status, 'approved'),
      isNull(agentActions.executed_at),
      isNull(agentActions.app_run_id),
      sql`(${agentActions.approved_by_user_id} IS NOT NULL OR ${agentActions.result}->>'lifecycle_state' = 'executing')`,
      sql`${agentActions.approved_at} < now() - (120000 * interval '1 millisecond')`,
    ))
    .orderBy(agentActions.approved_at)
    .limit(20)
    .toSQL();

  const [upkeepPlan, sweepPlan] = await explainInRollback(async () => {
    await client.query(`INSERT INTO agent_actions(id,org_id,user_id,source,action,params,approval_tier,approval_status,approved_at,approved_by_user_id,executed_at)
      SELECT $1||'-done-'||g,$1,$2,'native','create_task','{}'::jsonb,'quick','approved',
        now() - interval '2 days', $2, now() - interval '1 day'
      FROM generate_series(1,3000) g`, [orgId, userId]);
    await client.query(`INSERT INTO agent_actions(id,org_id,user_id,source,action,params,approval_tier,approval_status,approved_at,approved_by_user_id,executed_at)
      VALUES($1||'-wait',$1,$2,'native','create_task','{}'::jsonb,'quick','approved',now() - interval '10 minutes',$2,NULL)`,
      [orgId, userId]);
    await client.query('ANALYZE agent_actions');
  }, [{ sql: upkeepQuery }, sweepQuery]);

  assert.equal((upkeepPlan!.match(/agent_action_approved_waiting_idx/g) ?? []).length, 2,
    'both waiting-approval EXISTS subqueries in interruptedApprovalsDueSql use the partial index');
  assert.match(sweepPlan!, /agent_action_approved_waiting_idx/);
});

test('message history and posted-content lookup read message_versions through its index', { skip: !url }, async () => {
  const spaceId = randomUUID();
  const targetMessageId = `${orgId}-m-1`;
  const historyQuery = db.select({
    id: messageVersions.id,
    content: messageVersions.content,
    edited_at: messageVersions.edited_at,
  }).from(messageVersions)
    .where(eq(messageVersions.message_id, targetMessageId))
    .orderBy(desc(messageVersions.edited_at))
    .toSQL();
  const postedQuery = db.select({ content: messageVersions.content })
    .from(messageVersions)
    .where(eq(messageVersions.message_id, targetMessageId))
    .orderBy(asc(messageVersions.edited_at))
    .limit(1)
    .toSQL();

  const [historyPlan, postedPlan] = await explainInRollback(async () => {
    await client.query("INSERT INTO spaces(id,org_id,name,type) VALUES($1,$2,'general','public')", [spaceId, orgId]);
    await client.query(`INSERT INTO messages(id,org_id,space_id,user_id,content)
      SELECT $1||'-m-'||g,$1,$2,$3,'Msg '||g FROM generate_series(1,3000) g`, [orgId, spaceId, userId]);
    await client.query(`INSERT INTO message_versions(id,message_id,content,edited_at)
      SELECT $1||'-v-'||g,$1||'-m-'||g,'Earlier '||g,now() - (g * interval '1 minute')
      FROM generate_series(1,3000) g`, [orgId]);
    await client.query('ANALYZE message_versions');
  }, [historyQuery, postedQuery]);

  assert.match(historyPlan!, /message_version_message_idx/);
  assert.match(postedPlan!, /message_version_message_idx/);
});

test('legacy chat attachment reads find files by message_id through the partial index', { skip: !url }, async () => {
  const spaceId = randomUUID();
  const pageMessageIds = Array.from({ length: 20 }, (_, i) => `${orgId}-fm-${i + 1}`);
  const singleMessageId = pageMessageIds[0]!;

  const pageQuery = db.select({
    message_id: files.message_id,
    id: files.id,
    filename: files.filename,
    mime_type: files.mime_type,
    size_bytes: files.size_bytes,
    picture: attachmentDerivatives.metadata,
  })
    .from(files)
    .leftJoin(attachmentDerivatives, and(
      eq(attachmentDerivatives.org_id, files.org_id),
      eq(attachmentDerivatives.file_id, files.id),
      eq(attachmentDerivatives.kind, PICTURE_PREVIEW_KIND),
    ))
    .where(and(
      eq(files.org_id, orgId),
      inArray(files.message_id, pageMessageIds),
    ))
    .orderBy(asc(files.created_at))
    .toSQL();

  const singleQuery = db.select({
    id: files.id,
    filename: files.filename,
  })
    .from(files)
    .where(and(eq(files.message_id, singleMessageId), eq(files.org_id, orgId)))
    .orderBy(asc(files.created_at))
    .limit(10)
    .toSQL();

  const [pagePlan, singlePlan] = await explainInRollback(async () => {
    await client.query("INSERT INTO spaces(id,org_id,name,type) VALUES($1,$2,'files','public')", [spaceId, orgId]);
    await client.query(`INSERT INTO messages(id,org_id,space_id,user_id,content)
      SELECT $1||'-fm-'||g,$1,$2,$3,'Msg '||g FROM generate_series(1,1500) g`, [orgId, spaceId, userId]);
    await client.query(`INSERT INTO files(id,org_id,uploaded_by,filename,mime_type,size_bytes,storage_key,message_id)
      SELECT $1||'-f-'||g,$1,$2,'f'||g||'.txt','text/plain',10,'k/'||g,
        CASE WHEN g <= 1500 THEN $1||'-fm-'||g ELSE NULL END
      FROM generate_series(1,3000) g`, [orgId, userId]);
    await client.query('ANALYZE files');
  }, [pageQuery, singleQuery]);

  assert.match(pagePlan!, /file_message_idx/);
  assert.match(singlePlan!, /file_message_idx/);
});

test('reminder list, calendar range and boot rehydration read open reminders through the partial index', { skip: !url }, async () => {
  const now = new Date();
  const from = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const to = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

  const listQuery = db.select()
    .from(reminders)
    .where(and(
      eq(reminders.org_id, orgId),
      eq(reminders.user_id, userId),
      eq(reminders.is_sent, false),
    ))
    .orderBy(reminders.remind_at)
    .toSQL();

  const calendarQuery = db.select({
    id: reminders.id,
    message: reminders.message,
    remind_at: reminders.remind_at,
    is_sent: reminders.is_sent,
    source_message_id: reminders.source_message_id,
  }).from(reminders)
    .where(and(
      eq(reminders.org_id, orgId),
      eq(reminders.user_id, userId),
      eq(reminders.is_sent, false),
      between(reminders.remind_at, from, to),
    ))
    .orderBy(reminders.remind_at)
    .toSQL();

  const rehydrateQuery = db.select()
    .from(reminders)
    .where(eq(reminders.is_sent, false))
    .toSQL();

  const [listPlan, calendarPlan, rehydratePlan] = await explainInRollback(async () => {
    await client.query(`INSERT INTO reminders(id,org_id,user_id,message,remind_at,is_sent)
      SELECT $1||'-r-'||g,$1,CASE WHEN g % 2 = 0 THEN $2 ELSE $3 END,'Reminder '||g,
        $4::timestamp + ((g - 2950) * interval '1 hour'), g <= 2950
      FROM generate_series(1,3000) g`, [orgId, userId, otherUserId, now]);
    await client.query('ANALYZE reminders');
  }, [listQuery, calendarQuery, rehydrateQuery]);

  assert.match(listPlan!, /reminder_open_user_due_idx/);
  assert.match(calendarPlan!, /reminder_open_user_due_idx/);
  assert.match(rehydratePlan!, /reminder_open_user_due_idx/);
});
