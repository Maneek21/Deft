import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import pg from 'pg';
import { main as runUpgrade, tailMigrations, CONVERGE_HEAD_VERSION } from './upgrade.ts';
import { assertReviewedCurrent } from './lineage-convergence.mjs';
import { ScratchDatabases, scratchDatabaseName } from './upgrade-tail-scratch.ts';

/** DATABASE_URL names the fixture: a database at the reviewed `.131` head with
 * no tail migration applied (for example restored from a supported release
 * backup). The tests never write to it. Each test upgrades its own scratch
 * copy, made from it with CREATE DATABASE … TEMPLATE … under a new short name
 * (`<prefix>tail_<random>`): the tail adds enum labels (`.155`), which
 * PostgreSQL cannot remove, so an upgraded database can't be put back to the
 * head. A taken name fails creation; only databases this run created are
 * dropped (upgrade-tail-scratch.test.ts). The fixture's role needs CREATEDB
 * and must own the fixture. */
const target = process.env.DATABASE_URL;
const SAFE_NAME = /^\/(fix_a_|deft_test_424fix_)/u;
const safe = (() => {
  if (!target) return false;
  const url = new URL(target);
  return ['127.0.0.1', 'localhost'].includes(url.hostname)
    && url.port === '55440' && SAFE_NAME.test(url.pathname);
})();

const databaseName = (url: string) => decodeURIComponent(new URL(url).pathname.slice(1));
const withDatabase = (url: string, name: string) => {
  const next = new URL(url);
  next.pathname = `/${encodeURIComponent(name)}`;
  return next.toString();
};
const scratchPrefix = safe ? SAFE_NAME.exec(new URL(target!).pathname)![1]! : '';

async function isReviewedHead(client: pg.Client) {
  try {
    return (await assertReviewedCurrent(client)).stage === 'current';
  } catch {
    return false;
  }
}

let fixtureChecked = false;

/** The fixture must be exactly a reviewed head: the head ledger row, no tail
 * row, and a catalogue that is a reviewed head variant. Read-only. */
async function assertFixtureAtHead() {
  if (fixtureChecked) return;
  const client = new pg.Client({ connectionString: target });
  await client.connect();
  try {
    const head = await client.query('SELECT 1 FROM deft_schema_migrations WHERE version = $1', [CONVERGE_HEAD_VERSION]);
    assert.equal(head.rowCount, 1, 'fixture must be a reviewed head clone');
    const tail = await client.query('SELECT version FROM deft_schema_migrations WHERE version = ANY($1::text[]) ORDER BY version',
      [tailMigrations().map((migration) => migration.version)]);
    assert.deepEqual(tail.rows, [], 'fixture must have no tail migration applied; rebuild it at the head instead of upgrading it');
    assert.ok(await isReviewedHead(client), 'fixture is a reviewed .131 head variant');
  } finally {
    await client.end();
  }
  fixtureChecked = true;
}

async function maintenance<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: withDatabase(target!, 'postgres') });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

const scratch = new ScratchDatabases((sql) => maintenance((client) => client.query(sql)));

/** Creates a new scratch copy of the fixture and points the upgrader (which
 * reads DATABASE_URL) at it. Nothing is created if the fixture check fails.
 * The fixture must have no other session open while it is copied. */
async function freshScratch(): Promise<{ client: pg.Client; name: string }> {
  await assertFixtureAtHead();
  const name = await scratch.create(scratchDatabaseName(scratchPrefix), databaseName(target!));
  const url = withDatabase(target!, name);
  process.env.DATABASE_URL = url;
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  return { client, name };
}

async function finish(client: pg.Client, name: string) {
  await client.end();
  await scratch.drop(name);
}

after(async () => {
  if (!safe) return;
  process.env.DATABASE_URL = target;
  await scratch.dropAll();
});

test('a .131 head applies the tail once and the second run is a no-op',
  { skip: !safe, timeout: 120000 }, async () => {
    const { client, name } = await freshScratch();
    try {
      const head = tailMigrations().map((migration) => migration.version);
      await runUpgrade([]);
      for (const version of head) {
        const row = await client.query('SELECT 1 FROM deft_schema_migrations WHERE version = $1', [version]);
        assert.equal(row.rowCount, 1, `${version} applied`);
      }
      const columns = await client.query(
        `SELECT count(*)::int AS count FROM information_schema.columns
          WHERE table_name='app_integration_capture_policies'
            AND column_name IN ('retired_at','retired_reason','last_error')`);
      assert.equal(columns.rows[0].count, 3, 'retirement columns exist after upgrade');
      const renewal = await client.query(`SELECT data_type, is_nullable, column_default FROM information_schema.columns
          WHERE table_name='web_sessions' AND column_name='refresh_rotated_at'`);
      assert.deepEqual(renewal.rows, [{ data_type: 'timestamp with time zone', is_nullable: 'YES', column_default: null }],
        'the .171.3 renewal time exists after upgrade, optional and without a default');
      const review = await client.query("SELECT to_regclass('app_restore_access_reviews') AS present");
      assert.ok(review.rows[0].present, 'restore review table exists after upgrade');
      const late = await client.query(`SELECT to_regclass('note_files') IS NOT NULL AS note_files,
        to_regclass('documents') IS NOT NULL AS tables,
        'document_shared' = ANY (enum_range(NULL::notification_type)::text[]) AS label,
        to_regclass('document_event_links') IS NOT NULL AS event_links,
        to_regclass('document_user_settings') IS NOT NULL AS edit_settings,
        to_regclass('document_suggestions') IS NOT NULL AS suggestions,
        to_regclass('document_comments') IS NOT NULL AND to_regclass('document_comment_replies') IS NOT NULL
          AND to_regclass('document_block_authors') IS NOT NULL AS comments,
        ARRAY['document_comment', 'document_mention'] <@ enum_range(NULL::notification_type)::text[] AS comment_labels,
        to_regclass('document_access_requests') IS NOT NULL AS access_requests,
        ARRAY['document_suggestion', 'document_access_request', 'document_suggestion_expired'] <@ enum_range(NULL::notification_type)::text[] AS access_labels,
        to_regclass('project_drive_links') IS NOT NULL AND to_regclass('project_document_links') IS NOT NULL
          AND to_regclass('task_document_links') IS NOT NULL AS project_docs,
        to_regclass('message_top_level_org_space_created_idx') IS NOT NULL AND to_regclass('agent_action_org_created_idx') IS NOT NULL
          AND to_regclass('notification_unread_org_user_created_idx') IS NOT NULL AND to_regclass('space_member_user_idx') IS NOT NULL AS read_indexes,
        to_regclass('user_mail') IS NOT NULL AND to_regclass('user_mail_links') IS NOT NULL AS account_mail,
        to_regclass('workspace_storage_warnings') IS NOT NULL AS storage_warnings,
        to_regclass('agent_schedules') IS NOT NULL AS agent_schedules,
        to_regclass('drive_file_links') IS NOT NULL AND to_regclass('drive_file_link_settings') IS NOT NULL AS file_links,
        to_regclass('space_sections') IS NOT NULL AND to_regclass('space_section_channels') IS NOT NULL AS sections,
        to_regclass('task_sign_offs') IS NOT NULL AS sign_offs,
        to_regclass('project_updates') IS NOT NULL AS project_updates,
        to_regclass('task_time_entries') IS NOT NULL AS task_time,
        to_regclass('document_outside_links') IS NOT NULL AND to_regclass('document_outside_link_images') IS NOT NULL AS document_links,
        to_regclass('event_reminders') IS NOT NULL AND to_regclass('event_repeating_org_time_idx') IS NOT NULL AS event_dates,
        to_regclass('workspace_web_search') IS NOT NULL AS web_search,
        to_regclass('app_date_reminders') IS NOT NULL AND to_regclass('app_date_reminder_marks') IS NOT NULL AS app_reminders,
        to_regclass('agent_action_usage_idx') IS NOT NULL AND to_regclass('agent_action_failed_usage_idx') IS NOT NULL
          AND to_regclass('message_agent_reply_usage_idx') IS NOT NULL AS usage_indexes,
        to_regclass('member_exports') IS NOT NULL AND to_regclass('member_export_settings') IS NOT NULL AS member_exports,
        to_regclass('workflow_rule_settings') IS NOT NULL AND to_regclass('workflow_web_sends') IS NOT NULL AS task_rules,
        to_regclass('native_create_request_app_event_idx') IS NOT NULL AS app_events_index,
        (SELECT count(*)::int FROM pg_class WHERE relkind = 'i' AND relname IN ('agent_action_org_message_idx', 'agent_action_org_channel_event_idx',
      'agent_action_org_employee_created_idx', 'agent_action_capture_params_idx')) AS action_lookup_indexes,
        to_regclass('address_apps') IS NOT NULL AS address_apps,
        to_regclass('workspace_connected_writing') IS NOT NULL AND to_regclass('connected_writing_questions_org_asked_idx') IS NOT NULL AS connected_writing,
        (SELECT count(*)::int FROM pg_class WHERE relkind = 'i' AND relname IN ('task_activity_org_created_idx', 'agent_action_approved_waiting_idx',
          'message_version_message_idx', 'file_message_idx', 'reminder_open_user_due_idx')) AS activity_file_reminder_indexes,
        (SELECT count(*)::int FROM pg_class WHERE relkind = 'i' AND relname IN ('message_hidden_org_created_id_idx', 'task_assignee_user_task_idx')) AS activity_indexes,
        (SELECT count(*)::int FROM pg_class WHERE relkind = 'i' AND relname IN ('message_counted_org_space_created_idx', 'task_relationship_target_type_idx',
          'task_relationship_source_type_idx', 'agent_employee_user_idx')) AS count_and_link_indexes`);
      assert.deepEqual(late.rows[0], { note_files: true, tables: true, label: true, event_links: true, edit_settings: true, suggestions: true,
        comments: true, comment_labels: true, access_requests: true, access_labels: true, project_docs: true, read_indexes: true, account_mail: true, storage_warnings: true, agent_schedules: true, file_links: true, sections: true, sign_offs: true, project_updates: true, task_time: true, document_links: true, event_dates: true, web_search: true, app_reminders: true, usage_indexes: true, member_exports: true, task_rules: true, app_events_index: true, action_lookup_indexes: 4, address_apps: true, connected_writing: true, activity_file_reminder_indexes: 5, count_and_link_indexes: 4, activity_indexes: 2 },
        'the .154 note file links, the .155 drives tables and label, the .156 meeting-notes links, edit settings and suggestions, the .157 comments, block authors and labels, the .158 access requests and labels, the .162 project and task document links, the .172 read indexes, the .172.1 account mail tables, the .172.3 storage warnings, the .172.5 agent schedules, the .172.9 file links, the .172.10 sections, the .172.11 sign-offs, the .172.12 project updates, the .172.13 hours on tasks, the .172.14 document links, the .172.15 event dates and reminders, the .172.17 usage indexes, the .172.19 member exports, the .172.20 task rule settings, the .172.21 web search setting, the .172.22 index of app events, the .172.23 indexes of agent actions, the .174 apps at their own address, the .174.1 connected writing, the .179 activity, file and reminder indexes, the .182 count and link indexes and the .184 activity indexes exist after upgrade');

      const before = (await client.query('SELECT version FROM deft_schema_migrations ORDER BY version')).rows
        .map((row: { version: string }) => row.version);
      await runUpgrade([]);
      const after = (await client.query('SELECT version FROM deft_schema_migrations ORDER BY version')).rows
        .map((row: { version: string }) => row.version);
      assert.deepEqual(after, before, 'second upgrade run changes nothing');
    } finally {
      await finish(client, name);
    }
  });

/** Ledger plus every schema surface the tail changes, for read-only proofs. */
async function tailState(client: pg.Client) {
  const ledger = (await client.query('SELECT version, checksum FROM deft_schema_migrations ORDER BY version')).rows;
  const shape = (await client.query(`SELECT
    (SELECT count(*)::int FROM information_schema.columns
      WHERE table_name='app_integration_capture_policies'
        AND column_name IN ('retired_at','retired_reason','last_error')) AS retirement_columns,
    to_regclass('app_restore_access_reviews') IS NOT NULL AS restore_reviews,
    (SELECT count(*)::int FROM pg_proc WHERE proname='app_runtime_session_resume_allowed') AS resume_fn,
    (SELECT md5(pg_get_functiondef('public.enforce_app_runtime_session()'::regprocedure))) AS session_fn,
    (SELECT md5(pg_get_constraintdef(oid)) FROM pg_constraint
      WHERE conname='app_connection_sessions_record_identity') AS session_constraint,
    to_regclass('note_files') IS NOT NULL AS note_files,
    to_regclass('documents') IS NOT NULL AS documents,
    (SELECT count(*)::int FROM pg_enum WHERE enumlabel = 'document_shared') AS document_labels,
    to_regclass('document_event_links') IS NOT NULL AS event_links,
    to_regclass('document_user_settings') IS NOT NULL AS edit_settings,
    to_regclass('document_suggestions') IS NOT NULL AS suggestions,
    to_regclass('document_comments') IS NOT NULL AS comments,
    (SELECT count(*)::int FROM pg_enum WHERE enumlabel IN ('document_comment', 'document_mention')) AS comment_labels,
    to_regclass('document_access_requests') IS NOT NULL AS access_requests,
    (SELECT count(*)::int FROM pg_enum
      WHERE enumlabel IN ('document_suggestion', 'document_access_request', 'document_suggestion_expired')) AS access_labels,
    to_regclass('project_drive_links') IS NOT NULL AND to_regclass('project_document_links') IS NOT NULL
      AND to_regclass('task_document_links') IS NOT NULL AS project_docs,
    (SELECT count(*)::int FROM pg_class WHERE relkind = 'i' AND relname IN ('message_top_level_org_space_created_idx',
      'agent_action_org_created_idx', 'notification_unread_org_user_created_idx', 'space_member_user_idx')) AS read_indexes,
    to_regclass('user_mail') IS NOT NULL AND to_regclass('user_mail_links') IS NOT NULL AS account_mail,
    to_regclass('workspace_storage_warnings') IS NOT NULL AS storage_warnings,
    to_regclass('agent_schedules') IS NOT NULL AS agent_schedules,
    to_regclass('drive_file_links') IS NOT NULL AS file_links,
    to_regclass('space_sections') IS NOT NULL AS sections,
    to_regclass('task_sign_offs') IS NOT NULL AS sign_offs,
    to_regclass('project_updates') IS NOT NULL AS project_updates,
    to_regclass('task_time_entries') IS NOT NULL AS task_time,
    to_regclass('document_outside_links') IS NOT NULL AS document_links,
    to_regclass('event_reminders') IS NOT NULL AS event_dates,
    to_regclass('workspace_web_search') IS NOT NULL AS web_search,
    to_regclass('app_date_reminders') IS NOT NULL AS app_reminders,
    (SELECT count(*)::int FROM pg_class WHERE relkind = 'i' AND relname IN ('agent_action_usage_idx', 'agent_action_failed_usage_idx', 'message_agent_reply_usage_idx')) AS usage_indexes,
    to_regclass('member_exports') IS NOT NULL AS member_exports,
    to_regclass('workflow_rule_settings') IS NOT NULL AS task_rules,
    to_regclass('native_create_request_app_event_idx') IS NOT NULL AS app_events_index,
    (SELECT count(*)::int FROM pg_class WHERE relkind = 'i' AND relname IN ('agent_action_org_message_idx', 'agent_action_org_channel_event_idx',
      'agent_action_org_employee_created_idx', 'agent_action_capture_params_idx')) AS action_lookup_indexes,
    to_regclass('address_apps') IS NOT NULL AS address_apps,
    to_regclass('connected_writing_questions') IS NOT NULL AS connected_writing,
    (SELECT count(*)::int FROM pg_class WHERE relkind = 'i' AND relname IN ('task_activity_org_created_idx', 'agent_action_approved_waiting_idx',
      'message_version_message_idx', 'file_message_idx', 'reminder_open_user_due_idx')) AS activity_file_reminder_indexes,
    (SELECT count(*)::int FROM pg_class WHERE relkind = 'i' AND relname IN ('message_hidden_org_created_id_idx', 'task_assignee_user_task_idx')) AS activity_indexes,
    (SELECT count(*)::int FROM pg_class WHERE relkind = 'i' AND relname IN ('message_counted_org_space_created_idx', 'task_relationship_target_type_idx',
      'task_relationship_source_type_idx', 'agent_employee_user_idx')) AS count_and_link_indexes,
    (SELECT count(*)::int FROM information_schema.columns
      WHERE table_name='web_sessions' AND column_name='refresh_rotated_at') AS renewal_time`)).rows[0];
  return { ledger, shape };
}

test('PR424-F11: --status and --dry-run on a .131 head change nothing',
  { skip: !safe, timeout: 120000 }, async () => {
    const { client, name } = await freshScratch();
    try {
      const before = await tailState(client);
      const tailVersions = new Set(tailMigrations().map((migration) => migration.version));
      assert.ok(!before.ledger.some((row: { version: string }) => tailVersions.has(row.version)),
        'fixture is at the .131 head');
      assert.equal(before.shape.resume_fn, 0, '.133 resume function is absent at the head');
      assert.equal(before.shape.note_files, false, '.154 note file links are absent at the head');
      assert.equal(before.shape.documents, false, '.155 drives tables are absent at the head');
      assert.equal(before.shape.event_links, false, '.156 meeting-notes links are absent at the head');
      assert.equal(before.shape.edit_settings, false, '.156 edit settings are absent at the head');
      assert.equal(before.shape.suggestions, false, '.156 suggestions are absent at the head');
      assert.equal(before.shape.comments, false, '.157 comments are absent at the head');
      assert.equal(before.shape.access_requests, false, '.158 access requests are absent at the head');
      assert.equal(before.shape.project_docs, false, '.162 project and task document links are absent at the head');
      assert.equal(before.shape.renewal_time, 0, 'the .171.3 renewal time is absent at the head');
      assert.equal(before.shape.read_indexes, 0, '.172 read indexes are absent at the head');
      assert.equal(before.shape.account_mail, false, '.172.1 account mail tables are absent at the head');
      assert.equal(before.shape.storage_warnings, false, '.172.3 storage warnings are absent at the head');
      assert.equal(before.shape.agent_schedules, false, '.172.5 agent schedules are absent at the head');
      assert.equal(before.shape.file_links, false, '.172.9 file links are absent at the head');
      assert.equal(before.shape.sections, false, '.172.10 sections are absent at the head');
      assert.equal(before.shape.sign_offs, false, '.172.11 sign-offs are absent at the head');
      assert.equal(before.shape.project_updates, false, '.172.12 project updates are absent at the head');
      assert.equal(before.shape.task_time, false, '.172.13 hours are absent at the head');
      assert.equal(before.shape.document_links, false, '.172.14 document links are absent at the head');
      assert.equal(before.shape.event_dates, false, '.172.15 event reminders are absent at the head');
      assert.equal(before.shape.web_search, false, '.172.21 web search setting is absent at the head');
      assert.equal(before.shape.app_reminders, false, '.174.2 app reminders are absent at the head');
      assert.equal(before.shape.usage_indexes, 0, '.172.17 usage indexes are absent at the head');
      assert.equal(before.shape.member_exports, false, '.172.19 member exports are absent at the head');
      assert.equal(before.shape.task_rules, false, '.172.20 task rule settings are absent at the head');
      assert.equal(before.shape.app_events_index, false, '.172.22 index of app events is absent at the head');
      assert.equal(before.shape.action_lookup_indexes, 0, '.172.23 indexes of agent actions are absent at the head');
      assert.equal(before.shape.address_apps, false, '.174 apps at their own address are absent at the head');
      assert.equal(before.shape.connected_writing, false, '.174.1 connected writing is absent at the head');
      assert.equal(before.shape.activity_file_reminder_indexes, 0, '.179 activity, file and reminder indexes are absent at the head');
      assert.equal(before.shape.activity_indexes, 0, 'the activity indexes are absent at the head');
      assert.equal(before.shape.count_and_link_indexes, 0, '.182 count and link indexes are absent at the head');
      await runUpgrade(['--status']);
      assert.deepEqual(await tailState(client), before, '--status is read-only');
      await runUpgrade(['--dry-run']);
      assert.deepEqual(await tailState(client), before, '--dry-run is read-only');
    } finally {
      await finish(client, name);
    }
  });

test('PR424-F13: concurrent upgrades of a .131 head both succeed and apply the tail once',
  { skip: !safe, timeout: 180000 }, async () => {
    const { client, name } = await freshScratch();
    try {
      const results = await Promise.allSettled([runUpgrade([]), runUpgrade([])]);
      assert.deepEqual(results.map((result) => result.status === 'rejected' ? String(result.reason) : 'ok'),
        ['ok', 'ok'], 'neither concurrent upgrader fails');
      for (const migration of tailMigrations()) {
        const row = await client.query('SELECT 1 FROM deft_schema_migrations WHERE version = $1', [migration.version]);
        assert.equal(row.rowCount, 1, `${migration.version} recorded once`);
      }
      const state = await tailState(client);
      assert.equal(state.shape.retirement_columns, 3);
      assert.equal(state.shape.restore_reviews, true);
      assert.equal(state.shape.note_files, true);
      assert.equal(state.shape.documents, true);
      assert.equal(state.shape.document_labels, 1, 'the .155 label is added once');
      assert.equal(state.shape.event_links, true);
      assert.equal(state.shape.edit_settings, true);
      assert.equal(state.shape.suggestions, true);
      assert.equal(state.shape.comments, true);
      assert.equal(state.shape.comment_labels, 2, 'the .157 labels are added once');
      assert.equal(state.shape.access_requests, true);
      assert.equal(state.shape.access_labels, 3, 'the .158 labels are added once');
      assert.equal(state.shape.project_docs, true);
      assert.equal(state.shape.renewal_time, 1, 'the .171.3 renewal time is added once');
      assert.equal(state.shape.read_indexes, 4, 'the .172 read indexes are built once');
      assert.equal(state.shape.account_mail, true);
      assert.equal(state.shape.storage_warnings, true);
      assert.equal(state.shape.agent_schedules, true);
      assert.equal(state.shape.file_links, true);
      assert.equal(state.shape.sections, true);
      assert.equal(state.shape.sign_offs, true);
      assert.equal(state.shape.project_updates, true);
      assert.equal(state.shape.task_time, true);
      assert.equal(state.shape.document_links, true);
      assert.equal(state.shape.event_dates, true);
      assert.equal(state.shape.web_search, true);
      assert.equal(state.shape.app_reminders, true);
      assert.equal(state.shape.usage_indexes, 3, 'the .172.17 usage indexes are built once');
      assert.equal(state.shape.member_exports, true);
      assert.equal(state.shape.task_rules, true);
      assert.equal(state.shape.app_events_index, true);
      assert.equal(state.shape.action_lookup_indexes, 4, 'the .172.23 indexes of agent actions are built once');
      assert.equal(state.shape.address_apps, true);
      assert.equal(state.shape.connected_writing, true);
      assert.equal(state.shape.activity_file_reminder_indexes, 5, 'the .179 activity, file and reminder indexes are built once');
      assert.equal(state.shape.activity_indexes, 2, 'the activity indexes are built once');
      assert.equal(state.shape.count_and_link_indexes, 4, 'the .182 count and link indexes are built once');
    } finally {
      await finish(client, name);
    }
  });
