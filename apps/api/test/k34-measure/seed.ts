/**
 * Throwaway measurement seed (measure branch only, never merged): a synthetic
 * workspace the size the Inbox route was slow at. About 15 people (owner, two
 * admins, ten members, two guests), ~67.9k attention items in both lanes and
 * every state, ~115k attention events, and the sources they name (rooms,
 * messages, tasks, documents, mentions, approvals). Every value is made up.
 *
 *   DATABASE_URL=... node --import tsx test/k34-measure/seed.ts
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { notificationToAttentionDraft } from '../../src/lib/attention.js';
import { closeDb } from '../../src/lib/db.js';

const url = process.env.DATABASE_URL!;
const client = new pg.Client({ connectionString: url });
const q = (text: string, values: unknown[] = []) => client.query(text, values);

let seed = 0x34;
const rnd = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = <T>(list: readonly T[]): T => list[Math.floor(rnd() * list.length)]!;
const chance = (p: number) => rnd() < p;
const now = Date.now();
const DAY = 86_400_000;

async function bulk(table: string, columns: string[], rows: unknown[][], casts: Record<string, string> = {}) {
  const size = Math.floor(60_000 / columns.length);
  for (let at = 0; at < rows.length; at += size) {
    const chunk = rows.slice(at, at + size);
    const values: unknown[] = [];
    const tuples = chunk.map((row) => `(${row.map((value, i) => {
      values.push(value);
      return `$${values.length}${casts[columns[i]!] ?? ''}`;
    }).join(',')})`);
    await q(`INSERT INTO ${table}(${columns.join(',')}) VALUES ${tuples.join(',')}`, values);
  }
}

async function main() {
  await client.connect();
  const orgId = randomUUID();
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Synthetic workspace', `synthetic-${orgId}`]);
  const roles = ['owner', 'admin', 'admin', ...Array<string>(21).fill('member'), 'guest', 'guest', 'guest'];
  const people = roles.map((role, index) => ({ id: randomUUID(), role, index }));
  for (const person of people) {
    await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)",
      [person.id, `person${person.index}@example.test`, `Person ${person.index}`]);
    await q('INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,$4)', [randomUUID(), orgId, person.id, person.role]);
  }
  const staff = people.filter((person) => person.role !== 'guest');
  const guests = people.filter((person) => person.role === 'guest');

  // Rooms: 25 public, 12 private, 3 archived public. Each guest is in a few.
  const rooms: Array<{ id: string; type: string; archived: boolean; members: string[] }> = [];
  for (let i = 0; i < 40; i += 1) {
    const type = i < 25 || i >= 37 ? 'public' : 'private';
    const members = type === 'public'
      ? staff.filter((person) => person.index === 0 || chance(0.7)).map((person) => person.id)
      : staff.filter(() => chance(0.35)).map((person) => person.id).concat(staff[0]!.id);
    rooms.push({ id: randomUUID(), type, archived: i >= 37, members: [...new Set(members)] });
  }
  rooms[0]!.members = staff.map((person) => person.id);
  for (const [guest, roomIndexes] of [[guests[0]!, [0, 26, 27]], [guests[1]!, [1, 28]], [guests[2]!, [2, 29]]] as const) {
    for (const index of roomIndexes) rooms[index]!.members.push(guest.id);
  }
  await bulk('spaces', ['id', 'org_id', 'name', 'type', 'created_by', 'is_archived'],
    rooms.map((room, i) => [room.id, orgId, `room-${i}`, room.type, staff[0]!.id, room.archived]));
  await bulk('space_members', ['id', 'space_id', 'user_id'],
    rooms.flatMap((room) => room.members.map((member) => [randomUUID(), room.id, member])));

  // 40k messages, 2% deleted.
  const messages: Array<{ id: string; room: number; at: number }> = [];
  const messageRows: unknown[][] = [];
  for (let i = 0; i < 40_000; i += 1) {
    const room = i < 2_000 ? 0 : Math.floor(rnd() * rooms.length);
    const at = now - Math.floor(rnd() * 30 * DAY);
    const id = randomUUID();
    messages.push({ id, room, at });
    messageRows.push([id, orgId, rooms[room]!.id, pick(rooms[room]!.members), `message ${i}`, chance(0.02), new Date(at)]);
  }
  await bulk('messages', ['id', 'org_id', 'space_id', 'user_id', 'content', 'is_deleted', 'created_at'], messageRows);
  const messagesByRoom = new Map<number, typeof messages>();
  for (const message of messages) messagesByRoom.set(message.room, [...(messagesByRoom.get(message.room) ?? []), message]);

  // Projects and 4k tasks; some assigned to guests, 5% restricted.
  const projects = ['KA', 'KB', 'KC', 'KD'].map((prefix) => ({ id: randomUUID(), prefix }));
  await bulk('projects', ['id', 'org_id', 'name', 'prefix'], projects.map((project) => [project.id, orgId, `Project ${project.prefix}`, project.prefix]));
  const tasks: string[] = [];
  const taskRows: unknown[][] = [];
  for (let i = 0; i < 4_000; i += 1) {
    const project = projects[i % projects.length]!;
    const id = randomUUID();
    tasks.push(id);
    const assignee = chance(0.04) ? pick(guests).id : pick(staff).id;
    taskRows.push([id, orgId, project.id, Math.floor(i / projects.length) + 1, `Task ${i}`, pick(['todo', 'in_progress', 'in_review', 'done']), 'p2',
      pick(staff).id, assignee, JSON.stringify(chance(0.05) ? { visibility: 'restricted' } : {})]);
  }
  await bulk('tasks', ['id', 'org_id', 'project_id', 'number', 'title', 'status', 'priority', 'created_by', 'assignee_id', 'metadata'], taskRows, { metadata: '::jsonb' });

  // Documents: an open drive and a private one; some private documents shared with guests.
  const drives = { open: randomUUID(), private: randomUUID() };
  await q(`INSERT INTO drives(id,org_id,name,kind,default_role,created_by) VALUES($1,$3,'Open','open','view',$4),($2,$3,'Private','private',NULL,$4)`,
    [drives.open, drives.private, orgId, staff[0]!.id]);
  const documents: string[] = [];
  const documentRows: unknown[][] = [];
  for (let i = 0; i < 600; i += 1) {
    const id = randomUUID();
    documents.push(id);
    documentRows.push([id, orgId, i < 420 ? drives.open : drives.private, `Document ${i}`, '{"type":"doc","content":[]}', '', 0, staff[0]!.id]);
  }
  await bulk('documents', ['id', 'org_id', 'drive_id', 'title', 'content_json', 'content_text', 'size_bytes', 'created_by'], documentRows, { content_json: '::jsonb' });
  await bulk('document_shares', ['id', 'org_id', 'document_id', 'principal_type', 'principal_id', 'role', 'shared_by'],
    documents.slice(420, 470).map((document, i) => [randomUUID(), orgId, document, 'user', guests[i % 2]!.id, 'view', staff[0]!.id]));
  const accessRequests: Array<{ id: string; document: string }> = [];
  const requestRows: unknown[][] = [];
  for (let i = 0; i < 40; i += 1) {
    const id = randomUUID();
    const document = pick(documents);
    const pending = i < 25;
    accessRequests.push({ id, document });
    requestRows.push([id, orgId, document, pick(guests).id, 'view', pending ? 'pending' : 'granted', pending ? null : staff[0]!.id, pending ? null : new Date()]);
  }
  await bulk('document_access_requests', ['id', 'org_id', 'document_id', 'requester_user_id', 'role_requested', 'status', 'decided_by', 'decided_at'], requestRows);

  // Mentions published from the composer: 3k messages, one or two recipients each.
  const deliveries: Array<{ id: string; recipient: string; at: number }> = [];
  const stateRows: unknown[][] = [];
  const deliveryRows: unknown[][] = [];
  for (let i = 0; i < 3_000; i += 1) {
    const message = pick(messages);
    const room = rooms[message.room]!;
    const recipients = [...new Set([pick(room.members), ...(chance(0.3) ? [pick(room.members)] : [])])];
    const state = randomUUID();
    stateRows.push([state, orgId, 'message', message.id, 'h', false,
      JSON.stringify(recipients.map((person) => ({ resource_type: 'person', resource_id: person })))]);
    for (const recipient of recipients) {
      const id = randomUUID();
      deliveries.push({ id, recipient, at: message.at });
      deliveryRows.push([id, orgId, state, 1, recipient, staff[0]!.id]);
    }
  }
  // One state per message (a message published twice keeps its first state here).
  const seenSources = new Set<string>();
  const uniqueStates = stateRows.filter((row) => !seenSources.has(String(row[3])) && seenSources.add(String(row[3])));
  const keptStates = new Set(uniqueStates.map((row) => row[0]));
  await bulk('native_reference_states', ['id', 'org_id', 'source_kind', 'source_id', 'content_hash', 'is_deleted', 'current_refs'], uniqueStates, { current_refs: '::jsonb' });
  const keptDeliveryRows = deliveryRows.filter((row) => keptStates.has(row[2]));
  const keptDeliveryIds = new Set(keptDeliveryRows.map((row) => row[0]));
  await bulk('native_mention_deliveries', ['id', 'org_id', 'source_state_id', 'publication_revision', 'recipient_user_id', 'actor_user_id'], keptDeliveryRows);

  // 1.2k agent actions: a quarter pending; some assigned to an admin.
  const pendingActions: Array<{ id: string; requester: string; approver: string | null; message: string; room: string; at: number }> = [];
  const actionRows: unknown[][] = [];
  const approverRows: unknown[][] = [];
  for (let i = 0; i < 1_200; i += 1) {
    const id = randomUUID();
    const requester = pick(staff.slice(3));
    const room = rooms.find((candidate) => candidate.members.includes(requester.id) && candidate.type === 'private') ?? rooms[0]!;
    const message = pick(messagesByRoom.get(rooms.indexOf(room)) ?? messages);
    const status = i < 300 ? 'pending' : pick(['approved', 'approved', 'rejected', 'expired']);
    const approver = chance(0.3) ? people[1]!.id : null;
    const at = now - Math.floor(rnd() * 30 * DAY);
    actionRows.push([id, orgId, requester.id, 'create_task', JSON.stringify({ title: `Action ${i}` }), 'quick', status, 'mention', message.id, new Date(at)]);
    if (approver) approverRows.push([randomUUID(), orgId, id, approver, 'pending']);
    if (status === 'pending') pendingActions.push({ id, requester: requester.id, approver, message: message.id, room: room.id, at });
  }
  await bulk('agent_actions', ['id', 'org_id', 'user_id', 'action', 'params', 'approval_tier', 'approval_status', 'source', 'message_id', 'created_at'],
    actionRows, { params: '::jsonb' });
  await bulk('agent_action_approvers', ['id', 'org_id', 'action_id', 'user_id', 'decision'], approverRows);

  // Notifications: about 4.5k a person (more for one member, fewer for guests), 8% unread.
  const perPerson = (person: typeof people[number]) => person.role === 'guest' ? 1_650 : person.index === 3 ? 6_800
    : person.index === 0 ? 5_250 : 4_930;
  type Notice = { id: string; org_id: string; user_id: string; type: string; title: string; body: string | null; link: string | null;
    metadata: Record<string, unknown>; is_read: boolean; created_at: Date };
  const notices: Notice[] = [];
  for (const person of people) {
    const myRooms = rooms.map((room, index) => ({ room, index })).filter(({ room }) => room.members.includes(person.id));
    const otherRooms = rooms.map((room, index) => ({ room, index })).filter(({ room }) => !room.members.includes(person.id));
    const mine: Notice[] = [];
    for (let i = 0; i < perPerson(person); i += 1) {
      const at = new Date(now - Math.floor(rnd() * 30 * DAY));
      const base = { id: randomUUID(), org_id: orgId, user_id: person.id, title: 'Notice', body: `notice ${i}`, is_read: !chance(0.08), created_at: at };
      const roll = rnd();
      const roomPick = person.role === 'guest' && chance(0.1) && otherRooms.length ? pick(otherRooms) : pick(myRooms);
      const roomMessages = messagesByRoom.get(roomPick.index) ?? messages;
      // 8% of message notices repeat an earlier one's message (a thread that keeps going).
      const repeat = mine.filter((notice) => notice.type === 'message' || notice.type === 'mention');
      const messageNotice = (type: 'mention' | 'message'): Notice => {
        const earlier = repeat.length && chance(0.08) ? pick(repeat) : null;
        const messageId = earlier ? String(earlier.metadata.message_id) : pick(roomMessages).id;
        const spaceId = earlier ? String(earlier.metadata.space_id) : roomPick.room.id;
        return { ...base, type, link: `/chat?space=${spaceId}&message=${messageId}`,
          metadata: { message_id: messageId, space_id: spaceId, ...(type === 'message' ? { is_direct_message: chance(0.2) } : {}) } };
      };
      let notice: Notice;
      if (roll < 0.18) notice = messageNotice('mention');
      else if (roll < 0.40) notice = messageNotice('message');
      else if (roll < 0.50) notice = { ...base, type: 'task_assigned', link: null, metadata: { task_id: pick(tasks) } };
      else if (roll < 0.65) notice = { ...base, type: 'task_updated', link: null, metadata: { task_id: pick(tasks) } };
      else if (roll < 0.68) notice = { ...base, type: 'agent_suggestion', link: null, metadata: { task_id: pick(tasks), nudge_type: 'stalled' } };
      else if (roll < 0.73) notice = { ...base, type: 'document_shared', link: null, metadata: { document_id: pick(documents) } };
      else if (roll < 0.78) notice = { ...base, type: 'document_comment', link: null, metadata: { document_id: pick(documents), comment_id: randomUUID() } };
      else if (roll < 0.80) notice = { ...base, type: 'document_mention', link: null, metadata: { document_id: pick(documents), comment_id: randomUUID() } };
      else if (roll < 0.81 && person.role !== 'member' && person.role !== 'guest') {
        const request = pick(accessRequests);
        notice = { ...base, type: 'document_access_request', link: null, metadata: {
          subtype: 'access_request', access_request_id: request.id, document_id: request.document, requester_user_id: guests[0]!.id, role_requested: 'view' } };
      } else if (roll < 0.84) notice = { ...base, type: 'huddle_started', link: null, metadata: { space_id: roomPick.room.id } };
      else if (roll < 0.87) notice = { ...base, type: 'wiki_update', link: null, metadata: { page_id: randomUUID() } };
      else if (roll < 0.89) notice = { ...base, type: 'reminder', link: null, metadata: { reminder_id: randomUUID() } };
      else notice = { ...base, type: 'system', link: null, metadata: chance(0.2) ? { action_required: true } : {} };
      mine.push(notice);
    }
    notices.push(...mine);
  }
  // A busy message in the biggest room told everyone in it (for the edit measurement).
  const busy = messagesByRoom.get(0)![0]!;
  for (const member of rooms[0]!.members) {
    notices.push({ id: randomUUID(), org_id: orgId, user_id: member, type: 'message', title: 'Notice', body: 'busy', link: `/chat?space=${rooms[0]!.id}&message=${busy.id}`,
      metadata: { message_id: busy.id, space_id: rooms[0]!.id, is_direct_message: false }, is_read: false, created_at: new Date(now - DAY) });
  }
  notices.sort((a, b) => a.created_at.getTime() - b.created_at.getTime());
  await bulk('notifications', ['id', 'org_id', 'user_id', 'type', 'title', 'body', 'link', 'metadata', 'is_read', 'created_at'],
    notices.map((n) => [n.id, n.org_id, n.user_id, n.type, n.title, n.body, n.link, JSON.stringify(n.metadata), n.is_read, n.created_at]),
    { metadata: '::jsonb' });

  // Items and their source events, as the projection makes them.
  type Item = { id: string; user: string; kind: string; lane: string; priority: string; dedupe: string; sourceType: string; sourceId: string;
    sourceEventId: string; title: string; body: string | null; link: string | null; metadata: Record<string, unknown>; at: Date; events: number; unread: boolean };
  const items = new Map<string, Item>();
  const events: unknown[][] = [];
  const sorted = [...notices].sort((a, b) => a.created_at.getTime() - b.created_at.getTime());
  for (const notice of sorted) {
    const draft = notificationToAttentionDraft(notice as never);
    const key = `${draft.userId}\u0000${draft.dedupeKey}`;
    const existing = items.get(key);
    const item: Item = {
      id: existing?.id ?? randomUUID(), user: draft.userId, kind: draft.kind, lane: draft.lane, priority: draft.priority, dedupe: draft.dedupeKey,
      sourceType: draft.sourceType, sourceId: draft.sourceId, sourceEventId: draft.sourceEventId, title: draft.title, body: draft.body ?? null,
      link: draft.link ?? null, metadata: draft.metadata ?? {}, at: notice.created_at, events: (existing?.events ?? 0) + 1, unread: !notice.is_read,
    };
    items.set(key, item);
    events.push([randomUUID(), orgId, item.id, item.user, 'source_event', draft.sourceEventId,
      JSON.stringify({ source_type: draft.sourceType, source_id: draft.sourceId }), notice.created_at]);
  }
  for (const delivery of deliveries.filter((row) => keptDeliveryIds.has(row.id))) {
    const id = randomUUID();
    items.set(`${delivery.recipient}\u0000native-mention:${delivery.id}`, {
      id, user: delivery.recipient, kind: 'mention', lane: 'needs_you', priority: 'normal', dedupe: `native-mention:${delivery.id}`,
      sourceType: 'native_mention', sourceId: delivery.id, sourceEventId: `native-mention:${delivery.id}`, title: 'Mentioned you', body: 'mention',
      link: null, metadata: {}, at: new Date(delivery.at), events: 1, unread: chance(0.1),
    });
    events.push([randomUUID(), orgId, id, delivery.recipient, 'source_event', `native-mention:${delivery.id}`,
      JSON.stringify({ source_type: 'native_mention', source_id: delivery.id }), new Date(delivery.at)]);
  }
  for (const action of pendingActions) {
    for (const user of [action.requester, ...(action.approver ? [action.approver] : [])]) {
      const id = randomUUID();
      items.set(`${user}\u0000approval:${action.id}`, {
        id, user, kind: 'approval', lane: 'needs_you', priority: 'normal', dedupe: `approval:${action.id}`, sourceType: 'agent_action',
        sourceId: action.id, sourceEventId: `approval-requested:${action.id}`, title: 'Review create task', body: 'Action',
        link: `/chat?space=${action.room}&message=${action.message}`, metadata: { action_id: action.id, action: 'create_task', approval_tier: 'quick', source: 'mention' },
        at: new Date(action.at), events: 1, unread: true,
      });
      events.push([randomUUID(), orgId, id, user, 'source_event', `approval-requested:${action.id}`,
        JSON.stringify({ source_type: 'agent_action', source_id: action.id }), new Date(action.at)]);
    }
  }

  // States: unread items mostly unseen; the rest spread over every state.
  const stateOf = (item: Item) => {
    if (item.unread) return chance(0.9) ? 'open_unseen' : 'snoozed';
    const roll = rnd();
    return roll < 0.13 ? 'open_unseen' : roll < 0.58 ? 'open_seen' : roll < 0.70 ? 'acknowledged' : roll < 0.73 ? 'snoozed'
      : roll < 0.93 ? 'resolved' : roll < 0.97 ? 'expired' : 'superseded';
  };
  const itemRows: unknown[][] = [];
  const transitions: unknown[][] = [];
  for (const item of items.values()) {
    const state = stateOf(item);
    const seen = state === 'open_unseen' ? null : new Date(item.at.getTime() + 3_600_000);
    const closed = ['resolved', 'expired', 'superseded'].includes(state);
    itemRows.push([item.id, orgId, item.user, item.kind, item.lane, item.priority, state, item.dedupe, item.sourceType, item.sourceId, item.sourceEventId,
      item.title, item.body, item.link, JSON.stringify(item.metadata), item.at, item.events, seen, state === 'acknowledged' ? seen : null,
      state === 'snoozed' ? new Date(now + DAY) : null, closed ? seen : null, closed ? (state === 'resolved' ? 'done' : state) : null]);
    if (state !== 'open_unseen') {
      transitions.push([randomUUID(), orgId, item.id, item.user, state === 'open_seen' ? 'open_seen' : state,
        `transition:${item.id}:2:${state}:${seen!.getTime()}`, JSON.stringify({}), seen]);
      if (state !== 'open_seen') transitions.push([randomUUID(), orgId, item.id, item.user, 'open_seen',
        `transition:${item.id}:1:open_seen:${seen!.getTime() - 60_000}`, JSON.stringify({}), new Date(seen!.getTime() - 60_000)]);
    }
  }
  itemRows.sort((a, b) => (a[15] as Date).getTime() - (b[15] as Date).getTime());
  await bulk('attention_items', ['id', 'org_id', 'user_id', 'kind', 'lane', 'priority', 'state', 'dedupe_key', 'source_type', 'source_id', 'source_event_id',
    'title', 'body', 'link', 'metadata', 'last_event_at', 'event_count', 'seen_at', 'acknowledged_at', 'snoozed_until', 'resolved_at', 'resolution'],
  itemRows, { metadata: '::jsonb' });
  const target = 115_000 - events.length;
  const shuffled = transitions.map((row) => [rnd(), row] as const).sort((a, b) => a[0] - b[0]).map(([, row]) => row);
  await bulk('attention_events', ['id', 'org_id', 'attention_item_id', 'user_id', 'event_type', 'source_event_id', 'payload', 'created_at'],
    [...events, ...shuffled.slice(0, Math.max(0, target))].sort((a, b) => (a[7] as Date).getTime() - (b[7] as Date).getTime()), { payload: '::jsonb' });

  // The projection jobs a month of notices left behind, and two still queued.
  const jobRows: unknown[][] = [];
  for (let at = 0; at < notices.length; at += 20) {
    const done = at < notices.length - 40;
    jobRows.push([randomUUID(), orgId, 'agent-jobs', 'notification-attention-sync',
      JSON.stringify({ notificationIds: notices.slice(at, at + 20).map((n) => n.id) }), done ? 'completed' : 'pending', notices[at]!.created_at]);
  }
  await bulk('job_queue', ['id', 'org_id', 'queue', 'name', 'data', 'status', 'created_at'], jobRows, { data: '::jsonb' });
  await q('ANALYZE');

  const summary = (await q(`SELECT
      (SELECT count(*) FROM attention_items WHERE org_id=$1)::int AS items,
      (SELECT count(*) FROM attention_events WHERE org_id=$1)::int AS events,
      (SELECT count(*) FROM notifications WHERE org_id=$1)::int AS notifications,
      (SELECT count(*) FROM attention_items WHERE org_id=$1 AND state IN ('open_unseen','open_seen','acknowledged'))::int AS open_items,
      (SELECT json_object_agg(source_type, n) FROM (SELECT source_type, count(*) n FROM attention_items WHERE org_id=$1 GROUP BY 1) t) AS by_type,
      (SELECT json_object_agg(state, n) FROM (SELECT state, count(*) n FROM attention_items WHERE org_id=$1 GROUP BY 1) t) AS by_state,
      (SELECT json_object_agg(lane, n) FROM (SELECT lane, count(*) n FROM attention_items WHERE org_id=$1 GROUP BY 1) t) AS by_lane`, [orgId])).rows[0];
  console.log(JSON.stringify({ orgId, people: people.length, busyMessage: busy.id, busyRoom: rooms[0]!.id, ...summary }, null, 2));
  await client.end();
  await closeDb();
}

main().catch(async (error) => {
  console.error(error);
  process.exit(1);
});
