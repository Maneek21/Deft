/**
 * Compares who sees what under two versions of the access rules: the rules of
 * an earlier commit and the rules in this working tree, asked about the same
 * rows for the same people. For a change that is to alter how a rule is
 * written and not what it answers.
 *
 *   cd apps/api
 *   DEFT_TEST_DATABASE_URL=postgres://.../deft_test pnpm exec tsx scripts/compare-access-answers.ts OLD_COMMIT
 *
 * OLD_COMMIT is any commit of this repository. Its `apps/api/src` is unpacked
 * beside the current one, into a folder of this run, `apps/api/.src-compared-*`
 * (ignored by git), and removed at the end. Both versions use the installed
 * packages and the schema of the working tree, so compare commits with the same
 * database schema.
 *
 * The database must be a disposable test database with the schema pushed
 * (test/fixtures/safe-test-database.ts decides; anything else is refused, and
 * outside CI so is the database DATABASE_URL already names). The script adds a
 * made-up workspace, the same one every time, and removes it at the end; what a
 * stopped run left in the database is removed at the next start, and its folder
 * can be deleted by hand. Two runs cannot share a database.
 *
 * Every rule is asked as each of the made-up people, old and new in one
 * statement. The script prints a line per rule (statements, rows compared,
 * rows the current version shows, rows that differ) and the sums. It exits
 * with 1 when a row differs, naming the first ones, when a rule shows nothing
 * or hides nothing (it then compared nothing worth knowing), when a rule cannot
 * be asked, and when both versions have the same source.
 *
 * A new rule goes into `rules()`, a new kind of row into `world()`.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { config as loadEnv } from 'dotenv';
import pg from 'pg';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

const api = join(dirname(fileURLToPath(import.meta.url)), '..');
const CONNECTIONS = 4;
const SEED = 174;

type Row = Record<string, unknown>;

// ─── The made-up workspace ───────────────────────────────────────────────

type Person = { name: string; id: string; role: string | null };

/** Every row of the made-up workspace, by table, in the order they are added. The same seed gives the same rows. */
function world() {
  let state = SEED;
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const chance = (part: number) => random() < part;
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
  const some = <T>(list: readonly T[], part: number) => list.filter(() => chance(part));
  const times = <T>(count: number, make: (at: number) => T) => Array.from({ length: count }, (_, at) => make(at));
  const hex = (length: number) => times(length, () => Math.floor(random() * 16).toString(16)).join('');
  const newId = () => `${hex(8)}-${hex(4)}-4${hex(3)}-8${hex(3)}-${hex(12)}`;
  /** Minute `at` of the workspace's life. */
  const time = (at: number) => new Date(Date.UTC(2026, 0, 5) + at * 60_000).toISOString();

  const tables = new Map<string, Row[]>();
  const add = (table: string, row: Row): string => {
    const id = (row.id as string | undefined) ?? newId();
    if (!tables.has(table)) tables.set(table, []);
    tables.get(table)!.push({ id, ...row });
    return id;
  };

  const org = newId();
  const otherOrg = newId();
  for (const [id, name] of [[org, 'Compared'], [otherOrg, 'Another']] as const) add('orgs', { id, name, slug: `compared-${id}`, ai_config: {} });

  // People: each role several times, with different seats and names on things; people who left; one who never joined; agents.
  const people: Person[] = [];
  const person = (name: string, role: string | null, active = true, kind = 'human', isAgent = kind !== 'human') => {
    const id = add('users', { email: `${name}-${org.slice(0, 8)}@example.test`, name, kind, is_agent: isAgent });
    if (role) add('org_members', { org_id: org, user_id: id, role, is_active: active });
    people.push({ name, id, role: active ? role : null });
    return id;
  };
  const owners = [person('owner', 'owner'), person('owner-2', 'owner')];
  const admins = times(3, (at) => person(`admin-${at + 1}`, 'admin'));
  const members = times(7, (at) => person(`member-${at + 1}`, 'member'));
  const guests = times(6, (at) => person(`guest-${at + 1}`, 'guest'));
  const removed = [person('removed-owner', 'owner', false), person('removed-admin', 'admin', false), person('removed-member', 'member', false), person('removed-guest', 'guest', false)];
  const outsiders = [person('never-joined', null), person('of-another-workspace', null)];
  // Humans whose accounts are marked as an agent's, one of them no longer a member; and an agent's account that is not marked and never joined.
  const marked = [person('marked-member', 'member', true, 'human', true), person('marked-guest', 'guest', true, 'human', true)];
  person('marked-removed', 'member', false, 'human', true);
  person('unmarked-agent', null, true, 'agent', false);
  add('org_members', { org_id: otherOrg, user_id: outsiders[1], role: 'owner' });
  add('org_members', { org_id: otherOrg, user_id: members[0], role: 'member' });
  add('org_members', { org_id: otherOrg, user_id: guests[0], role: 'admin' });
  const humans = [...owners, ...admins, ...members, ...guests, ...removed, ...outsiders, ...marked];
  const active = [...owners, ...admins, ...members, ...guests, ...marked];

  const teams = times(4, (at) => add('teams', { org_id: org, name: `team ${at}`, handle: `team-${at}`, is_archived: at === 3 }));
  for (const team of teams) for (const id of some(active, 0.3)) add('team_members', { org_id: org, team_id: team, user_id: id });

  // Rooms: every type, open and archived, with a third of the people in each. The first guest is in several, the second in none.
  const rooms = (['public', 'private', 'dm', 'group_dm', 'agent_conversation'] as const).flatMap((type) => times(type === 'public' || type === 'private' ? 8 : 3, (at) => ({
    id: add('spaces', { org_id: org, name: `${type} ${at}`, type, is_archived: at % 4 === 3, created_by: pick(owners) }), type, archived: at % 4 === 3,
  })));
  const otherRoom = add('spaces', { org_id: otherOrg, name: 'other', type: 'public', created_by: outsiders[1] });
  const openRooms = rooms.filter((room) => !room.archived);

  // Agents: active, paused, deleted, posting only, personal ones (used, paused, with an owner who left), limited to a team or to people, with the role of an admin, an owner or a guest, no longer or never a member, and Defty.
  const agent = (name: string, row: Row = {}, role: string | null = 'member', active = true) => {
    const user = person(name, role, active, name === 'defty' ? 'system' : 'agent');
    const id = add('agent_employees', { org_id: org, user_id: user, name, slug: name, role: 'custom', system_prompt: 'Made up.', trust_level: 'conservative', is_active: true, is_deleted: false,
      is_byoa: true, runtime_kind: 'custom_mcp', created_by: owners[0], heartbeat_overrides: {}, disabled_tools: [], space_ids: [], project_ids: [], ...row });
    return { id, user, name, owner: (row.created_by as string | undefined) ?? owners[0]! };
  };
  const personal = { heartbeat_overrides: { personal_agent: 'claude' }, runtime_kind: 'claude_code' };
  const agents = [
    agent('agent-active'),
    agent('agent-team', { heartbeat_overrides: { access_policy: { preset: 'team', allowed_team_ids: [teams[0], teams[3]], allowed_user_ids: [members[1]] } } }),
    agent('agent-people', { heartbeat_overrides: { access_policy: { preset: 'private', allowed_user_ids: [members[2], members[3], admins[0]] } } }),
    agent('agent-paused', { is_active: false }),
    agent('agent-deleted', { is_active: false, is_deleted: true }),
    agent('agent-posting-only', { disabled_tools: ['deft:post-messages-only'], space_ids: some(rooms, 0.4).map((room) => room.id) }),
    agent('agent-personal', { ...personal, created_by: members[1] }),
    agent('agent-personal-paused', { ...personal, created_by: members[2], is_active: false }),
    agent('agent-personal-left', { ...personal, created_by: removed[2] }),
    agent('agent-admin', {}, 'admin'),
    agent('agent-owner', {}, 'owner'),
    agent('agent-guest', {}, 'guest'),
    agent('agent-left', {}, 'member', false),
    agent('agent-never-joined', {}, null),
  ];
  const defty = agent('defty', { slug: 'defty-system', runtime_kind: 'defty_system', is_byoa: false });
  const elsewhere = agent('agent-elsewhere', { org_id: otherOrg, created_by: outsiders[1] }, null);
  add('org_members', { org_id: otherOrg, user_id: elsewhere.user, role: 'member' });
  const everyone = people.map(({ id }) => id);
  // Whoever has a membership row, active or not: the database takes nobody else on a drive or a document.
  const joined = everyone.filter((id) => tables.get('org_members')!.some((row) => row.org_id === org && row.user_id === id));

  const seats = new Map<string, Set<string>>();
  for (const [at, room] of rooms.entries()) {
    const inside = new Set([
      ...some(everyone.filter((id) => id !== guests[1]), 0.33),
      ...(at % 2 ? [guests[0]!] : []), agents[0]!.user, ...(at % 2 ? [members[1]!, agents[6]!.user] : [members[2]!]),
    ]);
    seats.set(room.id, inside);
    for (const id of inside) add('space_members', { space_id: room.id, user_id: id });
  }
  add('space_members', { space_id: otherRoom, user_id: outsiders[1] });
  // In this workspace while it is put on drives and documents, then moved to the other one (fill): what it was given counts for nobody.
  const movedRoom = add('spaces', { org_id: org, name: 'moved', type: 'private', created_by: owners[0] });
  for (const [at, id] of everyone.entries()) if (at % 3 === 0) add('space_members', { space_id: movedRoom, user_id: id });

  type Message = { id: string; room: string; author: string; at: number };
  const messages: Message[] = [];
  let minute = 0;
  for (const room of rooms) for (const at of times(5, (n) => n)) {
    minute += 1;
    const author = pick([...seats.get(room.id)!].filter((id) => humans.includes(id)).concat(owners[0]!));
    messages.push({ room: room.id, author, at: minute,
      id: add('messages', { org_id: org, space_id: room.id, user_id: author, content: 'made up', is_deleted: at === 4, created_at: time(minute) }) });
  }
  const otherMessage = add('messages', { org_id: otherOrg, space_id: otherRoom, user_id: outsiders[1], content: 'made up' });
  const messageIds = [...messages.map(({ id }) => id), otherMessage, newId()];
  const roomIds = [...rooms.map(({ id }) => id), otherRoom, newId()];

  // Projects: linked to rooms or to none, led by a guest, a member or nobody, one deleted, one of another workspace. The last has no task a guest may see.
  const projects = times(12, (at) => {
    const id = add('projects', { org_id: org, name: `project ${at}`, prefix: `CMP${at}`, lead_id: at === 1 ? guests[2] : at === 2 ? members[0] : at === 9 ? guests[0] : null, is_deleted: at === 10 });
    if (at % 3 === 0) for (const room of [pick(rooms), pick(openRooms)].filter((one, n, all) => all.indexOf(one) === n)) add('project_spaces', { project_id: id, space_id: room.id });
    return { id, prefix: `CMP${at}` };
  });
  const otherProject = add('projects', { org_id: otherOrg, name: 'other', prefix: 'CMP0', lead_id: guests[0] });
  // One with a prefix this workspace has too, and one with a prefix of its own.
  const ownPrefix = add('projects', { org_id: otherOrg, name: 'own prefix', prefix: 'OTH', lead_id: guests[0] });
  const projectIds = [...projects.map(({ id }) => id), otherProject, ownPrefix, newId()];

  // Tasks: open and restricted; naming somebody as creator, assignee, second assignee, named viewer, watcher or not at all; some deleted.
  const tasks = times(420, (at) => {
    const project = projects[at % 12]!;
    const quiet = project === projects[11];
    const restricted = chance(0.45);
    const metadata = { ...(restricted ? { visibility: 'restricted' } : {}), ...(chance(0.2) && !quiet ? { visible_user_ids: some(everyone, 0.08) } : {}) };
    const id = add('tasks', { org_id: org, project_id: project.id, number: at + 1, title: `task ${at}`, created_by: quiet ? owners[0] : pick(chance(0.7) ? [...owners, ...admins] : humans),
      assignee_id: chance(0.35) && !quiet ? pick(everyone) : null, metadata: chance(0.1) && !restricted ? null : metadata, is_deleted: chance(0.12), status: pick(['todo', 'in_progress', 'done']) });
    if (!quiet) {
      for (const user of some(everyone, 0.02)) add('task_assignees', { task_id: id, user_id: user });
      // Guests watch more: watching opens a restricted task to a member and not to a guest.
      for (const user of everyone.filter((one) => chance(guests.includes(one) ? 0.25 : 0.03))) add('task_watchers', { task_id: id, user_id: user });
    }
    return { id, key: `${project.prefix}-${at + 1}`, title: `task ${at}`, project: project.id };
  });
  for (const task of tasks.slice(0, 60)) add('tasks', { org_id: org, project_id: task.project, number: 1000 + tasks.indexOf(task), title: 'part', created_by: pick(humans), parent_task_id: task.id, metadata: {} });
  const otherTask = add('tasks', { org_id: otherOrg, project_id: otherProject, number: 1, title: 'other', created_by: outsiders[1], metadata: {} });
  const ownPrefixTask = add('tasks', { org_id: otherOrg, project_id: ownPrefix, number: 1, title: 'other', created_by: outsiders[1], metadata: {} });
  const taskIds = [...tasks.map(({ id }) => id), otherTask, ownPrefixTask, newId()];
  const namedTasks = [...tasks, { id: ownPrefixTask, key: 'OTH-1' }];
  const comments = times(200, () => add('task_comments', { org_id: org, task_id: pick(tasks).id, user_id: pick(humans), content: 'made up', is_deleted: chance(0.1) }));

  // Sign-offs in every state; one that waits asks about the text as it is, or as it was before a change.
  const signOffs = tasks.slice(0, 260).map((task, at) => {
    const status = (['waiting', 'signed_off', 'changes_wanted', 'taken_back', 'replaced'] as const)[at % 5]!;
    return add('task_sign_offs', { org_id: org, task_id: task.id, asked_by: pick(owners), person_id: pick(active), status, comment: status === 'changes_wanted' ? 'made up' : null,
      closed_at: status === 'waiting' ? null : time(at), version: { textOf: task.title, changed: at % 3 === 0 } });
  });
  const updates = projects.flatMap((project) => times(5, (at) => add('project_updates', { org_id: org, project_id: project.id, author_id: pick(owners), health: 'on_track', note: 'made up',
    ...(at === 4 ? { deleted_at: time(at), deleted_by: owners[0] } : {}) })));

  // Drives: open at each role, closed, personal, frozen and deleted, with people and chats on the drive, its folders and its documents.
  const role = (highest: 'full' | 'edit') => pick(highest === 'full' ? ['full', 'edit', 'comment', 'view'] as const : ['edit', 'comment', 'view'] as const);
  const documents: string[] = [];
  const linkRooms = [...rooms];
  const drives = times(11, (at) => {
    const kind = at < 4 ? 'open' : at === 8 ? 'personal' : 'private';
    const id = add('drives', { org_id: org, name: `drive ${at}`, kind, default_role: at < 4 ? (['view', 'comment', 'edit', 'view'] as const)[at] : null, owner_user_id: kind === 'personal' ? members[0] : null,
      frozen_at: at === 3 || at === 6 ? time(at) : null, is_deleted: at === 10, created_by: owners[0] });
    if (kind !== 'personal') {
      for (const user of some(joined, 0.12)) add('drive_members', { org_id: org, drive_id: id, principal_type: 'user', principal_id: user, role: role('full') });
      for (const room of some(rooms, 0.1)) add('drive_members', { org_id: org, drive_id: id, principal_type: 'space', principal_id: room.id, role: role('full') });
      if (at % 4 === 1) add('drive_members', { org_id: org, drive_id: id, principal_type: 'space', principal_id: movedRoom, role: 'full' });
    } else add('drive_members', { org_id: org, drive_id: id, principal_type: 'user', principal_id: members[0], role: 'full' });
    const folders: string[] = [];
    for (const n of times(3, (one) => one)) folders.push(add('doc_folders', { org_id: org, drive_id: id, parent_folder_id: n ? folders[n - 1] : null, name: `folder ${n}`, created_by: owners[0] }));
    if (linkRooms.length && kind !== 'personal') add('doc_folder_links', { org_id: org, drive_id: id, folder_id: pick(folders), principal_type: 'space', principal_id: linkRooms.shift()!.id, role: role('edit') });
    let parent: string | null = null;
    for (const n of times(24, (one) => one)) {
      const place: Row = n % 4 === 1 ? { folder_id: pick(folders) } : n % 4 === 2 && parent ? { parent_document_id: parent } : {};
      const document = add('documents', { org_id: org, drive_id: id, title: 'document', content_json: { type: 'doc', content: [] }, content_text: '', size_bytes: 0, created_by: pick(owners), is_deleted: chance(0.1), ...place });
      if (n % 4 === 1) parent = document;
      documents.push(document);
      for (const user of some(joined, 0.04)) add('document_shares', { org_id: org, document_id: document, principal_type: 'user', principal_id: user, role: role('edit'), shared_by: owners[0] });
      for (const room of some(rooms, 0.03)) add('document_shares', { org_id: org, document_id: document, principal_type: 'space', principal_id: room.id, role: role('edit'), shared_by: owners[0] });
      if (n % 6 === 5) add('document_shares', { org_id: org, document_id: document, principal_type: 'space', principal_id: movedRoom, role: 'edit', shared_by: owners[0] });
    }
    return id;
  });
  const documentIds = [...documents, newId()];
  const threads = times(150, () => add('document_comments', { org_id: org, document_id: pick(documents), body_json: {}, body_text: 'made up', author_user_id: pick(members), is_deleted: chance(0.1) }));
  const requests = documents.filter((_, at) => at % 2 === 0).map((document, at) => ({ document, id: add('document_access_requests', { org_id: org, document_id: document, requester_user_id: pick(active), role_requested: pick(['view', 'edit']),
    status: at % 3 ? 'pending' : 'granted', decided_by: at % 3 ? null : owners[0], decided_at: at % 3 ? null : time(at) }) }));

  const pages = times(60, (at) => {
    const scope = (['org', 'space', 'user'] as const)[at % 3]!;
    const slug = `compared-page-${at}`;
    return { slug, id: add('wiki_pages', { org_id: org, scope, slug, title: slug, content: 'made up', type: 'concept', space_id: scope === 'space' ? pick(rooms).id : null, user_id: pick(humans),
      origin_space_id: chance(0.4) ? pick(rooms).id : null, is_deleted: chance(0.1), created_via: pick([null, 'manual', 'agent']) }) };
  });
  const meetings = times(60, () => add('events', { org_id: org, source: 'native', event_type: 'meeting', title: 'made up', timestamp: time(0), user_id: pick(active),
    metadata: { attendees: some(people, 0.25).map(({ name }) => ({ email: `${name}-${org.slice(0, 8)}@example.test` })) } }));

  // Plans made in a room, in none, by the API, and from a message.
  const plans = times(90, (at) => add('agent_plans', { org_id: org, user_id: pick(humans), title: 'plan', steps: [], status: 'executing', current_step: 0,
    conversation_id: at % 3 === 0 ? pick(roomIds.slice(0, -2)) : null, context: at % 3 === 1 ? { source_message_id: pick(messageIds) } : at % 6 === 2 ? { created_via: 'api' } : {} }));

  // What agents were told, and their proposals: on a delivery, on the result of an earlier approval (several steps deep), on a message, on nothing.
  const actions: string[] = [];
  const action = (row: Row, at = minute): string => {
    const id = add('agent_actions', { org_id: org, action: 'create_task', params: {}, approval_tier: 'quick', approval_status: pick(['pending', 'pending', 'pending', 'approved', 'rejected', 'expired']),
      source: 'mcp', created_at: time(at), ...row });
    actions.push(id);
    if (chance(0.35)) for (const user of some(everyone, 0.07)) add('agent_action_approvers', { org_id: org, action_id: id, user_id: user, decision: pick(['pending', 'pending', 'approved']) });
    return id;
  };
  for (const [at, one] of agents.entries()) {
    const told = (row: Row): string => add('agent_channel_events', { org_id: org, agent_employee_id: one.id, idempotency_key: newId(), created_at: time(minute), ...row });
    const ask = (event: string, when: number, extra: Row = {}, steps = pick([0, 1, 3])): void => {
      const from = pick([one.user, pick(active), pick(removed)]);
      action({ agent_employee_id: one.id, user_id: from, channel_event_id: event, action: pick(['create_task', 'post_message', 'edit_document', 'external_decision']), ...extra }, when);
      // Two of three deliveries also have a chain: an approved proposal, its result, the next proposal.
      let origin = event;
      for (let step = 0; step < steps; step += 1) {
        const approved = action({ agent_employee_id: one.id, user_id: from, channel_event_id: origin, approval_status: 'approved', executed_at: chance(0.5) ? time(when) : null }, when);
        origin = told({ kind: 'approval.resolved', idempotency_key: `approval.resolved:${approved}:approved` });
        action({ agent_employee_id: one.id, user_id: from, channel_event_id: origin }, when);
      }
    };
    for (const message of messages.filter((_, n) => (n + at) % 10 === 0)) {
      ask(told({ kind: 'message.created', source_kind: 'message', source_id: message.id, space_id: message.room, actor_user_id: message.author, payload: { author_role: 'member' },
        idempotency_key: `message:${message.id}:employee:${one.id}`, created_at: time(message.at) }), message.at);
      if (chance(0.5)) action({ agent_employee_id: one.id, user_id: one.user, message_id: message.id, source: pick(['mcp', 'external_decision']) }, message.at);
      if (chance(0.5)) action({ agent_employee_id: one.id, user_id: one.user, action: 'trigger_dispatch', source: 'trigger', params: { trigger_kind: 'event:task-extract', trigger_payload: { message_id: message.id } } }, message.at);
    }
    // On the result of an approval that had no delivery itself: one from a message, one from nothing.
    for (const from of [...times(4, () => ({ message_id: pick(messages).id })), ...times(4, () => ({}))]) {
      const asker = pick([one.user, ...active]);
      const decided = action({ agent_employee_id: one.id, user_id: asker, approval_status: 'approved', ...from });
      action({ agent_employee_id: one.id, user_id: asker, channel_event_id: told({ kind: 'approval.resolved', idempotency_key: `approval.resolved:${decided}:approved` }) });
    }
    for (let n = 0; n < 6; n += 1) {
      const task = pick(tasks);
      const event = told({ kind: pick(['task.assigned', 'task.assigned', 'task.commented', 'task.status_changed']), source_kind: 'task', source_id: task.id, actor_user_id: pick(active) });
      ask(event, minute + 1, n % 4 === 0 ? { action: 'task_assigned' } : { params: { task_id: task.id } });
      ask(told({ kind: 'document.commented', source_kind: 'document_comment', source_id: pick(threads), actor_user_id: pick(active) }), minute + 1);
    }
    for (const room of some(rooms, 0.5)) told({ kind: 'webhook', space_id: room.id });
    // A delivery that names nothing, so that only the length of the chain decides: the walk stops after 16 steps (agent-channel-authority.ts),
    // and a chain of 18 has every length up to it. For one agent only: each step costs time in every rule.
    if (at === 0) ask(told({ kind: 'webhook' }), minute + 1, {}, 18);
    for (let n = 0; n < 8; n += 1) action({ agent_employee_id: one.id, user_id: pick([one.user, pick(humans)]), params: chance(0.3) ? { task_id: pick(tasks).id, requested_by_agent: true } : {} });
  }
  // On a delivery of another agent, of another workspace, or of none; directly, and as the origin of an approval whose result was delivered.
  const strange = (agentId: string, org_id: string) => add('agent_channel_events', { org_id, agent_employee_id: agentId, kind: 'webhook', idempotency_key: newId(), created_at: time(minute) });
  for (let n = 0; n < 3; n += 1) action({ agent_employee_id: elsewhere.id, user_id: pick(active), channel_event_id: strange(elsewhere.id, otherOrg) });
  for (const [at, one] of agents.entries()) {
    for (const event of [strange(agents[(at + 1) % agents.length]!.id, org), strange(one.id, otherOrg), newId()]) {
      const from = { agent_employee_id: one.id, user_id: pick(active) };
      action({ ...from, channel_event_id: event });
      const approved = action({ ...from, channel_event_id: event, approval_status: 'approved' });
      action({ ...from, channel_event_id: add('agent_channel_events', { org_id: org, agent_employee_id: one.id, kind: 'approval.resolved', idempotency_key: `approval.resolved:${approved}:approved`, created_at: time(minute) }) });
    }
  }
  // Defty's own: from a room, a message, a plan or nowhere; and captures, some with more than one message.
  for (let n = 0; n < 260; n += 1) {
    const place = pick(messages);
    action({ agent_employee_id: chance(0.2) ? defty.id : null, user_id: pick(humans), source: pick(['mention', 'chat', null]), action: pick(['create_task', 'module_record_create', 'post_message']),
      ...([{ message_id: place.id }, { conversation_id: place.room }, { params: { source_message_id: place.id } }, {}, { plan_id: pick(plans) }][n % 5]!) });
  }
  for (let n = 0; n < 110; n += 1) {
    const place = pick(messages);
    const near = messages.filter(({ room }) => room === place.room);
    action({ user_id: pick(humans), source: 'defty_capture', params: { source_user_id: pick(active), ...(n % 5 ? { source_space_id: place.room } : {}), ...(n % 10 ? { source_message_id: place.id } : {}),
      metadata: n % 3 ? { batch_message_ids: [place.id, pick(n % 9 ? near : messages).id] } : {} } });
  }
  const actionIds = [...actions, newId()];

  // Mentions of every person in messages, tasks, comments, pages and documents, one of them replaced by a newer one.
  const sources: Array<[string, string]> = [
    ...some(messages, 0.12).map(({ id }): [string, string] => ['message', id]), ...some(tasks, 0.06).map(({ id }): [string, string] => ['task', id]),
    ...some(comments, 0.12).map((id): [string, string] => ['task_comment', id]), ...some(pages, 0.2).map(({ id }): [string, string] => ['wiki_page', id]),
    ...some(documents, 0.03).map((id): [string, string] => ['document', id]),
  ];
  const deliveries: string[] = [];
  for (const [at, [source_kind, source_id]] of sources.entries()) {
    const source = add('native_reference_states', { org_id: org, source_kind, source_id, content_hash: 'h', is_deleted: at % 13 === 12,
      current_refs: everyone.filter((_, n) => (n + at) % 11).map((id) => ({ resource_type: 'person', resource_id: id })) });
    for (const id of everyone) {
      deliveries.push(add('native_mention_deliveries', { org_id: org, source_state_id: source, publication_revision: 1, recipient_user_id: id, actor_user_id: owners[0], status: 'delivered' }));
      if (at % 10 === 9) add('native_mention_deliveries', { org_id: org, source_state_id: source, publication_revision: 2, recipient_user_id: id, actor_user_id: owners[0], status: 'delivered' });
    }
  }
  for (const [source_kind, list] of [['task', tasks.map(({ id }) => id)], ['task_comment', comments], ['message', messageIds.slice(0, -2)], ['wiki_page', pages.map(({ id }) => id)], ['document', documents]] as const) {
    for (const source_id of list) if (!sources.some(([, id]) => id === source_id)) add('native_reference_states', { org_id: org, source_kind, source_id, content_hash: 'h', current_refs: [] });
  }

  // What a notice can name: nothing, a room, a message, a task (by id, by key, in a list), a project, an update, a document, a drive, a request, a sign-off, a page, a mention, the leaders.
  const link = (task: { id: string; key: string }) => pick([`/tasks?task=${task.key}`, `/tasks?view=board&task=${task.id}`, `/tasks?task=${task.key.toLowerCase().replaceAll('-', '%2D')}`]);
  const naming: Array<() => { metadata?: Row | null; link?: string }> = [
    () => ({ metadata: pick([null, {}]) }),
    () => ({ metadata: { space_id: pick(roomIds) } }),
    () => ({ metadata: { message_id: pick(messageIds), ...(chance(0.5) ? { space_id: pick(roomIds) } : {}) } }),
    () => ({ link: `/chat?space=${pick(roomIds)}${chance(0.5) ? `&message=${pick(messageIds)}` : ''}` }),
    () => ({ metadata: { task_id: pick(taskIds) } }),
    () => ({ metadata: { blocking_task_id: pick(taskIds), task_ids: some(taskIds, 0.005) } }),
    () => ({ metadata: { blocking_deps: [pick(taskIds)] }, link: link(pick(tasks)) }),
    () => ({ metadata: {}, link: link(chance(0.1) ? namedTasks[namedTasks.length - 1]! : pick(tasks)) }),
    () => ({ metadata: { project_id: pick(projectIds) } }),
    () => ({ metadata: { project_id: pick(projectIds), project_update_id: pick(updates) } }),
    () => ({ metadata: { task_id: pick(taskIds), projectId: pick(projectIds), project_update_id: pick(updates) } }),
    () => ({ link: `/tasks?project=${pick(projectIds)}` }),
    () => ({ metadata: { document_id: pick(documentIds), ...(chance(0.3) ? { drive_id: pick(drives) } : {}) } }),
    () => ({ metadata: { drive_id: pick(drives) } }),
    () => { const request = pick(requests); return { metadata: { subtype: 'access_request', document_id: request.document, access_request_id: request.id } }; },
    () => ({ metadata: { sign_off_id: pick(signOffs), ...(chance(0.5) ? { task_id: pick(taskIds) } : {}) } }),
    () => ({ metadata: chance(0.5) ? { wiki_page_id: pick(pages).id } : {}, link: `/knowledge?slug=${pick(pages).slug}` }),
    () => ({ metadata: { native_mention_delivery_id: pick(deliveries), ...(chance(0.3) ? { task_id: pick(taskIds) } : {}) } }),
    () => ({ metadata: pick<Row>([{ type: 'manager_pulse' }, { type: 'burnout_alert' }, { digest_full: 'made up' }]) }),
  ];
  const noticeTypes = ['task', 'task_assigned', 'task_updated', 'agent_suggestion', 'mention', 'message', 'reminder', 'huddle_started', 'system', 'blocked', 'cross_reference', 'workload_imbalance',
    'wiki_update', 'skill_update_available', 'document_shared', 'document_comment', 'document_mention', 'document_suggestion', 'document_access_request', 'document_suggestion_expired'];
  for (const type of noticeTypes) for (const names of naming) for (let n = 0; n < 3; n += 1) {
    const { metadata = {}, link: to = null } = names();
    add('notifications', { org_id: org, user_id: pick(everyone), type, title: 'made up', metadata, link: to });
  }

  // Inbox items of every source type, half of them made from a notice.
  const sourceOf: Record<string, () => string> = {
    task: () => pick(taskIds), task_sign_off: () => pick(signOffs), calendar: () => pick(meetings), native_mention: () => pick(deliveries), document: () => pick(documentIds),
    document_access_request: () => pick(requests).id, message: () => pick(messageIds), space: () => pick(roomIds), agent_action: () => pick(actionIds),
  };
  const sourceTypes = ['agent', 'agent_action', 'agent_channel_event', 'app_integration_source', 'app_run', 'calendar', 'cross_reference', 'document', 'document_access_request', 'message',
    'native_mention', 'note', 'notification', 'space', 'task', 'task_sign_off', 'wiki_page'];
  const item = (source_type: string, user_id: string, source_id: string, fromNotice: boolean) => {
    const named = fromNotice ? pick(naming)() : {};
    add('attention_items', { org_id: org, user_id, lane: 'updates', dedupe_key: newId(), source_type, source_id, title: 'made up', link: named.link ?? null,
      kind: source_type === 'calendar' ? pick(['event_invite', 'event_replies', 'reminder']) : pick(['mention', 'test', 'wiki_update', 'document_access_request']),
      metadata: { ...named.metadata, ...(fromNotice ? { legacy_notification_id: newId() } : {}), ...(source_type === 'agent_channel_event' ? { task_id: pick(taskIds) } : {}) } });
  };
  for (const type of sourceTypes) for (let n = 0; n < (type === 'agent_action' ? 240 : 100); n += 1) item(type, pick(everyone), (sourceOf[type] ?? newId)(), type === 'agent_action' ? n % 6 === 0 : n % 2 === 0);
  // Each person's own mentions, drawn, because a fixed step would always meet the same people.
  for (const delivery of some(tables.get('native_mention_deliveries')!, 0.25)) item('native_mention', delivery.recipient_user_id as string, delivery.id as string, false);

  // Captures that name no room, with evidence in an open public room: cited alone, or beside a message of a private room. Only the evidence then hides them
  // from a guest or a person who left, who has no seat in the public room. Added last, so that every row drawn above stays the same.
  const firstOf = (room: string) => messages.find((message) => message.room === room)!.id;
  const openPrivate = openRooms.filter(({ type }) => type === 'private');
  for (const [at, { id }] of openRooms.filter(({ type }) => type === 'public').entries()) for (const cited of [{}, { source_message_id: firstOf(openPrivate[at % openPrivate.length]!.id) }]) {
    action({ user_id: owners[0], source: 'defty_capture', params: { source_user_id: owners[0], ...cited, metadata: { batch_message_ids: [firstOf(id)] } } });
  }

  return { org, otherOrg, movedRoom, people, tables };
}

type World = ReturnType<typeof world>;

/** The tables in the order they are filled; emptied in reverse. */
const TABLES = ['orgs', 'users', 'org_members', 'agent_employees', 'teams', 'team_members', 'spaces', 'space_members', 'messages', 'projects', 'project_spaces', 'tasks', 'task_assignees', 'task_watchers',
  'task_comments', 'task_sign_offs', 'project_updates', 'drives', 'drive_members', 'doc_folders', 'doc_folder_links', 'documents', 'document_shares', 'document_comments', 'document_access_requests',
  'wiki_pages', 'events', 'agent_plans', 'agent_channel_events', 'agent_actions', 'agent_action_approvers', 'native_reference_states', 'native_mention_deliveries', 'notifications', 'attention_items'];

async function fill(client: pg.Client, { org, otherOrg, movedRoom, tables }: World): Promise<number> {
  const unknown = [...tables.keys()].filter((table) => !TABLES.includes(table));
  if (unknown.length) throw new Error(`Add to TABLES: ${unknown.join(', ')}`);
  let count = 0;
  await client.query('BEGIN');
  for (const table of TABLES) {
    // Rows with the same columns go in together, in the order they were made; a column not named keeps its default.
    const batches = new Map<string, Row[]>();
    for (const row of tables.get(table) ?? []) {
      const columns = Object.keys(row).join(',');
      if (!batches.has(columns)) batches.set(columns, []);
      batches.get(columns)!.push(row);
    }
    if (table === 'documents' || table === 'doc_folders') await client.query('SET CONSTRAINTS ALL DEFERRED');
    for (const [columns, rows] of batches) {
      // The text a sign-off asks about is stored as its hash (lib/task-sign-off-sql.ts).
      const values = table !== 'task_sign_offs' ? columns : columns.replace(/\bversion\b/, `encode(sha256(convert_to(jsonb_build_array(
        (r.version::jsonb->>'textOf') || CASE WHEN r.version::jsonb->'changed' = 'true' THEN ' before' ELSE '' END, '')::text, 'UTF8')), 'hex')`);
      await client.query(`INSERT INTO ${table}(${columns}) SELECT ${values} FROM jsonb_populate_recordset(NULL::${table}, $1::jsonb) r`, [JSON.stringify(rows)]);
      count += rows.length;
    }
  }
  await client.query(`UPDATE users SET agent_employee_id = e.id FROM agent_employees e WHERE e.user_id = users.id AND e.org_id IN ($1, $2)`, [org, otherOrg]);
  await client.query('UPDATE spaces SET org_id = $2 WHERE id = $1', [movedRoom, otherOrg]);
  await client.query('COMMIT');
  // The planner chooses as on a database in use.
  for (const table of TABLES) await client.query(`ANALYZE ${table}`);
  return count;
}

/** The rows of the made-up workspaces in a table with no org_id. */
const WITHOUT_ORG: Record<string, string> = {
  orgs: 'id = ANY($1::text[])',
  users: "email LIKE '%-' || left(($1::text[])[1], 8) || '@example.test'",
  space_members: 'space_id IN (SELECT id FROM spaces WHERE org_id = ANY($1::text[]))',
  project_spaces: 'project_id IN (SELECT id FROM projects WHERE org_id = ANY($1::text[]))',
  task_assignees: 'task_id IN (SELECT id FROM tasks WHERE org_id = ANY($1::text[]))',
  task_watchers: 'task_id IN (SELECT id FROM tasks WHERE org_id = ANY($1::text[]))',
};

/** Removes the made-up workspaces by their ids, which every version of `world()` starts with: also what a stopped run of another version left. */
async function empty(client: pg.Client, { tables }: World): Promise<void> {
  const orgs = [tables.get('orgs')!.map((row) => row.id)];
  await client.query('BEGIN');
  await client.query('SET CONSTRAINTS ALL DEFERRED');
  await client.query(`UPDATE users SET agent_employee_id = NULL WHERE ${WITHOUT_ORG.users}`, orgs);
  for (const table of [...TABLES].reverse()) await client.query(`DELETE FROM ${table} WHERE ${WITHOUT_ORG[table] ?? 'org_id = ANY($1::text[])'}`, orgs);
  await client.query('COMMIT');
}

// ─── The rules ───────────────────────────────────────────────────────────

/** The modules whose rules are compared, from one of the two versions. */
async function load(source: string) {
  const from = <T>(file: string) => import(pathToFileURL(join(source, 'lib', file)).href) as Promise<T>;
  return {
    ...await from<typeof import('../src/lib/attention.js')>('attention.ts'),
    ...await from<typeof import('../src/lib/agent-action-requester.js')>('agent-action-requester.ts'),
    ...await from<typeof import('../src/lib/agent-action-review-gate.js')>('agent-action-review-gate.ts'),
    ...await from<typeof import('../src/lib/agent-action-visibility.js')>('agent-action-visibility.ts'),
    ...await from<typeof import('../src/lib/agent-channel-authority.js')>('agent-channel-authority.ts'),
    ...await from<typeof import('../src/lib/document-access-sql.js')>('document-access-sql.ts'),
    ...await from<typeof import('../src/lib/module-action-visibility.js')>('module-action-visibility.ts'),
    ...await from<typeof import('../src/lib/native-mention-visibility.js')>('native-mention-visibility.ts'),
    ...await from<typeof import('../src/lib/plan-room-access.js')>('plan-room-access.ts'),
    ...await from<typeof import('../src/lib/project-visibility.js')>('project-visibility.ts'),
    ...await from<typeof import('../src/lib/space-visibility.js')>('space-visibility.ts'),
    ...await from<typeof import('../src/lib/task-sign-off-sql.js')>('task-sign-off-sql.ts'),
    ...await from<typeof import('../src/lib/task-visibility.js')>('task-visibility.ts'),
  };
}
type Version = Awaited<ReturnType<typeof load>>;

type Rule = {
  name: string;
  /** The rows asked about, a FROM and a WHERE, and the column that names one. */
  from: SQL;
  key: SQL;
  ask: (version: Version, person: Person) => SQL;
  /** Asked as a condition of the statement that reads the rows, not as a value of each. */
  filter?: boolean;
};

function rules(org: string): Rule[] {
  const list: Rule[] = [];
  const over = (from: SQL, key: SQL) => (name: string, ask: Rule['ask'], filter = false) => { list.push({ name, from, key, ask, filter }); };
  const text = (value: string) => sql`${value}::text`;
  const roles = ['view', 'comment', 'edit', 'full'] as const;

  const items = over(sql`attention_items WHERE attention_items.org_id = ${org}`, sql`attention_items.id`);
  items('Inbox, all types', (v, { id }) => v.visibleAttentionCondition(id, 'all'));
  items('Inbox, all types, as filter', (v, { id }) => v.visibleAttentionCondition(id, 'all'), true);
  const kinds = { employeeActions: true, captures: true };
  for (const type of ['agent', 'agent_action', 'agent_channel_event', 'app_integration_source', 'app_run', 'calendar', 'cross_reference', 'document', 'document_access_request', 'message', 'native_mention',
    'note', 'notification', 'space', 'task', 'task_sign_off', 'wiki_page']) {
    over(sql`attention_items WHERE attention_items.org_id = ${org} AND attention_items.source_type = ${type}`, sql`attention_items.id`)(`Inbox, ${type}`, (v, { id }) => v.visibleAttentionCondition(id, [type]));
  }
  const approvals = over(sql`attention_items WHERE attention_items.org_id = ${org} AND attention_items.source_type = 'agent_action'`, sql`attention_items.id`);
  approvals('Inbox, approvals of Defty only', (v, { id }) => v.visibleAttentionCondition(id, { types: ['agent_action'], approvals: { employeeActions: false, captures: false } }));
  approvals('Inbox, approvals without deliveries', (v, { id }) => v.visibleAttentionCondition(id, { types: ['agent_action'], approvals: { ...kinds, noChannelEvents: true } }));

  const actions = over(sql`agent_actions WHERE agent_actions.org_id = ${org}`, sql`agent_actions.id`);
  const row = sql`agent_actions.org_id`;
  actions('review gate, as filter', (v, { id }) => v.currentRoleReviewableActionSql(id), true);
  actions('review gate, as value', (v, { id, role }) => v.reviewableActionSql({ id, org_id: org, role: role ?? undefined }));
  actions('review gate of a room', (v, { id }) => v.reviewsActionSql(id));
  actions('reviewer', (v, { id }) => v.actionReviewerSql(text(id)));
  actions('requester', (v, { id }) => sql`${v.actionRequesterIdSql()} = ${id}`);
  actions('review assignment', (v, { id }) => v.actionReviewAssignmentSql(id));
  actions('content of an action', (v, { id, role }) => v.actionContentVisibleSql(role ?? undefined, { userId: id, orgId: org }));
  actions('source of an action, review', (v, { id }) => v.visibleAgentActionSourceSql({ userId: text(id), purpose: 'review' }));
  actions('source of an action, work', (v, { id }) => v.visibleAgentActionSourceSql({ userId: text(id) }));
  actions('rooms of an action', (v, { id }) => v.sourceMessageRoomSql(id));
  actions('rooms of an action, history', (v, { id }) => v.sourceMessageRoomSql(id, 'history'));
  actions('capture', (v, { id }) => v.visibleCaptureActionSql({ id, org_id: row }));
  over(sql`agent_actions WHERE agent_actions.org_id = ${org} AND agent_actions.plan_id IS NOT NULL`, sql`agent_actions.id`)('plan of an action', (v, { id }) => v.actionPlanRoomsReadableSql(text(id)));
  actions('requester keeps the rooms, own actions', (v, { id }) => sql`(agent_actions.user_id = ${id} AND ${v.requesterKeepsSourceRoomsSql()})`);
  over(sql`agent_employees e WHERE e.org_id = ${org}`, sql`e.id`)('who may ask an agent', (v, { id }) => v.agentAccessAllowsSql({ orgId: sql`e.org_id`, ownerId: sql`e.created_by`, overrides: sql`e.heartbeat_overrides`,
    employeeId: sql`e.id`, runtimeKind: sql`e.runtime_kind` }, text(id)));

  const events = over(sql`agent_channel_events e WHERE e.org_id = ${org}`, sql`e.id`);
  events('delivery to an agent, review', (v, { id }) => v.currentAgentChannelEventAuthoritySql(sql`e.id`, text(id), 'review'));
  events('delivery to an agent, decided', (v, { id }) => v.currentAgentChannelEventAuthoritySql(sql`e.id`, text(id), 'review', sql`true`));
  events('delivery to an agent, work', (v, { id }) => v.currentAgentChannelEventAuthoritySql(sql`e.id`, text(id)));

  const notices = over(sql`notifications WHERE notifications.org_id = ${org}`, sql`notifications.id`);
  const metadata = sql`notifications.metadata`, noticeOrg = sql`notifications.org_id`, noticeLink = sql`notifications.link`;
  notices('notice', (v, { id }) => v.nativeNotificationAccessSql(id, metadata, noticeOrg));
  notices('notice, as filter', (v, { id }) => v.nativeNotificationAccessSql(id, metadata, noticeOrg), true);
  notices('notice of work only', (v, { id }) => v.nativeNotificationAccessSql(id, metadata, noticeOrg, noticeLink, sql`notifications.type`, { wiki: false, delivery: false, space: false, message: false, document: false,
    drive: false, work: true, taskMention: true, signOff: true, leaders: true }));
  notices('notice hidden for its task or project', (v, { id }) => v.noticeNamesGuestHiddenTaskSql(id, metadata, noticeOrg, noticeLink));
  over(sql`task_sign_offs o WHERE o.org_id = ${org}`, sql`o.id`)('sign-off', (v, { id }) => v.signOffNoticeVisibleSql(id, sql`o.id`, sql`o.org_id`));

  const deliveries = over(sql`native_mention_deliveries d WHERE d.org_id = ${org}`, sql`d.id`);
  deliveries('mention', (v, { id }) => v.nativeDeliveryAccessSql(id, sql`d.id`, sql`d.org_id`, { planOnce: true }));
  deliveries('mention, as filter', (v, { id }) => v.nativeDeliveryAccessSql(id, sql`d.id`, sql`d.org_id`), true);
  const sources = over(sql`native_reference_states r WHERE r.org_id = ${org}`, sql`r.id`);
  sources('source of a mention', (v, { id }) => v.nativeSourceAccessSql(id, sql`r.source_kind`, sql`r.source_id`, sql`r.org_id`));
  sources('source of a mention, planned once', (v, { id }) => v.nativeSourceAccessSql(id, sql`r.source_kind`, sql`r.source_id`, sql`r.org_id`, { planOnce: true }));

  const documents = over(sql`documents WHERE documents.org_id = ${org}`, sql`documents.id`);
  for (const min of roles) {
    documents(`document, ${min}`, (v, { id }) => v.visibleDocumentIdSql(id, sql`documents.org_id`, sql`documents.id`, min));
    documents(`document, ${min}, planned once`, (v, { id }) => v.visibleDocumentIdSql(id, sql`documents.org_id`, sql`documents.id`, min, { planOnce: true }));
    documents(`document, ${min}, as filter`, (v, { id }) => v.visibleDocumentCondition(id, org, min), true);
  }
  documents('document, view or edit', (v, { id }) => v.visibleDocumentIdViewOrEditSql(id, sql`documents.org_id`, sql`documents.id`, sql`(documents.folder_id IS NULL)`));
  over(sql`documents d, agent_employees e WHERE d.org_id = ${org} AND e.org_id = d.org_id AND (e.is_deleted OR NOT e.is_active)`, sql`d.id || ' of ' || e.id`)('document of a proposal', (v, { id }) => v.visibleDocumentProposalSourceSql(text(id), sql`d.org_id`, sql`d.id`, sql`e.id`));
  over(sql`documents d, agent_employees e WHERE d.org_id = ${org} AND e.org_id = d.org_id AND e.is_byoa`, sql`d.id || ' of ' || e.id`)('document an agent and a person see', (v, { id }) => sql`(${v.visibleDocumentProposalSourceSql(sql`e.user_id`, sql`d.org_id`, sql`d.id`, sql`e.id`)}
    AND ${v.visibleDocumentProposalSourceSql(text(id), sql`d.org_id`, sql`d.id`, sql`e.id`)})`);
  over(sql`drives d WHERE d.org_id = ${org}`, sql`d.id`)('drive', (v, { id }) => v.visibleDriveIdSql(id, sql`d.org_id`, sql`d.id`));

  const tasks = over(sql`tasks WHERE tasks.org_id = ${org}`, sql`tasks.id`);
  const aliased = over(sql`tasks t JOIN projects p ON p.id = t.project_id WHERE t.org_id = ${org}`, sql`t.id`);
  aliased('task', (v, { id }) => v.visibleTaskSql(id, v.taskAliasColumns('t')));
  over(sql`tasks JOIN projects ON projects.id = tasks.project_id WHERE tasks.org_id = ${org}`, sql`tasks.id`)('task, as filter', (v, { id }) => v.visibleTaskCondition(id, org), true);
  aliased('task, source of a mention', (v, { id }) => v.nativeTaskAccessSql(id));
  aliased('task of a guest', (v, { id }) => v.memberProjectOrNamedTaskSql(id, v.taskAliasColumns('t')));
  tasks('task hidden from a guest', (v, { id }) => v.taskHiddenFromGuestSql(id, sql`tasks.id`, sql`tasks.org_id`));
  tasks('project of a task hidden from a guest', (v, { id }) => v.taskProjectHiddenFromGuestSql(id, sql`tasks.id`, sql`tasks.org_id`));

  const projects = over(sql`projects p WHERE p.org_id = ${org}`, sql`p.id`);
  projects('project', (v, { id }) => v.visibleProjectSql(id, v.projectAliasColumns('p')));
  projects('project in a list', (v, { id }) => v.visibleListedProjectSql(id, org, v.projectAliasColumns('p')));
  projects('project of a guest', (v, { id }) => v.guestVisibleProjectSql(id, v.projectAliasColumns('p')));
  over(sql`project_updates u JOIN projects p ON p.id = u.project_id WHERE u.org_id = ${org}`, sql`u.id`)('project update', (v, { id }) => v.readsProjectUpdatesSql(id, v.projectAliasColumns('p')));

  over(sql`spaces s WHERE s.org_id = ${org}`, sql`s.id`)('room', (v, { id }) => v.readableSpaceSql(id, sql`s.id`, sql`s.org_id`));
  over(sql`messages m WHERE m.org_id = ${org}`, sql`m.id`)('room of a message', (v, { id }) => v.readableSpaceSql(id, sql`m.space_id`, sql`m.org_id`));
  return list;
}

// ─── The comparison ──────────────────────────────────────────────────────

type Counts = { statements: number; rows: number; shown: number; different: number; first: string[] };
type Answer = { rows: number; shown: number; different: number; first: string[] | null };

/** Old and new on the same rows, in one statement and so on one snapshot. `first`: some rows that differ. */
function statement(rule: Rule, old: Version, current: Version, person: Person): { sql: string; params: unknown[] } {
  const oldRule = rule.ask(old, person);
  const newRule = rule.ask(current, person);
  const say = sql`(array_agg(id || ' was ' || coalesce(old::text, 'null') || ', is ' || coalesce(new::text, 'null') ORDER BY id) FILTER (WHERE old IS DISTINCT FROM new))[1:3]`;
  const counts = sql`count(*) FILTER (WHERE new)::int AS shown, count(*) FILTER (WHERE old IS DISTINCT FROM new)::int AS different, ${say} AS first`;
  if (!rule.filter) return new PgDialect().sqlToQuery(sql`SELECT count(*)::int AS rows, ${counts} FROM (SELECT ${rule.key} AS id, (${oldRule}) AS old, (${newRule}) AS new FROM ${rule.from} OFFSET 0) answers`);
  // As a filter: the rows each version keeps.
  return new PgDialect().sqlToQuery(sql`SELECT (SELECT count(*)::int FROM ${rule.from}) AS rows, ${counts} FROM (
    SELECT coalesce(was.id, now.id) AS id, was.id IS NOT NULL AS old, now.id IS NOT NULL AS new
    FROM (SELECT ${rule.key} AS id FROM ${rule.from} AND (${oldRule})) was FULL JOIN (SELECT ${rule.key} AS id FROM ${rule.from} AND (${newRule})) now ON now.id = was.id) answers`);
}

/** The port and the name of the database an address leads to, as the driver reads it: one server has several names, and an address several spellings. */
function database(address: string): string {
  const { port, database: name } = new pg.Client({ connectionString: address.trim() });
  return `${port}/${name}`;
}

async function main(): Promise<number> {
  const commit = process.argv[2];
  if (!commit || process.argv.length > 3) {
    console.error('Usage: pnpm exec tsx scripts/compare-access-answers.ts OLD_COMMIT (the header of this file says more)');
    return 1;
  }
  // As src/scripts/run-api-tests.ts does: the rules read the database the test database names, and that is not the one in use.
  loadEnv({ path: join(api, '..', '..', '.env'), override: false });
  const { DATABASE_URL: used, DEFT_TEST_DATABASE_URL: test } = process.env;
  if (process.env.CI !== 'true' && used && test && database(used) === database(test)) {
    console.error('Refused: DEFT_TEST_DATABASE_URL must not name the database DATABASE_URL names (the same name on the same port, whatever the host is called).');
    return 1;
  }
  if (process.env.DEFT_TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.DEFT_TEST_DATABASE_URL;
  const { safeTestDatabaseUrl } = await import('../test/fixtures/safe-test-database.js');
  const url = safeTestDatabaseUrl();
  if (!url) {
    console.error('Refused: set DEFT_TEST_DATABASE_URL to a disposable test database (test/fixtures/safe-test-database.ts).');
    return 1;
  }
  const started = Date.now();
  const seconds = () => `${((Date.now() - started) / 1000).toFixed(1)} s`;
  const sha = execFileSync('git', ['rev-parse', '--verify', `${commit}^{commit}`], { cwd: api, encoding: 'utf8' }).trim();
  if (!execFileSync('git', ['diff', '--name-only', sha, '--', 'src'], { cwd: api, encoding: 'utf8' }).trim()) {
    console.error(`Nothing to compare: apps/api/src is the same in ${sha.slice(0, 9)} and in the working tree.`);
    return 1;
  }
  const clients: pg.Client[] = [];
  const made = world();
  let filled = false;
  // tsx resolves the archive like the current source: same depth, same packages.
  const oldSource = mkdtempSync(join(api, '.src-compared-'));
  try {
    execFileSync('tar', ['-x', '-C', oldSource], { input: execFileSync('git', ['archive', '--format=tar', `${sha}:apps/api/src`], { cwd: join(api, '..', '..'), maxBuffer: 1 << 29 }) });
    const [old, current] = await Promise.all([load(oldSource), load(join(api, 'src'))]);

    for (let n = 0; n < CONNECTIONS; n += 1) {
      const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000 });
      await client.connect();
      clients.push(client);
      await client.query('SET jit = off');
    }
    const { rows: [lock] } = await clients[0]!.query("SELECT pg_try_advisory_lock(hashtext('compare-access-answers')) AS taken");
    if (!lock.taken) throw new Error('Another run is using this database.');
    await empty(clients[0]!, made);
    filled = true;
    console.log(`${await fill(clients[0]!, made)} rows made up, ${made.people.length} people (${seconds()})`);

    const asked = rules(made.org);
    const results = new Map<string, Counts>(asked.map(({ name }) => [name, { statements: 0, rows: 0, shown: 0, different: 0, first: [] }]));
    if (results.size !== asked.length) throw new Error('Two rules have one name.');
    const work = asked.flatMap((rule) => made.people.map((person) => ({ rule, person })));
    const failed: string[] = [];
    await Promise.all(clients.map(async (client) => {
      for (let next = work.shift(); next && failed.length < 5; next = work.shift()) {
        const { rule, person } = next;
        try {
          const query = statement(rule, old, current, person);
          const answer = (await client.query(query.sql, query.params)).rows[0] as Answer;
          const counts = results.get(rule.name)!;
          counts.statements += 1;
          counts.rows += answer.rows;
          counts.shown += answer.shown;
          counts.different += answer.different;
          for (const line of answer.first ?? []) counts.first.push(`${person.name}: ${line}`);
        } catch (error) {
          failed.push(`${rule.name}, ${person.name}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }));

    const line = (name: string, { statements, rows, shown, different }: Omit<Counts, 'first'>) =>
      console.log(`${name.padEnd(46)}${String(statements).padStart(12)}${String(rows).padStart(12)}${String(shown).padStart(12)}${String(different).padStart(12)}`);
    console.log(`${'rule'.padEnd(46)}${'statements'.padStart(12)}${'rows'.padStart(12)}${'shown'.padStart(12)}${'different'.padStart(12)}`);
    const sum = { statements: 0, rows: 0, shown: 0, different: 0 };
    const problems = failed.map((one) => `not asked: ${one}`);
    for (const [name, counts] of results) {
      line(name, counts);
      for (const key of ['statements', 'rows', 'shown', 'different'] as const) sum[key] += counts[key];
      if (counts.shown === 0) problems.push(`${name}: shows nothing to anybody`);
      if (counts.shown === counts.rows) problems.push(`${name}: hides nothing from anybody`);
      if (counts.different) problems.push(`${name}: ${counts.different} rows differ, first ${counts.first.slice(0, 5).join('; ')}`);
    }
    line('all', sum);
    console.log(`${sha.slice(0, 9)} against the working tree: ${sum.statements} statements, ${sum.rows} rows compared, ${sum.shown} shown, ${sum.different} different, ${seconds()}`);
    for (const problem of problems) console.error(problem);
    return problems.length ? 1 : 0;
  } finally {
    rmSync(oldSource, { recursive: true, force: true });
    if (filled) {
      await clients[0]!.query('ROLLBACK').catch(() => undefined);
      await empty(clients[0]!, made).catch((error) => { console.error('The made-up workspace is still there:', error); process.exitCode = 1; });
    }
    await Promise.all(clients.map((client) => client.end().catch(() => undefined)));
  }
}

// The loaded modules hold timers and connection pools of their own, so end the process when done.
main().then((code) => process.exit(process.exitCode || code), (error) => { console.error(error); process.exit(1); });
