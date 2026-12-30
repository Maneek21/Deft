import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { DEFT_SCHEMA_HEAD } from '../src/lib/agent-channel.js';

const url = process.env.DEFT_TEST_DATABASE_URL || process.env.DATABASE_URL;

const EXPECTED_INDEXES = [
  'task_org_project_status_live_idx',
  'task_org_assignee_status_live_idx',
  'task_org_due_date_live_idx',
  'task_assignee_user_task_idx',
  'project_org_live_idx',
  'event_org_timestamp_idx',
  'notification_org_user_created_idx',
  'message_org_user_created_idx',
  'space_member_user_space_idx',
  'agent_action_org_user_created_idx',
  'document_comments_org_doc_resolved_created_idx',
  'document_comment_replies_org_comment_created_idx',
  'task_activity_user_action_created_idx',
];

test('DEFT_SCHEMA_HEAD matches 0.3.0-preview.174.3 performance indexes migration', () => {
  assert.equal(DEFT_SCHEMA_HEAD, '0.3.0-preview.174.3');
});

test('all 0.3.0-preview.174.3 performance indexes exist on public schema', { skip: !url }, async () => {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const res = await client.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = ANY($1::text[])`,
      [EXPECTED_INDEXES],
    );
    const present = new Set(res.rows.map((r) => r.indexname));
    const missing = EXPECTED_INDEXES.filter((name) => !present.has(name));
    assert.deepEqual(missing, []);
  } finally {
    await client.end();
  }
});
