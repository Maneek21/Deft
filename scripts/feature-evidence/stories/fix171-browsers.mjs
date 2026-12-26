// Chat, tasks, events and approvals on a plain http address, three times each, and once more after a lost answer.
// Needs FEATURE_EVIDENCE_HOST=own. The page talks to the API itself, with the live connection on.
import { randomUUID } from 'node:crypto';
import { API, ENGINE } from '../lib.mjs';

export const title = 'Chat, tasks, events and approvals on a plain http address';
export const hosted = false;
export const brief = true;
// The browser says the first on every page of a plain http address. Firefox says the second of the live connection when
// the story opens another page. Every line is in the log all the same.
export const expected = ['Cross-Origin-Opener-Policy', /connection to ws:\S+ was interrupted while the page was loading/];

const APPROVALS = ['Paint the ticket booth', 'Rent six folding tables', 'Label the cloakroom hooks'];
const LOST = 'The connection was lost';
const chats = [];

/** Three conversations with Defty, each with a task that waits for approval, as Defty leaves them. */
export async function setup({ api, db, company }) {
  const [{ org_id: org }] = await db('SELECT org_id FROM projects WHERE id = $1', [company.project]);
  const [{ id: defty }] = await db(`SELECT id FROM users WHERE email = 'deft-agent@system.local'`);
  for (const task of APPROVALS) {
    const { id: space } = await api('member', 'POST', '/api/agent/conversations', { title: task });
    const [message, action] = [randomUUID(), randomUUID()];
    await db(`INSERT INTO messages (id, org_id, space_id, user_id, content, metadata) VALUES ($1, $2, $3, $4, $5, '{"is_agent_reply": true}')`,
      [message, org, space, defty, `<p>I can add the task "${task}".</p>`]);
    await db(`INSERT INTO agent_actions (id, org_id, user_id, conversation_id, message_id, action, params, approval_tier, approval_status)
      VALUES ($1, $2, $3, $4, $5, 'create_task', $6, 'quick', 'pending')`,
    [action, org, company.people.member.id, space, message, JSON.stringify({ title: task, project_name: 'Autumn fair', resolved_project_id: company.project })]);
    chats.push({ task, space, message, action });
  }
}

export async function run({ open, photo, check, seen, quiet, api, company, until, web }) {
  const launch = company.spaces.launch;
  const page = await open('member');
  const sockets = [];
  page.on('websocket', (socket) => sockets.push(socket.url()));
  // Read before the app starts.
  await page.addInitScript(() => { window.hadRandomUuid = typeof crypto.randomUUID === 'function'; });
  const version = page.context().browser().version();

  // What the API holds, asked by the same person.
  const messagesOf = async (space) => (await api('member', 'GET', `/api/messages/${space}?limit=100`)).messages;
  const messages = async (text) => (await messagesOf(launch)).filter((message) => message.content.includes(text)).length;
  const tasks = async (name, status) => {
    const answer = await api('member', 'GET', `/api/projects/${company.project}/tasks`);
    return (answer.tasks ?? answer).filter((task) => task.title === name && (!status || task.status === status)).length;
  };
  const day = (away) => new Date(Date.now() + away * 86_400_000).toISOString().slice(0, 10);
  const events = async (name) => (await api('member', 'GET', `/api/calendar?from=${day(-2)}&to=${day(2)}`)).events.filter((event) => event.title === name).length;

  const places = new Map();
  /** One round: `act` works in the page, `count` asks the API. It is asked again when everything is done. */
  const round = async (place, words, act, count) => {
    const done = await check(`${place}: ${words}`, async () => {
      await act();
      await until(async () => await count() === 1, `"${words}" exists once`);
    });
    places.set(place, [...places.get(place) ?? [], { done, count }]);
  };

  /** Opens another page once this one has every answer: WebKit reports a request that is cut off by leaving as an error. */
  const go = async (address) => {
    if (page.url().startsWith('http')) await quiet(page);
    await page.goto(address);
  };
  const openRoom = async () => { await go(`/chat?space=${launch}`); await seen(page, 'The poster draft is ready'); };
  const openBoard = async () => { await go(`/tasks?project=${company.project}`); await seen(page, 'Print the posters'); };
  // With a thread open, its box is the last one.
  const box = () => page.locator('.deft-composer-editor').filter({ visible: true }).last();
  const write = async (text) => {
    await box().click();
    await box().pressSequentially(text, { delay: 15 });
    await box().getByText(text).waitFor();
  };
  const form = page.getByRole('dialog', { name: 'New task' });
  const fillTask = async (button, name) => {
    await page.getByRole('button', { name: button, exact: true }).first().click();
    await form.getByLabel('Task title').pressSequentially(name, { delay: 15 });
  };
  const saveTask = () => form.getByRole('button', { name: 'Create task' }).click();
  const makeTask = async (button, name) => {
    await openBoard();
    await fillTask(button, name);
    await saveTask();
    await form.waitFor({ state: 'hidden' });
  };
  /** The browser sends the next such request itself; the page never gets the answer the server has given to it. */
  const loseAnswer = (path) => page.evaluate(([path, text]) => {
    const own = window.fetch;
    window.fetch = async (...args) => {
      const [input, init] = args;
      const sent = own(...args);
      if ((init?.method ?? input.method) !== 'POST' || new URL(input.url ?? input).pathname !== path) return sent;
      window.fetch = own;
      await (await sent).text();
      throw new TypeError(text);
    };
  }, [path, LOST]);

  await openRoom();
  await check('The page is a plain http page of this machine', async () => {
    const facts = await page.evaluate(() => ({ secure: isSecureContext, subtle: typeof crypto.subtle, own: window.hadRandomUuid, now: typeof crypto.randomUUID }));
    console.log(`BROWSER FACTS ${ENGINE} ${version}: isSecureContext ${facts.secure}, crypto.subtle ${facts.subtle}, own crypto.randomUUID ${facts.own ? 'yes' : 'no'}, in the app ${facts.now}`);
    return new URL(web).hostname !== 'localhost' && page.url().startsWith(web) && !facts.secure && facts.subtle === 'undefined' && facts.now === 'function';
  });
  await check('A message of another person arrives by the live connection', async () => {
    await until(() => sockets.some((url) => url.startsWith(`${API.replace('http', 'ws')}/socket.io/`)), 'the live connection opens');
    await api('admin', 'POST', `/api/messages/${launch}`, { content: '<p>The van comes at eight.</p>' });
    await seen(page, 'The van comes at eight.');
  });

  for (const words of ['The lanterns arrive on Friday.', 'Our stall is next to the fountain.', 'I found the box with the ribbons.']) {
    await round('message', words, async () => {
      await openRoom();
      await write(words);
      await page.keyboard.press('Enter');
    }, () => messages(words));
  }
  await photo(page, `A sent message, ${ENGINE}`);

  for (const [parent, words] of [['The poster draft is ready', 'The second page needs a map.'], ['Thanks, reading it now', 'Take your time with it.'], ['I can take photos from ten', 'Ten is perfect for the light.']]) {
    const { id } = (await messagesOf(launch)).find((message) => message.content.includes(parent));
    await round('thread reply', words, async () => {
      await openRoom();
      const message = page.locator(`[data-message-id="${id}"]`);
      await message.getByText(parent).hover();
      await message.getByRole('button', { name: 'Reply', exact: true }).click();
      await page.getByRole('button', { name: 'Close thread' }).waitFor();
      await write(words);
      await page.keyboard.press('Enter');
    }, async () => (await api('member', 'GET', `/api/messages/${id}/thread`)).replies.filter((reply) => reply.content.includes(words)).length);
  }

  for (const name of ['Hang up the lanterns', 'Count the wristbands', 'Fold the paper stars']) {
    await round('new task form', name, () => makeTask('New task', name), () => tasks(name));
  }
  for (const [column, status, name] of [['To Do', 'todo', 'Borrow a long ladder'], ['In Progress', 'in_progress', 'Mix the lemonade'], ['In Review', 'in_review', 'Proofread the menu']]) {
    await round('board column form', name, () => makeTask(`Add task to ${column}`, name), () => tasks(name, status));
  }
  await photo(page, `The board, ${ENGINE}`);

  for (const [name, start, end] of [['Sound check', '11:00', '11:30'], ['Volunteer lunch', '12:15', '13:00'], ['Lantern walk', '18:00', '19:45']]) {
    await round('calendar event', name, async () => {
      await go('/calendar');
      await page.getByRole('button', { name: 'New event' }).click();
      const event = page.getByRole('dialog', { name: 'New event' });
      await event.getByLabel('Title').pressSequentially(name, { delay: 15 });
      await event.getByLabel('Start', { exact: true }).fill(start);
      await event.getByLabel('End', { exact: true }).fill(end);
      await event.getByRole('button', { name: 'Create event' }).click();
      await event.waitFor({ state: 'hidden' });
    }, () => events(name));
  }

  for (const { task, space, message, action } of chats) {
    await round('approval', task, async () => {
      await go(`/chat?space=${space}`);
      await page.locator('[data-approval-card]').getByRole('button', { name: 'Create task' }).click();
      await page.getByRole('button', { name: 'Continue with Defty' }).click();
    }, async () => {
      const { approval_status: status } = await api('member', 'GET', `/api/agent/actions/${action}`);
      const all = await messagesOf(space);
      const said = all.filter((entry) => entry.metadata?.approval_confirmation_for_message_id === message).length;
      const onward = all.filter((entry) => entry.user_id === company.people.member.id && entry.content.includes('Continue.')).length;
      const made = await tasks(task);
      // Approved, done, said and gone on from: each once. The largest count tells of a second one.
      return status === 'approved' && Math.min(said, onward, made) > 0 ? Math.max(said, onward, made) : 0;
    });
  }

  const lostMessage = 'The bakery sends forty rolls.';
  await round('message after a lost answer', lostMessage, async () => {
    const path = `/api/messages/${launch}`;
    await openRoom();
    await write(lostMessage);
    await loseAnswer(path);
    await page.keyboard.press('Enter');
    await page.getByText(LOST).first().waitFor();
    if (await messages(lostMessage) !== 1) throw new Error('The server did not have the message before the second try');
    // The text is back in the box.
    await box().getByText(lostMessage).waitFor();
    await box().click();
    const again = page.waitForResponse((response) => response.request().method() === 'POST' && response.url() === `${API}${path}`);
    await page.keyboard.press('Enter');
    if (!(await again).ok()) throw new Error('The second try was refused');
  }, () => messages(lostMessage));

  const lostTask = 'Wrap the raffle prizes';
  await round('new task form after a lost answer', lostTask, async () => {
    await openBoard();
    await fillTask('New task', lostTask);
    await loseAnswer(`/api/projects/${company.project}/tasks`);
    await saveTask();
    await form.getByRole('alert').filter({ hasText: LOST }).waitFor();
    if (await tasks(lostTask) !== 1) throw new Error('The server did not have the task before the second try');
    await saveTask();
    await form.waitFor({ state: 'hidden' });
  }, () => tasks(lostTask));

  for (const [place, rounds] of places) {
    const wanted = place.includes('lost') ? 1 : 3;
    let good = 0;
    await check(`Every round worked and each thing still exists once: ${place}`, async () => {
      for (const { done, count } of rounds) if (await count() === 1 && done) good += 1;
      return good === wanted;
    });
    const line = `RESULT ${ENGINE} ${version} ${place} ${good} of ${wanted}`;
    console.log(line);
    if (process.env.GITHUB_ACTIONS) console.log(`::notice title=${ENGINE}, ${place}::${line}`);
  }
}
