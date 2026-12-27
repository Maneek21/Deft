// Defty, agents and what they report. FIX172_PHASE=before runs the same photos on the commit before this work, with
// what that commit does; without it every photo shows and checks the result.
import { randomUUID } from 'node:crypto';
import { API } from '../lib.mjs';

const before = process.env.FIX172_PHASE === 'before';
const phase = before ? 'before' : 'after';

export const title = `Agents and what they report (${phase})`;
export const hosted = false;

const HELPER = 'Harbour Helper';
const DECISION = '7b1d0c52-3c0e-4a53-9f0a-5d1c2e3f4a5b';
const doc = (...texts) => ({ type: 'doc', content: texts.map((text) => ({ type: 'paragraph', content: [{ type: 'text', text }] })) });
let made;

export async function setup({ api, company, db }) {
  const { owner, member } = company.people;
  const [{ org_id: org }] = await db('SELECT org_id FROM projects WHERE id = $1', [company.project]);
  await api('member', 'PATCH', '/api/auth/me', { timezone: 'Asia/Kolkata' });

  // Documents in the drive everyone in the workspace can open.
  await api('owner', 'GET', '/api/drives');
  const [{ id: drive }] = await db(`SELECT id FROM drives WHERE org_id = $1 AND kind = 'open' ORDER BY created_at LIMIT 1`, [org]);
  const create = async (name, ...texts) => {
    const answer = await api('owner', 'POST', '/api/documents', { drive_id: drive, title: name, json: doc(...texts) });
    return (answer.document ?? answer).id;
  };
  const programme = await create('Fair programme', 'The gates open at nine.', 'Musicians play from noon until the evening.');
  const letter = await create('Letter to the neighbours', 'The fair is on Saturday.', 'Please keep the lane free for deliveries.');
  const route = await create('Route of the parade', 'We start at the old mill.', 'We end at the market square.');

  // Nadia's own AI app, connected with a personal key, changes two of them.
  const { token } = await api('owner', 'POST', '/api/mcp-access/tokens', { name: 'Claude Code', scopes: ['read:workspace', 'write:workspace'] });
  const tool = async (name, args) => {
    const response = await fetch(`${API}/api/mcp/v1`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const { result, error } = await response.json();
    if (error || result.isError) throw new Error(`${name}: ${error?.message ?? result.content[0].text}`);
    return JSON.parse(result.content[0].text);
  };
  await api('owner', 'PATCH', '/api/document-settings', { agent_edit_mode: 'suggest' });
  const edit = async (id, text, summary) => {
    const [{ block }] = await db(`SELECT content_json->'content'->1->'attrs'->>'id' AS block FROM documents WHERE id = $1`, [id]);
    const { read_id } = await tool('document_get', { document_id: id });
    await tool('document_edit', { document_id: id, read_id, ops: [{ op: 'replace', block_id: block, markdown: text }], summary, idempotency_key: randomUUID() });
  };
  await edit(programme, 'Musicians play from noon until six.', 'Give the music an end');
  await edit(letter, 'Please keep the lane free from eight to ten.', 'Say when the lane must be free');
  const { mine: [waiting] } = await api('owner', 'GET', `/api/documents/${letter}/suggestions`);
  const { suggestion } = await api('owner', 'GET', `/api/documents/${letter}/suggestions/${waiting.id}`);
  await api('owner', 'POST', `/api/documents/${letter}/suggestions/${waiting.id}/apply`, { block_ids: 'all', revision: suggestion.revision });

  // An agent everyone in the team can use, and what it did.
  const { employee, user_id: helperUser } = await api('owner', 'POST', '/api/agent-employees', { name: HELPER, role: 'custom', system_prompt: 'Help with the fair.' });
  const team = await api('owner', 'POST', '/api/teams', { name: 'Fair crew', member_ids: [member.id] });
  await api('owner', 'PUT', `/api/agent-employees/${employee.id}/access-preset`, { preset: 'team', allowed_team_ids: [(team.team ?? team).id], allowed_user_ids: [] });
  const act = (values) => {
    const row = { id: randomUUID(), org_id: org, approval_tier: 'quick', approval_status: 'pending', ...values };
    const keys = Object.keys(row);
    return db(`INSERT INTO agent_actions (${keys.join(', ')}) VALUES (${keys.map((_, n) => `$${n + 1}`).join(', ')}) RETURNING id`,
      keys.map((key) => (row[key] !== null && typeof row[key] === 'object' && !(row[key] instanceof Date) ? JSON.stringify(row[key]) : row[key])));
  };
  for (const name of ['Print the posters', 'Order the name badges', 'Draw the floor plan']) {
    await act({ user_id: owner.id, agent_employee_id: employee.id, action: 'task_create', params: { title: name }, result: { id: company.tasks[name] }, approval_status: 'approved', executed_at: new Date(), source: 'mcp' });
  }
  await act({ user_id: owner.id, agent_employee_id: employee.id, action: 'create_document', params: { title: 'Route of the parade' }, result: { document_id: route }, approval_status: 'approved', executed_at: new Date(), source: 'mcp' });

  // Defty's proposals in Priya's own chat with it.
  const [{ id: defty }] = await db(`SELECT id FROM users WHERE email = 'deft-agent@system.local'`);
  const { id: chat } = await api('member', 'POST', '/api/spaces', { name: 'dm', type: 'dm', user_ids: [defty] });
  const propose = async (text, action, params) => {
    const [message] = await db(`INSERT INTO messages (id, org_id, space_id, user_id, content, metadata) VALUES ($1, $2, $3, $4, $5, '{"is_agent_reply":true}') RETURNING id`,
      [randomUUID(), org, chat, defty, text]);
    const [row] = await act({ user_id: member.id, conversation_id: chat, message_id: message.id, tool_use_id: `toolu_${randomUUID()}`, source: 'mention', action, params });
    return row.id;
  };
  const decision = await propose('I can mark that decision as done.', 'mark_decision_implemented', { decision_id: DECISION });
  const day = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
  const reminder = await propose('I can remind you.', 'create_reminder', { content: 'Call the caterer', remind_at: `${day}T12:33:53Z` });
  const page = await propose('I can write that down.', 'add_knowledge', { title: 'Where the lamps are kept', content: 'In the shed behind the hall.', type: 'note', space_name: 'general' });
  const [{ block }] = await db(`SELECT content_json->'content'->0->'attrs'->>'id' AS block FROM documents WHERE id = $1`, [route]);
  made = { programme, letter, route, block, helper: employee.id, helperUser, chat, decision, reminder, page, day };
}

export async function run({ open, photo, video, step, check, seen, api, company, until, sleep }) {
  const shot = (page, name, options) => photo(page, `${phase} ${name}`, options);
  /** The result, or on the earlier commit what it did instead. */
  const both = (what, after, old) => check(before ? `The earlier commit does not do this yet: ${what}` : what, before ? old : after);
  const absent = async (locator) => { await sleep(1500); return await locator.count() === 0; };
  const nadia = company.people.owner.name;

  // ── A suggestion made through a person's own app ──
  for (const screen of [{}, { phone: true }]) {
    const page = await open('owner', screen);
    await page.goto(`/d/${made.programme}`);
    await seen(page, /suggested change/);
    await both('The line over the document names the app', () => seen(page, 'Claude Code (AI app) has 1 suggested change for you'),
      () => seen(page, `${nadia} has 1 suggested change for you`));
    await shot(page, 'a suggestion names the app');
  }
  {
    const page = await open('owner', { theme: 'dark' });
    await page.goto(`/d/${made.programme}`);
    await page.getByRole('button', { name: 'Review changes' }).click();
    await both('The review names the app', () => seen(page, /Claude Code \(AI app\)/), () => absent(page.getByText(/AI app/)));
    await shot(page, 'the review names the app');
  }
  {
    const page = await open('owner');
    await page.goto(`/d/${made.letter}`);
    await seen(page, 'from eight to ten');
    await page.getByRole('button', { name: 'History' }).click();
    await both('The history names the app', () => seen(page, `Claude Code (AI app) for ${nadia}`), () => seen(page, `${nadia} for ${nadia}`));
    await both('The changed text names the app', async () => { await until(async () => /Claude Code \(AI app\) · for/.test(await page.locator('[data-agent-highlight-label]').first().innerText()), 'the label'); },
      async () => { await until(async () => (await page.locator('[data-agent-highlight-label]').first().innerText()).startsWith(nadia), 'the label'); });
    await shot(page, 'the history names the app');
  }

  // ── Approval cards and what Defty says afterwards ──
  for (const screen of [{}, { phone: true }]) {
    const page = await open('member', screen);
    await page.goto(`/chat?space=${made.chat}`);
    const card = page.locator('[data-approval-card]').first();
    await card.waitFor();
    await both('The card says in words that the decision has no name here', () => card.getByText('not named here, see Details').waitFor(), () => card.getByText(DECISION).first().waitFor());
    if (!screen.phone && !before) await check('The id is not on the card', () => card.getByText(DECISION).count().then((n) => n === 0));
    await card.getByRole('button', { name: 'Details' }).click();
    await check('The id is there with the details open', () => until(async () => (await card.innerText()).includes(DECISION), 'the id'));
    await card.scrollIntoViewIfNeeded();
    await shot(page, 'an approval card with its details');
  }
  {
    const page = await open('member');
    await api('member', 'POST', `/api/agent/actions/${made.reminder}/approve`, {});
    await api('member', 'POST', `/api/agent/actions/${made.page}/approve`, {});
    await page.goto(`/chat?space=${made.chat}`);
    await both('Defty says the reminder at the day and time of the person', () => seen(page, /Set the reminder for \w{3}, \w{3} \d+, \d{4}, 6:03 PM (GMT\+5:30|IST)/),
      () => seen(page, `Set the reminder for ${made.day}T12:33:53Z.`));
    await both('In a person’s own chat the saved page has its title', () => seen(page, 'Saved "Where the lamps are kept" to knowledge.'), () => seen(page, 'Saved the item to knowledge.'));
    await shot(page, 'what Defty says afterwards');
  }

  // ── What an agent did ──
  {
    const page = await open('owner');
    await page.goto(`/settings/agent-employees/${made.helper}/developer`);
    const line = page.getByText(/completed · task create/).first();
    await line.waitFor();
    await both('Each line names its task or document', async () => { await seen(page, 'completed · task create: FAIR-1 Print the posters'); await seen(page, 'completed · create document: Route of the parade'); },
      () => absent(page.getByText(/task create: /)));
    await line.scrollIntoViewIfNeeded();
    await shot(page, 'the activity of an agent');
  }

  // ── Who can use an agent ──
  {
    const page = await open('owner');
    await page.goto(`/settings/agent-employees/${made.helper}/access`);
    const preview = page.locator('[data-access-preset-preview]');
    await page.getByRole('radio', { name: /^Private/ }).click();
    const priya = page.getByRole('checkbox', { name: new RegExp(company.people.member.name) });
    if (!await priya.isChecked()) await priya.check();
    await page.getByRole('button', { name: 'Preview changes' }).click();
    await both('Nobody gains or loses the agent, and the preview says so', () => preview.getByText('The same people can use it').waitFor(), () => preview.getByText('More people can use it').waitFor());
    await preview.scrollIntoViewIfNeeded();
    await shot(page, 'sharing with the same people');
    await priya.uncheck();
    await page.getByRole('button', { name: 'Preview changes' }).click();
    await both('Who loses the agent is named', () => preview.getByText(/Will no longer be able to use it:\s*Priya Anand/).waitFor(), () => absent(preview.getByText(company.people.member.name)));
    await preview.scrollIntoViewIfNeeded();
    await shot(page, 'sharing with fewer people');
  }

  // ── An agent asked about a document it cannot open ──
  const comments = async (page) => { await page.goto(`/d/${made.route}`); await seen(page, 'We start at the old mill.'); await page.getByRole('button', { name: 'Comments', exact: true }).click(); };
  const hint = (page) => page.getByText(new RegExp(`${HELPER} can’t open this yet`));
  const ask = async (text) => api('owner', 'POST', `/api/documents/${made.route}/comments`, { block_id: made.block,
    body_json: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'nativeMention', attrs: { kind: 'person', id: made.helperUser } }, { type: 'text', text: ` ${text}` }] }] } });
  await ask('is this route short enough?');
  for (const screen of [{ theme: 'dark' }, { phone: true }]) {
    const page = await open('owner', screen);
    await comments(page);
    await seen(page, /is this route short enough/);
    await both('The comment says what the agent needs, with a button', async () => { await hint(page).waitFor(); await page.getByRole('button', { name: `Share with ${HELPER} (can comment)` }).waitFor(); }, () => absent(hint(page)));
    await shot(page, 'an agent that cannot open the document');
  }
  await video(`${phase} An agent is given the document it was asked about`, ['owner'], async (page) => {
    await page.goto(`/d/${made.route}`);
    await seen(page, 'We start at the old mill.');

    await step(page, 'Nadia asked an agent in a comment. She opens the comments');
    await page.getByRole('button', { name: 'Comments', exact: true }).click();
    await check('The question is there', () => seen(page, /is this route short enough/));

    await step(page, 'She looks at what is said under it');
    await both('It says that the agent cannot open the document', () => hint(page).waitFor(), () => absent(hint(page)));

    await step(page, 'She loads the page again');
    await comments(page);
    await both('It still says so', () => hint(page).waitFor(), () => absent(hint(page)));

    await step(page, before ? 'She looks for a way to share it here' : 'She shares the document with the agent from there');
    const share = page.getByRole('button', { name: `Share with ${HELPER} (can comment)` });
    if (!before) await share.click();
    await both('The page says that the agent can open it now', () => seen(page, `${HELPER} can open and comment on this document now. Ask it again.`), () => absent(share));

    await step(page, 'She looks at the comment again');
    await both('Nothing more is asked of her', () => hint(page).waitFor({ state: 'detached' }), () => absent(hint(page)));

    await step(page, 'She opens Share');
    await page.getByRole('button', { name: 'Share', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await both('The agent is on the list', () => dialog.getByText(HELPER).first().waitFor(), () => absent(dialog.getByText(HELPER)));

    await step(page, 'She closes it. The question is still open');
    await page.keyboard.press('Escape');
    await check('The question is there', () => seen(page, /is this route short enough/));
    await sleep(5000);
  });
}
