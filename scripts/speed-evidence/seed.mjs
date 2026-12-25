// Puts one made-up company into a freshly started app, through the public API, as the people themselves.
// Then a short SQL file moves everything to fixed days before today, so both sides of a comparison show the same dates.
// Writes seed.json (people, sessions, ids) and backdate.sql. Every person, company and text here is made up.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { Session, option, picture, until } from './lib.mjs';

const out = option('out');
const PASSWORD = 'made-up-people-only-1';
const person = (name, role, title) => ({ name, role, title, email: `${name.split(' ')[0].toLowerCase()}@larkfield.example`, password: PASSWORD });
const people = {
  tilda: person('Tilda Voss', 'owner', 'Studio lead'),
  omar: person('Omar Reyes', 'admin', 'Producer'),
  june: person('June Halloran', 'member', 'Designer'),
  pavel: person('Pavel Brandt', 'member', 'Engineer'),
};
const as = Object.fromEntries(Object.entries(people).map(([key, value]) => [key, new Session(value)]));
const sql = [];
const quote = (value) => `'${String(value).replaceAll("'", "''")}'`;
/** `days` before today at `minutes` past nine in the pack's timezone, as the UTC time the database keeps. */
const at = (days, minutes = 0) => {
  const date = new Date();
  date.setDate(date.getDate() - days);
  date.setHours(9, minutes, 0, 0);
  return date.toISOString().replace('T', ' ').replace('Z', '');
};
/** A calendar day, `days` from today. */
const day = (days) => {
  const date = new Date();
  date.setDate(date.getDate() + days);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};

// ---- people ----
as.tilda.take(await as.tilda.post('/api/auth/signup', { name: people.tilda.name, email: people.tilda.email, password: PASSWORD, org_name: 'Larkfield Studio' }));
for (const key of ['omar', 'june', 'pavel']) {
  const invite = await as.tilda.post('/api/members/invite', { email: people[key].email, role: people[key].role });
  const token = new URLSearchParams(new URL(invite.invite_url).hash.slice(1)).get('token') ?? new URL(invite.invite_url).searchParams.get('token');
  await as[key].post('/api/invites/accept', { token, name: people[key].name, password: PASSWORD });
  await as[key].login();
}
for (const [key, session] of Object.entries(as)) {
  await session.patch('/api/auth/onboarding', { completed: true });
  await session.patch('/api/auth/me', { title: people[key].title });
}
const members = await as.tilda.get('/api/members');
const list = Array.isArray(members) ? members : members.members;
for (const value of Object.values(people)) value.id = list.find((row) => row.email === value.email).id;
const defty = list.find((row) => row.email === 'deft-agent@system.local') ?? list.find((row) => row.kind === 'agent');
const mention = (key) => `<@${people[key].id}|${people[key].name}>`;

// ---- rooms and messages ----
const spaces = {};
const existing = await as.tilda.get('/api/spaces');
for (const [name, description] of [
  ['general', 'News for everyone'], ['launch', 'Everything for the spring launch'], ['design', 'Drafts and reviews'],
  ['support', 'Questions from customers'], ['random', 'Lunch, links and music'],
]) {
  const found = (Array.isArray(existing) ? existing : existing.spaces).find((space) => space.name === name);
  const space = found ?? await as.tilda.post('/api/spaces', { name, type: 'public', description });
  spaces[name] = space.id;
  for (const key of ['omar', 'june', 'pavel']) {
    await as.tilda.post(`/api/spaces/${space.id}/members`, { user_id: people[key].id }).catch((error) => { if (!/ (400|409) /.test(error.message)) throw error; });
  }
}
spaces.dm = (await as.omar.post('/api/spaces', { name: 'Omar and Tilda', type: 'dm', user_ids: [people.tilda.id] })).id;

const LINES = [
  'The draft is ready for a first look.', 'Thanks, reading it now.', 'Can we move the review to Thursday?', 'Thursday works for me.',
  'I left three comments on the second page.', 'Good catch, fixed.', 'The new colours read well on a phone.', 'Agreed. The contrast is much better.',
  'Who has the latest numbers?', 'They are in the budget sheet, second column.', 'Let us keep the short version of the intro.', 'Done.',
];
const authors = ['tilda', 'omar', 'june', 'pavel'];
const post = async (key, room, content, when, more = {}) => {
  const message = await as[key].post(`/api/messages/${spaces[room]}`, { content, ...more });
  sql.push(`UPDATE messages SET created_at = ${quote(when)}, updated_at = ${quote(when)} WHERE id = ${quote(message.id)};`);
  return message.id;
};
// One after the other, so the notifications they make are always in the same order.
for (const [r, room] of ['general', 'launch', 'design', 'support', 'random'].entries()) {
  for (let n = 0; n < 40; n += 1) {
    await post(authors[(n * 7 + r + Math.floor(n / 3)) % 4], room, `<p>${LINES[(n * 5 + r) % LINES.length]}</p>`, at(4, r + n * 9));
  }
  await post(authors[r % 4], room, `<p>Hello #${room}, this is the start of a new day.</p>`, at(3, r));
}
const upload = async (key, name, bytes, type = 'image/png') => {
  const form = new FormData();
  form.append('file', new Blob([bytes], { type }), name);
  const answer = await as[key].call('POST', '/api/upload', form);
  return answer.id ?? answer.file?.id;
};
const messages = {};
messages.text = await post('omar', 'launch', '<p>Plan for the <strong>spring launch</strong>:</p><ul><li><p>Freeze the copy on Monday</p></li><li><p>Send the press kit on Tuesday</p></li><li><p>Open the doors on <em>Wednesday</em></p></li></ul><p>The page is at <a href="https://larkfield.example/spring">larkfield.example/spring</a>.</p>', at(3, 20));
messages.code = await post('pavel', 'launch', '<p>The counter on the page is this small:</p><pre><code class="language-javascript">export function daysLeft(today, launch) {\n  const day = 24 * 60 * 60 * 1000;\n  return Math.max(0, Math.ceil((launch - today) / day));\n}</code></pre>', at(3, 31));
messages.pictures = await post('june', 'launch', '<p>Two covers to choose from</p>', at(3, 42), {
  file_ids: [await upload('june', 'cover-morning.png', picture(205)), await upload('june', 'cover-evening.png', picture(20))],
});
await until(() => as.tilda.post(`/api/messages/${messages.pictures}/reactions`, { emoji: '🎉' }), 'a reaction');
await as.omar.post(`/api/messages/${messages.pictures}/reactions`, { emoji: '🎉' });
await as.pavel.post(`/api/messages/${messages.pictures}/reactions`, { emoji: '👍' });
for (const [n, [key, text]] of [['tilda', 'The morning one, please.'], ['omar', 'Same here. It matches the poster.'], ['june', 'Morning it is. Exporting the sizes now.']].entries()) {
  await post(key, 'launch', `<p>${text}</p>`, at(3, 45 + n * 3), { parent_id: messages.pictures });
}
await as.tilda.post(`/api/messages/${messages.pictures}/thread-read`);
await post('tilda', 'launch', '<p>Defty, what is left before the launch?</p>', at(3, 60));
// The answer card is stored as the assistant stores it. No model is called anywhere in this pack.
messages.defty = '5eed0000-0000-4000-8000-000000000001';
const answer = {
  agent_blocks: [
    { type: 'tool_use', id: 'made_up_1', name: 'list_tasks', input: { project: 'Spring launch', status: 'todo' } },
    { type: 'text', text: 'Three tasks are left.' },
  ],
  model: 'made-up-model', tokens_in: 1200, tokens_out: 80,
};
sql.push(`INSERT INTO messages (id, org_id, space_id, user_id, content, metadata, created_at, updated_at) SELECT ${quote(messages.defty)}, org_id, id, ${quote(defty.id)}, ${quote('<p>Three tasks are left before the launch: <strong>Freeze the copy</strong>, <strong>Print the posters</strong> and <strong>Test the sign-up form</strong>. The first one is due soonest.</p>')}, ${quote(JSON.stringify(answer))}::jsonb, ${quote(at(3, 61))}, ${quote(at(3, 61))} FROM spaces WHERE id = ${quote(spaces.launch)};`);
await post('omar', 'launch', '<p>Clear. I will take the posters.</p>', at(3, 70));

await post('tilda', 'dm', '<p>Do you have the venue contract?</p>', at(3, 80));
await post('omar', 'dm', '<p>Yes, signed this morning.</p>', at(2, 5));
const shown = [await post('omar', 'dm', '<p>I put the scan in the drive.</p>', at(2, 6))];
shown.push(await post('june', 'support', '<p>A customer asks if tickets can be changed.</p>', at(2, 10)));
await post('june', 'support', `<p>${mention('tilda')} can you confirm the refund wording?</p>`, at(2, 12));
await post('pavel', 'design', `<p>${mention('tilda')} the icons are exported.</p>`, at(2, 20));
// Read up to a fixed point: two unread rooms and one unread direct chat for Tilda, nothing unread for the others.
sql.push(`UPDATE space_members SET last_read_at = now(), joined_at = ${quote(at(6))};`);
sql.push(`UPDATE space_members SET last_read_at = ${quote(at(3, 200))} WHERE user_id = ${quote(people.tilda.id)} AND space_id IN (${[spaces.dm, spaces.support, spaces.design].map(quote).join(', ')});`);

// Of the rows that ordinary messages made in the Notifications lists, only those of the two newest unread ones are still
// open, each for one message: as if everybody had cleared the older ones.
const plain = "(dedupe_key LIKE 'message:%' OR dedupe_key LIKE 'room:%')";
sql.push(`UPDATE attention_items SET event_count = 1 WHERE ${plain};`);
sql.push(`UPDATE attention_items SET state = 'resolved', resolution = 'dismissed', resolved_at = now() WHERE ${plain} AND source_id NOT IN (${shown.map(quote).join(', ')});`);

// ---- work ----
const project = await as.tilda.post('/api/projects', { name: 'Spring launch', prefix: 'SPR', description: 'Doors open on Wednesday', color: '#0f766e' });
const second = await as.tilda.post('/api/projects', { name: 'Website care', prefix: 'WEB', description: 'Small fixes', color: '#7c3aed' });
const tasks = {};
for (const [n, [title, status, priority, who, due]] of [
  ['Freeze the copy', 'todo', 'p1', 'tilda', 2], ['Print the posters', 'todo', 'p2', 'omar', 4], ['Test the sign-up form', 'todo', 'p1', 'pavel', 3],
  ['Draw the seating plan', 'in_progress', 'p2', 'june', 5], ['Write the press kit', 'in_progress', 'p1', 'tilda', 1], ['Check the sound system', 'in_review', 'p3', 'omar', 6],
  ['Book the venue', 'done', 'p0', 'omar', -3], ['Choose the cover', 'done', 'p2', 'june', -2], ['Plan the after-party', 'backlog', 'p3', 'pavel', 9], ['Collect quotes from guests', 'backlog', 'p3', 'june', 12],
].entries()) {
  const task = await as.tilda.post('/api/tasks', {
    project_id: project.id, title, status, priority, assignee_id: people[who].id, due_date: day(due),
    description: n === 4 ? '<p>One page, two pictures and a short quote.</p><ul><li><p>Facts and dates</p></li><li><p>Contact details</p></li></ul>' : null,
  });
  tasks[title] = { id: task.id, key: `SPR-${n + 1}` };
}
for (const title of ['Fix the footer link', 'Update the opening hours', 'Shrink the header picture']) {
  await as.omar.post('/api/tasks', { project_id: second.id, title, status: 'todo', priority: 'p2', assignee_id: people.tilda.id, due_date: day(7) });
}
await as.omar.post(`/api/tasks/${tasks['Write the press kit'].id}/comments`, { content: '<p>The quote from the mayor is in. Please check the spelling.</p>' });
await as.june.post(`/api/tasks/${tasks['Write the press kit'].id}/comments`, { content: '<p>Pictures are ready in both sizes.</p>' });

// ---- knowledge and documents ----
const wiki = [];
for (const [title, type, summary, content] of [
  ['How we announce things', 'procedure', 'Who writes, who checks and where it goes', '## Steps\n\n1. Write a draft in the drive\n2. Ask one person to check it\n3. Post it in #general\n\nKeep it under **two hundred** words.'],
  ['Doors open on Wednesday', 'decision', 'The launch day is fixed', 'We open on **Wednesday** at ten. The venue is booked and the press knows.'],
  ['Riverside Hall', 'entity', 'The venue for the launch', 'A hall for two hundred guests. The sound desk is on the left.'],
  ['Tone of voice', 'preference', 'Short, warm and clear', 'Short sentences. No jokes about the weather.'],
]) wiki.push((await as.tilda.post('/api/wiki', { title, type, summary, content, tags: ['launch'] })).slug);
const made = await as.tilda.post('/api/drives', { name: 'Studio files', kind: 'open', default_role: 'edit' });
const drive = made.drive?.id ?? made.id;
const markdown = '# Launch plan\n\nThe doors open on **Wednesday** at ten.\n\n## Before the day\n\n- Freeze the copy\n- Print the posters\n- Test the sign-up form\n\n## On the day\n\n1. Sound check at eight\n2. Volunteers arrive at nine\n3. Doors at ten\n\n> Keep the side entrance free.\n\n| Role | Person |\n| --- | --- |\n| Door | Omar |\n| Sound | Pavel |\n';
const importText = async (driveId, name, text) => {
  const answer = await as.tilda.call('POST', `/api/documents/import?${new URLSearchParams({ drive_id: driveId, filename: `${name}.md`, format: 'markdown' })}`, new TextEncoder().encode(text), { 'content-type': 'text/markdown' });
  const id = answer.import?.documents?.[0]?.id;
  if (!id) throw new Error(`${name} was not imported`);
  return id;
};
const documentId = await importText(drive, 'Launch plan', markdown);
// The photo of the slash menu types into this one, so the plan itself never changes.
const other = await as.tilda.post('/api/drives', { name: 'Drafts', kind: 'open', default_role: 'edit' });
const draftId = await importText(other.drive?.id ?? other.id, 'Speech draft', 'Welcome to the hall.\n\nThank you all for coming.\n');
const sheet = async (title, csv) => (await as.tilda.post('/api/documents/import-csv', { drive_id: drive, title, csv, delimiter: ',', has_header: true, import_formulas: true })).document.id;
const budget = await sheet('Launch budget', 'Item,Planned,Spent,Left\nVenue,1800,1800,=B2-C2\nPosters,240,210,=B3-C3\nSound,600,0,=B4-C4\nFood,950,125,=B5-C5\n');
const guestRows = Array.from({ length: 3000 }, (_, n) => [`Guest ${n + 1}`, `Table ${(n % 40) + 1}`, ['Yes', 'No', 'Maybe'][n % 3], (n * 37) % 100, (n * 53) % 1000, `Row ${n + 1}`, n % 7, (n * 11) % 365].join(','));
const guests = await sheet('Guest list', `Name,Table,Coming,Age,Number,Note,Day,Score\n${guestRows.join('\n')}\n`);

// ---- one approval waiting for Tilda ----
sql.push(`INSERT INTO agent_actions (id, org_id, user_id, conversation_id, source, action, params, approval_tier, approval_status, created_at, updated_at) SELECT '5eed0000-0000-4000-8000-000000000002', org_id, ${quote(people.tilda.id)}, id, 'native', 'post_message', ${quote(JSON.stringify({ space_id: spaces.general, content: 'Reminder: the copy freezes on Monday.' }))}::jsonb, 'quick', 'pending', ${quote(at(2, 30))}, ${quote(at(2, 30))} FROM spaces WHERE id = ${quote(spaces.launch)};`);

// Everything made by the seed itself is moved back three days, in the order it was made.
for (const [table, columns] of Object.entries({
  tasks: ['created_at', 'updated_at'], task_activity: ['created_at'], task_comments: ['created_at', 'updated_at'], notifications: ['created_at', 'updated_at'],
  projects: ['created_at', 'updated_at'], spaces: ['created_at', 'updated_at'], wiki_pages: ['created_at', 'updated_at', 'last_confirmed_at'], wiki_page_versions: ['created_at'], wiki_log: ['created_at'],
  drives: ['created_at', 'updated_at'], documents: ['created_at', 'updated_at', 'last_edited_at'], document_versions: ['created_at'], files: ['created_at'],
  attention_items: ['created_at', 'updated_at', 'last_event_at'], attention_events: ['created_at'], document_spreadsheets: ['created_at', 'updated_at'],
  users: ['created_at'], org_members: ['joined_at', 'created_at'],
})) {
  for (const column of columns) {
    sql.push(`DO $$ BEGIN IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = '${table}' AND column_name = '${column}') THEN EXECUTE 'UPDATE ${table} SET ${column} = ${column} - interval ''3 days'''; END IF; END $$;`);
  }
}

writeFileSync(path.join(out, 'seed.json'), JSON.stringify({ people, spaces, messages, project: project.id, tasks, wiki, drive, documentId, draftId, budget, guests, defty: { id: defty.id, name: defty.name } }, null, 2));
writeFileSync(path.join(out, 'backdate.sql'), `${sql.join('\n')}\n`);
console.log('Seeded the made-up company.');
