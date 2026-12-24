import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import pg from 'pg';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// The same definitions are asserted after `db:upgrade` in the Versioned Upgrade
// CI job, so a fresh install and an upgraded install end with the same indexes.
// Run: pnpm --filter @deft/api test test/read-indexes-db.test.ts
const EXPECTED = [
  "CREATE INDEX agent_action_org_created_idx ON public.agent_actions USING btree (org_id, created_at DESC, id DESC)",
  "CREATE INDEX message_top_level_org_space_created_idx ON public.messages USING btree (org_id, space_id, created_at DESC, id DESC) WHERE (parent_id IS NULL)",
  "CREATE INDEX native_create_request_app_event_idx ON public.native_create_requests USING btree (org_id, resource_id) WHERE (operation = 'app-native:calendar.events.create.v1'::text)",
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

test('the upgrade builds the index on messages last, so chat waits for that one only', () => {
  const file = new URL('../../../packages/db/upgrades/0.3.0-preview.172-chat-and-action-read-indexes.sql', import.meta.url);
  const built = [...readFileSync(file, 'utf8').matchAll(/^CREATE INDEX (\w+)\s+ON public\.(\w+)/gm)].map((match) => match[1]);
  // The one on what apps made is a file of its own (0.3.0-preview.172.22).
  assert.deepEqual([...built].sort(), NAMES.filter((name) => name !== 'native_create_request_app_event_idx'));
  assert.equal(built.at(-1), 'message_top_level_org_space_created_idx');
});
