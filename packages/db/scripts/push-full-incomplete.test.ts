import assert from 'node:assert/strict';
import test from 'node:test';
import { describeIncompleteFreshInit } from './push-full.ts';
import { upgradeManifest } from '../upgrades/manifest.ts';

// A stop after fresh initialization began building must say the database is
// incomplete and which recorded upgrades it lacks (SFX1 item 5).

type State = {
  tables?: number | 'error';
  ledger: string[] | null | 'error';
  present?: string[];
  server?: string;
  extensions?: Array<[string, string]>;
};

function fakeClient(state: State) {
  return {
    async query(text: string) {
      if (text.includes('information_schema.tables')) {
        if (state.tables === 'error') throw new Error('connection lost');
        return { rows: [{ count: state.tables ?? 200 }] };
      }
      if (text.includes("to_regclass('public.deft_schema_migrations')")) {
        if (state.ledger === 'error') throw new Error('connection lost');
        return { rows: [{ present: state.ledger !== null }] };
      }
      if (text.startsWith('SELECT version FROM deft_schema_migrations')) {
        return { rows: (Array.isArray(state.ledger) ? state.ledger : []).map((version) => ({ version })) };
      }
      const table = /to_regclass\('public\.(\w+)'\)/.exec(text)?.[1];
      if (table) return { rows: [{ present: (state.present ?? []).includes(table) }] };
      if (text.includes("current_setting('server_version')")) return { rows: [{ version: state.server ?? '16.15' }] };
      if (text.includes('FROM pg_extension')) {
        return { rows: (state.extensions ?? []).map(([extname, extversion]) => ({ extname, extversion })) };
      }
      throw new Error(`unexpected query: ${text}`);
    },
  };
}

const all = upgradeManifest.migrations.map((migration) => migration.version);
const through117 = all.slice(0, all.indexOf('0.3.0-preview.117') + 1);
const after117 = all.length - through117.length;
const pendingAfter117 = new RegExp(`${after117} upgrade\\(s\\) after 0\\.3\\.0-preview\\.117 were not applied \\(0\\.3\\.0-preview\\.118 to `);

test('an unrecognized catalog before any ledger: incomplete, the upgrades after 117 missing, versions shown, drop and rerun', async () => {
  const lines = await describeIncompleteFreshInit(
    fakeClient({ ledger: null, server: '16.15 (Ubuntu)', extensions: [['plpgsql', '1.0'], ['vector', '0.6.0']] }),
    new Error('E5_FRESH_PRESTAMP_CATALOG_UNRECOGNIZED'),
  );
  const text = lines.join('\n');
  assert.match(text, /INCOMPLETE/);
  assert.match(text, pendingAfter117);
  assert.match(text, /among them ics_publish_tokens, seat_statements, user_two_step, note_files, drives, documents, document_event_links, document_user_settings, document_suggestions, document_comments, document_comment_replies, document_block_authors, document_access_requests, document_spreadsheets, drive_files, drive_file_versions, project_drive_links, project_document_links, task_document_links, drive_file_favorites, channel_hooks, user_appearance, doc_folder_links, user_mail, user_mail_links, workspace_storage_warnings, agent_schedules, task_imports, drive_file_links, drive_file_link_settings, space_sections, space_section_channels, task_sign_offs, project_updates, task_time_entries, document_outside_links, document_outside_link_images, event_reminders, member_exports, member_export_settings, workflow_rule_settings, workflow_web_sends, workspace_web_search, address_apps, workspace_connected_writing, connected_writing_questions, app_date_reminders, app_date_reminder_marks\)/);
  assert.match(text, /Postgres 16\.15 \(Ubuntu\); extensions: plpgsql 1\.0, vector 0\.6\.0/);
  assert.match(text, /docker-compose\.yml/);
  assert.match(lines.at(-1)!, /^Drop this database/);
});

test('a stop after the 117 ledger: names the upgrades after 117 and points at db:upgrade', async () => {
  const lines = await describeIncompleteFreshInit(
    fakeClient({ ledger: [upgradeManifest.baseline.version, ...through117] }),
    new Error('E5_REVIEWED_LINEAGE_APPEND_INVALID'),
  );
  const text = lines.join('\n');
  assert.match(text, pendingAfter117);
  assert.doesNotMatch(text, /extensions:/, 'versions are shown only for an unrecognized catalog');
  assert.match(lines.at(-1)!, /pnpm db:upgrade may finish it/);
});

test('only the late tables that are really missing are named', async () => {
  const upTo144 = all.slice(0, all.indexOf('0.3.0-preview.144') + 1);
  const lines = await describeIncompleteFreshInit(
    fakeClient({ ledger: [upgradeManifest.baseline.version, ...upTo144], present: ['ics_publish_tokens', 'seat_statements'] }),
    new Error('migration 0.3.0-preview.148 failed'),
  );
  const text = lines.join('\n');
  assert.match(text, /among them user_two_step, note_files, drives, documents, document_event_links, document_user_settings, document_suggestions, document_comments, document_comment_replies, document_block_authors, document_access_requests, document_spreadsheets, drive_files, drive_file_versions, project_drive_links, project_document_links, task_document_links, drive_file_favorites, channel_hooks, user_appearance, doc_folder_links, user_mail, user_mail_links, workspace_storage_warnings, agent_schedules, task_imports, drive_file_links, drive_file_link_settings, space_sections, space_section_channels, task_sign_offs, project_updates, task_time_entries, document_outside_links, document_outside_link_images, event_reminders, member_exports, member_export_settings, workflow_rule_settings, workflow_web_sends, workspace_web_search, address_apps, workspace_connected_writing, connected_writing_questions, app_date_reminders, app_date_reminder_marks\)/);
  assert.doesNotMatch(text, /ics_publish_tokens|seat_statements/);
  const upTo154 = all.slice(0, all.indexOf('0.3.0-preview.154') + 1);
  const drivesMissing = await describeIncompleteFreshInit(
    fakeClient({ ledger: [upgradeManifest.baseline.version, ...upTo154], present: ['ics_publish_tokens', 'seat_statements', 'user_two_step', 'note_files'] }),
    new Error('migration 0.3.0-preview.155 failed'),
  );
  assert.match(drivesMissing.join('\n'), /among them drives, documents, document_event_links, document_user_settings, document_suggestions, document_comments, document_comment_replies, document_block_authors, document_access_requests, document_spreadsheets, drive_files, drive_file_versions, project_drive_links, project_document_links, task_document_links, drive_file_favorites, channel_hooks, user_appearance, doc_folder_links, user_mail, user_mail_links, workspace_storage_warnings, agent_schedules, task_imports, drive_file_links, drive_file_link_settings, space_sections, space_section_channels, task_sign_offs, project_updates, task_time_entries, document_outside_links, document_outside_link_images, event_reminders, member_exports, member_export_settings, workflow_rule_settings, workflow_web_sends, workspace_web_search, address_apps, workspace_connected_writing, connected_writing_questions, app_date_reminders, app_date_reminder_marks\)/);
  const upTo155 = all.slice(0, all.indexOf('0.3.0-preview.155') + 1);
  const linksMissing = await describeIncompleteFreshInit(
    fakeClient({ ledger: [upgradeManifest.baseline.version, ...upTo155], present: ['ics_publish_tokens', 'seat_statements', 'user_two_step', 'note_files', 'drives', 'documents'] }),
    new Error('migration 0.3.0-preview.156 failed'),
  );
  assert.match(linksMissing.join('\n'), /among them document_event_links, document_user_settings, document_suggestions, document_comments, document_comment_replies, document_block_authors, document_access_requests, document_spreadsheets, drive_files, drive_file_versions, project_drive_links, project_document_links, task_document_links, drive_file_favorites, channel_hooks, user_appearance, doc_folder_links, user_mail, user_mail_links, workspace_storage_warnings, agent_schedules, task_imports, drive_file_links, drive_file_link_settings, space_sections, space_section_channels, task_sign_offs, project_updates, task_time_entries, document_outside_links, document_outside_link_images, event_reminders, member_exports, member_export_settings, workflow_rule_settings, workflow_web_sends, workspace_web_search, address_apps, workspace_connected_writing, connected_writing_questions, app_date_reminders, app_date_reminder_marks\)/);
  const upTo156 = all.slice(0, all.indexOf('0.3.0-preview.156') + 1);
  const commentsMissing = await describeIncompleteFreshInit(
    fakeClient({ ledger: [upgradeManifest.baseline.version, ...upTo156], present: ['ics_publish_tokens', 'seat_statements', 'user_two_step', 'note_files', 'drives', 'documents', 'document_event_links', 'document_user_settings', 'document_suggestions'] }),
    new Error('migration 0.3.0-preview.157 failed'),
  );
  assert.match(commentsMissing.join('\n'), /among them document_comments, document_comment_replies, document_block_authors, document_access_requests, document_spreadsheets, drive_files, drive_file_versions, project_drive_links, project_document_links, task_document_links, drive_file_favorites, channel_hooks, user_appearance, doc_folder_links, user_mail, user_mail_links, workspace_storage_warnings, agent_schedules, task_imports, drive_file_links, drive_file_link_settings, space_sections, space_section_channels, task_sign_offs, project_updates, task_time_entries, document_outside_links, document_outside_link_images, event_reminders, member_exports, member_export_settings, workflow_rule_settings, workflow_web_sends, workspace_web_search, address_apps, workspace_connected_writing, connected_writing_questions, app_date_reminders, app_date_reminder_marks\)/);
  const upTo157 = all.slice(0, all.indexOf('0.3.0-preview.157') + 1);
  const accessMissing = await describeIncompleteFreshInit(
    fakeClient({ ledger: [upgradeManifest.baseline.version, ...upTo157], present: ['ics_publish_tokens', 'seat_statements', 'user_two_step', 'note_files', 'drives', 'documents', 'document_event_links', 'document_user_settings', 'document_suggestions', 'document_comments', 'document_comment_replies', 'document_block_authors'] }),
    new Error('migration 0.3.0-preview.158 failed'),
  );
  assert.match(accessMissing.join('\n'), /among them document_access_requests, document_spreadsheets, drive_files, drive_file_versions, project_drive_links, project_document_links, task_document_links, drive_file_favorites, channel_hooks, user_appearance, doc_folder_links, user_mail, user_mail_links, workspace_storage_warnings, agent_schedules, task_imports, drive_file_links, drive_file_link_settings, space_sections, space_section_channels, task_sign_offs, project_updates, task_time_entries, document_outside_links, document_outside_link_images, event_reminders, member_exports, member_export_settings, workflow_rule_settings, workflow_web_sends, workspace_web_search, address_apps, workspace_connected_writing, connected_writing_questions, app_date_reminders, app_date_reminder_marks\)/);
  const upTo158 = all.slice(0, all.indexOf('0.3.0-preview.158') + 1);
  const sheetsMissing = await describeIncompleteFreshInit(
    fakeClient({ ledger: [upgradeManifest.baseline.version, ...upTo158], present: ['ics_publish_tokens', 'seat_statements', 'user_two_step', 'note_files', 'drives', 'documents', 'document_event_links', 'document_user_settings', 'document_suggestions', 'document_comments', 'document_comment_replies', 'document_block_authors', 'document_access_requests'] }),
    new Error('migration 0.3.0-preview.159 failed'),
  );
  assert.match(sheetsMissing.join('\n'), /among them document_spreadsheets, drive_files, drive_file_versions, project_drive_links, project_document_links, task_document_links, drive_file_favorites, channel_hooks, user_appearance, doc_folder_links, user_mail, user_mail_links, workspace_storage_warnings, agent_schedules, task_imports, drive_file_links, drive_file_link_settings, space_sections, space_section_channels, task_sign_offs, project_updates, task_time_entries, document_outside_links, document_outside_link_images, event_reminders, member_exports, member_export_settings, workflow_rule_settings, workflow_web_sends, workspace_web_search, address_apps, workspace_connected_writing, connected_writing_questions, app_date_reminders, app_date_reminder_marks\)/);
  const upTo159 = all.slice(0, all.indexOf('0.3.0-preview.159') + 1);
  const filesMissing = await describeIncompleteFreshInit(
    fakeClient({ ledger: [upgradeManifest.baseline.version, ...upTo159], present: ['ics_publish_tokens', 'seat_statements', 'user_two_step', 'note_files', 'drives', 'documents', 'document_event_links', 'document_user_settings', 'document_suggestions', 'document_comments', 'document_comment_replies', 'document_block_authors', 'document_access_requests', 'document_spreadsheets'] }),
    new Error('migration 0.3.0-preview.160 failed'),
  );
  assert.match(filesMissing.join('\n'), /among them drive_files, drive_file_versions, project_drive_links, project_document_links, task_document_links, drive_file_favorites, channel_hooks, user_appearance, doc_folder_links, user_mail, user_mail_links, workspace_storage_warnings, agent_schedules, task_imports, drive_file_links, drive_file_link_settings, space_sections, space_section_channels, task_sign_offs, project_updates, task_time_entries, document_outside_links, document_outside_link_images, event_reminders, member_exports, member_export_settings, workflow_rule_settings, workflow_web_sends, workspace_web_search, address_apps, workspace_connected_writing, connected_writing_questions, app_date_reminders, app_date_reminder_marks\)/);
  const upTo160 = all.slice(0, all.indexOf('0.3.0-preview.160') + 1);
  const projectDocsMissing = await describeIncompleteFreshInit(
    fakeClient({ ledger: [upgradeManifest.baseline.version, ...upTo160], present: ['ics_publish_tokens', 'seat_statements', 'user_two_step', 'note_files', 'drives', 'documents', 'document_event_links', 'document_user_settings', 'document_suggestions', 'document_comments', 'document_comment_replies', 'document_block_authors', 'document_access_requests', 'document_spreadsheets', 'drive_files', 'drive_file_versions'] }),
    new Error('migration 0.3.0-preview.162 failed'),
  );
  assert.match(projectDocsMissing.join('\n'), /among them project_drive_links, project_document_links, task_document_links, drive_file_favorites, channel_hooks, user_appearance, doc_folder_links, user_mail, user_mail_links, workspace_storage_warnings, agent_schedules, task_imports, drive_file_links, drive_file_link_settings, space_sections, space_section_channels, task_sign_offs, project_updates, task_time_entries, document_outside_links, document_outside_link_images, event_reminders, member_exports, member_export_settings, workflow_rule_settings, workflow_web_sends, workspace_web_search, address_apps, workspace_connected_writing, connected_writing_questions, app_date_reminders, app_date_reminder_marks\)/);
  const upTo162 = all.slice(0, all.indexOf('0.3.0-preview.162') + 1);
  const starsMissing = await describeIncompleteFreshInit(
    fakeClient({ ledger: [upgradeManifest.baseline.version, ...upTo162], present: ['ics_publish_tokens', 'seat_statements', 'user_two_step', 'note_files', 'drives', 'documents', 'document_event_links', 'document_user_settings', 'document_suggestions', 'document_comments', 'document_comment_replies', 'document_block_authors', 'document_access_requests', 'document_spreadsheets', 'drive_files', 'drive_file_versions', 'project_drive_links', 'project_document_links', 'task_document_links'] }),
    new Error('migration 0.3.0-preview.163 failed'),
  );
  assert.match(starsMissing.join('\n'), /among them drive_file_favorites, channel_hooks, user_appearance, doc_folder_links, user_mail, user_mail_links, workspace_storage_warnings, agent_schedules, task_imports, drive_file_links, drive_file_link_settings, space_sections, space_section_channels, task_sign_offs, project_updates, task_time_entries, document_outside_links, document_outside_link_images, event_reminders, member_exports, member_export_settings, workflow_rule_settings, workflow_web_sends, workspace_web_search, address_apps, workspace_connected_writing, connected_writing_questions, app_date_reminders, app_date_reminder_marks\)/);
  const upTo163 = all.slice(0, all.indexOf('0.3.0-preview.163') + 1);
  const hooksMissing = await describeIncompleteFreshInit(
    fakeClient({ ledger: [upgradeManifest.baseline.version, ...upTo163], present: ['ics_publish_tokens', 'seat_statements', 'user_two_step', 'note_files', 'drives', 'documents', 'document_event_links', 'document_user_settings', 'document_suggestions', 'document_comments', 'document_comment_replies', 'document_block_authors', 'document_access_requests', 'document_spreadsheets', 'drive_files', 'drive_file_versions', 'project_drive_links', 'project_document_links', 'task_document_links', 'drive_file_favorites'] }),
    new Error('migration 0.3.0-preview.168 failed'),
  );
  assert.match(hooksMissing.join('\n'), /among them channel_hooks, user_appearance, doc_folder_links, user_mail, user_mail_links, workspace_storage_warnings, agent_schedules, task_imports, drive_file_links, drive_file_link_settings, space_sections, space_section_channels, task_sign_offs, project_updates, task_time_entries, document_outside_links, document_outside_link_images, event_reminders, member_exports, member_export_settings, workflow_rule_settings, workflow_web_sends, workspace_web_search, address_apps, workspace_connected_writing, connected_writing_questions, app_date_reminders, app_date_reminder_marks\)/);
  const upTo168 = all.slice(0, all.indexOf('0.3.0-preview.168') + 1);
  const appearanceMissing = await describeIncompleteFreshInit(
    fakeClient({ ledger: [upgradeManifest.baseline.version, ...upTo168], present: ['ics_publish_tokens', 'seat_statements', 'user_two_step', 'note_files', 'drives', 'documents', 'document_event_links', 'document_user_settings', 'document_suggestions', 'document_comments', 'document_comment_replies', 'document_block_authors', 'document_access_requests', 'document_spreadsheets', 'drive_files', 'drive_file_versions', 'project_drive_links', 'project_document_links', 'task_document_links', 'drive_file_favorites', 'channel_hooks'] }),
    new Error('migration 0.3.0-preview.170 failed'),
  );
  assert.match(appearanceMissing.join('\n'), /among them user_appearance, doc_folder_links, user_mail, user_mail_links, workspace_storage_warnings, agent_schedules, task_imports, drive_file_links, drive_file_link_settings, space_sections, space_section_channels, task_sign_offs, project_updates, task_time_entries, document_outside_links, document_outside_link_images, event_reminders, member_exports, member_export_settings, workflow_rule_settings, workflow_web_sends, workspace_web_search, address_apps, workspace_connected_writing, connected_writing_questions, app_date_reminders, app_date_reminder_marks\)/);
  const upTo170 = all.slice(0, all.indexOf('0.3.0-preview.170') + 1);
  const folderLinksMissing = await describeIncompleteFreshInit(
    fakeClient({ ledger: [upgradeManifest.baseline.version, ...upTo170], present: ['ics_publish_tokens', 'seat_statements', 'user_two_step', 'note_files', 'drives', 'documents', 'document_event_links', 'document_user_settings', 'document_suggestions', 'document_comments', 'document_comment_replies', 'document_block_authors', 'document_access_requests', 'document_spreadsheets', 'drive_files', 'drive_file_versions', 'project_drive_links', 'project_document_links', 'task_document_links', 'drive_file_favorites', 'channel_hooks', 'user_appearance'] }),
    new Error('migration 0.3.0-preview.170.1 failed'),
  );
  assert.match(folderLinksMissing.join('\n'), /among them doc_folder_links, user_mail, user_mail_links, workspace_storage_warnings, agent_schedules, task_imports, drive_file_links, drive_file_link_settings, space_sections, space_section_channels, task_sign_offs, project_updates, task_time_entries, document_outside_links, document_outside_link_images, event_reminders, member_exports, member_export_settings, workflow_rule_settings, workflow_web_sends, workspace_web_search, address_apps, workspace_connected_writing, connected_writing_questions, app_date_reminders, app_date_reminder_marks\)/);
  const upTo172_1 = all.slice(0, all.indexOf('0.3.0-preview.172.1') + 1);
  const warningsMissing = await describeIncompleteFreshInit(
    fakeClient({ ledger: [upgradeManifest.baseline.version, ...upTo172_1], present: ['ics_publish_tokens', 'seat_statements', 'user_two_step', 'note_files', 'drives', 'documents', 'document_event_links', 'document_user_settings', 'document_suggestions', 'document_comments', 'document_comment_replies', 'document_block_authors', 'document_access_requests', 'document_spreadsheets', 'drive_files', 'drive_file_versions', 'project_drive_links', 'project_document_links', 'task_document_links', 'drive_file_favorites', 'channel_hooks', 'user_appearance', 'doc_folder_links', 'user_mail', 'user_mail_links'] }),
    new Error('migration 0.3.0-preview.172.3 failed'),
  );
  assert.match(warningsMissing.join('\n'), /among them workspace_storage_warnings, agent_schedules, task_imports, drive_file_links, drive_file_link_settings, space_sections, space_section_channels, task_sign_offs, project_updates, task_time_entries, document_outside_links, document_outside_link_images, event_reminders, member_exports, member_export_settings, workflow_rule_settings, workflow_web_sends, workspace_web_search, address_apps, workspace_connected_writing, connected_writing_questions, app_date_reminders, app_date_reminder_marks\)/);
  const upTo172_3 = all.slice(0, all.indexOf('0.3.0-preview.172.3') + 1);
  const schedulesMissing = await describeIncompleteFreshInit(
    fakeClient({ ledger: [upgradeManifest.baseline.version, ...upTo172_3], present: ['ics_publish_tokens', 'seat_statements', 'user_two_step', 'note_files', 'drives', 'documents', 'document_event_links', 'document_user_settings', 'document_suggestions', 'document_comments', 'document_comment_replies', 'document_block_authors', 'document_access_requests', 'document_spreadsheets', 'drive_files', 'drive_file_versions', 'project_drive_links', 'project_document_links', 'task_document_links', 'drive_file_favorites', 'channel_hooks', 'user_appearance', 'doc_folder_links', 'user_mail', 'user_mail_links', 'workspace_storage_warnings'] }),
    new Error('migration 0.3.0-preview.172.5 failed'),
  );
  assert.match(schedulesMissing.join('\n'), /among them agent_schedules, task_imports, drive_file_links, drive_file_link_settings, space_sections, space_section_channels, task_sign_offs, project_updates, task_time_entries, document_outside_links, document_outside_link_images, event_reminders, member_exports, member_export_settings, workflow_rule_settings, workflow_web_sends, workspace_web_search, address_apps, workspace_connected_writing, connected_writing_questions, app_date_reminders, app_date_reminder_marks\)/);
  const upTo172_5 = all.slice(0, all.indexOf('0.3.0-preview.172.5') + 1);
  const importsMissing = await describeIncompleteFreshInit(
    fakeClient({ ledger: [upgradeManifest.baseline.version, ...upTo172_5], present: ['ics_publish_tokens', 'seat_statements', 'user_two_step', 'note_files', 'drives', 'documents', 'document_event_links', 'document_user_settings', 'document_suggestions', 'document_comments', 'document_comment_replies', 'document_block_authors', 'document_access_requests', 'document_spreadsheets', 'drive_files', 'drive_file_versions', 'project_drive_links', 'project_document_links', 'task_document_links', 'drive_file_favorites', 'channel_hooks', 'user_appearance', 'doc_folder_links', 'user_mail', 'user_mail_links', 'workspace_storage_warnings', 'agent_schedules'] }),
    new Error('migration 0.3.0-preview.172.6 failed'),
  );
  assert.match(importsMissing.join('\n'), /among them task_imports, drive_file_links, drive_file_link_settings, space_sections, space_section_channels, task_sign_offs, project_updates, task_time_entries, document_outside_links, document_outside_link_images, event_reminders, member_exports, member_export_settings, workflow_rule_settings, workflow_web_sends, workspace_web_search, address_apps, workspace_connected_writing, connected_writing_questions, app_date_reminders, app_date_reminder_marks\)/);
  const upTo172_10 = all.slice(0, all.indexOf('0.3.0-preview.172.10') + 1);
  const signOffsMissing = await describeIncompleteFreshInit(
    fakeClient({ ledger: [upgradeManifest.baseline.version, ...upTo172_10], present: ['ics_publish_tokens', 'seat_statements', 'user_two_step', 'note_files', 'drives', 'documents', 'document_event_links', 'document_user_settings', 'document_suggestions', 'document_comments', 'document_comment_replies', 'document_block_authors', 'document_access_requests', 'document_spreadsheets', 'drive_files', 'drive_file_versions', 'project_drive_links', 'project_document_links', 'task_document_links', 'drive_file_favorites', 'channel_hooks', 'user_appearance', 'doc_folder_links', 'user_mail', 'user_mail_links', 'workspace_storage_warnings', 'agent_schedules', 'task_imports', 'drive_file_links', 'drive_file_link_settings', 'space_sections', 'space_section_channels'] }),
    new Error('migration 0.3.0-preview.172.11 failed'),
  );
  assert.match(signOffsMissing.join('\n'), /among them task_sign_offs, project_updates, task_time_entries, document_outside_links, document_outside_link_images, event_reminders, member_exports, member_export_settings, workflow_rule_settings, workflow_web_sends, workspace_web_search, address_apps, workspace_connected_writing, connected_writing_questions, app_date_reminders, app_date_reminder_marks\)/);
  const upTo172_12 = all.slice(0, all.indexOf('0.3.0-preview.172.12') + 1);
  const hoursMissing = await describeIncompleteFreshInit(
    fakeClient({ ledger: [upgradeManifest.baseline.version, ...upTo172_12], present: ['ics_publish_tokens', 'seat_statements', 'user_two_step', 'note_files', 'drives', 'documents', 'document_event_links', 'document_user_settings', 'document_suggestions', 'document_comments', 'document_comment_replies', 'document_block_authors', 'document_access_requests', 'document_spreadsheets', 'drive_files', 'drive_file_versions', 'project_drive_links', 'project_document_links', 'task_document_links', 'drive_file_favorites', 'channel_hooks', 'user_appearance', 'doc_folder_links', 'user_mail', 'user_mail_links', 'workspace_storage_warnings', 'agent_schedules', 'task_imports', 'drive_file_links', 'drive_file_link_settings', 'space_sections', 'space_section_channels', 'task_sign_offs', 'project_updates'] }),
    new Error('migration 0.3.0-preview.172.13 failed'),
  );
  assert.match(hoursMissing.join('\n'), /among them task_time_entries, document_outside_links, document_outside_link_images, event_reminders, member_exports, member_export_settings, workflow_rule_settings, workflow_web_sends, workspace_web_search, address_apps, workspace_connected_writing, connected_writing_questions, app_date_reminders, app_date_reminder_marks\)/);
  const upTo172_19 = all.slice(0, all.indexOf('0.3.0-preview.172.19') + 1);
  const rulesMissing = await describeIncompleteFreshInit(
    fakeClient({ ledger: [upgradeManifest.baseline.version, ...upTo172_19], present: ['ics_publish_tokens', 'seat_statements', 'user_two_step', 'note_files', 'drives', 'documents', 'document_event_links', 'document_user_settings', 'document_suggestions', 'document_comments', 'document_comment_replies', 'document_block_authors', 'document_access_requests', 'document_spreadsheets', 'drive_files', 'drive_file_versions', 'project_drive_links', 'project_document_links', 'task_document_links', 'drive_file_favorites', 'channel_hooks', 'user_appearance', 'doc_folder_links', 'user_mail', 'user_mail_links', 'workspace_storage_warnings', 'agent_schedules', 'task_imports', 'drive_file_links', 'drive_file_link_settings', 'space_sections', 'space_section_channels', 'task_sign_offs', 'project_updates', 'task_time_entries', 'document_outside_links', 'document_outside_link_images', 'event_reminders', 'member_exports', 'member_export_settings'] }),
    new Error('migration 0.3.0-preview.172.20 failed'),
  );
  assert.match(rulesMissing.join('\n'), /among them workflow_rule_settings, workflow_web_sends, workspace_web_search, address_apps, workspace_connected_writing, connected_writing_questions, app_date_reminders, app_date_reminder_marks\)/);
  const none = await describeIncompleteFreshInit(
    fakeClient({ ledger: [upgradeManifest.baseline.version, ...upTo144], present: ['ics_publish_tokens', 'seat_statements', 'user_two_step', 'note_files', 'drives', 'documents', 'document_event_links', 'document_user_settings', 'document_suggestions', 'document_comments', 'document_comment_replies', 'document_block_authors', 'document_access_requests', 'document_spreadsheets', 'drive_files', 'drive_file_versions', 'project_drive_links', 'project_document_links', 'task_document_links', 'drive_file_favorites', 'channel_hooks', 'user_appearance', 'doc_folder_links', 'user_mail', 'user_mail_links', 'workspace_storage_warnings', 'agent_schedules', 'task_imports', 'drive_file_links', 'drive_file_link_settings', 'space_sections', 'space_section_channels', 'task_sign_offs', 'project_updates', 'task_time_entries', 'document_outside_links', 'document_outside_link_images', 'event_reminders', 'member_exports', 'member_export_settings', 'workflow_rule_settings', 'workflow_web_sends', 'workspace_web_search', 'address_apps', 'workspace_connected_writing', 'connected_writing_questions', 'app_date_reminders', 'app_date_reminder_marks'] }),
    new Error('x'),
  );
  assert.doesNotMatch(none.join('\n'), /among them/);
});

test('a ledger that cannot be read is reported as unknown, never as a reason to drop the database', async () => {
  const lines = await describeIncompleteFreshInit(fakeClient({ ledger: 'error' }), new Error('connection lost'));
  const text = lines.join('\n');
  assert.match(text, /ledger could not be read/);
  assert.match(text, /pnpm db:upgrade --status/);
  assert.doesNotMatch(lines[0]!, /Drop this database/);
  assert.doesNotMatch(text, /were not applied/);
});

test('a stop before any table was created: the database is still empty, rerun', async () => {
  const lines = await describeIncompleteFreshInit(fakeClient({ tables: 0, ledger: null }), new Error('[ensure-pgvector] failed'));
  assert.deepEqual(lines.length, 1);
  assert.match(lines[0]!, /still empty/);
  assert.doesNotMatch(lines[0]!, /INCOMPLETE|Drop/);
});

test('a reporting failure never hides the original stop', async () => {
  const broken = { async query() { throw new Error('connection lost'); } };
  const lines = await describeIncompleteFreshInit(broken, new Error('E5_FRESH_PRESTAMP_CATALOG_UNRECOGNIZED'));
  assert.ok(lines.length > 0);
  assert.match(lines.join('\n'), /could not be read/);
});

test('a stop with every upgrade recorded says only the final step failed', async () => {
  const lines = await describeIncompleteFreshInit(
    fakeClient({ ledger: [upgradeManifest.baseline.version, ...all], present: ['ics_publish_tokens', 'seat_statements', 'user_two_step', 'note_files', 'drives', 'documents', 'document_event_links', 'document_user_settings', 'document_suggestions', 'document_comments', 'document_comment_replies', 'document_block_authors', 'document_access_requests', 'document_spreadsheets', 'drive_files', 'drive_file_versions', 'project_drive_links', 'project_document_links', 'task_document_links', 'drive_file_favorites', 'channel_hooks', 'user_appearance', 'doc_folder_links', 'user_mail', 'user_mail_links', 'workspace_storage_warnings', 'agent_schedules', 'task_imports', 'drive_file_links', 'drive_file_link_settings', 'space_sections', 'space_section_channels', 'task_sign_offs', 'project_updates', 'task_time_entries', 'document_outside_links', 'document_outside_link_images', 'event_reminders', 'member_exports', 'member_export_settings', 'workflow_rule_settings', 'workflow_web_sends', 'workspace_web_search', 'address_apps', 'workspace_connected_writing', 'connected_writing_questions', 'app_date_reminders', 'app_date_reminder_marks'] }),
    new Error('final check failed'),
  );
  assert.match(lines.join('\n'), /Every upgrade was applied, but the final step failed/);
});
