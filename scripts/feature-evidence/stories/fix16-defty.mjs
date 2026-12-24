import { createServer } from 'node:http';

export const title = 'Defty names the task on a card, and the steps it may have missed';
export const hosted = false;

const BADGES = 'Order the name badges';
const LONG = 'Collect the signed photo release forms from every exhibitor, helper and visiting speaker before the doors open on Saturday morning';
const THREE = `Set the priority of ${BADGES} to p1, move it to In progress, then post a summary in #general`;
const COMMENT = 'Move Print the posters to In progress and comment on FAIR-1 "The paper is here"';
const NOWHERE = 'Post a summary in #general and post a summary in #nowhere';
const NEW_TASK = 'Set FAIR-1 to p1 and create a task to notify support';
const UNLINK = 'Remove the dependency between FAIR-1 and FAIR-2 and set FAIR-1 to p1';
const REMINDER = 'Remind me to post the announcement in #general tomorrow';
const SEVERAL = `Move Print the posters and ${BADGES} to Done`;

// A stand-in for the model, on this machine. It answers each request with the calls below, and once they are answered, with a sentence.
const priority = { name: 'set_priority', arguments: { task_identifier: 'FAIR-2', priority: 'p1' } };
const review = { name: 'update_task_status', arguments: { task_identifier: 'FAIR-2', new_status: 'in_progress' } };
const ANSWERS = [
  [THREE, [priority]],
  [SEVERAL, [{ name: 'bulk_update_tasks', arguments: { task_identifiers: ['FAIR-1', 'FAIR-2'], updates: { status: 'done' } } }]],
  [`Move ${BADGES} to In progress`, [review]],
  [COMMENT, [{ name: 'update_task_status', arguments: { task_identifier: 'FAIR-1', new_status: 'in_progress' } }]],
  [UNLINK, [{ name: 'remove_dependency', arguments: { source_task_identifier: 'FAIR-1', target_task_identifier: 'FAIR-2', type: 'blocks' } }, { name: 'set_priority', arguments: { task_identifier: 'FAIR-1', priority: 'p1' } }]],
  [NEW_TASK, [{ name: 'create_task', arguments: { title: 'Notify support', project_name: 'Autumn fair' } }]],
  [NOWHERE, [{ name: 'post_message', arguments: { space_name: 'general', content: 'The badges are next.' } }, { name: 'post_message', arguments: { space_name: 'nowhere', content: 'The badges are next.' } }]],
  [REMINDER, [{ name: 'create_reminder', arguments: { content: 'Post the announcement in #general', remind_at: new Date(Date.now() + 86_400_000).toISOString() } }]],
  [`Comment on ${LONG}`, [{ name: 'comment_on_task', arguments: { task_identifier: 'FAIR-7', content: 'Leo has the last twelve forms.' } }]],
];
const model = createServer((request, response) => {
  let body = '';
  request.on('data', (chunk) => { body += chunk; });
  request.on('end', () => {
    const { messages = [], tools } = JSON.parse(body || '{}');
    const answered = messages.at(-1)?.role === 'tool';
    const asked = messages.filter((message) => message.role === 'user').map((message) => String(message.content)).join('\n');
    // What was said before comes first, so the words that stand last are the request.
    const [words, wanted] = ANSWERS.reduce((last, one) => asked.lastIndexOf(one[0]) > asked.lastIndexOf(last[0]) ? one : last);
    const calls = tools?.length && !answered && asked.includes(words) ? wanted : null;
    const message = calls ? { role: 'assistant', content: '', tool_calls: calls.map((call) => ({ function: call })) }
      : { role: 'assistant', content: tools?.length ? 'I prepared the change. The approval card is below this message.' : '{}' };
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ message, prompt_eval_count: 1, eval_count: 1 }));
  });
});

const chat = {};
const dmOf = async (api, person) => {
  const members = await api(person, 'GET', '/api/members');
  const defty = (Array.isArray(members) ? members : members.members).find((member) => member.name === 'Defty');
  return (await api(person, 'POST', '/api/spaces', { name: 'Defty', type: 'dm', user_ids: [defty.id] })).id;
};

export async function setup({ api, company }) {
  await new Promise((resolve) => { model.listen(4019, '127.0.0.1', resolve); });
  model.unref();
  const route = { provider: 'ollama', model: 'stand-in' };
  await api('owner', 'PUT', '/api/org/ai-config', { ollama_url: 'http://127.0.0.1:4019', ai_models: { reason: route, extract: route, classify: route, summarize: route } });
  await api('owner', 'POST', '/api/tasks', { project_id: company.project, title: LONG, status: 'todo', priority: 'p2' });
  for (const person of ['owner', 'admin', 'member']) chat[person] = await dmOf(api, person);
}

export async function run({ open, photo, video, step, check, seen, api, company, until }) {
  const room = (person) => `/chat?space=${chat[person]}`;
  const card = (page) => page.locator('[data-approval-card]').last();
  const ask = async (page, words, delay = 25) => {
    await page.locator('.deft-composer-editor').last().click();
    await page.keyboard.type(words, { delay });
    await page.keyboard.press('Enter');
  };
  const named = (page, words) => card(page).getByText(words, { exact: true }).waitFor();
  const badges = async (person) => (await api(person, 'GET', `/api/tasks/${company.tasks[BADGES]}`));
  const NOTE = ['I may have missed these:', 'move it to In progress', 'post a summary in #general', 'If there is no card for one of them, ask me for it again on its own.'];
  const noteShows = async (page) => { for (const words of NOTE) await page.getByText(words, { exact: true }).last().waitFor(); };

  await video('Three steps asked, one card, and the others by name', ['owner'], async (nadia) => {
    await nadia.goto(room('owner'));
    await nadia.locator('.deft-composer-editor').last().waitFor();

    await step(nadia, 'Nadia asks Defty for three steps at once');
    await ask(nadia, THREE, 45);
    await check('The request is in the chat', () => seen(nadia, THREE));

    await step(nadia, 'The card names the task by its key and its title');
    await check('The first line says which task it is', () => named(nadia, `Defty wants to set the priority of FAIR-2 "${BADGES}"`));

    await step(nadia, 'The answer names the two steps it may have missed');
    await check('Both steps are there, with how to go on', () => noteShows(nadia));
    await check('Nothing has run yet', async () => { const task = await badges('owner'); return task.priority === 'p2' && task.status === 'todo'; });

    await step(nadia, 'Nadia approves the one card');
    await nadia.getByRole('button', { name: 'Set priority', exact: true }).click();
    await check('The priority is P1, and nothing else changed', () => until(async () => { const task = await badges('owner'); return task.priority === 'p1' && task.status === 'todo'; }, 'the new priority'));

    await step(nadia, 'The two open steps stay in the answer');
    await check('They are still named', () => noteShows(nadia));

    await step(nadia, 'Nadia asks for the next one on its own');
    await ask(nadia, `Move ${BADGES} to In progress`, 45);
    await check('It has its own card', () => named(nadia, `Defty wants to move FAIR-2 "${BADGES}"`));

    await step(nadia, 'She opens the whole card');
    await nadia.getByRole('button', { name: 'Review', exact: true }).last().click();
    await check('All of it is on screen, with the button that approves', () => nadia.getByRole('button', { name: 'Update task', exact: true }).last().waitFor());

    await step(nadia, 'She approves it');
    await nadia.getByRole('button', { name: 'Update task', exact: true }).last().click();
    await check('The task is in progress', () => until(async () => (await badges('owner')).status === 'in_progress', 'the new status'));
  });

  // The same request on a light desktop and on a phone.
  const leo = await open('admin');
  await leo.goto(room('admin'));
  await ask(leo, THREE);
  await check('The card names the task, and the answer the two other steps', async () => { await named(leo, `Defty wants to set the priority of FAIR-2 "${BADGES}"`); await noteShows(leo); });
  await photo(leo, 'Two steps it may have missed');

  const phone = await open('admin', { phone: true });
  await phone.goto(room('admin'));
  await check('The phone shows the same, without scrolling sideways', async () => {
    await named(phone, `Defty wants to set the priority of FAIR-2 "${BADGES}"`);
    await noteShows(phone);
    return phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  });
  await photo(phone, 'Two steps it may have missed');

  // One card does not answer for two steps, the reason of a refusal stays, and the words of a reminder are no steps.
  const nadia = await open('owner');
  await nadia.goto(room('owner'));
  await ask(nadia, COMMENT);
  await check('The step that the card does not answer for is named', async () => {
    await named(nadia, 'Defty wants to move FAIR-1 "Print the posters"');
    for (const words of ['I may have missed this:', 'comment on FAIR-1 "The paper is here"', 'If there is no card for it, ask me for it again on its own.']) await nadia.getByText(words, { exact: true }).last().waitFor();
  });
  await photo(nadia, 'One card, one step');
  await ask(nadia, NOWHERE);
  await check('The reason of the refusal stays above the step', async () => {
    await nadia.getByText(/nowhere.* was not found/).last().waitFor();
    for (const words of ['This step is not on a card yet:', 'post a summary in #nowhere', 'Ask me for it again on its own.']) await nadia.getByText(words, { exact: true }).last().waitFor();
  });
  await photo(nadia, 'A refused step beside a card of its kind');
  await ask(nadia, NEW_TASK);
  await check('The card of a new task does not answer for a step on another one', async () => {
    await card(nadia).getByText(/^Defty wants to create a task/).waitFor();
    for (const words of ['I may have missed this:', 'Set FAIR-1 to p1', 'If there is no card for it, ask me for it again on its own.']) await nadia.getByText(words, { exact: true }).last().waitFor();
  });
  await photo(nadia, 'A new task beside a step on another one');
  await ask(nadia, UNLINK);
  await check('Both steps have their card, and nothing is added', async () => {
    await nadia.getByText('Defty wants to unlink FAIR-1 "Print the posters" and FAIR-2 "Order the name badges"', { exact: true }).last().waitFor();
    await nadia.getByText('Defty wants to set the priority of FAIR-1 "Print the posters"', { exact: true }).last().waitFor();
    return await nadia.getByText('Remove the dependency between FAIR-1 and FAIR-2', { exact: true }).count() === 0;
  });
  await photo(nadia, 'Two steps, two cards');
  await ask(nadia, REMINDER);
  await check('A reminder gets its card, and nothing is said about its words', async () => {
    await card(nadia).getByText(/^Defty wants to set a reminder/).waitFor();
    return await nadia.getByText('post the announcement in #general tomorrow', { exact: true }).count() === 0;
  });
  await photo(nadia, 'A reminder is one step');

  // A long title, and several tasks on one card.
  const priya = await open('member');
  await priya.goto(room('member'));
  await ask(priya, `Comment on ${LONG}`);
  await check('A long title is cut in the first line and whole below it', async () => {
    await card(priya).getByText(/^Defty wants to comment on FAIR-7 "Collect the signed .*…"/).waitFor();
    await card(priya).getByText(`FAIR-7 "${LONG}"`).waitFor();
  });
  await priya.getByRole('button', { name: 'Show all', exact: true }).last().click();
  await photo(priya, 'A long title');

  const dark = await open('member', { theme: 'dark' });
  await dark.goto(room('member'));
  await ask(dark, SEVERAL);
  await named(dark, `Defty wants to change 2 tasks: FAIR-1 "Print the posters" and FAIR-2 "${BADGES}"`);
  await dark.goto('/inbox');
  await check('Notifications names both tasks', () => dark.getByText(`Defty wants to change 2 tasks: FAIR-1 "Print the posters" and FAIR-2 "${BADGES}"`, { exact: true }).first().waitFor());
  await photo(dark, 'Several tasks on one card, in Notifications');

  // The title changes while the card waits.
  await api('owner', 'PATCH', `/api/tasks/${company.tasks[BADGES]}`, { title: 'Order the badges and lanyards' });
  await check('The waiting card says the present title without a reload', () => leo.getByText('Defty wants to set the priority of FAIR-2 "Order the badges and lanyards"', { exact: true }).waitFor({ timeout: 45_000 }));
  await photo(leo, 'The present title on a waiting card');

  // Its receipt keeps the title it had.
  await leo.getByRole('button', { name: 'Set priority', exact: true }).last().click();
  await check('The receipt names the task', () => leo.getByText(/^Defty set the priority of FAIR-2 "Order the badges and lanyards"/).last().waitFor());
  await photo(leo, 'The receipt keeps the title');

  await check('Titles are not given to people who cannot see the task', async () => {
    const forGuest = await api('guest', 'GET', '/api/tasks/by-key?keys=FAIR-2');
    const forOutsider = await api('outsider', 'GET', '/api/tasks/by-key?keys=FAIR-2');
    return forGuest.length === 0 && forOutsider.length === 0;
  });
}
