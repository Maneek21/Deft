import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { agentActions, workIntents } from '@deft/db/schema';
import pg from 'pg';
import { closeDb, db } from '../src/lib/db.js';
import { actionNamesWorkIntentSql } from '../src/lib/work-intents.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// Run: pnpm --filter @deft/api test test/agent-action-lookup-indexes-db.test.ts
const EXPECTED = [
  "CREATE INDEX agent_action_capture_params_idx ON public.agent_actions USING gin (params jsonb_path_ops) WITH (fastupdate=off) WHERE (source = 'defty_capture'::text)",
  'CREATE INDEX agent_action_org_channel_event_idx ON public.agent_actions USING btree (org_id, channel_event_id) WHERE (channel_event_id IS NOT NULL)',
  'CREATE INDEX agent_action_org_employee_created_idx ON public.agent_actions USING btree (org_id, agent_employee_id, created_at DESC) WHERE (agent_employee_id IS NOT NULL)',
  'CREATE INDEX agent_action_org_message_idx ON public.agent_actions USING btree (org_id, message_id) WHERE (message_id IS NOT NULL)',
];
const url = safeTestDatabaseUrl();
const orgId = randomUUID();
const userId = randomUUID();
let client: pg.Client;

before(async () => {
  if (!url) return;
  client = new pg.Client({ connectionString: url });
  await client.connect();
  await client.query('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$1)', [orgId, 'Lookup']);
  await client.query("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$1||'@example.test','Mia','human',false)", [userId]);
});

after(async () => {
  if (url) {
    for (const table of ['agent_actions', 'work_intents']) await client.query(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
    await client.query('DELETE FROM orgs WHERE id=$1', [orgId]);
    await client.query('DELETE FROM users WHERE id=$1', [userId]);
    await client.end();
  }
  await closeDb();
});

test('a fresh install has the valid lookup indexes of agent actions', { skip: !url }, async () => {
  const { rows } = await client.query<{ indexdef: string; valid: boolean; ready: boolean }>(`
    SELECT pg_get_indexdef(i.indexrelid) AS indexdef, i.indisvalid AS valid, i.indisready AS ready
    FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = ANY($1::text[]) ORDER BY c.relname`,
  [EXPECTED.map((definition) => definition.split(' ')[2])]);
  assert.deepEqual(rows, EXPECTED.map((indexdef) => ({ indexdef, valid: true, ready: true })));
});

/** The plan Postgres chooses for a read in a workspace with 3,000 captures and as many intents, undone afterwards. */
async function plan(query: SQL): Promise<string> {
  const { sql: text, params } = new PgDialect().sqlToQuery(query);
  await client.query('BEGIN');
  try {
    await client.query(`INSERT INTO agent_actions(id,org_id,user_id,source,action,params,approval_tier,approval_status)
      SELECT $1||g,$1,$2,'defty_capture','task_create',jsonb_build_object('work_intent_id','intent-'||g,'content',repeat(md5(g::text),20)),'quick','pending'
      FROM generate_series(1,3000) g`, [orgId, userId]);
    await client.query(`INSERT INTO work_intents(id,org_id,kind,title,dedupe_key)
      SELECT $1||'intent-'||g,$1,'task_candidate','Capture','lookup-'||g FROM generate_series(1,3000) g`, [orgId]);
    await client.query('ANALYZE agent_actions');
    await client.query('ANALYZE work_intents');
    return (await client.query(`EXPLAIN ${text}`, params)).rows.map((row) => row['QUERY PLAN']).join('\n');
  } finally {
    await client.query('ROLLBACK');
  }
}

test('a capture is found through its index, by its id and per intent', { skip: !url }, async () => {
  const capture = and(eq(agentActions.org_id, orgId), eq(agentActions.source, 'defty_capture'), actionNamesWorkIntentSql('intent-1'));
  assert.match(await plan(sql`SELECT ${agentActions.id} FROM ${agentActions} WHERE ${capture}`), /agent_action_capture_params_idx/);
  assert.match(await plan(sql`SELECT ${workIntents.id}, EXISTS (SELECT 1 FROM ${agentActions}
    WHERE ${agentActions.org_id} = ${workIntents.org_id} AND ${agentActions.source} = 'defty_capture'
      AND (${agentActions.id} = ${workIntents.converted_action_id}
        OR (${workIntents.converted_action_id} IS NULL AND ${actionNamesWorkIntentSql(workIntents.id)})))
    FROM ${workIntents} WHERE ${workIntents.org_id} = ${orgId}`), /agent_action_capture_params_idx/);
});

test('an action names an intent only by the text of its own work_intent_id', { skip: !url }, async () => {
  const intent = `intent-"%_\\-${randomUUID()}`;
  const stored: Array<[string, unknown]> = [
    ['names it', { work_intent_id: intent, title: 'Draft' }],
    ['names another', { work_intent_id: `${intent}x` }],
    ['nested', { metadata: { work_intent_id: intent } }],
    ['other key', { retry_of_work_intent_id: intent }],
    ['a list', { work_intent_id: [intent] }],
    ['null', { work_intent_id: null }],
    ['missing', {}],
  ];
  const ids = new Map<string, string>();
  for (const [label, params] of stored) {
    const id = randomUUID();
    ids.set(id, label);
    await client.query(`INSERT INTO agent_actions(id,org_id,user_id,source,action,params,approval_tier,approval_status)
      VALUES($1,$2,$3,'defty_capture','task_create',$4::jsonb,'quick','pending')`, [id, orgId, userId, JSON.stringify(params)]);
  }
  const found = async (names: SQL) => (await db.select({ id: agentActions.id }).from(agentActions)
    .where(and(inArray(agentActions.id, [...ids.keys()]), names))).map((row) => ids.get(row.id));
  assert.deepEqual(await found(actionNamesWorkIntentSql(intent)), ['names it']);
  assert.deepEqual(await found(sql`${agentActions.params}->>'work_intent_id' = ${intent}`), ['names it'], 'the text comparison alone says the same');
});
