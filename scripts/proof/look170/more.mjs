// What the look pictures need on top of the shared seed: a connected agent at
// work in the launch channel with one finished and one waiting approval, and a
// Defty answer. The agent's part goes through the public API and MCP. Defty's
// answer is written to the run's own throwaway database, because there is no
// model key in these runs.
// Usage: node look170/more.mjs --base <url> --private <dir> --out <dir>
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { sharedSession, eventually } from '../lib/api.mjs';
import { McpClient } from '../lib/mcp.mjs';
import { people, PASSWORD } from '../people.mjs';
import { sql, pinStandup } from '../lib/clock.mjs';
import { storyTime } from './time.mjs';
import { longContent } from './long.mjs';
import { installApp } from './app.mjs';
import { papers } from './papers.mjs';
import { talk } from './talk.mjs';

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : d; };
const BASE = arg('base');
const PRIVATE = path.resolve(arg('private'));
const OUT = path.resolve(arg('out'));
const file = path.join(PRIVATE, 'state.json');
const state = JSON.parse(fs.readFileSync(file, 'utf8'));
state.password = PASSWORD;
const nadia = sharedSession(state, BASE, 'nadia', people.nadia);
const lit = (v) => (v === null || v === undefined ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
const newId = () => `k${randomBytes(16).toString('hex').slice(0, 23)}`;
const problems = [...state.errors.map((e) => `seed: ${e.step}`)];
const step = async (name, fn) => {
  try { const v = await fn(); console.log('ok  ', name); return v; } catch (e) { problems.push(`${name}: ${String(e.message).slice(0, 300)}`); console.log('FAIL', name, e.message); return undefined; }
};
const launch = state.ids.spaces.launch;
const scout = state.ids.agents.scout;

// Nadia has read everything but two channels, so the side menu shows both kinds of row.
await step('read marks', async () => {
  const unread = new Set([state.ids.spaces.customers, state.ids.spaces.random]);
  for (const id of new Set(Object.values(state.ids.spaces))) {
    if (unread.has(id)) continue;
    await nadia.post(`/api/spaces/${id}/read`).catch((e) => { if (![403, 404].includes(e.status)) throw e; });
  }
});

// ---- the connected agent ----
const ask = (text) => nadia.post(`/api/messages/${launch}`, { content: `<p><@${scout.userId}|Scout> ${text}</p>` });
const mcp = new McpClient(BASE, scout.token, { label: 'Scout (scripted client)' });
const tool = (name, args) => mcp.call(name, { caller_employee_slug: scout.slug, ...args });
const idOf = (r) => (typeof r === 'string' ? JSON.parse(r) : r)?.action_id;

const first = await step('question to the agent', () => ask('which beta teams have not answered the pricing question yet? A short list is enough.'));
await step('agent answers', async () => {
  await mcp.initialize();
  await tool('fetch_unread', {}).catch(() => {});
  await tool('send_message', { target: { space_id: launch }, content: 'Three teams have not answered yet: Larkspur Health, Brindle & Co and Quayside Freight. I checked the beta tracker and the last two weeks of #customers.' });
});
await step('a finished approval', async () => {
  const id = idOf(await tool('request_human_approval', { action: 'send_message', summary: 'Post the pricing reminder in this channel',
    params: { source_message_id: first?.id, target: { space_id: launch }, content: 'Reminder for the launch team: pricing answers from Larkspur Health, Brindle & Co and Quayside Freight are due tomorrow at noon.' } }));
  await nadia.post(`/api/agent/actions/${id}/approve`, {});
  await eventually(async () => JSON.stringify(await nadia.get(`/api/messages/${launch}?limit=20`)).includes('are due tomorrow at noon'), { tries: 10 });
});
const second = await step('a second question', () => ask('please ask Larkspur Health for a date. Show me the message first.'));
await step('agent answers again', async () => {
  await tool('fetch_unread', {}).catch(() => {});
  await tool('send_message', { target: { space_id: launch }, content: 'The message is ready. I will post it when you approve.' });
});
await step('a waiting approval in the channel', () => tool('request_human_approval', { action: 'send_message', summary: 'Post the question for Larkspur Health in this channel',
  params: { source_message_id: second?.id, target: { space_id: launch }, content: 'Question for Larkspur Health: which day this week can you confirm the Team plan for your 180 checks?' } }));
await step('a waiting approval for a task', async () => {
  const task = state.ids.tasks['Launch blog post'];
  if (!task) throw new Error('no such task in the seed');
  await tool('request_human_approval', { action: 'add_task_comment', summary: 'Add the three missing answers to the launch post task', params: { task_id: task.id, comment: 'Pricing answers are still missing from Larkspur Health, Brindle & Co and Quayside Freight.' } });
});

// ---- what the Tasks and Drive pictures need ----
await step('subtasks and a changed description', async () => {
  const id = state.ids.tasks['Status page: public page with 90-day uptime strip'].id;
  for (const t of ['Check the colours in dark mode', 'Write the tooltip text']) await nadia.post(`/api/projects/${state.ids.projects.launch}/tasks`, { parent_task_id: id, title: t, status: 'todo', priority: 'p2' });
  await nadia.patch(`/api/tasks/${id}`, { description: '<p>A public page per workspace with a 90-day strip per check. Colours follow the incident severity.</p>' });
});
await step('a mention group, a task rule and a team', async () => {
  const id = (key) => state.sessions[key].userId;
  await nadia.post('/api/groups', { name: 'Launch crew', handle: 'launch-crew', description: 'Everyone working on Beacon 2.0', member_ids: [nadia.userId, id('kai'), id('mei')] });
  await nadia.post('/api/workflows', { name: 'Tell Kai when a task is done', trigger_type: 'task.status_changed', trigger_config: { to_status: 'done' }, action_type: 'notify', action_config: { kind: 'notify', user_id: id('kai') }, is_active: true });
  const team = await nadia.post('/api/teams', { name: 'Product', handle: 'product', description: 'Plans and builds Beacon.', lead_user_id: nadia.userId, member_ids: [id('kai'), id('mei'), id('jonah')] });
  await nadia.post(`/api/teams/${(team.team ?? team).id}/resources`, { resource_type: 'project', resource_id: state.ids.projects.launch });
});
await step('an agent in the company drive', () => nadia.post(`/api/drives/${state.ids.drives.company}/members`, { principal_type: 'user', principal_id: scout.userId, role: 'edit' }));

// ---- long and full content, and an App with a screen ----
const long = await longContent({ nadia, state, sql, lit, step });
const app = await installApp({ nadia, step });

// ---- documents with comments, versions and a suggestion, and an outside app that asks for access ----
const others = Object.fromEntries(['kai', 'mei'].map((k) => [k, sharedSession(state, BASE, k, people[k])]));
const paper = await papers({ base: BASE, nadia, as: (k) => others[k], state, scout, tool, sql, lit, step, drive: long.longDrive });
const chat = await talk({ base: BASE, nadia, as: (k) => others[k], state, sql, lit, step, newId });

// ---- what the no-stripes pictures need: calendar items, quotes and a callout ----
// The week of 14 December gets a kickoff at 09:00, a 15-minute call and two calls at the same time on Thursday,
// and a task due on Saturday (the all-day row and the month's task chip). The public API makes no all-day event,
// so the all-day row shows the task. A quote waits in a thread of #design, a document holds a quote and a callout,
// and a Knowledge page holds a quote.
const stripes = {};
await step('stripes: a week of calendar items', async () => {
  for (const [title, from, to] of [['Kickoff', '09:00', '10:00'], ['Quick sync', '11:00', '11:15'], ['Pricing review', '13:00', '14:00'], ['Support handover', '13:30', '14:30']]) {
    await nadia.post('/api/events', { title, start: `2026-12-17T${from}:00.000Z`, end: `2026-12-17T${to}:00.000Z` });
  }
  await nadia.post(`/api/projects/${state.ids.projects.launch}/tasks`, { title: 'Send the launch recap', status: 'todo', priority: 'p2', assignee_id: nadia.userId, due_date: '2026-12-19' });
});
await step('stripes: a quote in a thread', async () => {
  const say = async (who, content, parent_id) => { const r = await who.post(`/api/messages/${chat.talk}`, { content, ...(parent_id ? { parent_id } : {}) }); return (r.message ?? r).id; };
  stripes.quoteThread = await say(others.kai, '<p>Notes from the colour review are in. One line from the research stood out:</p><blockquote><p>People read the dot before they read the colour.</p></blockquote>');
  await say(others.mei, '<blockquote><p>People read the dot before they read the colour.</p></blockquote><p>Then the dot carries the meaning, and the colour only helps.</p>', stripes.quoteThread);
});
await step('stripes: a document with a quote and a callout', async () => {
  const md = [
    '# Status strip notes', '',
    'What we learned in the colour review on Thursday.', '',
    '> People read the dot before they read the colour.', '',
    '<div data-callout="" data-emoji="💡"><p>Every amber and red day also gets a dot, so colour is never the only sign.</p></div>', '',
    'Mei checks the strip on a phone before the launch.', '',
  ].join('\n');
  const body = Buffer.from(md, 'utf8');
  const r = await nadia.req('POST', `/api/documents/import?${new URLSearchParams({ drive_id: long.longDrive, filename: 'Status strip notes.md', format: 'markdown' })}`, undefined, { form: body, headers: { 'content-type': 'text/markdown', 'content-length': String(body.length) } });
  stripes.quoteDoc = r.import.documents[0].id;
  const content = JSON.stringify(await nadia.get(`/api/documents/${stripes.quoteDoc}?content=1`));
  for (const kind of ['blockquote', 'callout']) if (!content.includes(`"type":"${kind}"`)) throw new Error(`the document has no ${kind}`);
});
await step('stripes: a Knowledge page with a quote', async () => {
  const page = await nadia.post('/api/wiki', { title: 'How we show status', type: 'concept', scope: 'org',
    content: 'Status is shown with a mark and a word, and colour only helps.\n\n> People read the dot before they read the colour.\n\nThis holds for the status strip, the incident list and the e-mails.' });
  stripes.quoteWiki = page.slug;
});

// ---- Defty ----
await step('a Defty answer', async () => {
  const defty = state.ids.defty ?? sql("SELECT id FROM users WHERE email = 'deft-agent@system.local' LIMIT 1;");
  const org = sql(`SELECT org_id FROM spaces WHERE id = ${lit(launch)};`);
  const task = Object.entries(state.ids.tasks).find(([title]) => /blog post/i.test(title));
  const doc = state.ids.docs.brief;
  const question = newId(); const answer = newId();
  const text = 'Three things are still open before Wednesday:\n\n- **Launch blog post** is in progress with Jonah.\n- **Custom domain with DNS check** waits for the status page.\n- Pricing answers from three beta teams are due tomorrow.\n\nEverything else in the launch brief is done.';
  const meta = {
    agent_blocks: [
      { type: 'tool_use', id: 'toolu_look_1', name: 'search_tasks', input: { project: 'Beacon 2.0 launch', status: 'open' } },
      { type: 'text', text },
    ],
    citations: [
      ...(doc ? [{ type: 'document', id: doc, title: 'Beacon 2.0 launch brief', url: `/d/${doc}` }] : []),
      ...(task ? [{ type: 'task', id: task[1].id, title: task[0], url: `/tasks?task=${task[1].id}` }] : []),
    ],
  };
  const insert = (id, user, content, metadata, after) => `INSERT INTO messages (id, org_id, space_id, user_id, content, metadata, created_at, updated_at) VALUES (${lit(id)}, ${lit(org)}, ${lit(launch)}, ${lit(user)}, ${lit(content)}, ${metadata ? `${lit(JSON.stringify(metadata))}::jsonb` : 'NULL'}, now() + interval '${after} seconds', now() + interval '${after} seconds');`;
  sql(`BEGIN; ${insert(question, nadia.userId, `<p><@${defty}|Defty> what is still open before Wednesday?</p>`, null, 0)} ${insert(answer, defty, text, meta, 1)} COMMIT;`);
});
await new Promise((r) => setTimeout(r, 2500));
await step('launch channel read', () => nadia.post(`/api/spaces/${launch}/read`));
await step('standup at its usual time', async () => pinStandup(storyTime()));

// Background work from all of this (notifications, search) finishes before the copy.
await step('background work finished', () => eventually(() => Number(sql("SELECT count(*) FROM job_queue WHERE status IN ('pending','running') AND cron_key IS NULL AND run_at <= now() + interval '30 seconds';")) === 0, { tries: 40, waitMs: 3000 }));

// ---- what the Notifications pictures need ----
await step('four notifications cleared', async () => {
  for (const [lane, many] of [['updates', 3], ['needs_you', 1]]) {
    const { items } = await nadia.get(`/api/attention?lane=${lane}&state=open&limit=60`);
    for (const item of items.filter((i) => !i.approval && i.source_type !== 'document_access_request').slice(-many)) await nadia.post(`/api/attention/${item.id}/resolve`, { resolution: 'dismissed' });
  }
});

// ---- what the page paths need ----
const one = (q) => { try { return sql(q).split('\n')[0] || null; } catch { return null; } };
const title = 'Status page: public page with 90-day uptime strip';
const spaceOf = (key, type) => Object.entries(state.ids.spaces).find(([k]) => k.startsWith('dm:') === (type === 'dm') && k.slice(type === 'dm' ? 3 : 0).split('+').includes(key))?.[1];
const vars = {
  // What a member and a guest open where the owner opens something of their own.
  member: { dm: spaceOf('mei', 'dm') },
  guest: { space: state.ids.spaces.copy, general: state.ids.spaces.copy, doc: state.ids.docs.voice, dm: spaceOf('aria', 'dm') },
  agentSlug: scout?.slug, log: state.ids.files.probeLog,
  space: launch, general: state.ids.spaces.general, dm: state.ids.spaces['dm:nadia+kai'],
  thread: one(`SELECT parent_id FROM messages WHERE space_id = ${lit(launch)} AND parent_id IS NOT NULL AND is_deleted = false GROUP BY parent_id ORDER BY count(*) DESC, min(created_at) DESC LIMIT 1;`),
  project: state.ids.projects.launch, task: state.ids.tasks[title]?.id, doc: state.ids.docs.brief, sheet: state.ids.sheets.pricing,
  drive: state.ids.drives.company, file: state.ids.files.statusMock, pdf: state.ids.files.onePager, agent: scout?.employeeId,
  skill: one('SELECT slug FROM skills WHERE org_id IS NULL ORDER BY slug LIMIT 1;'),
  wiki: one('SELECT slug FROM wiki_pages WHERE is_deleted = false ORDER BY slug LIMIT 1;') ?? one('SELECT slug FROM wiki_pages ORDER BY slug LIMIT 1;'),
  contact: Object.values(state.ids.contacts)[0]?.contactId,
  approval: one(`SELECT id FROM agent_actions WHERE approval_status = 'pending' AND params::text LIKE '%which day this week can you confirm%' ORDER BY created_at DESC LIMIT 1;`),
  ...long, ...app, ...paper, ...chat, ...stripes,
};
state.sessions = { ...state.sessions, nadia: nadia.toJSON(), ...Object.fromEntries(Object.entries(others).map(([k, s]) => [k, s.toJSON()])) };
delete state.password;
fs.writeFileSync(file, JSON.stringify(state, null, 2));
fs.writeFileSync(path.join(PRIVATE, 'vars.json'), JSON.stringify(vars, null, 2));
fs.writeFileSync(path.join(OUT, 'seed-problems.json'), JSON.stringify(problems, null, 2));
console.log(`made-up company ready; ${problems.length} problem(s)`);
