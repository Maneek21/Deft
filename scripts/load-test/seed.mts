/**
 * Fills an empty test database (pnpm db:push-full, then pnpm db:seed) with one made-up workspace.
 * The same --seed gives the same ids, people, rooms and texts; times count back from the start of the seed.
 *
 *   pnpm exec tsx scripts/load-test/seed.mts [--database URL] [--seed 1]
 */
import { createHash } from 'node:crypto';
import { connectDatabase, DEFAULT_DATABASE, LARGE_ROOM, packageOf, parseArguments, PASSWORD, personEmail, random, type Row } from './common.mjs';

const PEOPLE = 25;
const PEOPLE_WITH_PHOTO = 10;
const PHOTO_BYTES = 60 * 1024;
const PUBLIC_ROOMS = 12;
const PRIVATE_ROOMS = 6;
const DIRECT_ROOMS = 12;
const MESSAGES = 50_000;
const TASKS = 300;
const DESCRIPTION_CHARACTERS = 2048;
const NOTICES = 2_000;
const HISTORY_DAYS = 120;
const DAY = 86_400_000;

const { options } = parseArguments(process.argv.slice(2));
const seed = Number(options.get('seed') ?? 1);
if (!Number.isSafeInteger(seed)) throw new Error('--seed must be a whole number');
const next = random(seed);
const startedAt = Date.now();

const below = (limit: number) => Math.floor(next() * limit);
const pick = <T,>(list: readonly T[]): T => list[below(list.length)]!;
const identifier = (kind: string, index: number) => {
  const hex = createHash('sha256').update(`${seed}:${kind}:${index}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};
const ago = (milliseconds: number) => new Date(startedAt - milliseconds).toISOString();
const range = (count: number) => Array.from({ length: count }, (_, index) => index);

const FIRST = ['Ada', 'Bo', 'Cleo', 'Dag', 'Edda', 'Finn', 'Gia', 'Hal', 'Ines', 'Jon', 'Kaia', 'Leo', 'Mira'];
const LAST = ['Alder', 'Birch', 'Cedar', 'Dogwood', 'Elm', 'Fir', 'Ginkgo'];
const WORDS = ('the plan for next week looks good but we still need a short review of the draft before it goes out can someone check '
  + 'numbers in the second table and tell me if the order is right thanks I will update the board after lunch and share the notes').split(' ');
const words = (count: number) => range(count).map(() => pick(WORDS)).join(' ');
/** Mostly short lines, sometimes a paragraph, as people write. */
const sentence = () => words(next() < 0.85 ? 4 + below(16) : 40 + below(80));
const paragraphs = (length: number) => {
  let text = '';
  while (text.length < length) text += `${words(30)}.\n\n`;
  return text.slice(0, length);
};
/** Bytes that do not compress, as a real photo's do not. */
const photo = () => `data:image/jpeg;base64,${Buffer.from(range(PHOTO_BYTES).map(() => below(256))).toString('base64')}`;

const org = identifier('org', 0);
const people = range(PEOPLE).map((index) => ({ id: identifier('person', index), name: `${FIRST[index % FIRST.length]} ${LAST[index % LAST.length]}` }));

type Room = { id: string; name: string; type: string; members: string[]; weight: number };
function makeRooms(): Room[] {
  const some = (count: number) => people.map((person) => ({ person, order: next() })).sort((a, b) => a.order - b.order)
    .slice(0, count).map(({ person }) => person.id);
  const rooms: Room[] = [];
  const add = (name: string, type: string, members: string[], weight: number) => {
    rooms.push({ id: identifier('room', rooms.length), name, type, members, weight });
  };
  add(LARGE_ROOM, 'public', people.map(({ id }) => id), 10);
  for (const index of range(PUBLIC_ROOMS - 1)) add(`topic-${index + 1}`, 'public', some(10 + below(12)), 2 + next() * 3);
  for (const index of range(PRIVATE_ROOMS)) add(`team-${index + 1}`, 'private', some(4 + below(6)), 1 + next() * 2);
  // Everybody is in one direct chat: a pair each, and the last person in the first group.
  for (const index of range(DIRECT_ROOMS)) {
    const members = [people[index * 2]!.id, people[index * 2 + 1]!.id, ...(index === 0 ? [people[PEOPLE - 1]!.id] : [])];
    add(index === 0 ? 'group' : 'dm', index === 0 ? 'group_dm' : 'dm', members, 0.5 + next());
  }
  return rooms;
}
const rooms = makeRooms();

type Message = { id: string; room: Room; author: string; parent: string | null; at: number; content: string };
function makeMessages(): Message[] {
  const total = rooms.reduce((sum, room) => sum + room.weight, 0);
  const roots = new Map<string, Message[]>();
  const times = range(MESSAGES).map(() => 60_000 + next() ** 1.5 * HISTORY_DAYS * DAY).sort((a, b) => b - a);
  return times.map((age, index) => {
    let at = next() * total;
    const room = rooms.find((candidate) => (at -= candidate.weight) < 0) ?? rooms[0]!;
    const earlier = roots.get(room.id) ?? [];
    const parent = earlier.length > 0 && next() < 0.25 ? earlier[Math.max(0, earlier.length - 1 - below(30))]! : null;
    const message: Message = { id: identifier('message', index), room, author: pick(room.members), parent: parent?.id ?? null, at: age, content: sentence() };
    if (!parent) { earlier.push(message); roots.set(room.id, earlier); }
    return message;
  });
}

const { hashSync } = packageOf<{ hashSync(value: string, salt: string): string }>('packages/db', 'bcryptjs');
const client = await connectDatabase(options.get('database') ?? process.env.DATABASE_URL ?? DEFAULT_DATABASE);

/** Inserts rows that all have the first row's columns, typed by the table itself. */
async function insert(table: string, rows: readonly Row[]): Promise<void> {
  const columns = Object.keys(rows[0]!).join(', ');
  for (let from = 0; from < rows.length; from += 2_000) {
    await client.query(`INSERT INTO ${table} (${columns}) SELECT ${columns} FROM jsonb_populate_recordset(NULL::${table}, $1::jsonb)`,
      [JSON.stringify(rows.slice(from, from + 2_000))]);
  }
}

async function main(): Promise<void> {
  const { rows: existing } = await client.query('SELECT 1 FROM orgs LIMIT 1');
  if (existing.length > 0) throw new Error('The database already has a workspace: start from an empty one');
  const { rows: [defty] } = await client.query(`SELECT id FROM users WHERE email = 'deft-agent@system.local'`);
  if (!defty) throw new Error('Run pnpm db:seed first');
  await client.query('BEGIN');

  const old = { created_at: ago(HISTORY_DAYS * DAY), updated_at: ago(HISTORY_DAYS * DAY) };
  const password = hashSync(PASSWORD, `$2b$10$${'loadtestloadtestloadte'}`);
  await insert('orgs', [{ id: org, name: 'Load test', slug: 'load-test', timezone: 'Europe/Berlin', trust_level: 'conservative', agent_enabled: true, ai_config: {}, ...old }]);
  const preferences = (await client.query('SELECT notification_preferences FROM users WHERE id = $1', [defty.id])).rows[0]!.notification_preferences;
  await insert('users', people.map((person, index) => ({
    id: person.id, email: personEmail(index), name: person.name, kind: 'human', is_agent: false, timezone: 'Europe/Berlin', password_hash: password,
    password_version: 0, email_verified: true, show_read_receipts: true, notification_preferences: preferences,
    avatar_url: index < PEOPLE_WITH_PHOTO ? photo() : null, ...old,
  })));
  await insert('org_members', [...people.map(({ id }, index) => ({ id, role: index === 0 ? 'owner' : index < 3 ? 'admin' : 'member' })), { id: String(defty.id), role: 'member' }]
    .map(({ id, role }, index) => ({ id: identifier('membership', index), org_id: org, user_id: id, role, is_active: true, app_run_authorization_version: 1, joined_at: old.created_at, ...old })));
  await insert('onboarding_state', people.map(({ id }, index) => ({ id: identifier('onboarding', index), user_id: id, completed: true, ...old })));

  await insert('spaces', rooms.map((room, index) => ({
    id: room.id, org_id: org, name: room.name, type: room.type, is_default: index === 0, is_archived: false, agent_enabled: true, created_by: room.members[0], ...old,
  })));
  const messages = makeMessages();
  // Everybody has read up to some moment of the last two days.
  await insert('space_members', rooms.flatMap((room) => room.members.map((user) => ({ room, user }))).map(({ room, user }, index) => ({
    id: identifier('member', index), space_id: room.id, user_id: user, is_muted: false, notification_level: 'all', last_read_at: ago(next() * 2 * DAY), joined_at: old.created_at,
  })));
  await insert('messages', messages.map((message) => ({
    id: message.id, org_id: org, space_id: message.room.id, user_id: message.author, content: message.content, parent_id: message.parent,
    is_pinned: false, is_deleted: false, created_at: ago(message.at), updated_at: ago(message.at),
  })));

  // The first project holds most tasks: the board that is measured is not a small one.
  const projects = ['Main', 'Second', 'Third'].map((name, index) => ({ id: identifier('project', index), name, prefix: ['MAIN', 'SEC', 'THR'][index]!, share: [0.7, 0.2, 0.1][index]! }));
  await insert('projects', projects.map(({ id, name, prefix, share }) => ({
    id, org_id: org, name, prefix, lead_id: people[0]!.id, is_archived: false, is_deleted: false, task_counter: Math.round(share * TASKS), ...old,
  })));
  const tasks = projects.flatMap((project) => range(Math.round(project.share * TASKS)).map((index) => ({ project, number: index + 1 })));
  const taskRows = tasks.map(({ project, number }, index) => {
    const at = ago(next() * HISTORY_DAYS * DAY);
    return {
      id: identifier('task', index), org_id: org, project_id: project.id, number, title: words(5 + below(6)), description: paragraphs(DESCRIPTION_CHARACTERS),
      status: pick(['backlog', 'todo', 'todo', 'in_progress', 'in_progress', 'in_review', 'done', 'done']), priority: pick(['p0', 'p1', 'p2', 'p2', 'p3']),
      assignee_id: next() < 0.85 ? pick(people).id : null, created_by: pick(people).id, is_template: false, sort_order: number, is_deleted: false, created_at: at, updated_at: at,
    };
  });
  const labels = range(8).map((index) => ({ id: identifier('label', index), org_id: org, name: `label-${index + 1}`, color: '#6b7280', ...old }));
  await insert('labels', labels);
  await insert('tasks', taskRows);
  await insert('task_labels', taskRows.filter((_, index) => index % 2 === 0).map((task) => ({ task_id: task.id, label_id: pick(labels).id })));

  // Notices as the API writes them: of recent messages to the people in their room, and of assigned tasks.
  const recent = messages.slice(-8_000).filter((message) => !message.parent);
  await insert('notifications', range(NOTICES).map((index) => {
    const user = people[index % PEOPLE]!.id;
    const base = { id: identifier('notice', index), org_id: org, user_id: user, is_read: next() < 0.6 };
    if (index % 10 === 0) {
      const task = pick(taskRows);
      const at = ago(next() * 14 * DAY);
      return { ...base, type: 'task_assigned', title: 'You were assigned a task', body: task.title, link: `/tasks?task=${task.id}`, metadata: { task_id: task.id }, created_at: at, updated_at: at };
    }
    let message = pick(recent);
    while (message.author === user || !message.room.members.includes(user)) message = pick(recent);
    const direct = message.room.type.endsWith('dm');
    const mention = !direct && next() < 0.2;
    return {
      ...base, type: mention ? 'mention' : 'message', title: mention ? 'Someone mentioned you' : `Someone in #${message.room.name}`, body: message.content.slice(0, 120),
      link: `/chat?space=${message.room.id}&message=${message.id}`, metadata: { message_id: message.id, space_id: message.room.id, is_direct_message: direct },
      created_at: ago(message.at), updated_at: ago(message.at),
    };
  }));
  await client.query('COMMIT');
  await client.query('VACUUM ANALYZE');
  console.log(`Seeded: ${people.length} people, ${rooms.length} rooms, ${messages.length} messages, ${taskRows.length} tasks, ${NOTICES} notices (seed ${seed})`);
}

try { await main(); } finally { await client.end(); }
