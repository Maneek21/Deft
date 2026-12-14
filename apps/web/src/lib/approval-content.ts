// Everything an approval will do, as blocks a card can draw: text as it was
// written, fields by name and value, and every row of a list. Nothing is
// shortened here. A parameter with no layout of its own is listed by its name
// and its full value, so a full card always holds the whole action.
//
// Left out on purpose, and only for Deft's own actions: what the server writes
// beside the action for its own use (HOST_KEYS), and the place it lands in,
// which the card's first line names (ROUTE_KEYS).

import type { AgentAction } from '@/components/agent-action-card';
import { taskReviewTargetLabel, type TaskReviewLabels } from './agent-task-review-labels';
import { formatApprovalDateTime } from './agent-action-presentation';
import { formatDueDate } from './due-date';
import { htmlToText } from './strip-html';

export type ReviewRow = { title?: string; cells: { label: string; value: string }[] };
export type ReviewBlock =
  /** `lead`: the name of the thing being made. Line breaks and code are the author's own. */
  | { kind: 'text'; name: string; label?: string; text: string; lead?: true }
  | { kind: 'field'; name: string; label: string; value: string; before?: string }
  | { kind: 'rows'; name: string; label: string; rows: ReviewRow[] };

export type ApprovalContent = {
  blocks: ReviewBlock[];
  /** Something is posted, sent or made, and the server cannot name the place for this person. */
  unnamed: boolean;
  /** The server sent less than the action holds: only a size, a count or a first part of it. */
  partial: boolean;
};

type Params = Record<string, unknown>;

const isRecord = (value: unknown): value is Params => value !== null && typeof value === 'object' && !Array.isArray(value);
const filled = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const omitted = (value: unknown): value is Params => isRecord(value) && value.content_omitted === true;

/** Written by the server for its own use. They change nothing about what the action does. */
const HOST_KEYS = new Set([
  'caller_employee_slug', 'idempotency_key', 'input_digest', 'preview_digest', 'manifest_digest', 'expected_manifest_digest',
  'content_sha256', 'source_content_sha256', 'source_message_id', 'source_space_id', 'source_user_id', 'source_file_id',
  'origin_space_id', 'requested_by_user_id', 'org_id', 'approval_tier', 'proposed_by', 'work_intent_id', 'work_intent_status',
  'capture_kind', 'capture_reason', 'policy_reason', 'confidence', 'capture_confidence', 'classification_confidence', 'extraction',
  'source_message_content', 'source_message_preview', 'source_content', 'origin_message_content', 'resolved_note_title',
  'resolved_task_id', 'changed_fields',
]);
const HOST_PREFIXES = ['__deft_', 'proposal_', 'debug_'];

const MESSAGE_ROUTE = ['space_id', 'resolved_space_id', 'space_name', 'target', 'parent_id', 'parent_message_id', 'thread_id', 'user_id', 'user_name', 'target_user_id'];
const PROJECT_ROUTE = ['project_id', 'resolved_project_id', 'project_name', 'project_title', 'project'];
/** What says where an action lands. The card's first line names that place. */
const ROUTE_KEYS: Record<string, readonly string[]> = {
  post_message: MESSAGE_ROUTE, message_post: MESSAGE_ROUTE, send_message: MESSAGE_ROUTE, post_thread_reply: MESSAGE_ROUTE, document_send: MESSAGE_ROUTE,
  create_task: PROJECT_ROUTE, task_create: PROJECT_ROUTE,
  add_knowledge: ['space_name'], write_canvas: ['space_name'],
  create_document: ['drive_id'], create_note: ['visibility_space_id'],
  // The comment, the document and the words it is on come from the comment preview.
  comment_on_document: ['document_id', 'block_id', 'comment_id', 'thread_id', 'suggestion_id'],
  module_record_create: ['module_id'], module_record_bulk_create: ['module_id'],
  create_github_issue: ['repo', 'repository'],
};
const MESSAGE_ACTIONS = new Set(Object.keys(ROUTE_KEYS).filter((name) => ROUTE_KEYS[name] === MESSAGE_ROUTE));

const LABELS: Record<string, string> = {
  task_id: 'Task', task_identifier: 'Task', id: 'Task', task_ids: 'Tasks', task_identifiers: 'Tasks', resolved_task_title: 'Task title',
  source_task_identifier: 'Task', source_task_id: 'Task', target_task_identifier: 'Other task', target_task_id: 'Other task',
  new_status: 'Status', assignee_id: 'Assignee', assignee_name: 'Assignee', due_date: 'Due date', dueDate: 'Due date', start_date: 'Start date',
  project_id: 'Project', resolved_project_id: 'Project', project_name: 'Project', project_title: 'Project', space_id: 'Chat', space_name: 'Chat',
  remind_at: 'When', page_id: 'Page', slug: 'Page', record_id: 'Record', resource_id: 'Record', module_id: 'App', module_name: 'App',
  collection_key: 'List', collection_name: 'List', source_file_name: 'From file', filename: 'File', mime_type: 'File type', size_bytes: 'Size in bytes',
  patch: 'Change', data: 'Record', unset_fields: 'Cleared fields', changed_fields: 'Fields', expected_revision: 'Expected revision',
  expected_version: 'Expected version', visibility: 'Who can read it', scope: 'Who can read it', link_record: 'Links to', link_record_title: 'Links to',
  body_markdown: 'Text', markdown: 'Text', depends_on: 'After', label_name: 'Label', steps: 'Steps', ops: 'Changes', sheetOps: 'Changes',
  content_preview: 'Start of the text', initial_rows: 'First rows', row_count: 'Records', rows: 'Records',
};
/** What the text of an action is called by its tools. The first one found stands without a label. */
const MAIN_TEXT = ['description', 'content', 'message', 'body', 'text', 'markdown', 'body_markdown', 'comment'];
const DAY_KEYS = new Set(['due_date', 'dueDate', 'start_date', 'deadline']);
const LONG_TEXT = 160;

function labelOf(key: string): string {
  if (Object.hasOwn(LABELS, key)) return LABELS[key]!;
  const words = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase();
  return words ? words[0]!.toUpperCase() + words.slice(1) : key;
}

const FORMATTING_ONLY = /^(?:[^<>]|<\/?(?:p|br|strong|em|b|i|u|s|code|pre|ul|ol|li|h[1-6]|blockquote)\s*\/?>)*$/i;

/**
 * Text as a reader sees it, whole. The editor's own markup becomes lines; a
 * tag that carries anything more (a link's address, a script) stays as it was
 * written, because hiding it would hide part of the action.
 */
function readableText(value: string): string {
  if (!/^\s*<(?:p|h[1-6]|ul|ol|pre|blockquote)>/i.test(value) || !FORMATTING_ONLY.test(value)) return value;
  return htmlToText(value, { blockSeparator: '\n' }).replace(/\n{3,}/g, '\n\n').trim();
}

function valueText(key: string, value: unknown): string {
  if (value === null || value === '') return 'empty';
  if (omitted(value)) return typeof value.content_bytes === 'number' ? `not shown (${value.content_bytes.toLocaleString('en-US')} bytes)` : 'not shown';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') {
    if (DAY_KEYS.has(key)) return formatDueDate(value, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }, undefined) ?? value;
    if (/_at$|^scheduled_for$/.test(key) && Number.isFinite(new Date(value).getTime())) return formatApprovalDateTime(value);
    if (/^(new_)?status$/.test(key)) return value.replaceAll('_', ' ');
    if (key === 'priority' && /^p\d$/i.test(value)) return value.toUpperCase();
    return readableText(value);
  }
  if (Array.isArray(value) && value.every((item) => item === null || typeof item !== 'object')) {
    return value.length === 0 ? 'none' : value.map((item) => valueText('', item)).join(', ');
  }
  return JSON.stringify(value, null, 2);
}

/** The columns a spreadsheet gives its cells: A, B, … Z, AA. */
function columnLetter(index: number): string {
  let letters = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
  return letters;
}

/** A row's own name, the rest of it by name and value, and every cell of a sheet write. */
function rowOf(item: unknown, named: (key: string, value: unknown) => string): ReviewRow {
  if (Array.isArray(item)) return { cells: item.map((value, index) => ({ label: columnLetter(index), value: valueText('', value) })) };
  if (!isRecord(item)) return { cells: [{ label: '', value: valueText('', item) }] };
  // An imported record holds its fields one level down.
  const source: Params = isRecord(item.data) ? { ...item.data, ...Object.fromEntries(Object.entries(item).filter(([key]) => key !== 'data')) } : item;
  const row: ReviewRow = { cells: [] };
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || value === null || value === '' || (isRecord(value) && Object.keys(value).length === 0)) continue;
    if (!row.title && (key === 'title' || key === 'name') && filled(value)) row.title = value;
    else if (!row.title && key === 'op' && filled(value)) row.title = labelOf(value);
    else if (key === 'cells' && Array.isArray(value) && value.every((cell) => isRecord(cell) && filled(cell.cell))) {
      for (const cell of value as Params[]) {
        const { cell: at, raw, ...rest } = cell;
        row.cells.push({ label: String(at), value: raw === null || raw === '' ? 'cleared' : valueText('', raw) });
        for (const [extra, extraValue] of Object.entries(rest)) {
          if (extraValue !== undefined) row.cells.push({ label: `${String(at)} ${labelOf(extra).toLowerCase()}`, value: valueText(extra, extraValue) });
        }
      }
    } else if (isRecord(value) && key === 'params') {
      for (const [param, paramValue] of Object.entries(value)) row.cells.push({ label: labelOf(param), value: valueText(param, paramValue) });
    } else row.cells.push({ label: labelOf(key), value: named(key, value) });
  }
  return row;
}

/**
 * What the action will do, whole. `labels` are the names the card has looked
 * up for the people and projects a task names by id.
 */
export function approvalContent(action: AgentAction, labels?: TaskReviewLabels | null): ApprovalContent {
  const target = action.target;
  const unnamed = target !== undefined && target !== null && !filled(target.name);
  // What this person may not see is never drawn, whatever the server sent with it.
  if (action.content_redacted) return { blocks: [], unnamed, partial: true };
  const params: Params = isRecord(action.params) ? action.params : {};
  if (action.content_withheld) return { blocks: withheldBlocks(params), unnamed, partial: true };

  const connected = action.connected_tool === true || action.action.startsWith('mcp__');
  const route = new Set(!connected && (MESSAGE_ACTIONS.has(action.action) || (target && !unnamed)) ? ROUTE_KEYS[action.action] : []);
  const hidden = (key: string) => connected ? key.startsWith('__deft_')
    : HOST_KEYS.has(key) || route.has(key) || HOST_PREFIXES.some((prefix) => key.startsWith(prefix));
  const before = isRecord(action.before_state) ? action.before_state : {};
  const named = (key: string, value: unknown) => {
    if (filled(value) && (key === 'assignee_id' || key === 'project_id' || key === 'resolved_project_id')) {
      const kind = key === 'assignee_id' ? 'members' : 'projects';
      return labels?.names[`${kind}:${value}`] ?? taskReviewTargetLabel(kind, value, labels);
    }
    return valueText(key, value);
  };

  const lead: ReviewBlock[] = [];
  const facts: ReviewBlock[] = [];
  const texts: ReviewBlock[] = [];
  const lists: ReviewBlock[] = [];
  let partial = false;
  const changes = Boolean(isRecord(params.patch)) || /(^|_)(update|assign|set|archive|write)(_|$)/.test(action.action);

  const add = (key: string, value: unknown, { cleared = false, label = labelOf(key) } = {}) => {
    if (omitted(value)) partial = true;
    const old = !connected && key in before && before[key] !== undefined ? { before: named(key, before[key]) } : {};
    if (value === null || value === '') {
      // Nothing given for a new thing is nothing to read; nothing given for a change is a change.
      if (cleared || connected) facts.push({ kind: 'field', name: key, label, value: connected ? 'empty' : 'cleared', ...old });
      return;
    }
    if (Array.isArray(value) && value.some((item) => item !== null && typeof item === 'object')) {
      lists.push({ kind: 'rows', name: key, label, rows: value.map((item) => rowOf(item, named)) });
      return;
    }
    if (!connected && Array.isArray(value) && value.length === 0) return;
    if (isRecord(value) && !omitted(value)) {
      if (Object.keys(value).length === 0 && !connected) return;
      texts.push({ kind: 'text', name: key, label, text: JSON.stringify(value, null, 2) });
      return;
    }
    if (typeof value === 'string' && (MAIN_TEXT.includes(key) || value.length > LONG_TEXT || value.includes('\n'))) {
      const main = !connected && MAIN_TEXT.includes(key) && !texts.some((block) => block.kind === 'text' && !block.label);
      texts.push({ kind: 'text', name: key, ...(main ? {} : { label }), text: readableText(value) });
      return;
    }
    facts.push({ kind: 'field', name: key, label, value: named(key, value), ...old });
  };

  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || hidden(key)) continue;
    if (connected) { add(key, value); continue; }
    if (key === 'title' && filled(value)) { lead.push({ kind: 'text', name: key, text: value, lead: true }); continue; }
    // The name a proposal gives a person or a project is not checked; the one looked up by id is.
    if (key === 'assignee_name' && filled(params.assignee_id)) continue;
    if (['project_name', 'project_title', 'project'].includes(key) && (target || filled(params.project_id))) continue;
    if (key === 'link_record' && filled(params.link_record_title)) continue;
    if (key === 'module_id' && filled(params.module_name)) continue;
    if (key === 'collection_key' && filled(params.collection_name)) continue;
    if (key === 'row_count' && Array.isArray(params.rows)) continue;
    if (key === 'patch' && isRecord(value)) {
      const page = action.action.startsWith('module_record');
      for (const [field, next] of Object.entries(value)) if (next !== undefined) add(field, next, { cleared: true, ...(page ? { label: field.replaceAll('_', ' ') } : {}) });
      continue;
    }
    if (key === 'updates' && isRecord(value)) {
      for (const [field, next] of Object.entries(value)) if (next !== undefined) add(field, next, { cleared: true });
      continue;
    }
    if (key === 'data' && isRecord(value) && action.action.startsWith('module_record')) {
      for (const [field, next] of Object.entries(value)) if (next !== undefined) add(field, next, { label: field.replaceAll('_', ' ') });
      continue;
    }
    if (action.action === 'app_run_invoke') {
      // Its title, summary, tool and provider stand above the content on every card.
      if (['run_id', 'resource_ids', 'capability_label', 'provider_label'].includes(key)) continue;
      if (key === 'safe_preview' && isRecord(value)) {
        const { title: _title, summary: _summary, fields, resource_refs: refs, ...rest } = value;
        for (const [field, next] of Object.entries({ ...(isRecord(fields) ? fields : {}), ...rest })) if (next !== undefined) add(field, next);
        for (const ref of Array.isArray(refs) ? refs : []) if (isRecord(ref) && filled(ref.label)) add('resource', ref.label, { label: 'Uses' });
        continue;
      }
    }
    if (key === 'projects' && Array.isArray(value)) { for (const project of value) addPlanProject(project); continue; }
    add(key, value, { cleared: action.action === 'set_due_date' || action.action === 'assign_task' });
  }

  function addPlanProject(project: unknown) {
    if (!isRecord(project)) { add('projects', [project]); return; }
    const { tasks, id, name, task_count, ...rest } = project;
    const title = filled(name) ? name : filled(id) ? id : 'Project';
    const rows = Array.isArray(tasks) ? tasks.map((task) => rowOf(task, named)) : [];
    if (typeof task_count === 'number' && rows.length < task_count) partial = true;
    const own = rowOf({ ...rest, ...(rest.create_project === true ? {} : { project_id: id }) }, named);
    lists.push({ kind: 'rows', name: 'projects', label: title, rows: [...(own.cells.length ? [own] : []), ...rows] });
  }

  if (!connected) {
    if (action.action === 'wiki_update' && !Number.isSafeInteger(params.expected_version)) {
      facts.push({ kind: 'field', name: 'expected_version', label: 'Expected version', value: 'not included in proposal' });
    }
    // The server keeps the document's title for the person who asked; anyone else is not told which one it is.
    if (action.action === 'note_to_wiki' && !filled(params.resolved_note_title)) partial = true;
    if (typeof params.row_count === 'number' && params.row_count > (Array.isArray(params.rows) ? params.rows.length : 0)) partial = true;
    if (typeof params.content !== 'string' && (filled(params.content_preview) || filled(params.content_sha256))) partial = true;
  }
  return { blocks: changes ? [...lead, ...facts, ...texts, ...lists] : [...lead, ...texts, ...facts, ...lists], unnamed, partial };
}

/** A draft kept for someone else: its size and where it goes, and nothing that was written in it. */
function withheldBlocks(params: Params): ReviewBlock[] {
  const sizes = Object.values(params).filter(omitted).map((value) => Number(value.content_bytes) || 0);
  const ids = ['drive_id', 'folder_id', 'parent_document_id', 'visibility', 'visibility_space_id', 'document_id'];
  return [
    ...(sizes.length ? [{ kind: 'field' as const, name: 'size', label: 'Size', value: `${sizes.reduce((sum, size) => sum + size, 0).toLocaleString('en-US')} bytes` }] : []),
    ...ids.flatMap((key) => filled(params[key]) ? [{ kind: 'field' as const, name: key, label: labelOf(key.replace(/_id$/, '')), value: String(params[key]) }] : []),
  ];
}

const COMPACT_ROWS = 3;
const COMPACT_BLOCKS = 6;
const COMPACT_TEXT = 600;

/** The first part of an action, for a compact card: `cut` when anything was left out. */
export function compactBlocks(blocks: ReviewBlock[]): { blocks: ReviewBlock[]; cut: boolean } {
  let cut = blocks.length > COMPACT_BLOCKS;
  const shown = blocks.slice(0, COMPACT_BLOCKS).map((block): ReviewBlock => {
    if (block.kind === 'text' && block.text.length > COMPACT_TEXT) { cut = true; return { ...block, text: block.text.slice(0, COMPACT_TEXT) }; }
    if (block.kind === 'rows' && block.rows.length > COMPACT_ROWS) { cut = true; return { ...block, rows: block.rows.slice(0, COMPACT_ROWS) }; }
    return block;
  });
  return { blocks: shown, cut };
}
