import { API, sleep } from '../lib.mjs';

export const title = 'Changes by others show without a reload';
export const hosted = false;
// One scene loses the connection on purpose.
export const expected = [/ERR_INTERNET_DISCONNECTED.* \/api\/projects$/];
// "before" for a run on the commit this started from, whose photos show the same moments without the change.
const when = process.env.FEATURE_EVIDENCE_WHEN === 'before' ? 'before' : 'after';

/** An app or an agent calls a tool with its own token, as over MCP. */
async function tool(token, name, args) {
  const answer = await fetch(`${API}/api/mcp/v1/tools/call`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ name, arguments: args }) });
  const body = await answer.json();
  if (!answer.ok || body.isError) throw new Error(`${name}: ${answer.status} ${JSON.stringify(body.error ?? body.content)}`);
  return JSON.parse(body.content[0].text);
}
const made = {};

export async function setup({ api, db, company }) {
  const { people, spaces } = company;
  made.app = (await api('admin', 'POST', '/api/mcp-access/tokens', { name: 'My writing app', scopes: ['read:tasks', 'write:tasks'] })).token;
  const scout = await api('owner', 'POST', '/api/agent-employees', {
    name: 'Scout', role: 'custom', job_title: 'Research', system_prompt: 'Helps with the fair.', trust_level: 'autonomous', space_ids: Object.values(spaces), access_preset: 'workspace',
  });
  made.scout = scout.id ?? scout.employee.id;
  made.scoutToken = (await api('owner', 'POST', `/api/agent-employees/${made.scout}/regenerate-token`, {})).api_key;

  // What Defty proposes after "move the badges to In Progress", waiting for Leo's yes. There is no AI in this install.
  const [{ org_id: org, number }] = await db('SELECT org_id, number FROM tasks WHERE id = $1', [company.tasks['Order the name badges']]);
  const [action] = await db(`INSERT INTO agent_actions (id, org_id, user_id, action, params, approval_tier, approval_status)
    VALUES (gen_random_uuid()::text, $1, $2, 'update_task_status', $3, 'quick', 'pending') RETURNING id`,
  [org, people.admin.id, JSON.stringify({ task_identifier: `FAIR-${number}`, new_status: 'in_progress' })]);
  made.action = action.id;
  made.key = `FAIR-${number}`;

  const say = (who, content, parent) => api(who, 'POST', `/api/messages/${spaces.launch}`, { content, ...(parent ? { parent_id: parent } : {}) });
  made.thread = (await say('admin', '<p>Who can bring a ladder on Friday?</p>')).id;
  await say('member2', '<p>I have a short one.</p>', made.thread);
  await api('member', 'POST', `/api/messages/${made.thread}/thread-read`);
  made.saved = (await say('admin', '<p>The gate code is on the back of your badge.</p>')).id;
  await api('member', 'POST', '/api/bookmarks', { message_id: made.saved, space_id: spaces.launch });
  await api('member', 'POST', `/api/spaces/${spaces.launch}/read`);
  await api('member', 'POST', `/api/spaces/${spaces.general}/read`);
  }

export async function run({ open, photo, video, step, check, seen, api, company }) {
  const { people, spaces, tasks } = company;
  const board = `/tasks?project=${company.project}`;
  const launch = `/chat?space=${spaces.launch}`;
  // An event arrives in well under a second. Where nothing arrives, this ends sooner than the usual wait.
  const soon = (locator, state = 'visible') => locator.first().waitFor({ state, timeout: 5_000 });
  const column = (page, id) => page.locator(`[data-column="${id}"]`);
  const row = (page, id) => page.locator(`aside a[href="/chat?space=${id}"]`);
  const shot = (page, name) => photo(page, `${when}: ${name}`);
  const comments = async (page) => { await page.getByRole('tab', { name: /^Comments/ }).click(); await soon(page.getByRole('textbox', { name: 'Add a comment' })); };

  // The board: a status Defty sets, and a task made in a person's own app.
  const boardPage = await open('member');
  await boardPage.goto(board);
  await seen(boardPage, 'Print the posters');
  await api('admin', 'POST', `/api/agent/actions/${made.action}/approve`, {});
  await check('A status Defty sets is on the open board', () => soon(column(boardPage, 'in_progress').getByText('Order the name badges')));
  await shot(boardPage, 'a status Defty set');
  await tool(made.app, 'task_create', { title: 'Rent forty chairs', project_id: company.project, assignee_id: people.member.id });
  await check('A task from a colleague\'s own app is on the open board', () => soon(column(boardPage, 'backlog').getByText('Rent forty chairs')));
  await check('Whoever it is for is told', () => soon(boardPage.getByText(/Leo Marchetti assigned you/)));
  await shot(boardPage, 'a task from an app');

  // The open task: an agent's comment and a file.
  const taskPage = await open('member');
  await taskPage.goto(`${board}&task=${made.key}`);
  await seen(taskPage, 'Order the name badges');
  await comments(taskPage);
  await seen(taskPage, 'No comments yet');
  await tool(made.scoutToken, 'task_update', { caller_employee_slug: 'scout', task_id: tasks['Order the name badges'], patch: { comment: 'The printer needs **three days**.\n\n- Send the names by Monday\n- Collect them on Thursday' } });
  await check('An agent\'s comment appears, with its formatting', () => soon(taskPage.locator('[id^="task-comment-"] strong').getByText('three days')));
  await shot(taskPage, 'an agent\'s comment');
  await taskPage.getByRole('tab', { name: /^(Files|Attachments)/ }).click();
  const form = new FormData();
  form.set('file', new File(['Hana, Tomas, Priya, Leo, Nadia'], 'badge-names.txt', { type: 'text/plain' }));
  await api('admin', 'POST', `/api/upload?task_id=${tasks['Order the name badges']}`, form);
  await check('A file somebody else adds appears', () => soon(taskPage.getByText('badge-names.txt')));
  await shot(taskPage, 'a file from a colleague');

  // The room: a thread, Saved, a new name and a new group.
  const room = await open('member');
  await room.goto(launch);
  await seen(room, 'Who can bring a ladder on Friday?');
  await tool(made.scoutToken, 'message_post', { caller_employee_slug: 'scout', space_id: spaces.launch, content: 'The hall has a tall one. Ask at the desk.', parent_id: made.thread });
  await check('The number of replies counts an agent\'s reply', () => soon(room.getByRole('button', { name: /2 thread replies/ })));
  await check('A dot marks the thread', () => soon(room.getByRole('button', { name: /New replies.*thread repl/ })));
  await shot(room, 'a new reply in a thread');
  await room.getByRole('button', { name: /thread repl/ }).click();
  await seen(room, 'I have a short one.');
  await tool(made.scoutToken, 'message_post', { caller_employee_slug: 'scout', space_id: spaces.launch, content: 'They close at six.', parent_id: made.thread });
  await seen(room, 'They close at six.');
  const reply = room.locator('[data-thread-reply]').filter({ hasText: 'They close at six.' }).last();
  await check('An agent\'s reply arrives in the open thread with its name', () => soon(reply.getByText('Scout')));
  await shot(room, 'an agent\'s reply in the open thread');
  await sleep(1_000);
  await room.keyboard.press('Escape');
  await check('The dot is gone once the thread was read', async () => {
    const thread = room.getByRole('button', { name: /thread repl/ }).first();
    await thread.waitFor();
    await sleep(500);
    return !/New replies/.test(await thread.innerText()) && await thread.locator('.rounded-full').count() === 0;
  });
  await shot(room, 'the thread was read');
  await room.locator(`[data-message-id="${made.saved}"]`).hover();
  await api('member', 'DELETE', `/api/bookmarks/${made.saved}`);
  await check('A message taken out of Saved elsewhere loses its flag', () => soon(room.locator(`[data-message-id="${made.saved}"]`).getByRole('button', { name: 'Save for later' })));
  await shot(room, 'no longer saved');

  // Two windows of one person.
  await api('admin', 'POST', `/api/messages/${spaces.general}`, { content: '<p>Lunch is at one.</p>' });
  const count = row(room, spaces.general).locator('.deft-count');
  await check('A message in another room counts', () => soon(count));
  await api('member', 'POST', `/api/spaces/${spaces.general}/read`);
  await check('Read in another window, the number goes here too', () => soon(count, 'detached'));
  await shot(room, 'read in another window');
  await api('owner', 'POST', '/api/spaces', { name: 'Photo walk', type: 'group_dm', user_ids: [people.member.id, people.member2.id] });
  await check('A new group chat is in the menu', () => soon(room.locator('aside').getByText(/^(Nadia, Tomas|Tomas, Nadia)$/)));
  await api('owner', 'PATCH', `/api/spaces/${spaces.launch}`, { name: 'fair-weekend' });
  await check('The new name is in the menu and at the top', () => Promise.all([soon(row(room, spaces.launch).getByText('fair-weekend')), soon(room.locator('[data-room-header]').getByText('fair-weekend'))]));
  await check('The empty message box names the room as it is called now', () => soon(room.locator('.deft-composer-editor [data-placeholder="Message #fair-weekend"]')));
  await shot(room, 'a new name and a new group');

  // Tasks opened during a network break: the projects cannot be read, and the live connection drops and comes back.
  const offline = await open('member');
  const lines = [];
  await offline.routeWebSocket(/\/socket\.io\//, (line) => { line.connectToServer(); lines.push(line); });
  await offline.goto(launch);
  await seen(offline, 'Who can bring a ladder on Friday?');
  await offline.route(/\/api\/projects(\?|$)/, (route) => route.abort('internetdisconnected'));
  await offline.locator('a[href^="/tasks"]').first().click();
  await seen(offline, 'Projects could not load');
  await offline.unroute(/\/api\/projects(\?|$)/);
  for (const line of lines) await line.close();
  await check('The projects are there once the connection is back', () => offline.getByText('Print the posters').first().waitFor({ timeout: 10_000 }));
  await shot(offline, 'the connection is back');

  // The same on a phone and in the dark, while Leo types.
  for (const screen of [{ theme: 'dark' }, { phone: true }]) {
    const page = await open('member', screen);
    await page.goto(launch);
    await seen(page, 'Who can bring a ladder on Friday?');
    const leo = await open('admin');
    await leo.goto(launch);
    await leo.locator('.deft-composer-editor').click();
    const typing = leo.keyboard.type('I will ask the hall about the ladder and the long table', { delay: 150 });
    await check(`Priya sees that Leo is typing, ${screen.phone ? 'phone' : 'dark'}`, () => soon(page.getByText(/Leo Marchetti.*is typing/)));
    await shot(page, 'somebody is typing');
    await typing;
    await check('It ends after a pause', () => page.getByText(/is typing/).first().waitFor({ state: 'detached', timeout: 9_000 }));
    await leo.locator('.deft-composer-editor').press('ControlOrMeta+a');
    await leo.keyboard.press('Backspace');
    await leo.close();
  }

  await video(`${when}: Two people at work, and nobody reloads`, ['member', 'admin'], async (priya, leo) => {
    await priya.goto(launch);
    await leo.goto(launch);
    for (const page of [priya, leo]) await seen(page, 'Who can bring a ladder on Friday?');

    await step(leo, 'Leo, on the right, writes. Priya sees that Leo types');
    await leo.locator('.deft-composer-editor').click();
    await leo.keyboard.type('The ladder is sorted, thank you all.', { delay: 90 });
    await check('Priya sees that Leo types', () => soon(priya.getByText(/Leo Marchetti.*is typing/)));

    await step(leo, 'Leo sends it');
    await leo.keyboard.press('Enter');
    await check('Priya has the message, and nobody types any more', () => Promise.all([soon(priya.getByText('The ladder is sorted, thank you all.')), soon(priya.getByText(/is typing/), 'detached')]));

    await step(leo, 'Leo answers in the thread');
    await leo.getByRole('button', { name: /thread repl/ }).click();
    await leo.locator('.deft-composer-editor').nth(1).click();
    await leo.keyboard.type('Got the tall one.', { delay: 60 });
    await leo.keyboard.press('Enter');
    await check('Priya has a dot at the thread', () => soon(priya.getByRole('button', { name: /New replies.*thread repl/ })));

    await step(priya, 'Priya, on the left, reads the thread and closes it. The dot is gone');
    await priya.getByRole('button', { name: /thread repl/ }).click();
    await seen(priya, 'Got the tall one.');
    await sleep(1_200);
    await priya.keyboard.press('Escape');
    await check('There is no dot', async () => { await sleep(500); return await priya.locator('[data-thread-unread]').count() === 0; });

    await step(priya, 'Both open the same task');
    for (const page of [priya, leo]) { await page.goto(`${board}&task=${made.key}`); await seen(page, 'Order the name badges'); await comments(page); }
    await check('Both see the comments', () => Promise.all([priya, leo].map((page) => soon(page.getByText('three days')))));

    await step(leo, 'Leo writes a comment');
    await leo.getByRole('textbox', { name: 'Add a comment' }).click();
    await leo.keyboard.type('I have sent the names.', { delay: 60 });
    await leo.getByRole('button', { name: 'Comment', exact: true }).click();
    const written = priya.locator('[id^="task-comment-"]').getByText('I have sent the names.');
    await check('Priya sees it in the open task', () => soon(written));
    await written.scrollIntoViewIfNeeded({ timeout: 3_000 }).catch(() => {});
  });
}
