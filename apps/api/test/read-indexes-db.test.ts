import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// The same definitions are asserted after `db:upgrade` in the Versioned Upgrade
// CI job, so a fresh install and an upgraded install end with the same indexes.
// Run: pnpm --filter @deft/api test test/read-indexes-db.test.ts
const EXPECTED = [
  "CREATE INDEX agent_action_org_created_idx ON public.agent_actions USING btree (org_id, created_at DESC, id DESC)",
  "CREATE INDEX message_top_level_org_space_created_idx ON public.messages USING btree (org_id, space_id, created_at DESC, id DESC) WHERE (parent_id IS NULL)",
  "CREATE INDEX notification_unread_org_user_created_idx ON public.notifications USING btree (org_id, user_id, created_at DESC) WHERE (is_read = false)",
  "CREATE INDEX space_member_user_idx ON public.space_members USING btree (user_id)",
];
const NAMES = EXPECTED.map((definition) => definition.split(' ')[2]!);

const url = safeTestDatabaseUrl();

test('a fresh install has the valid read indexes', { skip: !url }, async () => {
  const client = new pg.Client({ connectionString: url! });
  await client.connect();
  try {
    const { rows } = await client.query<{ indexdef: string; valid: boolean; ready: boolean }>(`
      SELECT pg_get_indexdef(i.indexrelid) AS indexdef, i.indisvalid AS valid, i.indisready AS ready
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])
      ORDER BY c.relname`, [NAMES]);
    assert.deepEqual(rows, EXPECTED.map((indexdef) => ({ indexdef, valid: true, ready: true })));
  } finally {
    await client.end();
  }
});
