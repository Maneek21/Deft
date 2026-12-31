import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import pg from 'pg';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { DEFT_SCHEMA_HEAD } from '../src/lib/agent-channel.js';
import { noteDocumentsSearchQuery } from '../src/lib/legacy-notes.js';
import { documentVisibleToAudienceSql, wikiPageVisibleToAudienceSql, type DeftyAudience } from '../src/lib/defty-audience.js';
import { documents } from '@deft/db/documents';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const EXPECTED_INDEX_NAMES = [
  'wiki_pages_tags_arr_gin_idx',
  'wiki_pages_ref_users_arr_gin_idx',
  'wiki_pages_org_user_live_idx',
  'wiki_pages_org_employee_live_idx',
  'wiki_pages_org_updated_live_idx',
  'agent_employees_org_user_idx',
  'agent_employees_org_user_live_idx',
  'job_queue_prune_completed_idx',
  'job_queue_pending_poll_idx',
  'agent_memory_org_scope_user_idx',
  'audit_log_org_created_idx',
  'audit_log_org_entity_created_idx',
  'reminders_org_user_pending_idx',
  'reminders_pending_fire_idx',
  'task_relationships_source_idx',
  'task_relationships_target_idx',
  'agent_nudges_org_task_type_created_idx',
  'agent_nudges_org_user_created_idx',
  'workflow_rules_org_active_idx',
  'workflow_runs_rule_executed_idx',
  'scheduled_messages_org_user_pending_idx',
  'attention_items_open_user_order_idx',
  'attention_items_open_user_lane_order_idx',
  'wiki_ops_log_org_op_created_idx',
  'wiki_ops_log_org_created_idx',
  'wiki_links_org_source_idx',
  'wiki_links_org_target_idx',
  'doc_folders_org_drive_parent_live_idx',
  'documents_org_drive_folder_live_idx',
  'drive_files_org_folder_live_idx',
  'project_spaces_space_project_idx',
  'org_members_user_active_idx',
  'task_watchers_user_task_idx',
  'agent_actions_note_to_wiki_org_idx',
  'message_org_live_created_id_idx',
] as const;

const url = safeTestDatabaseUrl();

test('DEFT_SCHEMA_HEAD matches 0.3.0-preview.179.2 and messages index is built last', () => {
  assert.equal(DEFT_SCHEMA_HEAD, '0.3.0-preview.179.2');
  const file = new URL('../../../packages/db/upgrades/0.3.0-preview.179.2-wave2-performance-indexes.sql', import.meta.url);
  const sqlText = readFileSync(file, 'utf8');
  const built = [...sqlText.matchAll(/^CREATE INDEX (\w+)\s+ON public\.(\w+)/gm)].map((match) => match[1]!);
  assert.deepEqual(built, [...EXPECTED_INDEX_NAMES]);
  assert.equal(built.at(-1), 'message_org_live_created_id_idx');
  const sqlStatements = sqlText.replace(/--.*$/gm, '');
  assert.ok(!/\bCONCURRENTLY\b/i.test(sqlStatements), 'upgrade SQL must not use CONCURRENTLY');
  assert.ok(!/\bIF NOT EXISTS\b/i.test(sqlStatements), 'upgrade SQL must not use IF NOT EXISTS');
});

test('all 35 wave 2 indexes exist, are valid and ready, and wiki array indexes use GIN', { skip: !url }, async () => {
  const client = new pg.Client({ connectionString: url! });
  await client.connect();
  try {
    const { rows } = await client.query<{ name: string; indexdef: string; valid: boolean; ready: boolean }>(`
      SELECT c.relname AS name, pg_get_indexdef(i.indexrelid) AS indexdef, i.indisvalid AS valid, i.indisready AS ready
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])
      ORDER BY c.relname`, [[...EXPECTED_INDEX_NAMES]]);
    const byName = new Map(rows.map((r) => [r.name, r]));
    for (const name of EXPECTED_INDEX_NAMES) {
      const row = byName.get(name);
      assert.ok(row, `missing index ${name}`);
      assert.equal(row.valid, true, `${name} must be indisvalid`);
      assert.equal(row.ready, true, `${name} must be indisready`);
    }
    assert.match(byName.get('wiki_pages_tags_arr_gin_idx')!.indexdef, /USING gin \(tags\)/);
    assert.match(byName.get('wiki_pages_ref_users_arr_gin_idx')!.indexdef, /USING gin \(referenced_user_ids\)/);
  } finally {
    await client.end();
  }
});

test('noteDocumentsSearchQuery uses documents.search_vector FTS instead of ILIKE', () => {
  const rendered = noteDocumentsSearchQuery({
    orgId: 'org-1',
    userId: 'user-1',
    query: 'quarterly plan',
    scope: 'all',
    limit: 10,
  }).toSQL();
  assert.match(rendered.sql, /"search_vector"\s*@@\s*plainto_tsquery\('simple'/);
  assert.ok(!/ILIKE/i.test(rendered.sql), 'legacy-notes search must not fall back to ILIKE');
});

test('audience visibility helpers short-circuit non-narrow readers for open drives and non-routed org wiki pages', () => {
  const dialect = new PgDialect();
  const fullOnly: DeftyAudience = {
    orgId: 'org-1',
    conversationId: 'space-1',
    askerId: 'u1',
    shared: true,
    readerIds: ['u1', 'u2', 'u3'],
    narrowReaderIds: [],
    agentProjectScopes: [],
  };
  const docSql = dialect.sqlToQuery(documentVisibleToAudienceSql(fullOnly, sql`${documents.id}`)).sql;
  assert.match(docSql, /audience_open_drive\.kind = 'open'/);
  assert.match(docSql, /audience_open_drive\.frozen_at IS NULL/);
  assert.match(docSql, /THEN true/);

  const wikiSql = dialect.sqlToQuery(wikiPageVisibleToAudienceSql(fullOnly)).sql;
  assert.match(wikiSql, /"scope" = 'org'/);
  assert.match(wikiSql, /THEN true/);
});
