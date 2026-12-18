/**
 * Focused toolset presets for personal MCP discovery (`?profile=core|work|full`).
 *
 * A profile narrows the tools returned by `tools/list` for clients that prefer
 * a compact catalog. It NEVER expands permissions: every tool still requires
 * its underlying OAuth/token scope and workspace authorization at both
 * discovery and `tools/call` time.
 */

import { isMcpCompactProfilesEnabled, type RolloutFlagEnv } from './agent-rollout-flags.js';

export type McpToolProfile = 'core' | 'work' | 'full';

export function parseMcpToolProfile(
  value: string | undefined | null,
  env: RolloutFlagEnv = process.env,
): McpToolProfile {
  if (!isMcpCompactProfilesEnabled(env)) {
    return 'full';
  }
  const normalized = (value ?? '').trim().toLowerCase();
  if (normalized === 'core') return 'core';
  if (normalized === 'work') return 'work';
  return 'full';
}

export const CORE_HUMAN_TOOL_NAMES = new Set<string>([
  // Universal search + fetch
  'search',
  'fetch',
  'platform_context',
  'workspace_capabilities',
  // Tasks
  'list_my_tasks',
  'task_get',
  'task_query',
  'task_create',
  'task_update',
  'task_transition',
  'comment_on_task',
  'project_list',
  'resolve_project',
  // Chat & Spaces
  'space_list',
  'resolve_space',
  'messages_recent',
  'messages_search',
  'thread_fetch',
  'send_message',
  'message_post',
  // Documents & Knowledge
  'document_search',
  'document_get',
  'document_comment',
  'memory_recall',
  'wiki_search',
  // Calendar, People & Inbox
  'calendar_list',
  'member_list',
  'resolve_member',
  'inbox_list',
]);

export const WORK_HUMAN_TOOL_NAMES = new Set<string>([
  ...CORE_HUMAN_TOOL_NAMES,
  'project_get',
  'project_progress',
  'task_bulk_update',
  'space_get',
  'document_create',
  'document_edit',
  'sheet_read_range',
  'sheet_write_cells',
  'drive_list',
  'note_list',
  'note_get',
  'note_create',
  'note_update',
  'memory_list',
  'memory_write',
  'calendar_get',
  'calendar_event_create',
  'calendar_event_update',
  'inbox_get',
  'inbox_mark_read',
  'attention_digest',
  'member_get',
  'team_list',
  'team_context',
]);

export function filterHumanCatalogByProfile<T extends { name?: unknown }>(
  tools: T[],
  profile: McpToolProfile,
  env: RolloutFlagEnv = process.env,
): T[] {
  if (!isMcpCompactProfilesEnabled(env) || profile === 'full') return tools;
  const allow = profile === 'core' ? CORE_HUMAN_TOOL_NAMES : WORK_HUMAN_TOOL_NAMES;
  return tools.filter((tool) => typeof tool.name === 'string' && allow.has(tool.name));
}
