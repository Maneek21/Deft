/**
 * Who sees an agent action and who reads its content, held row by row to the rules as they were before their targets
 * were looked up by id (fixtures/action-rules-reference.ts; what names a task beside `task_id` is written there
 * a second way), and before a statement planned only the checks its rows
 * need (lib/agent-action-rule-scope.ts). A few thousand actions: every way an action can name an
 * object, in each of its four JSON columns, by every kind of value, for every kind of agent; read by every kind of
 * person, in the workspace and out of it.
 *
 * Run: pnpm --filter @deft/api test test/action-rules-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import pg from 'pg';
import { visibleCaptureActionSql } from '../src/lib/agent-action-visibility.js';
import { DEFTY_SYSTEM_EMPLOYEE_SLUG, DEFTY_SYSTEM_RUNTIME_KIND } from '../src/lib/defty-identity.js';
import { POST_MESSAGES_ONLY_MARKER } from '../src/lib/agent-posting-only.js';
import { contentVisibleByReader, previewContentByReader, readActionContentAnswers } from '../src/lib/action-content.js';
import { approvalReviewFacts } from '../src/lib/approval-review-facts.js';
import { actionContentVisibleSql, moduleActionCandidateSql, visibleModuleActionSql } from '../src/lib/module-action-visibility.js';
import { ONE_SNAPSHOT, readActionRuleScope, type ActionRuleScope } from '../src/lib/agent-action-rule-scope.js';
import { closeDb, db } from '../src/lib/db.js';
import * as reference from './fixtures/action-rules-reference.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = !url;
const run = randomUUID().slice(0, 8);
const org = `rules-${run}`, otherOrg = `rules-other-${run}`;
const id = (name: string) => `${name}-${run}`;

let state = 20261;
function random() { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648; }
const pick = <T>(values: readonly T[]) => values[Math.floor(random() * values.length)]!;
const chance = (part: number) => random() < part;

let client: pg.Client;
const q = (text: string, values: unknown[] = []) => client.query(text, values);
async function insert(table: string, rows: Array<Record<string, unknown>>) {
  if (rows.length === 0) return;
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  await q(`INSERT INTO ${table}(${columns.join(',')}) SELECT ${columns.map((column) => `r.${column}`).join(',')}
    FROM jsonb_populate_recordset(NULL::${table}, $1::jsonb) r`, [JSON.stringify(rows)]);
}
const at = '2026-03-01T10:00:00';
/** When `page-org` and `page-twice` were opened to the readers they have now, and a time after it. */
const opened = '2026-03-05T10:00:00', later = '2026-03-10T10:00:00';
const made = { created_at: at, updated_at: at };

/** Who reads: each with the role their session carries. */
const readers: Array<{ name: string; role?: string; member?: string; active?: boolean; kind?: string }> = [
  { name: 'owner', role: 'owner', member: 'owner' }, { name: 'admin', role: 'admin', member: 'admin' },
  { name: 'ann', role: 'member', member: 'member' }, { name: 'bo', role: 'member', member: 'member' },
  { name: 'gil', role: 'guest', member: 'guest' }, { name: 'removed', role: 'member' },
  { name: 'inactive', role: 'member', member: 'member', active: false }, { name: 'reviewer', role: 'member', member: 'admin' },
  { name: 'bot', role: 'member', member: 'member', kind: 'agent' }, { name: 'norole', member: 'member' },
];
const people = ['owner', 'admin', 'ann', 'bo', 'gil', 'removed', 'inactive', 'reviewer'];
const agents = ['bot', 'paused', 'gone', 'unhealthy', 'posting', 'ownerless', 'mine', 'theirs', 'deft'];
const rooms: Array<[string, string, string, boolean]> = [
  ['launch', 'Launch', 'public', false], ['plan', 'Launch Plan', 'private', false], ['old', '#Old  Launch!', 'private', true],
  ['oldpublic', 'Archive', 'public', true], ['dm', 'dm-ann-bo', 'dm', false], ['ops', 'Ops', 'private', false], ['talk', 'talk', 'agent_conversation', false],
];

/** The values a key of `targets` can hold: things a reader can open, things they cannot, and what is no id at all. */
const none: unknown[] = ['missing', 123, true, {}, [], '', ' ', null];
const taskIds = ['task-open', 'task-restricted', 'task-ann', 'task-deleted', 'task-other'].map(id);
const [prefix, otherPrefix] = [`R${run.slice(0, 5)}`, `S${run.slice(0, 5)}`];
/** The tasks above by their keys, a key no task has, and one of no project. */
const taskKeys = [...[1, 2, 3, 4, 99].map((number) => `${prefix}-${number}`), `${otherPrefix}-5`, 'NONE-1'];
const taskLists = [...[...taskIds, ...taskKeys].map((name) => [name]), [taskIds[0], taskKeys[0]], [taskKeys[0], taskKeys[1]], [taskKeys[2], null, ''], [taskKeys[0], 'missing'], [7], [null]];
const targets: Record<string, unknown[]> = {
  task_id: [...taskIds, ...taskKeys],
  ...Object.fromEntries(['resolved_task_id', 'task_identifier', 'source_task_identifier', 'target_task_identifier', 'source_task_id', 'target_task_id'].map((key) => [key, [...taskIds, ...taskKeys]])),
  task_identifiers: taskLists, task_ids: taskLists, id: taskIds,
  note_id: ['note-mine', 'note-org', 'note-room', 'note-moved', 'note-moved-away', 'note-other', 'doc-open', 'doc-private', 'doc-shared', 'doc-deleted', 'doc-other'].map(id),
  page_id: ['page-org', 'page-ann', 'page-ops', 'page-other'].map(id),
  slug: ['page-org', 'page-ann', 'page-ops', 'page-other', 'page-twice'].map(id),
  wiki_page_id: ['page-org', 'page-ops', 'page-other'].map(id),
  knowledge_id: ['page-org', 'page-ops'].map(id),
  decision_id: ['page-org', 'page-ops'].map(id),
  space_id: [...rooms.map(([name]) => name), 'room-other'].map(id),
  resolved_space_id: [...rooms.map(([name]) => name), 'room-other'].map(id),
  visibility_space_id: [...rooms.map(([name]) => name), 'room-other'].map(id),
  message_id: ['launch', 'plan', 'old', 'dm', 'ops', 'other'].map((name) => id(`msg-${name}`)),
  parent_message_id: ['launch', 'plan', 'old', 'dm', 'ops', 'other'].map((name) => id(`msg-${name}`)),
  thread_id: ['launch', 'plan', 'old', 'dm', 'ops', 'other'].map((name) => id(`msg-${name}`)),
  // Where a message is to go (send_message).
  target: [...[...rooms.map(([name]) => name), 'room-other'].map((name) => ({ space_id: id(name) })), ...['launch', 'plan', 'old', 'dm', 'ops', 'other'].map((name) => ({ thread_id: id(`msg-${name}`) })), { space_id: 7 }, ['space_id']],
};
const spaceNames = ['launch', '#Launch', ' LAUNCH plan ', 'lan', 'ops', 'archive', 'old launch', 'nothing', '#', '---', '', '  ', 12, true, null, {}];
const COLUMNS = ['params', 'result', 'before_state', 'after_state'] as const;
type Action = Record<string, unknown> & { id: string };
const actions: Action[] = [];

/** The agents an action can be of, and what each kind of it carries. */
const kinds: Array<() => Record<string, unknown>> = [
  () => ({ agent_employee_id: null, source: pick([null, 'native', 'mention']) }),
  () => ({ agent_employee_id: id('deft'), source: 'mention' }),
  () => ({ agent_employee_id: pick([id('deft'), null, id('bot')]), source: 'defty_capture' }),
  () => ({ agent_employee_id: id(pick(agents)), source: pick(['mcp', 'external_decision', null]), channel_event_id: chance(0.4) ? id(pick(['event-launch', 'event-plan', 'event-gone', 'event-task'])) : null }),
  () => ({ agent_employee_id: id('bot'), source: 'mcp' }),
];
function action(content: Partial<Record<(typeof COLUMNS)[number], unknown>>, rest: Record<string, unknown> = {}): void {
  const kind = pick(kinds)();
  const params = { title: 'x', ...(content.params as object | undefined) } as Record<string, unknown>;
  if (chance(0.15)) params.source_message_id = pick([...targets.message_id!, 'missing', 7, null]);
  if (kind.source === 'defty_capture') {
    if (chance(0.7)) params.source_space_id = id(pick(['launch', 'plan', 'old']));
    if (chance(0.7)) params.source_user_id = id(pick(people));
  }
  actions.push({
    id: `${org}-${String(actions.length).padStart(5, '0')}`, org_id: org, user_id: id(pick([...people, 'bot'])),
    // Most come from a room that many read, so that the target decides.
    conversation_id: chance(0.6) ? id(chance(0.75) ? 'launch' : pick(['plan', 'old', 'dm', 'ops', 'room-other'])) : null,
    message_id: chance(0.4) ? id(chance(0.75) ? 'msg-launch' : pick(['msg-plan', 'msg-old', 'msg-ops', 'msg-other'])) : null,
    plan_id: chance(0.1) ? id(pick(['plan-launch', 'plan-ops', 'plan-none', 'plan-odd', 'plan-list', 'plan-missing'])) : null,
    action: pick(['create_task', 'post_message', 'edit_document', 'module_record_create', 'module_record_task_link', 'app_record_mirror_nominate', 'app_reminder_propose', 'external_decision', 'chat_mention',
      'task_update', 'task_update', 'message_post', 'memory_update']),
    // Most are done, so that the target decides.
    approval_tier: 'quick', ...pick<Record<string, unknown>>([
      { approval_status: 'approved', executed_at: at }, { approval_status: 'approved', executed_at: at }, { approval_status: 'approved', executed_at: at }, { approval_status: 'pending' }, { approval_status: 'pending' },
      { approval_status: 'approved' }, { approval_status: 'approved', executed_at: at, error: 'x' }, { approval_status: 'rejected', executed_at: at },
    ]), created_at: chance(0.4) ? later : at, updated_at: at,
    result: null, before_state: null, after_state: null, ...content, params, ...kind, ...rest,
  });
}

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url! });
  await client.connect();
  await q('SET jit = off');
  await insert('orgs', [org, otherOrg].map((name) => ({ id: name, name, slug: name, ...made })));
  const persons = [...readers.map(({ name, kind }) => ({ name, agent: kind === 'agent' })), ...agents.filter((name) => name !== 'bot').map((name) => ({ name, agent: true })), { name: 'stranger', agent: false }];
  await insert('users', persons.map(({ name, agent }) => ({ id: id(name), email: `${id(name)}@example.test`, name, kind: agent ? 'agent' : 'human', is_agent: agent, ...made })));
  const seats = [
    ...readers.filter((reader) => reader.member).map((reader) => ({ user: reader.name, role: reader.member!, active: reader.active ?? true, org })),
    ...agents.filter((name) => name !== 'bot').map((user) => ({ user, role: 'member', active: true, org })),
    { user: 'stranger', role: 'owner', active: true, org: otherOrg },
  ];
  for (const seat of seats) await q('INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES(gen_random_uuid()::text,$1,$2,$3,$4)', [seat.org, id(seat.user), seat.role, seat.active]);
  for (const name of agents) {
    const personal = name === 'mine' || name === 'theirs';
    await q(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,is_byoa,is_active,is_deleted,unhealthy,disabled_tools,runtime_kind,created_by,heartbeat_overrides)
      VALUES($1::text,$2,$1::text,$3,$4,'custom','x',$5,$6,$7,$8,$9,$10,$11,$12)`, [
      id(name), org, name, name === 'deft' ? DEFTY_SYSTEM_EMPLOYEE_SLUG : id(name), name !== 'deft', name !== 'paused', name === 'gone' || name === 'deft', name === 'unhealthy',
      name === 'posting' ? [POST_MESSAGES_ONLY_MARKER] : null, name === 'deft' ? DEFTY_SYSTEM_RUNTIME_KIND : 'custom_mcp',
      id(name === 'mine' ? 'ann' : name === 'theirs' ? 'bo' : name === 'ownerless' ? 'removed' : 'owner'), personal ? { personal_agent: 'claude' } : null,
    ]);
    await q('UPDATE users SET agent_employee_id=$1 WHERE id=$1', [id(name)]);
  }
  for (const [name, title, type, archived] of rooms) await q('INSERT INTO spaces(id,org_id,name,type,is_archived) VALUES($1,$2,$3,$4,$5)', [id(name), org, title, type, archived]);
  await q("INSERT INTO spaces(id,org_id,name,type) VALUES($1,$2,'Launch','private')", [id('room-other'), otherOrg]);
  const seated: Record<string, string[]> = {
    launch: ['owner', 'admin', 'ann', 'bo', 'gil', 'reviewer', ...agents], plan: ['ann', 'bo', 'admin', ...agents], old: ['ann', 'admin', 'bot', 'deft'], oldpublic: ['bo'],
    dm: ['ann', 'bo'], ops: ['owner', 'bo', 'bot', 'inactive'], talk: ['ann', 'deft'], 'room-other': ['stranger'],
  };
  for (const [room, users] of Object.entries(seated)) for (const user of users) await q('INSERT INTO space_members(id,space_id,user_id) VALUES(gen_random_uuid()::text,$1,$2)', [id(room), id(user)]);
  for (const name of ['launch', 'plan', 'old', 'dm', 'ops']) {
    await q("INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'hello')", [id(`msg-${name}`), org, id(name), id('ann')]);
  }
  await q("INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'hello')", [id('msg-other'), otherOrg, id('room-other'), id('stranger')]);
  for (const [name, source, room, kind] of [['event-launch', 'msg-launch', 'launch', 'message'], ['event-plan', 'msg-plan', 'plan', 'message'], ['event-task', 'task-open', null, 'task']] as const) {
    for (const agent of ['bot', 'mine']) {
      await q(`INSERT INTO agent_channel_events(id,org_id,agent_employee_id,kind,source_kind,source_id,space_id,actor_user_id,idempotency_key,payload,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'{"author_role":"member"}',$10)`, [agent === 'bot' ? id(name) : id(`${name}-${agent}`), org, id(agent), kind === 'task' ? 'task.assigned' : 'message.created', kind, id(source),
        room && id(room), id('ann'), `${kind}:${id(source)}:employee:${id(agent)}`, at]);
    }
  }
  for (const [name, room, context] of [
    ['plan-launch', 'launch', { task_id: id('task-restricted') }],
    ['plan-ops', 'ops', { task_id: id('task-open') }],
    ['plan-none', null, { origin_task_id: id('task-restricted') }],
    ['plan-odd', 'launch', { task_id: { result: null } }], ['plan-list', 'launch', { origin_task_id: [id('task-open')] }],
  ] as const) {
    await q("INSERT INTO agent_plans(id,org_id,user_id,title,steps,conversation_id,created_at,context) VALUES($1,$2,$3,'p','[]',$4,$5,$6)",
      [id(name), org, id('ann'), room && id(room), room ? at : later, context]);
  }
  await q("INSERT INTO projects(id,org_id,name,prefix,lead_id) VALUES($1,$2,'P',$3,$4),($5,$6,'P',$7,$8)", [id('project'), org, prefix, id('admin'), id('project-other'), otherOrg, otherPrefix, id('stranger')]);
  let number = 0;
  for (const [name, inOrg, project, by, metadata, deleted] of [
    ['task-open', org, 'project', 'bo', {}, false], ['task-restricted', org, 'project', 'bo', { visibility: 'restricted' }, false], ['task-ann', org, 'project', 'ann', { visibility: 'restricted' }, false],
    ['task-deleted', org, 'project', 'bo', { visibility: 'restricted' }, true], ['task-other', otherOrg, 'project-other', 'stranger', { visibility: 'restricted' }, false],
  ] as const) {
    await q('INSERT INTO tasks(id,org_id,project_id,title,number,created_by,assignee_id,metadata,is_deleted) VALUES($1::text,$2,$3,$1::text,$4,$5,$5,$6,$7)', [id(name), inOrg, id(project), ++number, id(by), metadata, deleted]);
  }
  for (const [name, inOrg, by, visibility, room] of [
    ['note-mine', org, 'ann', 'private', null], ['note-org', org, 'bo', 'org', null], ['note-room', org, 'bo', 'space', 'plan'], ['note-moved', org, 'bo', 'org', null], ['note-other', otherOrg, 'stranger', 'org', null],
  ] as const) await q('INSERT INTO notes(id,org_id,user_id,title,visibility,visibility_space_id) VALUES($1::text,$2,$3,$1::text,$4,$5)', [id(name), inOrg, id(by), visibility, room && id(room)]);
  await q("INSERT INTO drives(id,org_id,name,kind,default_role) VALUES($1,$3,'Open','open','edit'),($2,$3,'Private','private',NULL),($4,$5,'Open','open','edit')", [id('drive-open'), id('drive-private'), org, id('drive-other'), otherOrg]);
  await q("INSERT INTO drive_members(id,org_id,drive_id,principal_type,principal_id,role) VALUES(gen_random_uuid()::text,$1,$2,'user',$3,'full')", [org, id('drive-private'), id('bo')]);
  for (const [name, inOrg, drive, deleted] of [
    ['doc-open', org, 'drive-open', false], ['doc-private', org, 'drive-private', false], ['doc-shared', org, 'drive-private', false], ['doc-deleted', org, 'drive-open', true],
    ['doc-moved', org, 'drive-open', false], ['doc-moved-away', org, 'drive-private', false], ['doc-other', otherOrg, 'drive-other', false],
  ] as const) await q("INSERT INTO documents(id,org_id,drive_id,title,content_json,is_deleted) VALUES($1::text,$2,$3,$1::text,'{}',$4)", [id(name), inOrg, id(drive), deleted]);
  await q("INSERT INTO document_shares(id,org_id,document_id,principal_type,principal_id,role) VALUES(gen_random_uuid()::text,$1,$2,'user',$3,'view'),(gen_random_uuid()::text,$1,$2,'user',$4,'view')", [org, id('doc-shared'), id('ann'), id('gil')]);
  await q("INSERT INTO note_document_map(id,org_id,source_type,source_id,target_type,target_id) VALUES($1,$2,'note',$3,'document',$4),($5,$2,'note',$6,'document',$7)",
    [id('map-1'), org, id('note-moved'), id('doc-moved'), id('map-2'), id('note-moved-away'), id('doc-moved-away')]);
  for (const [pageId, slug, inOrg, scope, user, room] of [
    ['page-org', 'page-org', org, 'org', null, null], ['page-ann', 'page-ann', org, 'user', 'ann', null], ['page-ops', 'page-ops', org, 'space', null, 'ops'],
    // One page's slug is another page's id.
    ['page-named', 'page-twice', org, 'space', null, 'plan'], ['page-twice', 'page-odd', org, 'org', null, null], ['page-other', 'page-other', otherOrg, 'org', null, null],
  ] as const) await q("INSERT INTO wiki_pages(id,org_id,scope,type,title,slug,content,user_id,space_id) VALUES($1::text,$2,$3,(enum_range(NULL::wiki_page_type))[1],$1::text,$4,'x',$5,$6)", [id(pageId), inOrg, scope, id(slug), user && id(user), room && id(room)]);
  // `page-ops` has had its readers since before any action, the other two since `opened`.
  for (const [page, when] of [['page-org', opened], ['page-twice', opened], ['page-ops', '2026-02-01T10:00:00']] as const) {
    await q(`INSERT INTO wiki_ops_log(id,org_id,operation,page_id,details,performed_by,created_at) VALUES(gen_random_uuid()::text,$1,'update',$2,'{"changed_fields":["scope","space_id"],"version":1}','system',$3)`, [org, id(page), when]);
  }
  // Enough others that a lookup by id is the cheaper one.
  await q("INSERT INTO documents(id,org_id,drive_id,title,content_json) SELECT $1::text||'-doc-'||n, $1, $2, 'd', '{}' FROM generate_series(1,500) n", [org, id('drive-open')]);

  // Each key, in each column, with each value; then actions that name several things, or nothing.
  for (const [key, values] of Object.entries(targets)) for (const column of COLUMNS) for (const value of [...values, ...none]) action({ [column]: { [key]: value } });
  for (const key of ['page_id', 'slug']) for (const value of [...targets[key]!, ...none]) action({ before_state: { wiki_proposal_target: { [key]: value } } });
  for (const value of targets.wiki_page_id!) for (let times = 0; times < 6; times += 1) action({ params: { _approval_guard: { page_id: value } } });
  for (const value of spaceNames) for (let times = 0; times < 6; times += 1) action({ params: { space_name: value } });
  for (const column of COLUMNS.slice(1)) for (const value of spaceNames) action({ [column]: { space_name: value } });
  // What agents did by themselves or after a yes, each kind with each thing its result can name.
  for (const [kind, key] of [['task_create', 'task_id'], ['task_update', 'task_id'], ['task_update', 'id'], ['message_post', 'space_id'], ['send_message', 'space_id'],
    ['wiki_create', 'page_id'], ['wiki_update', 'page_id'], ['memory_update', 'slug'], ['bulk_update_tasks', 'task_id'], ['another_kind', 'space_id']] as const) {
    for (const value of [...targets[key]!, 'missing', null]) for (const agent of ['bot', 'theirs']) for (const by of ['bot', 'ann']) {
      action({ result: { [key]: value } }, { action: kind, agent_employee_id: id(agent), source: 'mcp', user_id: id(by), channel_event_id: null, message_id: id('msg-launch'), conversation_id: null, plan_id: null,
        approval_status: 'approved', executed_at: at, error: null });
    }
  }
  for (let n = 0; n < 1200; n += 1) {
    const content: Partial<Record<(typeof COLUMNS)[number], Record<string, unknown>>> = {};
    for (let named = Math.floor(random() * 3); named > 0; named -= 1) {
      const key = pick(Object.keys(targets));
      (content[pick(COLUMNS)] ??= {})[key] = pick([...targets[key]!, ...targets[key]!, ...none]);
    }
    if (chance(0.1)) (content.params ??= {}).space_name = pick(spaceNames);
    action(content);
  }
  // Columns that hold no object at all.
  for (const odd of [[], ['note_id'], 'note_id', 5, true]) for (const column of COLUMNS.slice(1)) action({ [column]: odd });
  await insert('agent_actions', actions);
  await q(`INSERT INTO agent_action_approvers(id,org_id,action_id,user_id) SELECT gen_random_uuid()::text, $1, a.id, u.id
    FROM agent_actions a CROSS JOIN unnest($2::text[]) u(id) WHERE a.org_id=$1 AND abs(hashtext(a.id||u.id))%20=0`, [org, ['admin', 'reviewer', 'ann', 'gil'].map(id)]);
  await q('ANALYZE agent_actions, documents, spaces, notes, note_document_map, wiki_pages, messages, tasks');
});

after(async () => {
  if (skip) return;
  try {
    const orgs = [[org, otherOrg]];
    for (const table of ['agent_action_approvers', 'agent_actions', 'agent_channel_events', 'agent_plans', 'tasks', 'projects', 'notes', 'note_document_map', 'wiki_ops_log', 'wiki_pages', 'document_shares', 'documents', 'drive_members', 'drives', 'messages']) {
      await q(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, orgs);
    }
    await q('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = ANY($1::text[]))', orgs);
    await q("UPDATE users SET agent_employee_id=NULL WHERE id LIKE '%-' || $1", [run]);
    for (const table of ['spaces', 'agent_employees', 'org_members']) await q(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, orgs);
    await q("DELETE FROM users WHERE id LIKE '%-' || $1", [run]);
    await q('DELETE FROM orgs WHERE id = ANY($1::text[])', orgs);
  } finally {
    await client.end();
    await closeDb();
  }
});

type Reader = (typeof readers)[number];
const optionsOf = (reader: Reader) => ({ userId: id(reader.name), orgId: org });
/** Each action's answer under `rule`: true, false or null, as the statement gives it. */
async function answers(rule: SQL): Promise<Map<string, boolean | null>> {
  const { rows } = await db.execute(sql`SELECT agent_actions.id, (${rule}) AS answer FROM agent_actions WHERE agent_actions.org_id = ${org}`);
  return new Map((rows as Array<{ id: string; answer: boolean | null }>).map((row) => [row.id, row.answer]));
}
const differing = (now: Map<string, boolean | null>, then: Map<string, boolean | null>) =>
  [...then].filter(([action, answer]) => now.get(action) !== answer).map(([action]) => actions.find((row) => row.id === action));

test('every reader reads the content of the same actions as before, and nobody of others', { skip }, async () => {
  const shown = new Map<string, Set<boolean | null>>();
  for (const reader of readers) {
    const [then, now] = await Promise.all([answers(reference.actionContentVisibleSql(reader.role, optionsOf(reader))), answers(actionContentVisibleSql(reader.role, optionsOf(reader)))]);
    assert.equal(then.size, actions.length);
    assert.deepEqual(differing(now, then).slice(0, 3), [], reader.name);
    for (const row of actions) {
      for (const column of COLUMNS) for (const key of Object.keys((row[column] ?? {}) as object)) {
        const seen = shown.get(key) ?? new Set();
        shown.set(key, seen.add(then.get(row.id)!));
      }
    }
  }
  for (const key of [...Object.keys(targets), 'space_name', 'wiki_proposal_target', '_approval_guard']) assert.deepEqual([...shown.get(key)!].sort(), [false, true], `${key}: some may read it and some may not`);
});

test('asked of the actions a list has read, for one reader or for several together, the rule answers the same', { skip }, async () => {
  const ids = actions.map((row) => row.id);
  let decided = 0;
  for (const role of new Set(readers.map((reader) => reader.role))) {
    const alike = readers.filter((reader) => reader.role === role);
    const together = await contentVisibleByReader({ org_id: org, role }, alike.map((reader) => id(reader.name)), ids);
    // Deliberately different subsets, including overlap and gaps. Returning
    // a full cross product or swapping readers must change at least one set.
    const pairs = alike.flatMap((reader, index) => ids.filter((_, n) => (n + index) % 3 !== 0)
      .map((action) => ({ reader_id: id(reader.name), id: action })));
    const previews = await previewContentByReader({ org_id: org, role }, pairs);
    for (const reader of alike) {
      const then = await answers(reference.actionContentVisibleSql(role, optionsOf(reader)));
      const expected = new Set(pairs.filter((p) => p.reader_id === id(reader.name) && then.get(p.id) === true).map((p) => p.id));
      assert.deepEqual(previews.get(id(reader.name)), expected, `preview pairs for ${reader.name}`);
      const alone = await db.transaction((tx) => readActionContentAnswers(tx, { id: id(reader.name), org_id: org, role }, ids), ONE_SNAPSHOT);
      const [one, all] = [new Map([...alone].map(([action, answer]) => [action, answer.visible])), new Map(ids.map((action) => [action, together.get(id(reader.name))!.has(action)]))];
      assert.deepEqual([differing(one, then).slice(0, 3), differing(all, then).slice(0, 3)], [[], []], reader.name);
      decided += [...one].filter(([action, visible]) => visible && actions.find((row) => row.id === action)!.approval_status === 'pending').length;
    }
  }
  assert.ok(decided > 100, `${decided} pending ones are told`);
  assert.deepEqual(await contentVisibleByReader({ org_id: org, role: 'member' }, [id('ann')], []), new Map([[id('ann'), new Set()]]));
});

test('every reader sees the same actions as before', { skip }, async () => {
  for (const reader of readers) {
    const rule = (visible: typeof visibleModuleActionSql) => sql`${visibleCaptureActionSql({ id: id(reader.name), org_id: org })} AND ${visible(reader.role, optionsOf(reader))}`;
    const [then, now] = await Promise.all([answers(rule(reference.visibleModuleActionSql)), answers(rule(visibleModuleActionSql))]);
    assert.deepEqual(differing(now, then).slice(0, 3), [], reader.name);
    // The lists ask this shorter rule first: it may let more through, never less.
    const first = moduleActionCandidateSql(reader.role, optionsOf(reader));
    if (!first) continue;
    const candidates = await answers(first);
    assert.deepEqual([...now].filter(([action, seen]) => seen === true && candidates.get(action) !== true), [], `${reader.name}: the shorter rule`);
    if (reader.role === 'guest') assert.ok([...candidates.values()].some((answer) => answer !== true), 'it leaves some out');
  }
});

test('a list that hands on who reads the content gets the facts that a read of its own gives', { skip }, async () => {
  let named = 0;
  for (const [n, reader] of readers.entries()) {
    const viewer = { id: id(reader.name), org_id: org, role: reader.role };
    const some = Array.from({ length: 40 }, (_, at) => String(actions[(n * 97 + at * 53) % actions.length]!.id));
    const handed = await db.transaction((tx) => readActionContentAnswers(tx, viewer, some), ONE_SNAPSHOT);
    const [own, given] = [await approvalReviewFacts(viewer, some), await approvalReviewFacts(viewer, some, handed)];
    assert.deepEqual(given, own, reader.name);
    named += [...own.values()].filter((facts) => facts.target).length;
  }
  assert.ok(named > 20, `${named} name what they are about`);
});

test('with the checks of some actions only, the rules answer as before on those and never show another', { skip }, async () => {
  const visible = (reader: Reader, scope?: ActionRuleScope) => sql`${visibleCaptureActionSql({ id: id(reader.name), org_id: org })} AND ${visibleModuleActionSql(reader.role, optionsOf(reader), scope)}`;
  const then = new Map<string, Record<'content' | 'visible', Map<string, boolean | null>>>();
  for (const reader of readers) {
    const [content, seen] = await Promise.all([answers(reference.actionContentVisibleSql(reader.role, optionsOf(reader))), answers(visible(reader))]);
    then.set(reader.name, { content, visible: seen });
  }
  const names = (row: Action, key: string) => COLUMNS.some((column) => key in Object((row[column] ?? {}) as object));
  const plain = (row: Action) => !Object.keys(targets).some((key) => names(row, key)) && !names(row, 'space_name') && !names(row, 'wiki_proposal_target') && !names(row, '_approval_guard');
  const of = (...employees: Array<string | null>) => (row: Action) => employees.map((name) => name && id(name)).includes(row.agent_employee_id as string | null) && row.source !== 'defty_capture';
  const sets: Array<[string, (row: Action) => boolean]> = [
    ['Defty', of(null, 'deft')], ['Defty with no target', (row) => of(null, 'deft')(row) && plain(row)], ['Defty with no room', (row) => of(null, 'deft')(row) && !row.conversation_id && !row.message_id && !('source_message_id' in (row.params as object))],
    ['a working agent', of('bot')], ['an agent without events', (row) => of('bot')(row) && !row.channel_event_id], ['stopped agents', of('paused', 'gone', 'unhealthy', 'posting')], ['ownerless', of('ownerless')], ['personal agents', of('mine', 'theirs')],
    ['captures', (row) => row.source === 'defty_capture'], ['module writes', (row) => String(row.action).startsWith('module_')], ['no module writes', (row) => !String(row.action).startsWith('module_') && of('bot')(row)], ['plans', (row) => Boolean(row.plan_id)],
    ...[...Object.keys(targets), 'space_name', 'wiki_proposal_target', '_approval_guard'].map((key): [string, (row: Action) => boolean] => [key, (row) => names(row, key)]),
    ...Array.from({ length: 12 }, (_, n): [string, (row: Action) => boolean] => {
      const some = new Set(Array.from({ length: 1 + n % 8 }, () => pick(actions).id));
      return [`some ${n}`, (row) => some.has(row.id)];
    }),
  ];
  const seen = { shown: 0, closed: 0 };
  const parts = new Map<string, Set<boolean>>();
  for (const [n, [name, belongs]] of sets.entries()) {
    const chosen = new Set(actions.filter(belongs).map((row) => row.id));
    assert.ok(chosen.size > 0, name);
    for (const reader of [readers[n % readers.length]!, readers[(n * 3 + 1) % readers.length]!]) {
      await db.transaction(async (tx) => {
        const scope = await readActionRuleScope(tx, sql`FROM agent_actions WHERE agent_actions.id = ANY(ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify([...chosen])}::jsonb)))`);
        assert.ok(scope);
        if (name === 'Defty with no target') {
          const long = (rule: SQL) => new PgDialect().sqlToQuery(rule).sql.length;
          assert.ok(long(visible(reader, scope)) * 4 < long(visible(reader)), 'who sees them is a quarter of the whole rule at most');
          assert.ok(long(actionContentVisibleSql(reader.role, optionsOf(reader), scope)) * 2 < long(actionContentVisibleSql(reader.role, optionsOf(reader))), 'and who reads them half of it');
        }
        const flags = { ...scope.gate, events: !scope.gate.noChannelEvents, defty: scope.defty, deftyRooms: scope.deftyRooms, plans: scope.plans, restricted: scope.restricted, moduleWrites: scope.moduleWrites, knowledge: scope.knowledge };
        for (const [flag, on] of Object.entries(flags)) if (flag !== 'noChannelEvents') parts.set(flag, (parts.get(flag) ?? new Set()).add(on === true));
        const { rows } = await tx.execute(sql`SELECT agent_actions.id, (${actionContentVisibleSql(reader.role, optionsOf(reader), scope)}) AS content, COALESCE((${visible(reader, scope)}), false) AS visible
          FROM agent_actions WHERE agent_actions.org_id = ${org}`);
        for (const row of rows as Array<{ id: string; content: boolean; visible: boolean }>) for (const rule of ['content', 'visible'] as const) {
          const whole = then.get(reader.name)![rule].get(row.id) === true;
          if (chosen.has(row.id)) assert.equal(row[rule], whole, `${rule} of ${row.id} in "${name}" for ${reader.name}`);
          else if (row[rule]) assert.ok(whole, `${rule} of ${row.id}, outside "${name}", for ${reader.name}`);
          if (chosen.has(row.id) && whole) seen.shown += 1;
          if (whole && !row[rule]) seen.closed += 1;
        }
      }, ONE_SNAPSHOT);
    }
  }
  assert.ok(seen.shown > 1000 && seen.closed > 1000, JSON.stringify(seen));
  for (const [flag, values] of parts) assert.equal(values.size, 2, `${flag} is read both ways`);
  await db.transaction(async (tx) => assert.equal(await readActionRuleScope(tx, sql`FROM agent_actions WHERE agent_actions.id = 'nobody'`), null));
});

test('documents are looked up by the ids an action names, and room names are read only for a name', { skip }, async () => {
  type Node = Record<string, unknown> & { Plans?: Node[] };
  const nodes = async (where: SQL) => {
    const query = new PgDialect().sqlToQuery(sql`SELECT ${actionContentVisibleSql('admin', { userId: id('admin'), orgId: org })} FROM agent_actions WHERE agent_actions.org_id = ${org} AND ${where}`);
    const plan = (await q(`EXPLAIN (ANALYZE, FORMAT JSON) ${query.sql}`, query.params)).rows[0]['QUERY PLAN'][0].Plan as Node;
    const found: Node[] = [];
    const walk = (node: Node): void => { found.push(node); for (const child of node.Plans ?? []) walk(child); };
    walk(plan);
    return found;
  };
  const ran = (list: Node[], alias: string) => list.filter((node) => node.Alias === alias).reduce((sum, node) => sum + Number(node['Actual Loops']), 0);
  await q('SET enable_seqscan = off');
  try {
    const all = await nodes(sql`true`);
    assert.match(all.filter((node) => node.Alias === 'action_target_document').map((node) => String(node['Index Cond'] ?? node['Recheck Cond'] ?? '')).join(' '), /\bid = ANY/);
    assert.ok(ran(all, 'action_named_space') > 0);
    const unnamed = await nodes(sql`agent_actions.params->>'space_name' IS NULL`);
    assert.ok(ran(unnamed, 'action_target_space') > 0);
    assert.equal(ran(unnamed, 'action_named_space'), 0);
    assert.equal(unnamed.filter((node) => node.Alias === 'action_target_space' && String(node.Filter).includes('strpos')).length, 0);
  } finally {
    await q('RESET enable_seqscan');
  }
});
