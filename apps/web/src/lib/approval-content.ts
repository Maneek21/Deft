// Everything an approval will do, as blocks a card can draw: text as it was
// written, fields by name and value, and every row of a list. Nothing is
// shortened here. A parameter with no layout of its own is listed by its name
// and its full value, so a full card always holds the whole action.
//
// Left out on purpose, and only for Deft's own actions: what the server writes
// beside the action for its own use (HOST_KEYS, and on a record of an app the revision it was read at), and the place it lands in,
// which the card's first line names (ROUTE_KEYS).

import type { AgentAction } from '@/components/agent-action-card';
import { isConnectedStep, isRawId, isTaskField, namesDeftTasks, shortTaskName, TASK_KEY, type TaskReviewLabels } from './agent-task-review-labels';
import { formatApprovalDateTime, newPageScope, pageKeeper, taskIdsInHeadline } from './agent-action-presentation';
import { formatDueDate } from './due-date';
import { formatModuleFieldValue, type ModuleField } from './modules';
import { htmlToText } from './strip-html';

export type ReviewRow = { title?: string; cells: { label: string; value: string }[] };
export type ReviewBlock =
  /** `lead`: the name of the thing being made. Line breaks and code are the author's own. */
  /** `before`: the old text, only on a change to a record of an app. */
  | { kind: 'text'; name: string; code?: string; label?: string; text: string; lead?: true; before?: string }
  /** `code`: the field's own name in a connected tool, exactly. `label` is then only words beside it, and may be empty. */
  | { kind: 'field'; name: string; code?: string; label: string; value: string; before?: string }
  | { kind: 'rows'; name: string; label: string; rows: ReviewRow[] };

export type ApprovalContent = {
  blocks: ReviewBlock[];
  /** Something is posted, sent or made, and the server cannot name the place for this person. */
  unnamed: boolean;
  /** The server marked it as not for this person: a draft kept for whoever asked, or only its size. */
  withheld: boolean;
  /** What is missing when the server sent only a first part or a count, in words: "You see 3 of 240 rows." */
  part: string | null;
  /** The ids of what has no name here. The card says so in its place and keeps the ids under Details. */
  codes: { label: string; id: string }[];
};

type Params = Record<string, unknown>;

const isRecord = (value: unknown): value is Params => value !== null && typeof value === 'object' && !Array.isArray(value);
const filled = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const omitted = (value: unknown): value is Params => isRecord(value) && value.content_omitted === true;

/**
 * Written by the server for its own use, so not read out. What one of them
 * says about the action is on the card another way: the document of
 * `resolved_note_title` stands above the content, and `resolved_task_id`, the
 * task a status change acts on, is added when it is not the task it names.
 * Who asked through an agent stands under Details.
 */
const HOST_KEYS = new Set([
  'caller_employee_slug', 'idempotency_key', 'idempotency_digest', 'input_digest', 'preview_digest', 'manifest_digest', 'expected_manifest_digest',
  'content_sha256', 'source_content_sha256', 'source_message_id', 'source_space_id', 'source_user_id', 'source_file_id',
  'origin_message_id', 'origin_space_id', 'requested_by_user_id', 'org_id', 'approval_tier', 'proposed_by', 'work_intent_id', 'work_intent_status',
  'capture_kind', 'capture_reason', 'policy_reason', 'confidence', 'capture_confidence', 'classification_confidence', 'extraction',
  'source_message_content', 'source_message_space_id', 'source_message_preview', 'source_content', 'origin_message_content', 'resolved_note_title',
  'resolved_task_id', 'changed_fields', 'requested_by_agent', 'requester_visible_task_ids',
]);
const HOST_PREFIXES = ['__deft_', 'proposal_', 'debug_'];
/** What the server keeps in a proposal's `metadata` about the message that asked for it (apps/api workers/handlers/agent-reply.ts). The rest of `metadata` is the proposal's own. */
const HOST_METADATA = new Set(['command_message_id', 'context_mode', 'discussion_source_message_ids']);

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
  module_record_create: ['module_id'], module_record_update: ['record_id'], module_record_archive: ['record_id'], module_record_bulk_create: ['module_id'],
  create_github_issue: ['repo', 'repository'],
};
const MESSAGE_ACTIONS = new Set(Object.keys(ROUTE_KEYS).filter((name) => ROUTE_KEYS[name] === MESSAGE_ROUTE));

const LABELS: Record<string, string> = {
  task_id: 'Task', task_identifier: 'Task', id: 'Task', task_ids: 'Tasks', task_identifiers: 'Tasks', resolved_task_title: 'Task title',
  source_task_identifier: 'Task', source_task_id: 'Task', target_task_identifier: 'Other task', target_task_id: 'Other task',
  parent_task_id: 'Parent task', parent_task_identifier: 'Parent task',
  new_status: 'Status', assignee_id: 'Assignee', assignee_name: 'Assignee', due_date: 'Due date', dueDate: 'Due date', start_date: 'Start date',
  project_id: 'Project', resolved_project_id: 'Project', project_name: 'Project', project_title: 'Project', space_id: 'Chat', space_name: 'Chat',
  remind_at: 'When', page_id: 'Page', slug: 'Page', record_id: 'Record', resource_id: 'Record', module_id: 'App', module_name: 'App',
  collection_key: 'List', collection_name: 'List', source_file_name: 'From file', filename: 'File', mime_type: 'File type', size_bytes: 'Size in bytes',
  patch: 'Change', data: 'Record', unset_fields: 'Cleared fields', changed_fields: 'Fields', expected_revision: 'Expected revision',
  expected_version: 'Expected version', visibility: 'Who can read it', scope: 'Who can read it', link_record: 'Links to', link_record_title: 'Links to',
  body_markdown: 'Text', markdown: 'Text', depends_on: 'After', label_name: 'Label', steps: 'Steps', ops: 'Changes', sheetOps: 'Changes',
  content_preview: 'Start of the text', initial_rows: 'First rows', row_count: 'Records', rows: 'Records',
  external_system: 'External system', external_operation: 'External action', target_ref: 'Target', target_version: 'Target version',
  decision_id: 'Decision', note_id: 'Document', document_id: 'Document', parent_document_id: 'Parent document', drive_id: 'Drive', folder_id: 'Folder',
  visibility_space_id: 'Chat', connection_id: 'Connection', trigger_id: 'Trigger', employee_id: 'Agent',
  audience_hash: 'Audience hash', commit_sha: 'Commit', disclosure: 'Disclosure', expires_at: 'Expires', work_record_id: 'Work record',
};
/** The actions whose text is kept as the editor's own markup, and what that text is called there. */
const RICH_TEXT_ACTIONS = new Set(['create_task', 'task_create', 'task_update', 'update_task', 'comment_on_task', 'add_task_comment', 'workspace_plan_import']);
const RICH_TEXT_KEYS = new Set(['description', 'comment', 'content']);
/** Changes that stand in the parameters themselves, not in a `patch`: what is given empty there is emptied. */
const SETS_DIRECTLY = new Set(['set_due_date', 'assign_task', 'set_priority', 'wiki_write', 'write_canvas']);
/** The fields that say which task a change is on, or the two ends of a dependency. */
const MAIN_TASK = new Set(['task_identifier', 'task_id', 'source_task_identifier', 'source_task_id', 'target_task_identifier', 'target_task_id']);
/** What the text of an action is called by its tools. The first one found stands without a label. */
const MAIN_TEXT = ['description', 'content', 'message', 'body', 'text', 'markdown', 'body_markdown', 'comment'];
const DAY_KEYS = new Set(['due_date', 'dueDate', 'start_date', 'deadline']);
const LONG_TEXT = 160;
/** Fields of an app whose values are shown as the record page shows them. */
const AS_ON_THE_RECORD = new Set(['date', 'datetime', 'single_select', 'multi_select', 'number', 'boolean']);

/** Stands for something only its id is known of. */
export const NOT_NAMED = 'not named here, see Details';
const isRecordId = (value: unknown): value is string => typeof value === 'string' && value.startsWith('module_record:') && isRawId(value.slice('module_record:'.length));
const isCode = (value: unknown): value is string => isRawId(value) || isRecordId(value);

function labelOf(key: string): string {
  return Object.hasOwn(LABELS, key) ? LABELS[key]! : wordsOf(key);
}

function wordsOf(key: string): string {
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

const isEmpty = (value: unknown): boolean => value === null || (typeof value === 'string' && value.trim() === '')
  || (Array.isArray(value) && value.length === 0) || (isRecord(value) && Object.keys(value).length === 0);

/** What a connected tool gets, exactly as it gets it: text as it is, anything else as JSON. */
function literal(value: unknown): string {
  if (typeof value !== 'string') return JSON.stringify(value, null, 2) ?? 'undefined';
  // Text that reads as something else is told apart from it: "12", "null", "", " ".
  return value.trim() === '' || /^(?:null|true|false|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[[{"][\s\S]*)$/.test(value.trim()) ? JSON.stringify(value) : value;
}

/** Who can read it, in the words the rest of the app uses. */
const SCOPE_WORDS: Record<string, string> = { org: 'Team-wide', user: 'Personal', private: 'Private', space: 'The people in the chat' };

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
    if ((key === 'scope' || key === 'visibility') && Object.hasOwn(SCOPE_WORDS, value)) return SCOPE_WORDS[value]!;
    return value;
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
function rowOf(item: unknown, named: (key: string, value: unknown) => string, taskNamed: (key: string, value: unknown) => string | null = () => null): ReviewRow {
  if (Array.isArray(item)) return { cells: item.map((value, index) => ({ label: columnLetter(index), value: valueText('', value) })) };
  if (!isRecord(item)) return { cells: [{ label: '', value: valueText('', item) }] };
  // An imported record holds its fields one level down.
  const source: Params = isRecord(item.data) ? { ...item.data, ...Object.fromEntries(Object.entries(item).filter(([key]) => key !== 'data')) } : item;
  const row: ReviewRow = { cells: [] };
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (isEmpty(value)) {
      // Nothing given for a new row is nothing to read; nothing given for a step of a change empties what was there.
      if (filled(item.op)) row.cells.push({ label: labelOf(key), value: 'cleared' });
      continue;
    }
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
      for (const [param, paramValue] of Object.entries(value)) row.cells.push({ label: labelOf(param), value: (isConnectedStep(item) ? null : taskNamed(param, paramValue)) ?? valueText(param, paramValue) });
    } else row.cells.push({ label: labelOf(key), value: named(key, value) });
  }
  return row;
}

/**
 * What the action will do, whole. `labels` are the names the card has looked
 * up for the people, projects and tasks it names by id.
 */
export function approvalContent(action: AgentAction, labels?: TaskReviewLabels | null): ApprovalContent {
  const target = action.target;
  const unnamed = target !== undefined && target !== null && (!filled(target.name) || (target.kind === 'thread' && !filled(target.starts_with)));
  // What this person may not see is never drawn, whatever the server sent with it.
  const codes: ApprovalContent['codes'] = [];
  if (action.content_redacted) return { blocks: [], unnamed, withheld: true, part: null, codes };
  const params: Params = isRecord(action.params) ? action.params : {};
  if (action.content_withheld) return { blocks: withheldBlocks(params, codes), unnamed, withheld: true, part: null, codes };
  if (action.connected_tool === true || action.action.startsWith('mcp__')) return { blocks: connectedBlocks(params), unnamed, withheld: false, part: null, codes };

  // The server checked it and wrote it as one sentence, with every field and person by name (apps/api lib/app-reminder-proposals.ts).
  if (action.action === 'app_reminder_propose' && filled(params.summary)) {
    return { blocks: [{ kind: 'text', name: 'summary', text: params.summary }], unnamed, withheld: false, part: null, codes };
  }

  const route = new Set(MESSAGE_ACTIONS.has(action.action) || (target && !unnamed) ? ROUTE_KEYS[action.action] : []);
  const hidden = (key: string) => HOST_KEYS.has(key) || route.has(key) || HOST_PREFIXES.some((prefix) => key.startsWith(prefix));
  const before = isRecord(action.before_state) ? action.before_state : action.record_facts?.before ?? {};
  // An id or a key tells nobody which task it is, so it is said by name. It stands here alone only when the look-up found none.
  const deftTasks = namesDeftTasks(action);
  const ofTask = /(?:^|_)task(?:_|$)/.test(action.action);
  const known = (value: unknown) => typeof value === 'string' ? labels?.names[`tasks:${value.trim()}`] : undefined;
  const taskName = (value: unknown) => known(value) ?? (isRawId(value) ? (labels ? value.trim() : 'a task') : valueText('', value));
  const nameable = (value: unknown) => isRawId(value) || known(value) !== undefined;
  const taskNamed = (key: string, value: unknown): string | null => {
    if (!deftTasks || !(isTaskField(key) || (key === 'id' && ofTask))) return null;
    // A title can hold a comma, so named tasks in a list are parted by more than one.
    return Array.isArray(value) ? value.some(nameable) ? value.map(taskName).join('; ') : null : nameable(value) ? taskName(value) : null;
  };
  const inHeadline = deftTasks ? taskIdsInHeadline({ action: action.action, params }) : [];
  const recordNames = action.record_facts?.names ?? {};
  const fieldWords = action.record_facts?.fields ?? {};
  const wordsFor = (field: string) => Object.hasOwn(fieldWords, field) ? fieldWords[field] : undefined;
  const recordLabel = (field: string) => wordsFor(field)?.label ?? field.replaceAll('_', ' ');
  const named = (key: string, value: unknown) => {
    // Only the server knows which fields of an app hold a person or a link, and what this person may be told of them.
    const listed = [value].flat();
    if (listed.some((id) => typeof id === 'string' && Object.hasOwn(recordNames, id))) {
      // Two that are called the same stand as two. Those without a name are told together.
      return listed.map((id) => recordNames[String(id)] ?? notNamed(codes, key, [String(id)]))
        .filter((name, index, all) => name !== NOT_NAMED || all.indexOf(name) === index).join('; ');
    }
    const task = taskNamed(key, value);
    if (task !== null) return task;
    if (filled(value) && (key === 'assignee_id' || key === 'project_id' || key === 'resolved_project_id')) {
      const known = labels?.names[`${key === 'assignee_id' ? 'members' : 'projects'}:${value}`];
      if (known) return known;
    }
    const ids = /(?:^|_)ids?$/.test(key) || (Array.isArray(value) && action.action.startsWith('module_record')) ? [value].flat() : [];
    if (ids.length > 0 && ids.every(isCode)) return notNamed(codes, key, ids);
    return typeof value === 'string' && rich(key) ? readableText(value) : valueText(key, value);
  };
  /** A value of a field of an app, or of a parameter. */
  const shown = (key: string, value: unknown, inRecord: boolean) => {
    const field = inRecord ? wordsFor(key) : undefined;
    return field && AS_ON_THE_RECORD.has(field.type) && !isEmpty(value) && !omitted(value)
      ? formatModuleFieldValue(value, { type: field.type as ModuleField['type'], options: field.options ?? [] }) : named(key, value);
  };
  const rich = (key: string) => RICH_TEXT_ACTIONS.has(action.action) && RICH_TEXT_KEYS.has(key);

  const lead: ReviewBlock[] = [];
  const facts: ReviewBlock[] = [];
  const texts: ReviewBlock[] = [];
  const lists: ReviewBlock[] = [];
  const ofRecord = action.action.startsWith('module_record');
  let withheld = false;
  let part: string | null = null;
  const changes = Boolean(isRecord(params.patch)) || /(^|_)(update|assign|set|archive|write)(_|$)/.test(action.action);

  const add = (key: string, value: unknown, { cleared = false, label = labelOf(key), inRecord = false } = {}) => {
    // A title the first line had to cut stands here whole.
    if (MAIN_TASK.has(key) && isRawId(value) && inHeadline.includes(value.trim()) && shortTaskName(known(value) ?? '') === (known(value) ?? '')) return;
    if (omitted(value)) withheld = true;
    // What is kept from this reader is kept with its old value.
    const old = !omitted(value) && key in before && before[key] !== undefined ? { before: shown(key, before[key], inRecord) } : {};
    if (isEmpty(value) || (typeof value === 'string' && rich(key) && readableText(value) === '')) {
      // Nothing given for a new thing is nothing to read; nothing given for a change is a change.
      // An empty list of things to add or take away changes nothing. A field of an app may have any name.
      if (cleared && (ofRecord || !/^(?:add|remove)_/.test(key))) facts.push({ kind: 'field', name: key, label, value: 'cleared', ...old });
      return;
    }
    if (Array.isArray(value) && value.some((item) => item !== null && typeof item === 'object')) {
      lists.push({ kind: 'rows', name: key, label, rows: value.map((item) => rowOf(item, named, taskNamed)) });
      return;
    }
    if (isRecord(value) && !omitted(value)) {
      texts.push({ kind: 'text', name: key, label, text: JSON.stringify(value, null, 2) });
      return;
    }
    // A field that the app has words for is shown by its kind and with its label, whatever its key is.
    const field = inRecord ? wordsFor(key) : undefined;
    const isText = !field || !(AS_ON_THE_RECORD.has(field.type) || field.type === 'member');
    if (typeof value === 'string' && isText && (MAIN_TEXT.includes(key) || value.length > LONG_TEXT || value.includes('\n'))) {
      const main = !field && MAIN_TEXT.includes(key) && !texts.some((block) => block.kind === 'text' && !block.label);
      texts.push({ kind: 'text', name: key, ...(main ? {} : { label }), text: rich(key) ? readableText(value) : value, ...(ofRecord ? old : {}) });
      return;
    }
    facts.push({ kind: 'field', name: key, label, value: shown(key, value, inRecord), ...old });
  };

  /** Each field of a change, and what it empties. The id and the name of one person are one field. */
  const addChanges = (fields: Params, inRecord: boolean, cleared = true) => {
    for (const [field, next] of Object.entries(fields)) {
      if (next === undefined || (field === 'assignee_id' && isEmpty(next) && 'assignee_name' in fields)) continue;
      add(field, next, { cleared, inRecord, ...(inRecord ? { label: recordLabel(field) } : {}) });
    }
  };

  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || hidden(key)) continue;
    if (key === 'metadata' && isRecord(value) && !omitted(value) && Object.keys(value).some((name) => HOST_METADATA.has(name))) {
      const own = Object.entries(value).filter(([name]) => !HOST_METADATA.has(name));
      if (own.length > 0) add(key, Object.fromEntries(own));
      continue;
    }
    if (key === 'title' && filled(value)) { lead.push({ kind: 'text', name: key, text: value, lead: true }); continue; }
    // The name a proposal gives a person or a project is not checked; the one looked up by id is.
    if (key === 'assignee_name' && filled(params.assignee_id)) continue;
    if (['project_name', 'project_title', 'project'].includes(key) && (target || filled(params.project_id))) continue;
    if (key === 'link_record' && filled(params.link_record_title)) continue;
    if (key === 'module_id' && filled(params.module_name)) continue;
    // The server names the app of a new record. When it does not, its id is no name for it.
    if (key === 'module_id' && unnamed && filled(value) && action.action === 'module_record_create') {
      facts.push({ kind: 'field', name: key, label: labelOf(key), value: notNamed(codes, key, [value]) });
      continue;
    }
    if (key === 'collection_key' && filled(params.collection_name)) continue;
    // Which version of the record it was read from is for the server.
    if (key === 'expected_revision' && ofRecord) continue;
    if (key === 'row_count' && Array.isArray(params.rows)) continue;
    if (['patch', 'updates', 'relations'].includes(key) && isRecord(value) && (key !== 'relations' || action.action === 'module_record_update' || action.action === 'module_record_create')) {
      // A new record has nothing to clear.
      addChanges(value, ofRecord, action.action !== 'module_record_create');
      continue;
    }
    if (key === 'unset_fields' && action.action === 'module_record_update' && Array.isArray(value)) {
      for (const field of value) if (filled(field)) add(field, null, { cleared: true, inRecord: true, label: recordLabel(field) });
      continue;
    }
    if (key === 'data' && isRecord(value) && ofRecord) {
      for (const [field, next] of Object.entries(value)) if (next !== undefined) add(field, next, { inRecord: true, label: recordLabel(field) });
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
    if (key === 'assignee_id' && isEmpty(value) && 'assignee_name' in params) continue;
    if (key === 'scope' && action.action === 'wiki_create') {
      const scope = newPageScope(params);
      facts.push({ kind: 'field', name: key, label: labelOf(key), value: scope === 'user' ? `Only ${pageKeeper(action)}` : scope === 'unknown' ? 'Everyone in the workspace' : SCOPE_WORDS[scope]! });
      continue;
    }
    // Which page or task is changed is not something the change empties.
    add(key === 'id' && nameable(value) && ofTask ? 'task_id' : key, value, { cleared: SETS_DIRECTLY.has(action.action) && !/(?:^|_)(?:slug|identifier|name|id)$/.test(key.replace(/^assignee_(?:id|name)$/, 'assignee')) });
  }

  function addPlanProject(project: unknown) {
    if (!isRecord(project)) { add('projects', [project]); return; }
    const { tasks, id, name, task_count, ...rest } = project;
    const title = filled(name) ? name : filled(id) ? id : 'Project';
    const rows = Array.isArray(tasks) ? tasks.map((task) => rowOf(task, named)) : [];
    if (typeof task_count === 'number' && rows.length < task_count) part = sees(rows.length, task_count, 'tasks');
    const own = rowOf({ ...rest, ...(rest.create_project === true ? {} : { project_id: id }) }, named);
    lists.push({ kind: 'rows', name: 'projects', label: title, rows: [...(own.cells.length ? [own] : []), ...rows] });
  }

  if (action.action === 'wiki_update' && !Number.isSafeInteger(params.expected_version)) {
    facts.push({ kind: 'field', name: 'expected_version', label: 'Expected version', value: 'not included in proposal' });
  }
  // A status change acts on this id, not on the name beside it.
  const namedTask = params.task_identifier ?? params.task_id;
  if (filled(params.resolved_task_id) && params.resolved_task_id !== namedTask && !(filled(namedTask) && TASK_KEY.test(namedTask))) {
    facts.push({ kind: 'field', name: 'resolved_task_id', label: 'Changes the task', value: taskName(params.resolved_task_id) });
  }
  // The server keeps the document's title for the person who asked; anyone else is not told which one it is.
  if (action.action === 'note_to_wiki' && !filled(params.resolved_note_title)) part = 'You are not shown which document this is.';
  const rowsSent = Array.isArray(params.rows) ? params.rows.length : 0;
  if (typeof params.row_count === 'number' && params.row_count > rowsSent) part = sees(rowsSent, params.row_count, 'rows');
  if (typeof params.content !== 'string' && !omitted(params.content) && (filled(params.content_preview) || filled(params.content_sha256))) {
    part = filled(params.content_preview) ? 'You see only the start of the text.' : 'You are not shown the text.';
  }
  return { blocks: changes ? [...lead, ...facts, ...texts, ...lists] : [...lead, ...texts, ...facts, ...lists], unnamed, withheld, part, codes };
}

/**
 * What a box that asks once more names: the thing being made, or every end of
 * it ("Task BCN-3, Other task BCN-9"). For a connected tool that box shows
 * every field whole instead, because Deft cannot tell which of them matter.
 * Tasks are never cut short: each of them is changed.
 */
export function namedIn(blocks: ReviewBlock[]): string {
  const short = (value: string) => { const line = value.replace(/\s+/g, ' ').trim(); return line.length > 120 ? `${line.slice(0, 119).trimEnd()}…` : line; };
  const lead = blocks.find((block) => block.kind === 'text' && block.lead);
  if (lead?.kind === 'text') return short(lead.text);
  const fields = blocks.flatMap((block) => block.kind === 'field' ? [`${block.label} ${isTaskField(block.name) ? block.value : short(block.value)}`] : block.kind === 'text' && block.label ? [`${block.label} ${short(block.text)}`] : []);
  return fields.length > NAMED_FIELDS ? `${fields.slice(0, NAMED_FIELDS).join(', ')} and ${fields.length - NAMED_FIELDS} more` : fields.join(', ');
}
const NAMED_FIELDS = 6;

const sees = (shown: number, all: number, what: string) => `You see ${shown.toLocaleString('en-US')} of ${all.toLocaleString('en-US')} ${what}.`;

/**
 * Every field a connected tool gets, by its own name, with the value as it is
 * sent. Deft does not know what any of it means, and takes nothing out of it
 * on the way (apps/api lib/agent-actions.ts), so nothing is left out here. The
 * words of a name stand beside it when they help and no other field has them.
 */
function connectedBlocks(params: Params): ReviewBlock[] {
  const fields = Object.entries(params).filter(([, value]) => value !== undefined);
  const words = fields.map(([name]) => wordsOf(name));
  return fields.map(([name, value], index): ReviewBlock => {
    const own = words[index]!;
    const label = own.toLowerCase() === name.trim().toLowerCase() || words.indexOf(own) !== words.lastIndexOf(own) ? '' : own;
    // A name that is empty or holds spaces is told apart from one that does not.
    const code = /^\S+$/.test(name) ? name : JSON.stringify(name);
    const text = literal(value);
    return text.length > LONG_TEXT || text.includes('\n') ? { kind: 'text', name, code, label, text } : { kind: 'field', name, code, label, value: text };
  });
}

/** Keeps the ids for Details, each once, and gives the words that stand in their place. */
function notNamed(codes: ApprovalContent['codes'], key: string, ids: string[]): string {
  const label = `${labelOf(key).replace(/ ids?$/i, '')} ID`;
  for (const id of ids) if (!codes.some((code) => code.id === id && code.label === label)) codes.push({ label, id });
  return NOT_NAMED;
}

/** A draft kept for someone else: its size and where it goes, and nothing that was written in it. */
function withheldBlocks(params: Params, codes: ApprovalContent['codes']): ReviewBlock[] {
  const sizes = Object.values(params).filter(omitted).map((value) => Number(value.content_bytes) || 0);
  const ids = ['drive_id', 'folder_id', 'parent_document_id', 'visibility', 'visibility_space_id', 'document_id'];
  return [
    ...(sizes.length ? [{ kind: 'field' as const, name: 'size', label: 'Size', value: `${sizes.reduce((sum, size) => sum + size, 0).toLocaleString('en-US')} bytes` }] : []),
    ...ids.flatMap((key) => filled(params[key]) ? [{ kind: 'field' as const, name: key, label: labelOf(key), value: isCode(params[key]) ? notNamed(codes, key, [params[key]]) : String(params[key]) }] : []),
  ];
}

const COMPACT_ROWS = 3;
const COMPACT_BLOCKS = 6;
const COMPACT_TEXT = 600;

/** The start of a long text, cut after a word. */
function firstPart(text: string): string {
  const start = text.slice(0, COMPACT_TEXT + 1);
  const space = start.search(/\s\S*$/);
  return `${text.slice(0, space > COMPACT_TEXT / 2 ? space : COMPACT_TEXT).trimEnd()}…`;
}

/** The first part of an action, for a compact card: `cut` when anything was left out. */
export function compactBlocks(blocks: ReviewBlock[]): { blocks: ReviewBlock[]; cut: boolean } {
  let cut = blocks.length > COMPACT_BLOCKS;
  const shown = blocks.slice(0, COMPACT_BLOCKS).map((block): ReviewBlock => {
    const before = block.kind === 'rows' ? undefined : block.before;
    const old = before !== undefined && before.length > COMPACT_TEXT ? { before: firstPart(before) } : {};
    if ('before' in old) cut = true;
    if (block.kind === 'text' && block.text.length > COMPACT_TEXT) { cut = true; return { ...block, ...old, text: firstPart(block.text) }; }
    if (block.kind === 'rows' && block.rows.length > COMPACT_ROWS) { cut = true; return { ...block, rows: block.rows.slice(0, COMPACT_ROWS) }; }
    return { ...block, ...old };
  });
  return { blocks: shown, cut };
}
