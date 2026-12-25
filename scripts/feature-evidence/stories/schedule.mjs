// The agent runs the real program this workspace offers for download, started with a setup code. Only `claude` itself is
// a stand-in: a small script that reads what a real one would read through the workspace's tools and answers in a sentence.
import { execFileSync, spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { API, option } from '../lib.mjs';

export const title = 'Start an agent on a schedule or with a webhook';
export const hosted = false;
// The people who may not manage the shared agent open its page on purpose.
export const expected = [/403 GET \/api\/(agent-schedules|agent-employees|agent-webhooks)/, /status of 403 .*\/api\/(agent-schedules|agent-employees|agent-webhooks)/];

const PROMPT = 'What is still to do for the fair? Name who has it.';
const ORDER_PROMPT = 'Sum up the new order in one sentence.';
const ORDER = { order: 'F-204', customer: 'Harbour Cafe', items: [{ name: 'paper lanterns', count: 12 }, { name: 'green banners', count: 2 }], pickup: 'Friday' };

/** In an order that has to wait. */
const HELD = 'Quay Bakery';

const STAND_IN = `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
if (process.argv[2] === 'auth') process.exit(0);
const prompt = readFileSync(0, 'utf8');
const server = JSON.parse(readFileSync(process.argv[process.argv.indexOf('--mcp-config') + 1], 'utf8')).mcpServers.deft;
const headers = { ...server.headers, authorization: 'Bearer ' + process.env.DEFT_MCP_BEARER_TOKEN, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
delete headers.Authorization;
async function tool(name, args) {
  const answer = await fetch(server.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { caller_employee_slug: process.env.STAND_IN_SLUG, ...args } } }) });
  const text = await answer.text();
  const json = JSON.parse(text.startsWith('{') ? text : text.split('\\n').find((line) => line.startsWith('data:')).slice(5));
  return JSON.parse(json.result.content[0].text);
}
await new Promise((resolve) => setTimeout(resolve, 2500));
if (prompt.includes('Attached files')) {
  const file = await tool('attachment_read', { attachment_id: await newestFile(), mode: 'text' });
  const order = JSON.parse(file.content.split('\\n').filter((line) => line.startsWith('> ')).map((line) => line.slice(2)).join('\\n'));
  console.log('New order ' + order.order + ' from ' + order.customer + ': ' + order.items.map((item) => item.count + ' ' + item.name).join(' and ') + ', for pickup on ' + order.pickup + '.');
} else {
  console.log('Still to do: **Print the posters** (Leo Marchetti) and **Order the name badges** (Priya Anand). Priya is drawing the floor plan now.');
}
async function newestFile() {
  const found = await tool('messages_search', { query: 'new order' });
  for (const message of Array.isArray(found) ? found : found.messages ?? []) {
    const { attachments } = await tool('attachment_list', { message_id: message.id ?? message.message_id });
    if (attachments?.length) return attachments[0].id ?? attachments[0].attachment_id;
  }
  throw new Error('No file');
}
`;

/** Downloads the program from the workspace, gives it the setup code and leaves it running, as in the owner's terminal. */
async function startProgram(home, agent, keys, web) {
  const file = readdirSync(path.join(option('app'), 'apps/web/public/downloads')).find((name) => /^deft-agent-bridge-.*\.tgz$/.test(name));
  const download = await fetch(`${web}/downloads/${file}`);
  if (!download.ok) throw new Error('The program cannot be downloaded');
  writeFileSync(path.join(home, 'program.tgz'), Buffer.from(await download.arrayBuffer()));
  execFileSync('tar', ['-xzf', path.join(home, 'program.tgz'), '-C', home]);
  const claude = path.join(home, 'claude.mjs');
  writeFileSync(claude, STAND_IN, { mode: 0o755 });
  const code = `deft_setup_${Buffer.from(JSON.stringify({
    name: agent.name, agent: agent.slug, kind: 'claude-code', channel_url: `${API}/api/agent-channel/v1`, channel_token: keys.channel, mcp_url: `${API}/api/mcp/v1`, mcp_token: keys.mcp,
  })).toString('base64url')}`;
  const start = `import { runCli } from ${JSON.stringify(pathToFileURL(path.join(home, 'package/dist/cli.js')).href)};
    process.exit(await runCli(['--claude-code'], process.env, { stdout() {}, stderr(line) { console.error(line); }, askSecret: async () => process.env.SETUP_CODE }));`;
  return spawn(process.execPath, ['--input-type=module', '-e', start], {
    env: { PATH: process.env.PATH, HOME: home, SETUP_CODE: code, DEFT_CLAUDE_BIN: claude, STAND_IN_SLUG: agent.slug }, stdio: ['ignore', 'ignore', 'inherit'],
  });
}

const state = {};

export async function setup({ api, company, until, web, db }) {
  // A call with this word waits in the queue until the story starts it, as behind other work.
  await db(`CREATE FUNCTION hold_call() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.name = 'agent-schedule-run' AND NEW.data::text LIKE '%${HELD}%' THEN NEW.run_at := now() at time zone 'utc' + interval '1 hour'; END IF; RETURN NEW; END $$`);
  await db('CREATE TRIGGER hold_call BEFORE INSERT ON job_queue FOR EACH ROW EXECUTE FUNCTION hold_call()');
  const make = async (person, fields) => {
    const made = await api(person, 'POST', '/api/agent-employees', { role: 'custom', system_prompt: 'Helps the studio.', trust_level: 'standard', wake_mode: 'polling', ...fields });
    return made.employee ?? made;
  };
  state.claude = await make('owner', { name: 'Claude', runtime_kind: 'claude_code', job_title: 'Studio helper' });
  state.shared = await make('owner', { name: 'Studio Bot', runtime_kind: 'custom_mcp', job_title: 'Shared helper', access_preset: 'workspace' });
  const { claude } = state;
  for (const room of [company.spaces.general, company.spaces.launch, company.spaces.design]) {
    await api('owner', 'POST', `/api/spaces/${room}/members`, { user_id: claude.user_id }).catch((error) => { if (error.status !== 409) throw error; });
  }
  const mcp = (await api('owner', 'POST', `/api/agent-employees/${claude.id}/regenerate-token`, {})).api_key;
  const channel = (await api('owner', 'POST', `/api/agent-employees/${claude.id}/regenerate-channel-token`, {})).channel_key;
  state.home = mkdtempSync(path.join(tmpdir(), 'story-schedule-'));
  state.program = await startProgram(state.home, claude, { mcp, channel }, web);
  await until(async () => (await api('owner', 'GET', `/api/agent-employees/${claude.id}/developer`)).channel.connection?.last_seen_at, 'the program is connected', 30_000);
}

export async function run(story) {
  try { await journeys(story); } finally {
    state.program?.kill('SIGTERM');
    await story.sleep(500);
    rmSync(state.home, { recursive: true, force: true });
  }
}

async function journeys({ open, photo, video, step, check, seen, api, company, until, clock, expect }) {
  const { claude, shared } = state;
  const page = `/settings/agent-employees/${claude.id}/developer`;
  const listed = async (agent = claude, person = 'owner') => (await api(person, 'GET', `/api/agent-schedules?agent_employee_id=${agent.id}`)).schedules;
  const section = (screen, agent = claude) => screen.locator(`#schedules-${agent.id}`);
  const toSection = (screen, agent) => section(screen, agent).evaluate((node) => node.scrollIntoView({ block: 'start' }));
  const refused = (person, method, address, body, status = 403) => api(person, method, address, body).then(() => false, (error) => error.status === status);
  const body = (agent, room, more = {}) => ({ agent_employee_id: agent.id, space_id: room, prompt: PROMPT, repeats: 'daily', time_of_day: '09:00', timezone: 'Europe/Berlin', ...more });

  await video('Nadia plans a question for her agent and starts it', ['owner'], async (nadia) => {
    await nadia.goto(page);
    await seen(nadia, 'No schedules yet.');
    await toSection(nadia);

    await step(nadia, 'Nadia opens the page of her agent Claude and adds a schedule');
    await section(nadia).getByRole('button', { name: 'Add schedule' }).click();
    const dialog = nadia.getByRole('dialog', { name: 'Add schedule' });
    await check('The form opens', () => dialog.getByLabel('Prompt').waitFor());

    await step(nadia, 'She types what Claude is asked, and chooses the room');
    await dialog.getByLabel('Prompt').pressSequentially(PROMPT, { delay: 40 });
    await dialog.getByLabel('Room').selectOption({ label: '#general' });
    await check('The form says who sees it', () => seen(dialog, 'Everyone in the room sees the prompt and the answer.'));

    await step(nadia, 'She chooses the days, the time and the time zone: weekdays at 8:30, Berlin');
    await dialog.getByLabel('Repeats').selectOption('weekly');
    await dialog.getByLabel('Time', { exact: true }).fill('08:30');
    await dialog.getByLabel('Time zone').selectOption('Europe/Berlin');
    await check('Monday to Friday are chosen', async () => await dialog.locator('button[aria-pressed="true"]').count() === 5);

    await step(nadia, 'She saves it and reads when it runs next');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await check('The list shows the days, the time and the next run', async () => { await seen(nadia, 'Monday to Friday at 8:30 AM (Europe/Berlin)'); await seen(section(nadia), /Next run/); });

    await step(nadia, 'She does not want to wait, and presses Run now');
    await section(nadia).getByRole('button', { name: /^Run now/ }).click();
    await check('The page says that the question is posted', () => seen(nadia, 'Posted. The agent answers in its thread.'));

    await step(nadia, 'She opens the thread. The question is hers, marked as sent by a schedule');
    await section(nadia).getByRole('link', { name: /^Open the thread/ }).click();
    await check('The message is marked', () => seen(nadia, 'Sent by a schedule'));

    await step(nadia, 'Claude, on her own computer, answers in the thread');
    await check('The answer is there', () => seen(nadia, /Priya is drawing the floor plan now/));

    await step(nadia, 'Back on the page she pauses the schedule');
    await nadia.goto(page);
    await section(nadia).getByRole('button', { name: /^Pause/ }).waitFor();
    await toSection(nadia);
    await section(nadia).getByRole('button', { name: /^Pause/ }).click();
    await check('It is paused and has no next run', async () => { await seen(nadia, 'Paused.'); return await section(nadia).getByText('Next run').count() === 0; });

    await step(nadia, 'After the holidays she lets it go on');
    await section(nadia).getByRole('button', { name: /^Resume/ }).click();
    await check('It is on, with a next run', async () => { await seen(nadia, 'It is on again.'); await section(nadia).getByText('Next run').waitFor(); });
  });

  let hook;
  const call = (signed, order = ORDER) => {
    const sent = JSON.stringify(order);
    return fetch(`${API}/api/agent-webhooks/${hook.slug}`, {
      method: 'POST', body: sent, headers: { 'content-type': 'application/json', ...(signed ? { 'x-deft-webhook-signature': `sha256=${createHmac('sha256', hook.key).update(sent).digest('hex')}` } : {}) },
    });
  };
  await video('An order in the web shop starts the agent', ['owner', { person: 'member', phone: true }], async (nadia, priya) => {
    const hooks = `/settings/agent-employees/${claude.id}/webhooks`;
    await nadia.goto(hooks);
    await seen(nadia, 'No webhooks yet.');
    await priya.goto(`/chat?space=${company.spaces.design}`);
    await seen(priya, 'Agreed, take the green one.');

    await step(nadia, 'Nadia, on the left, makes a webhook for the web shop');
    await nadia.getByPlaceholder('Label (e.g. Stripe events)').pressSequentially('Web shop', { delay: 60 });
    await nadia.getByRole('button', { name: 'Create webhook' }).click();
    await check('The page shows its address and its key once', () => seen(nadia, /Save this HMAC key now/));
    const value = (label) => nadia.getByRole('button', { name: `Copy ${label}`, exact: true }).locator('xpath=preceding-sibling::div[1]').textContent();
    hook = { slug: (await value('Slug')).trim(), key: (await value('HMAC key')).trim() };

    await step(nadia, 'She gives both to the shop. Then she writes what Claude is asked about each order');
    await nadia.goto(page);
    await section(nadia).getByRole('button', { name: 'Add schedule' }).click();
    const dialog = nadia.getByRole('dialog', { name: 'Add schedule' });
    await toSection(nadia);
    await dialog.getByLabel('Prompt').pressSequentially(ORDER_PROMPT, { delay: 40 });
    await dialog.getByLabel('Room').selectOption({ label: '#design' });
    await dialog.getByLabel('Time zone').selectOption('Europe/Berlin');
    await check('The room is chosen', () => expect(dialog.getByRole('button', { name: 'Save' })).toBeEnabled());

    await step(nadia, 'She chooses the webhook, which starts the schedule too');
    await dialog.getByLabel('Also start it with a webhook').selectOption({ label: 'Web shop' });
    await dialog.getByLabel('Also start it with a webhook').scrollIntoViewIfNeeded();
    await check('The form says what a call does', () => seen(dialog, /A call posts this prompt/));

    await step(nadia, 'She saves it');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await check('The list says that the web shop starts it', () => seen(nadia, 'Web shop'));

    await step(nadia, 'The Webhooks page says it too');
    await nadia.goto(hooks);
    await check('The row says that calls start a schedule', () => seen(nadia, 'Calls start a schedule.'));

    await step(priya, 'Somebody orders in the shop. It makes a signed call, and Priya, on the right, sees the question');
    await check('The call is accepted', async () => (await call(true)).status === 200);
    await check('The room shows the prompt, marked as started by a webhook', () => seen(priya, 'Sent by a schedule, started by a webhook'));
    await check('What the shop sent is an attached file', () => seen(priya, /Data from outside Deft/));

    await step(priya, 'Priya opens the thread. Claude has read the file and sums up the order');
    await priya.getByText(/1 thread reply/).first().tap({ timeout: 30_000 });
    await check('The answer has the order', () => seen(priya, /New order F-204 from Harbour Cafe: 12 paper lanterns and 2 green banners/));

    await step(nadia, 'A call without the signature is refused. The page still counts one');
    await check('The call is refused', async () => (await call(false)).status === 401);
    await nadia.reload();
    await check('Only the signed call is counted', () => seen(nadia, /1 fires/));
  });

  // An order waits in the queue while Nadia moves the schedule to another room, and once more while she only changes the words.
  const orders = (await listed()).find((one) => one.webhook);
  const inRoom = async (room) => (await api('owner', 'GET', `/api/messages/${room}`));
  const filesIn = async (room) => JSON.stringify(await inRoom(room)).split('Data from outside Deft').length - 1;
  const { design, general } = company.spaces;
  await until(async () => (await listed()).find((one) => one.id === orders.id).last_run?.waiting === false, 'the first order is answered', 40_000);
  const before = [await filesIn(design), await filesIn(general)];
  await check('An order that waits is dropped when the schedule has another room by then', async () => {
    if ((await call(true, { ...ORDER, customer: HELD })).status !== 200) throw new Error('The call was not accepted');
    await api('owner', 'PATCH', `/api/agent-schedules/${orders.id}`, { space_id: general });
    await clock.run('agent-schedule-run');
    return JSON.stringify([await filesIn(design), await filesIn(general)]) === JSON.stringify(before);
  });
  await api('owner', 'PATCH', `/api/agent-schedules/${orders.id}`, { space_id: design });
  await check('An order that waits is posted when only the words were changed', async () => {
    if ((await call(true, { ...ORDER, customer: HELD })).status !== 200) throw new Error('The call was not accepted');
    await api('owner', 'PATCH', `/api/agent-schedules/${orders.id}`, { prompt: `${ORDER_PROMPT} Be brief.` });
    await clock.run('agent-schedule-run');
    return await filesIn(design) > before[0] && await filesIn(general) === before[1];
  });
  await api('owner', 'PATCH', `/api/agent-schedules/${orders.id}`, { prompt: ORDER_PROMPT });

  // A schedule whose time comes: Deft itself starts it, nobody presses anything.
  const timed = await api('owner', 'POST', '/api/agent-schedules', body(claude, company.spaces.launch));
  await clock.due('agent_schedules', timed.schedule.id, 'next_run_at');
  let question;
  await check('At its time Deft posts the question by itself', () => until(async () => (question = (await listed()).find((one) => one.id === timed.schedule.id)?.last_run?.message_id), 'the scan starts it', 40_000));
  await check('The agent answers in its thread', () => until(async () => (await listed()).find((one) => one.id === timed.schedule.id)?.last_run?.waiting === false, 'the answer', 40_000));
  const thread = `/chat?space=${company.spaces.launch}&thread=${question}`;
  for (const screen of [{}, { theme: 'dark' }, { phone: true }, { phone: true, theme: 'dark' }]) {
    const nadia = await open('owner', screen);
    await nadia.goto(thread);
    await seen(nadia, 'Sent by a schedule');
    await seen(nadia, /Priya is drawing the floor plan now/);
    await photo(nadia, 'A question that came at its time, and the answer');
    await nadia.goto(page);
    await seen(section(nadia), 'Monday to Friday at 8:30 AM (Europe/Berlin)');
    await toSection(nadia);
    await photo(nadia, 'The schedules of an agent');
    await section(nadia).getByRole('button', { name: 'Add schedule' }).click();
    const dialog = nadia.getByRole('dialog', { name: 'Add schedule' });
    await dialog.getByLabel('Prompt').fill(PROMPT);
    await dialog.getByLabel('Room').selectOption({ label: '#general' });
    await dialog.getByLabel('Repeats').selectOption('weekly');
    await dialog.getByLabel('Time zone').selectOption('Europe/Berlin');
    await photo(nadia, 'The form for a schedule');
    await nadia.goto(`/settings/agent-employees/${claude.id}/webhooks`);
    await seen(nadia, 'Calls start a schedule.');
    await photo(nadia, 'The webhooks of an agent');
  }
  const guest = await open('guest');
  await guest.goto(thread);
  await seen(guest, 'Sent by a schedule');
  await photo(guest, 'The same question for a guest in the room');

  // An agent that serves the whole workspace: its schedules are for owners and admins.
  const room = company.spaces.launch;
  const theirs = (await api('admin', 'POST', '/api/agent-schedules', body(shared, room))).schedule.id;
  for (const [who, key] of [['A member', 'member'], ['A guest', 'guest']]) {
    await check(`${who} cannot add a schedule to the shared agent`, () => refused(key, 'POST', '/api/agent-schedules', body(shared, room)));
    await check(`${who} cannot see the schedules of the shared agent`, () => refused(key, 'GET', `/api/agent-schedules?agent_employee_id=${shared.id}`));
    await check(`${who} cannot start, pause or delete one`, async () => (await Promise.all([refused(key, 'POST', `/api/agent-schedules/${theirs}/run`), refused(key, 'POST', `/api/agent-schedules/${theirs}/pause`), refused(key, 'DELETE', `/api/agent-schedules/${theirs}`)])).every(Boolean));
  }
  await check('An admin cannot add a schedule to the personal agent of somebody else', () => refused('admin', 'POST', '/api/agent-schedules', body(claude, company.spaces.general)));
  await check('Somebody from another workspace finds nothing', async () => await refused('outsider', 'GET', `/api/agent-schedules?agent_employee_id=${shared.id}`, undefined, 404) && await refused('outsider', 'POST', `/api/agent-schedules/${theirs}/run`, undefined, 404));
  await check('The schedule of the shared agent is as it was', async () => (await listed(shared, 'admin'))[0].status === 'active');
  const owner = await open('owner');
  await owner.goto(`/settings/agent-employees/${shared.id}/developer`);
  await seen(section(owner, shared), 'Leo Marchetti');
  await toSection(owner, shared);
  await check('The owner may pause or delete the schedule of an admin, not run or edit it', async () => {
    const buttons = section(owner, shared).getByRole('listitem').getByRole('button');
    await expect(buttons).toHaveText(['Pause', 'Delete']);
  });
  await photo(owner, 'The schedule of another admin on a shared agent');
  const member = await open('member');
  await member.goto(`/settings/agent-employees/${shared.id}/developer`);
  await member.waitForLoadState('networkidle');
  await check('A member sees no schedules on the page of the shared agent', async () => await member.getByRole('button', { name: 'Add schedule' }).count() === 0 && await section(member, shared).count() === 0);
  await photo(member, 'The same page for a member');

  // Her computer is off: the next question waits, and the one after it is passed over.
  state.program.kill('SIGTERM');
  await until(() => state.program.exitCode !== null || state.program.signalCode, 'the program ends');
  const timedNow = async () => (await listed()).find((one) => one.id === timed.schedule.id);
  await clock.due('agent_schedules', timed.schedule.id, 'next_run_at');
  await until(async () => (await timedNow()).last_run.waiting, 'the question waits', 40_000);
  await clock.due('agent_schedules', timed.schedule.id, 'next_run_at');
  await check('While a question waits, the next run is skipped', () => until(async () => (await timedNow()).last_skipped_at, 'the skipped run', 40_000));
  const order = (await listed()).find((one) => one.webhook);
  await api('owner', 'POST', `/api/agent-schedules/${order.id}/pause`);
  const late = await open('owner');
  await late.goto(page);
  await seen(late, /^Skipped today at/);
  await toSection(late);
  await photo(late, 'The computer is off: one question waits, the next is skipped');
  await late.goto(`/settings/agent-employees/${claude.id}/webhooks`);
  await check('With its schedule paused, the webhook says that calls start nothing', () => seen(late, 'Calls start nothing now: its schedule is not on.'));
  await photo(late, 'The webhook while its schedule is paused');
}
