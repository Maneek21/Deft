import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test, { after, before } from 'node:test';
import { eq } from 'drizzle-orm';
import { agentEmployees, taskRelationships } from '@deft/db/schema';
import pg from 'pg';
import { closeDb, db } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// Run: pnpm --filter @deft/api test test/chat-count-and-task-link-indexes-db.test.ts
const EXPECTED = [
  'CREATE INDEX agent_employee_user_idx ON public.agent_employees USING btree (user_id)',
  "CREATE INDEX message_counted_org_space_created_idx ON public.messages USING btree (org_id, space_id, created_at DESC, id DESC) WHERE ((parent_id IS NULL) AND (is_deleted = false) AND ((metadata ->> 'kind'::text) IS DISTINCT FROM 'system_note'::text) AND ((metadata -> 'hidden'::text) IS DISTINCT FROM 'true'::jsonb))",
  'CREATE INDEX task_relationship_source_type_idx ON public.task_relationships USING btree (source_task_id, type)',
  'CREATE INDEX task_relationship_target_type_idx ON public.task_relationships USING btree (target_task_id, type)',
];
const NAMES = EXPECTED.map((definition) => definition.split(' ')[2]!);
const url = safeTestDatabaseUrl();
const skip = !url;
const org = randomUUID();
const maker = randomUUID();
let client: pg.Client;

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url! });
  await client.connect();
});

after(async () => {
  await client?.end();
  await closeDb();
});

test('a fresh install has the valid count and link indexes', { skip }, async () => {
  const { rows } = await client.query<{ indexdef: string; valid: boolean; ready: boolean }>(`
    SELECT pg_get_indexdef(i.indexrelid) AS indexdef, i.indisvalid AS valid, i.indisready AS ready
    FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = ANY($1::text[]) ORDER BY c.relname`, [NAMES]);
  assert.deepEqual(rows, EXPECTED.map((indexdef) => ({ indexdef, valid: true, ready: true })));
});

test('the upgrade builds the index on messages last, so chat waits for that one only', () => {
  const file = new URL('../../../packages/db/upgrades/0.3.0-preview.182-chat-count-and-task-link-indexes.sql', import.meta.url);
  const built = [...readFileSync(file, 'utf8').matchAll(/^CREATE INDEX (\w+)\s+ON public\.(\w+)/gm)].map((match) => match[1]);
  assert.deepEqual([...built].sort(), NAMES);
  assert.equal(built.at(-1), 'message_counted_org_space_created_idx');
});

test('the links of a task and the agent of a person are found without reading the others', { skip }, async () => {
  await client.query('BEGIN');
  try {
    await client.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1)', [org]);
    await client.query("INSERT INTO users(id,email,name,kind) SELECT $1||n, $1||n||'@example.test', 'Agent '||n, 'agent' FROM generate_series(1,3000) n", [org]);
    await client.query("INSERT INTO users(id,email,name,kind) VALUES($1,$1||'@example.test','Mia','human')", [maker]);
    await client.query('INSERT INTO projects(id,org_id,name,prefix) VALUES($1,$1,$1,$2)', [org, 'LNK']);
    await client.query(`INSERT INTO tasks(id,org_id,project_id,number,title,created_by)
      SELECT $1||'-'||n, $1, $1, n, 'Task '||n, $2 FROM generate_series(1,4001) n`, [org, maker]);
    await client.query(`INSERT INTO task_relationships(id,source_task_id,target_task_id,type)
      SELECT $1||'-'||n, $1||'-'||n, $1||'-'||(n+1), 'blocks' FROM generate_series(1,4000) n`, [org]);
    await client.query(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,trust_level,is_active,is_byoa,runtime_kind,created_by)
      SELECT $1||'-'||n, $1, $1||n, 'Agent '||n, 'agent-'||n, 'custom', '', 'standard', true, true, 'custom', $2 FROM generate_series(1,3000) n`, [org, maker]);
    for (const table of ['task_relationships', 'agent_employees']) await client.query(`ANALYZE ${table}`);
    const reads = [
      ['what a task waits for', db.select().from(taskRelationships).where(eq(taskRelationships.target_task_id, `${org}-2000`)), 'task_relationships'],
      ['what waits for a task', db.select().from(taskRelationships).where(eq(taskRelationships.source_task_id, `${org}-2000`)), 'task_relationships'],
      ['the agent of a person', db.select().from(agentEmployees).where(eq(agentEmployees.user_id, `${org}2000`)), 'agent_employees'],
    ] as const;
    for (const [name, query, table] of reads) {
      const { sql: text, params } = query.toSQL();
      const { rows } = await client.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, params as unknown[]);
      let looked = 0;
      const walk = (node: any) => {
        if (node['Relation Name'] === table) looked += node['Actual Loops'] * (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0));
        node.Plans?.forEach(walk);
      };
      walk(rows[0]['QUERY PLAN'][0].Plan);
      assert.equal(looked, 1, `${name}: one row looked at`);
    }
  } finally {
    await client.query('ROLLBACK');
  }
});
