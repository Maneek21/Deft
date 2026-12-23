// The network of this story: `orders.riverbend.example` stands for a public address. The app under test looks it up and
// connects as always; this file, loaded into the app's own processes as well, answers the lookup and leads that one
// address to a receiver on this machine. Certificate, signature and every check of the app stay as they are.
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST = 'orders.riverbend.example';
const PUBLIC = '93.184.216.34';
const PORT = 4014;
const ORDERS = `https://${HOST}/deft`;

const node = process.execPath;
let certificate = process.env.RULES_STORY_CERTIFICATE;
if (certificate) {
  const [https, dns] = ['node:https', 'node:dns/promises'].map((name) => process.getBuiltinModule(name));
  const { request } = https;
  const { lookup } = dns;
  const ca = readFileSync(certificate);
  dns.lookup = (name, ...rest) => (name === HOST ? Promise.resolve([{ address: PUBLIC, family: 4 }]) : lookup(name, ...rest));
  https.request = (options, ...rest) => (options?.hostname === PUBLIC ? request({ ...options, hostname: '127.0.0.1', port: PORT, ca }, ...rest) : request(options, ...rest));
  process.getBuiltinModule('node:module').syncBuiltinESMExports();
} else {
  // This file is loaded just before the app starts, and setup() runs right after: in between, node starts with it.
  const folder = mkdtempSync(path.join(tmpdir(), 'rules-story-'));
  certificate = path.join(folder, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', `/CN=${HOST}`,
    '-addext', `subjectAltName=DNS:${HOST}`, '-keyout', path.join(folder, 'key.pem'), '-out', certificate], { stdio: 'ignore' });
  const start = path.join(folder, 'node');
  writeFileSync(start, `#!/bin/sh\nRULES_STORY_CERTIFICATE='${certificate}' exec '${node}' --import '${fileURLToPath(import.meta.url)}' "$@"\n`, { mode: 0o755 });
  process.execPath = start;
}

/** The other company's system: it answers with `answer` and keeps what came. */
const receiver = { answer: 200, got: [], secret: '', server: null };
const signed = ({ headers, body }) => headers['x-deft-webhook-signature']
  === `sha256=${createHmac('sha256', receiver.secret).update(`${headers['x-deft-webhook-timestamp']}.${body}`).digest('hex')}`;

let agentKey;
const agent = async (name, args) => {
  const response = await fetch('http://localhost:4011/api/mcp/v1', {
    method: 'POST', headers: { authorization: `Bearer ${agentKey}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const said = await response.text();
  if (!response.ok || /"isError":\s*true/.test(said)) throw new Error(`${name} answered ${response.status} ${said.slice(0, 300)}`);
  return said;
};

export const title = 'Task rules: a step for every task that changes, and a message to another system';
export const hosted = false;
// Asked for on purpose: an address inside a network is refused.
export const expected = [/400 POST \/api\/workflows$/, /status of 400 .*\/api\/workflows$/];

let website;
export async function setup({ api, company }) {
  process.execPath = node;
  receiver.server = createServer({ cert: readFileSync(certificate), key: readFileSync(path.join(path.dirname(certificate), 'key.pem')) }, (request, response) => {
    let body = '';
    request.on('data', (part) => { body += part; });
    request.on('end', () => {
      receiver.got.push({ headers: request.headers, body, answer: receiver.answer });
      response.writeHead(receiver.answer).end();
    });
  });
  await new Promise((resolve) => { receiver.server.listen(PORT, '127.0.0.1', resolve); });

  website = (await api('owner', 'POST', '/api/projects', { name: 'Website', prefix: 'WEB', description: 'The page of the fair', color: '#7c3aed' })).id;
  const { api_key } = await api('owner', 'POST', '/api/agent-employees', {
    name: 'Scout', role: 'custom', job_title: 'Checks finished work', system_prompt: 'Close what is tested.', trust_level: 'autonomous', project_ids: [company.project], access_preset: 'workspace',
  });
  agentKey = api_key;
  // Only a task that was begun can be done.
  await api('member', 'PATCH', `/api/tasks/${company.tasks['Order the name badges']}`, { status: 'in_progress' });
}

const COMMENT = 'Done. Please add a photo of it to the launch room.';

export async function run({ open, photo, video, step, check, seen, api, clock, until, company }) {
  const { people, project, tasks } = company;
  const page$ = '/settings/workflows';
  const refused = (person, method, address, body, status = 403) => api(person, method, address, body).then(() => false, (error) => error.status === status);
  const rules = (person = 'owner') => api(person, 'GET', '/api/workflows');
  const comments = async (task, by) => (await api('member', 'GET', `/api/tasks/${task}/comments`)).filter((one) => one.content.includes(COMMENT) && (!by || one.user_id === by)).length;
  const card = (page, column, name) => page.locator(`[data-column="${column}"]`).getByText(name);
  const ruleCard = (page, name) => page.locator('.deft-soft-card').filter({ has: page.getByRole('button', { name: `Edit ${name}` }) });
  const form = (page) => page.getByRole('region', { name: /(New|Edit) task rule/ });
  /** Closes the message in the corner. */
  const dismiss = async (page) => {
    const note = page.getByText('Could not create the task rule.');
    await note.locator('xpath=ancestor::*[.//button][1]').getByRole('button').first().click();
    await note.waitFor({ state: 'hidden' });
  };
  const newTask = async (name, more = {}) => (await api('admin', 'POST', '/api/tasks', { project_id: project, title: name, status: 'todo', priority: 'p2', ...more })).id;
  const give = (task, to = people.member2.id) => api('admin', 'PATCH', `/api/tasks/${task}`, { assignee_id: to });
  const type = (field, text) => field.pressSequentially(text, { delay: 45 });

  await video('A rule comments on every task that moves to Done', ['owner', 'member'], async (nadia, priya) => {
    await nadia.goto(page$);
    await seen(nadia, 'No task rules yet.');
    await priya.goto(`/tasks?project=${project}`);
    await seen(priya, 'Print the posters');

    await step(nadia, 'Nadia, an owner, on the left, makes a new task rule');
    await nadia.getByRole('button', { name: 'New task rule' }).click();
    await type(form(nadia).getByLabel('Name'), 'Ask for a photo');
    await check('It starts when a task moves to Done', async () => await form(nadia).getByLabel('Status that starts the rule').inputValue() === 'done');

    await step(nadia, 'It is only for the project Autumn fair');
    await form(nadia).getByLabel('Project').selectOption(project);
    await check('The project is chosen', async () => await form(nadia).getByLabel('Project').inputValue() === project);

    await step(nadia, 'The rule adds a comment');
    await form(nadia).getByLabel('Add a comment').check();
    await type(form(nadia).getByLabel('Comment text'), COMMENT);
    await check('The comment is in the form', async () => await form(nadia).getByLabel('Comment text').inputValue() === COMMENT);

    await step(nadia, 'Nadia saves it. The list says in words what it does');
    await form(nadia).getByRole('button', { name: 'Create task rule' }).click();
    await check('The rule is in the list', () => seen(nadia, 'When a task moves to Done in Autumn fair: add a comment'));

    await step(priya, 'Priya, on the right, selects two tasks');
    await priya.getByRole('button', { name: 'Select', exact: true }).click();
    for (const name of ['Order the name badges', 'Draw the floor plan']) await priya.getByRole('button', { name: new RegExp(`Select .*${name}`) }).last().click();
    await check('Two are selected', () => seen(priya, '2 selected'));

    await step(priya, 'Priya moves both to Done at once');
    await priya.getByRole('region', { name: 'Selected tasks' }).getByRole('button', { name: 'Status' }).click();
    await priya.getByRole('menuitem', { name: 'Done' }).click();
    await priya.getByRole('button', { name: 'Apply change' }).click();
    await check('Both are in Done', () => Promise.all(['Order the name badges', 'Draw the floor plan'].map((name) => card(priya, 'done', name).waitFor())));
    await check('Both have the comment, once', () => until(async () => await comments(tasks['Order the name badges'], people.member.id) === 1 && await comments(tasks['Draw the floor plan'], people.member.id) === 1, 'the comments are there'));

    await step(priya, 'Priya opens one. The comment is there');
    await card(priya, 'done', 'Draw the floor plan').click();
    await priya.getByRole('button', { name: /^Comments/ }).or(priya.getByRole('tab', { name: /^Comments/ })).first().click();
    await check('Priya reads the comment', () => seen(priya, COMMENT));

    await step(priya, 'Now Scout, an agent, closes a task with its own key');
    await priya.keyboard.press('Escape');
    await agent('task_update', { caller_employee_slug: 'scout', task_id: tasks['Test the ticket page'], patch: { status: 'done' } });
    await check('The agent’s task is in Done', () => card(priya, 'done', 'Test the ticket page').waitFor());

    await step(priya, 'The rule ran for the agent too');
    await card(priya, 'done', 'Test the ticket page').click();
    await priya.getByRole('button', { name: /^Comments/ }).or(priya.getByRole('tab', { name: /^Comments/ })).first().click();
    await check('The same comment is on the agent’s task', () => seen(priya, COMMENT));
    await check('It is there once', async () => await comments(tasks['Test the ticket page']) === 1);
  });

  const elsewhere = (await api('admin', 'POST', '/api/tasks', { project_id: website, title: 'Write the front page', status: 'in_progress', priority: 'p2' })).id;
  await api('member', 'PATCH', `/api/tasks/${elsewhere}`, { status: 'done' });
  await newTask('A moment later', { status: 'in_progress' }).then((id) => api('member', 'PATCH', `/api/tasks/${id}`, { status: 'done' }).then(() => until(() => comments(id), 'the rule ran for a later task')));
  await check('A task of another project gets no comment', async () => await comments(elsewhere) === 0);

  // What the other company sees: a page of this story, not of Deft.
  const show = async (page) => {
    const rows = receiver.got.slice(-6).reverse().map((one) => {
      const { kind, task } = JSON.parse(one.body);
      return `<li><b>${task.key}</b> ${task.title}<br><small>${kind === 'test' ? 'Test' : `Assigned to ${task.assignees.join(', ')}`}<br>${signed(one) ? 'Signature is right' : 'SIGNATURE IS WRONG'} · our answer: ${one.answer}</small></li>`;
    });
    await page.setContent(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>Orders</title>
      <style>body{margin:0;font:16px/1.45 system-ui,'Liberation Sans',sans-serif;background:#f3f4f6;color:#111827}header{padding:16px;background:#fff;border-bottom:1px solid #d1d5db;font-weight:600}ul{list-style:none;margin:16px;padding:0}li,p{margin:0 0 10px;padding:12px;background:#fff;border:1px solid #d1d5db;border-radius:8px}p{margin:16px}small{color:#4b5563;font-weight:400}</style>
      <header>Riverbend Orders<br><small>Stand-in for another company’s system. ${receiver.got.length} received</small></header>
      ${rows.length ? `<ul>${rows.join('')}</ul>` : '<p>Nothing has arrived yet</p>'}</html>`);
  };
  const arrives = async (page, count) => { await until(() => receiver.got.length >= count, 'the message arrives', 25_000); await show(page); };
  const beside = { person: 'visitor', phone: true, name: 'Riverbend Orders, another company' };

  await video('A rule tells another system about each assigned task', ['owner', beside], async (nadia, orders) => {
    await nadia.goto(page$);
    await seen(nadia, 'Ask for a photo');
    await show(orders);

    await step(nadia, 'Nadia makes a rule that starts when a task is assigned');
    await nadia.getByRole('button', { name: 'New task rule' }).click();
    await type(form(nadia).getByLabel('Name'), 'Tell Riverbend');
    await form(nadia).getByLabel('When').selectOption('task.assigned');
    await check('No status is asked for', async () => await form(nadia).getByLabel('Status that starts the rule').count() === 0);

    await step(nadia, 'First she tries an address inside a private network');
    await form(nadia).getByLabel('Send to a web address').check();
    await type(form(nadia).getByLabel('Web address', { exact: true }), 'https://192.168.1.20/orders');
    await form(nadia).getByRole('button', { name: 'Create task rule' }).click();
    await check('Deft refuses it and says what it needs', () => seen(nadia, /Use a public web address that starts with https/));
    await check('No rule was made', async () => (await rules()).length === 1);

    await step(nadia, 'Now the public address of Riverbend, and a look at what is sent');
    await dismiss(nadia);
    await form(nadia).getByLabel('Web address', { exact: true }).fill('');
    await type(form(nadia).getByLabel('Web address', { exact: true }), ORDERS);
    await form(nadia).getByRole('button', { name: 'What is sent' }).click();
    await check('The example shows a made-up task', () => seen(nadia, /An example task/));
    await form(nadia).getByRole('button', { name: 'Create task rule' }).scrollIntoViewIfNeeded();

    await step(nadia, 'She saves the rule. The signing secret is shown this one time');
    await form(nadia).getByRole('button', { name: 'Create task rule' }).click();
    const secret = nadia.getByRole('region', { name: 'Signing secret for Tell Riverbend' });
    await check('The secret is on the page', async () => { receiver.secret = await secret.getByRole('textbox').inputValue(); return receiver.secret.length >= 40; });

    await step(nadia, 'She gives it to Riverbend and closes it. It cannot be shown again');
    await secret.getByRole('button', { name: 'I have saved it' }).click();
    await check('The secret is gone', () => secret.waitFor({ state: 'hidden' }));
    await check('No answer of the API holds it', async () => !JSON.stringify(await rules()).includes(receiver.secret));

    await step(nadia, 'Nadia sends a test, and it arrives on the right');
    await ruleCard(nadia, 'Tell Riverbend').getByRole('button', { name: 'Send a test' }).click();
    await arrives(orders, 1);
    await check('Riverbend has the test, and its signature is right', () => receiver.got.length === 1 && JSON.parse(receiver.got[0].body).kind === 'test' && signed(receiver.got[0]));
    await check('Nadia reads that it arrived', () => seen(nadia, `The test reached ${HOST}.`));

    await step(nadia, 'Leo, an admin, now gives a real task to Tomas. Riverbend hears of it by itself');
    await give(tasks['Print the posters']);
    await arrives(orders, 2);
    await check('It names the task and Tomas, and its signature is right', () => { const { task } = JSON.parse(receiver.got[1].body); return task.title === 'Print the posters' && task.assignees[0] === people.member2.name && signed(receiver.got[1]); });
    await check('It holds no email address and no description', () => !/@|description/.test(receiver.got[1].body));

    await step(nadia, 'Nadia opens the last sends. Both are there with their result');
    const toggle = ruleCard(nadia, 'Tell Riverbend').getByRole('button', { name: 'Last sends' });
    await toggle.click();
    await toggle.click();
    await check('The list has the task and the test, both arrived', async () => {
      const list = nadia.getByRole('list', { name: 'Last sends of Tell Riverbend' });
      await list.getByText('Print the posters').waitFor();
      return await list.getByText('Arrived').count() === 2;
    });
  });

  const [{ id: rule }] = (await rules()).filter((one) => one.name === 'Tell Riverbend');
  const sends = async () => (await api('owner', 'GET', `/api/workflows/${rule}/sends`)).sends;

  await video('An address that fails is tried again, then sending pauses', ['owner', beside], async (nadia, orders) => {
    await nadia.goto(page$);
    await seen(nadia, 'Tell Riverbend');
    await show(orders);
    const card$ = ruleCard(nadia, 'Tell Riverbend');
    const toggle = card$.getByRole('button', { name: 'Last sends' });
    const list = nadia.getByRole('list', { name: 'Last sends of Tell Riverbend' });
    const reopen = async () => { if (await toggle.getAttribute('aria-expanded') === 'true') await toggle.click(); await toggle.click(); };
    const before = receiver.got.length;

    receiver.answer = 503;
    await step(nadia, 'The system of Riverbend is down. Leo gives out a task');
    await newTask('Rent the lights', { assignee_id: people.member2.id });
    await arrives(orders, before + 1);
    await check('The message was refused with 503', () => until(async () => (await sends())[0].response_status === 503, 'the answer is stored'));

    await step(nadia, 'Nadia opens the last sends: Deft will try again');
    await reopen();
    await check('The list says so', () => list.getByText('Will be tried again, answer 503').waitFor());

    const [first] = await sends();
    for (const [tries, text] of [
      [2, 'A minute later comes the second try. Here the waiting is cut short'], [3, 'Five minutes after that, the third'],
      [4, 'A quarter of an hour later, the fourth'], [5, 'The fifth is the last, about an hour after the first. Deft gives this message up'],
    ]) {
      await step(nadia, text);
      await clock.due('workflow_web_sends', first.id, 'updated_at');
      await arrives(orders, before + tries);
      await until(async () => (await sends())[0].attempts === tries && (tries < 5 || (await sends())[0].status === 'failed'), 'the try is counted');
      await reopen();
      await check(`The list counts ${tries} tries`, () => list.getByText(tries < 5 ? `Will be tried again, answer 503, ${tries} tries` : 'Failed, answer 503, 5 tries').waitFor());
    }
    await check('Each try has the same id and a right signature', () => { const five = receiver.got.slice(before); return five.length === 5 && new Set(five.map((one) => JSON.parse(one.body).id)).size === 1 && five.every(signed); });

    receiver.answer = 410;
    await step(nadia, 'Riverbend takes the address away, and Leo gives out 19 more tasks');
    for (let n = 1; n <= 19; n += 1) await newTask(`Set up table ${n}`, { assignee_id: people.member2.id });
    await until(async () => (await rules()).find((one) => one.id === rule).web_address.stopped === 'failures', 'sending pauses', 60_000);
    await show(orders);
    await check('Each of them was refused once', () => receiver.got.length === before + 5 + 19);

    await step(nadia, 'After 20 failures in a row sending pauses. Nadia loads the page again and reads why');
    await nadia.reload();
    await check('The page says that sending is paused', () => seen(nadia, 'Sending is paused after 20 failed messages in a row.'));
    await newTask('Order the lemonade', { assignee_id: people.member2.id });
    await check('A task assigned now sends nothing', async () => { await until(async () => (await api('owner', 'GET', `/api/workflows/${rule}/runs`)).length >= 22, 'the rule ran'); return receiver.got.length === before + 24; });

    receiver.answer = 200;
    await step(nadia, 'Riverbend works again. Nadia turns sending on');
    await card$.getByRole('button', { name: 'Turn sending on' }).click();
    await check('The notice is gone', () => nadia.getByText('Sending is paused').waitFor({ state: 'hidden' }));

    await step(nadia, 'The next task arrives');
    await newTask('Hang the banner', { assignee_id: people.member2.id });
    await arrives(orders, before + 25);
    await reopen();
    await check('Riverbend has it, and the list says that it arrived', async () => { await list.getByText('Hang the banner').waitFor(); return JSON.parse(receiver.got.at(-1).body).task.title === 'Hang the banner' && await list.locator('li').first().getByText('Arrived').count() === 1; });
  });

  // Who has no part in this.
  const body = { name: 'Mine', trigger_type: 'task.assigned', trigger_config: {}, action_type: 'send_to_address', action_config: {}, web_address: ORDERS };
  for (const [who, person] of [['A member', 'member'], ['A guest', 'guest'], ['Someone of another workspace', 'outsider']]) {
    await check(`${who} cannot make, change or test a rule, nor read its sends`, async () => await refused(person, 'POST', '/api/workflows', body)
      && await refused(person, 'PATCH', `/api/workflows/${rule}`, { web_address: ORDERS }) && await refused(person, 'POST', `/api/workflows/${rule}/web-address/test`, {})
      && await refused(person, 'POST', `/api/workflows/${rule}/web-address/secret`, {}) && await refused(person, 'GET', `/api/workflows/${rule}/sends`));
  }
  await check('A guest and another workspace are shown no rule', async () => !(await rules('guest')).length && !(await rules('outsider')).length);
  await check('A member is told that a rule sends somewhere, but not where', async () => {
    const list = await rules('member');
    return list.some((one) => one.sends_to_address) && !JSON.stringify(list).includes('riverbend');
  });

  // Twenty failures again, for the photos of a paused rule.
  receiver.answer = 410;
  for (let n = 1; n <= 20; n += 1) await newTask(`Fold chair ${n}`, { assignee_id: people.member2.id });
  await until(async () => (await rules()).find((one) => one.id === rule).web_address.stopped === 'failures', 'sending pauses', 60_000);
  const inbox = await open('owner');
  await inbox.goto('/inbox');
  await inbox.getByRole('tab', { name: /^Updates/ }).or(inbox.getByRole('button', { name: /^Updates/ })).first().click();
  await check('Nadia, who saved the rule last, is told that it stopped', () => until(async () => await inbox.getByText('“Tell Riverbend” stopped sending').filter({ visible: true }).count() >= 1, 'the notice shows'));
  await photo(inbox, 'The notice to who saved the rule last');
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('owner', screen);
    await page.goto(page$);
    await seen(page, 'Sending is paused');
    await ruleCard(page, 'Tell Riverbend').getByRole('button', { name: 'Last sends' }).click();
    await seen(page, 'Failed, answer 410');
    await photo(page, 'Task rules, with sending paused and the last sends', { whole: true });
  }
  receiver.answer = 200;
  await api('owner', 'PATCH', `/api/workflows/${rule}`, { web_address_resume: true });

  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('admin', screen);
    await page.goto(page$);
    await page.getByRole('button', { name: 'New task rule' }).click();
    await form(page).getByLabel('Name').fill('Tell the printer');
    await form(page).getByLabel('Send to a web address').check();
    await form(page).getByLabel('Web address', { exact: true }).fill(screen.phone ? ORDERS : 'https://192.168.1.20/orders');
    if (!screen.phone) {
      await form(page).getByRole('button', { name: 'Create task rule' }).click();
      await seen(page, /Use a public web address that starts with https/);
      await photo(page, 'A private address is refused', { whole: true });
      await dismiss(page);
      await form(page).getByLabel('Web address', { exact: true }).fill(ORDERS);
    }
    await form(page).getByRole('button', { name: 'What is sent' }).click();
    await seen(page, /An example task/);
    await photo(page, 'The form, with what is sent', { whole: true });
    await form(page).getByRole('button', { name: 'Create task rule' }).click();
    await seen(page, 'I have saved it');
    await photo(page, 'The signing secret, shown once', { whole: true });
    await api('owner', 'DELETE', `/api/workflows/${(await rules()).find((one) => one.name === 'Tell the printer').id}`);
  }

  await api('owner', 'POST', '/api/workflows', { name: 'Thank the author', trigger_type: 'task.created', trigger_config: {}, project_id: website, action_type: 'add_comment', action_config: { template: 'Thank you.' } });
  await api('owner', 'DELETE', `/api/projects/${website}`);
  const edit = await open('owner');
  await edit.goto(page$);
  await edit.getByRole('button', { name: 'Edit Thank the author' }).click();
  await check('The form shows that the project of a rule was deleted', async () => (await form(edit).getByLabel('Project').locator('option:checked').textContent()) === 'Website (deleted)');
  await photo(edit, 'A rule whose project was deleted');
  await form(edit).getByLabel('Project').selectOption(project);
  await form(edit).getByRole('button', { name: 'Save task rule' }).click();
  await check('Another project can be chosen', () => seen(edit, 'When a task is created in Autumn fair: add a comment'));

  const member = await open('member');
  await member.goto(page$);
  await check('A member who knows the address of the page reads the rules, without the web address or anything to press', async () => {
    await seen(member, 'Only workspace owners and admins can create, change or delete task rules.');
    await seen(member, 'When a task is assigned: send to a web address');
    const buttons = await Promise.all(['New task rule', 'Edit Tell Riverbend', 'Last sends', 'Send a test', 'New secret'].map((name) => member.getByRole('button', { name }).count()));
    return buttons.every((count) => count === 0) && await member.getByText('riverbend.example').count() === 0;
  });
  await check('The settings menu of a member does not list the page', async () => await member.getByRole('link', { name: 'Task rules' }).count() === 0);
  await photo(member, 'The page as a member sees it');
  receiver.server.close();
  receiver.server.closeAllConnections();
}
