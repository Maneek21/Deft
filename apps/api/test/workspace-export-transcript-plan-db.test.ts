/** The download of someone's conversations reads the workspace's files once, however many messages it holds. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { transcriptQuery } from '../src/lib/workspace-export/render.js';
import type { ExportContext } from '../src/lib/workspace-export/scope.js';

type Plan = { 'Relation Name'?: string; Alias?: string; 'Actual Loops': number; Plans?: Plan[] };
const nodes = (plan: Plan): Plan[] => [plan, ...(plan.Plans ?? []).flatMap(nodes)];

test('the files are listed once for all messages, and each message has its own', async () => {
  const client = new pg.Client({ connectionString: safeTestDatabaseUrl() });
  await client.connect();
  const [org, user, room] = [randomUUID(), randomUUID(), randomUUID()];
  try {
    await client.query('BEGIN');
    await client.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1)', [org]);
    await client.query("INSERT INTO users(id,email,name) VALUES($1,$1||'@export.test','Export member')", [user]);
    await client.query("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(), org, user]);
    await client.query("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'Export room','private',$3)", [room, org, user]);
    await client.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room, user]);
    await client.query(`INSERT INTO messages(id,org_id,space_id,user_id,content,created_at)
      SELECT $1||'-m'||n,$1,$2,$3,'message '||n,now()+n*interval '1 second' FROM generate_series(1,40) n`, [org, room, user]);
    await client.query(`INSERT INTO files(id,org_id,uploaded_by,filename,mime_type,size_bytes,storage_key,created_at)
      SELECT $1||'-f'||n,$1,$2,'file-'||n,'text/plain',1,$1||'-k'||n,now()+n*interval '1 second' FROM generate_series(1,6) n`, [org, user]);
    // Three on the first message, one on each of the next three.
    await client.query(`INSERT INTO message_attachments(org_id,message_id,file_id,position)
      SELECT $1,$1||'-m'||greatest(1,n-2),$1||'-f'||n,0 FROM generate_series(1,6) n`, [org]);
    const ctx = { orgId: org, scope: { kind: 'member', user_id: user, role: 'member' } } as unknown as ExportContext;
    const query = new PgDialect().sqlToQuery(transcriptQuery(ctx));
    const { rows } = await client.query(query.sql, query.params);
    assert.equal(rows.length, 40);
    assert.deepEqual(rows.filter((row) => row.files).map((row) => row.files.map((file: { filename: string }) => file.filename)),
      [['file-1', 'file-2', 'file-3'], ['file-4'], ['file-5'], ['file-6']]);
    const explain = new PgDialect().sqlToQuery(sql`EXPLAIN (ANALYZE, FORMAT JSON) ${transcriptQuery(ctx)}`);
    const plan = (await client.query(explain.sql, explain.params)).rows[0]['QUERY PLAN'][0].Plan as Plan;
    const listed = nodes(plan).filter((node) => node['Relation Name'] === 'files' && node.Alias === 'f');
    assert.deepEqual(listed.map((node) => node['Actual Loops']), [1]);
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end();
  }
});
