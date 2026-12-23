import { randomUUID } from 'node:crypto';
import type pg from 'pg';

/** Numbers from a seed (mulberry32), so a random run is the same every time. */
export function seededRandom(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  const chance = (share: number) => next() < share;
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;
  const some = <T>(list: readonly T[], share: number): T[] => list.filter(() => chance(share));
  return { next, chance, pick, some };
}

export const ROLES = ['owner', 'admin', 'member', 'member', 'guest'] as const;

/**
 * A made-up workspace in which who may see what is random: people of every
 * role and an agent, rooms of every kind, threads, tasks, documents, wiki
 * pages, mentions and approvals. `loseAccess` takes some of it away again.
 */
export async function createAccessWorld(client: pg.Client, seed: number, headcount = 15) {
  const random = seededRandom(seed);
  const { chance, pick, some } = random;
  const q = (text: string, values: unknown[] = []) => client.query(text, values);
  const org = randomUUID();
  const insert = async (table: string, rows: Array<Record<string, unknown>>) => {
    for (let at = 0; at < rows.length; at += 400) {
      const part = rows.slice(at, at + 400);
      const columns = Object.keys(part[0]!);
      const values: unknown[] = [];
      const tuples = part.map((row) => `(${columns.map((column) => {
        const value = row[column];
        values.push(value !== null && typeof value === 'object' && !(value instanceof Date) ? JSON.stringify(value) : value ?? null);
        return `$${values.length}`;
      }).join(',')})`);
      await q(`INSERT INTO ${table}(${columns.join(',')}) VALUES ${tuples.join(',')}`, values);
    }
  };
  const ids = (count: number) => Array.from({ length: count }, () => randomUUID());

  const people = ids(headcount);
  const roleOf = new Map(people.map((id, at) => [id, ROLES[at % ROLES.length]! as string]));
  const agent = randomUUID();
  await insert('orgs', [{ id: org, name: 'Access world', slug: `access-${org}` }]);
  await insert('users', [...people, agent].map((id) => ({ id, email: `${id}@example.test`, name: `Person ${id.slice(0, 4)}`, kind: id === agent ? 'agent' : 'human', is_agent: id === agent })));
  await insert('org_members', [...people, agent].map((id) => ({ id: randomUUID(), org_id: org, user_id: id, role: roleOf.get(id) ?? 'member' })));
  const employee = randomUUID();
  await insert('agent_employees', [{ id: employee, org_id: org, user_id: agent, name: 'Helper', slug: `helper-${employee}`, role: 'custom', system_prompt: 'Test.',
    trust_level: 'conservative', is_active: true, is_byoa: true, runtime_kind: 'custom_mcp', created_by: people[0] }]);

  const kinds = ['public', 'public', 'private', 'private', 'dm', 'group_dm', 'agent_conversation', 'public', 'private'] as const;
  const rooms = kinds.map((type) => ({ id: randomUUID(), type }));
  await insert('spaces', rooms.map((room, at) => ({ id: room.id, org_id: org, name: `room-${at}`, type: room.type, created_by: people[0], is_archived: at >= 7 })));
  const seats = rooms.flatMap((room) => (room.type === 'dm' ? [people[1]!, people[4]!] : some([...people, agent], 0.5)).map((user_id) => ({ id: randomUUID(), space_id: room.id, user_id })));
  await insert('space_members', seats);

  const messages = rooms.flatMap((room) => {
    const parents = ids(2).map((id) => ({ id, parent_id: null as string | null }));
    const replies = ids(2).map((id, at) => ({ id, parent_id: parents[at]!.id }));
    return [...parents, ...replies].map((message) => ({ ...message, org_id: org, space_id: room.id, user_id: pick(people), content: 'hello', is_deleted: chance(0.12) }));
  });
  await insert('messages', messages);

  const projects = ids(4);
  await insert('projects', projects.map((id, at) => ({ id, org_id: org, name: `Project ${at}`, prefix: `AW${'ABCD'[at]}`, lead_id: chance(0.6) ? pick(people) : null, task_counter: 100 })));
  await insert('project_spaces', projects.flatMap((project_id) => some(rooms, 0.25).map((room) => ({ id: randomUUID(), project_id, space_id: room.id }))));
  const tasks = ids(14).map((id, at) => ({
    id, org_id: org, project_id: pick(projects), number: at + 1, title: 'task', created_by: pick(people), assignee_id: chance(0.5) ? pick(people) : null, status: 'todo',
    metadata: chance(0.35) ? { visibility: 'restricted', visible_user_ids: some(people, 0.15) } : {}, is_deleted: chance(0.15),
  }));
  await insert('tasks', tasks);
  await insert('task_assignees', tasks.flatMap((task) => some(people, 0.1).map((user_id) => ({ id: randomUUID(), task_id: task.id, user_id }))));
  await insert('task_watchers', tasks.flatMap((task) => some(people, 0.1).map((user_id) => ({ id: randomUUID(), task_id: task.id, user_id }))));

  const drives = [
    { id: randomUUID(), kind: 'open', default_role: 'edit' }, { id: randomUUID(), kind: 'open', default_role: 'view' },
    { id: randomUUID(), kind: 'private', default_role: null }, { id: randomUUID(), kind: 'private', default_role: null },
  ];
  await insert('drives', drives.map((drive, at) => ({ ...drive, org_id: org, name: `Drive ${at}`, created_by: people[0], frozen_at: at === 3 ? new Date() : null })));
  await insert('drive_members', drives.flatMap((drive) => [
    ...some(people, 0.2).map((principal_id) => ({ id: randomUUID(), org_id: org, drive_id: drive.id, principal_type: 'user', principal_id, role: pick(['full', 'edit', 'view']) })),
    ...some(rooms, 0.15).map((room) => ({ id: randomUUID(), org_id: org, drive_id: drive.id, principal_type: 'space', principal_id: room.id, role: pick(['edit', 'view']) })),
  ]));
  const documents = ids(10).map((id) => ({ id, org_id: org, drive_id: pick(drives).id, title: 'doc', content_json: { type: 'doc', content: [] }, content_text: '', size_bytes: 0, created_by: pick(people), is_deleted: chance(0.1) }));
  await insert('documents', documents);
  await insert('document_shares', documents.flatMap((document) => [
    ...some(people, 0.15).map((principal_id) => ({ id: randomUUID(), org_id: org, document_id: document.id, principal_type: 'user', principal_id, role: pick(['edit', 'view']), shared_by: people[0] })),
    ...some(rooms, 0.1).map((room) => ({ id: randomUUID(), org_id: org, document_id: document.id, principal_type: 'space', principal_id: room.id, role: 'view', shared_by: people[0] })),
  ]));
  const requests = documents.map((document) => {
    const pending = chance(0.75);
    return { id: randomUUID(), org_id: org, document_id: document.id, requester_user_id: pick(people), role_requested: pick(['view', 'edit']),
      status: pending ? 'pending' : 'granted', decided_by: pending ? null : people[0], decided_at: pending ? null : new Date() };
  });
  await insert('document_access_requests', requests);

  const wiki = ids(9).map((id, at) => {
    const scope = pick(['org', 'user', 'space']);
    return { id, org_id: org, scope, space_id: scope === 'space' && chance(0.8) ? pick(rooms).id : null, user_id: pick(people), type: 'concept',
      title: `Page ${at}`, slug: `page-${at}`, content: 'text', is_deleted: chance(0.1), created_via: 'manual' };
  });
  await insert('wiki_pages', wiki);

  // Mentions: every person of some source, not all still tagged, and some told again since.
  const sources = [...some(messages, 0.3).map((row) => ['message', row.id]), ...some(tasks, 0.3).map((row) => ['task', row.id]), ...some(wiki, 0.3).map((row) => ['wiki_page', row.id])];
  // Writing a task or a page may record its references already.
  await q('DELETE FROM native_reference_states WHERE org_id=$1', [org]);
  const states = sources.map(([source_kind, source_id]) => ({ id: randomUUID(), org_id: org, source_kind, source_id, content_hash: 'h', is_deleted: chance(0.1),
    current_refs: some(people, 0.85).map((resource_id) => ({ resource_type: 'person', resource_id })) }));
  await insert('native_reference_states', states);
  const deliveries = states.flatMap((state) => people.flatMap((recipient_user_id) => [1, ...(chance(0.15) ? [2] : [])].map((publication_revision) => ({
    id: randomUUID(), org_id: org, source_state_id: state.id, publication_revision, recipient_user_id, actor_user_id: people[0], status: 'delivered' }))));
  await insert('native_mention_deliveries', deliveries);

  const actions = Array.from({ length: 16 }, () => {
    const requester = pick(people), source = pick(['mention', 'mention', 'mention', 'mcp', 'defty_capture']);
    const room = pick(rooms).id;
    return { id: randomUUID(), org_id: org, user_id: requester, action: pick(['create_task', 'create_task', 'module_record_create']), approval_tier: 'quick',
      approval_status: chance(0.8) ? 'pending' : 'approved', source, agent_employee_id: source === 'mcp' ? employee : null,
      message_id: source !== 'defty_capture' && chance(0.8) ? pick(messages).id : null, conversation_id: chance(0.3) ? room : null,
      params: { title: 'Count crates', ...(source === 'defty_capture' ? { source_user_id: requester, source_space_id: room } : {}), ...(chance(0.3) ? { task_id: pick(tasks).id } : {}) } };
  });
  await insert('agent_actions', actions);
  await insert('agent_action_approvers', actions.flatMap((action) => some(people, 0.12).map((user_id) => ({ id: randomUUID(), org_id: org, action_id: action.id, user_id }))));

  /** Things people lose while a notice is on its way. */
  async function loseAccess() {
    const update = (table: string, set: string, list: string[]) => q(`UPDATE ${table} SET ${set} WHERE id=ANY($1::text[])`, [list]);
    await q('DELETE FROM space_members WHERE id=ANY($1::text[])', [some(seats, 0.2).map((seat) => seat.id)]);
    await update('messages', 'is_deleted=true', some(messages, 0.12).map((row) => row.id));
    await update('tasks', 'is_deleted=true', some(tasks, 0.12).map((row) => row.id));
    await update('documents', 'is_deleted=true', some(documents, 0.12).map((row) => row.id));
    await update('wiki_pages', 'is_deleted=true', some(wiki, 0.12).map((row) => row.id));
    await update('spaces', "type='private'", some(rooms.filter((room) => room.type === 'public'), 0.3).map((room) => room.id));
    await update('spaces', 'is_archived=true', some(rooms, 0.1).map((room) => room.id));
    await update('agent_actions', "approval_status='approved'", some(actions, 0.12).map((row) => row.id));
    await q('DELETE FROM document_shares WHERE org_id=$1 AND principal_id=ANY($2::text[])', [org, some(people, 0.3)]);
    await q('DELETE FROM drive_members WHERE org_id=$1 AND principal_id=ANY($2::text[])', [org, some(people, 0.3)]);
    // Deactivated, and a member who becomes a guest.
    await q('UPDATE org_members SET is_active=false WHERE org_id=$1 AND user_id=ANY($2::text[])', [org, some(people.slice(1), 0.12)]);
    const lowered = people.filter((id) => roleOf.get(id) === 'member' && chance(0.15));
    await q("UPDATE org_members SET role='guest' WHERE org_id=$1 AND user_id=ANY($2::text[])", [org, lowered]);
    for (const id of lowered) roleOf.set(id, 'guest');
    // The agent is paused.
    await update('agent_employees', 'is_active=false', [employee]);
  }

  async function remove() {
    await q('SET session_replication_role = replica');
    try {
      for (const table of ['attention_deliveries', 'attention_events', 'attention_items', 'notifications', 'native_mention_deliveries', 'native_reference_states', 'agent_action_approvers',
        'agent_actions', 'agent_employees', 'document_access_requests', 'document_shares', 'documents', 'drive_members', 'drives', 'wiki_pages', 'messages']) {
        await q(`DELETE FROM ${table} WHERE org_id=$1`, [org]);
      }
      for (const table of ['task_assignees', 'task_watchers']) await q(`DELETE FROM ${table} WHERE task_id=ANY($1::text[])`, [tasks.map((task) => task.id)]);
      await q('DELETE FROM project_spaces WHERE project_id=ANY($1::text[])', [projects]);
      await q('DELETE FROM space_members WHERE space_id=ANY($1::text[])', [rooms.map((room) => room.id)]);
      for (const table of ['tasks', 'projects', 'spaces', 'org_members']) await q(`DELETE FROM ${table} WHERE org_id=$1`, [org]);
      await q('DELETE FROM job_queue WHERE org_id=$1', [org]);
      await q('DELETE FROM orgs WHERE id=$1', [org]);
      await q('DELETE FROM users WHERE id=ANY($1::text[])', [[...people, agent]]);
    } finally { await q('SET session_replication_role = origin'); }
  }

  return { org, people, agent, employee, roleOf, rooms, messages, tasks, projects, drives, documents, requests, wiki, deliveries, actions, random, insert, loseAccess, remove };
}

export type AccessWorld = Awaited<ReturnType<typeof createAccessWorld>>;
