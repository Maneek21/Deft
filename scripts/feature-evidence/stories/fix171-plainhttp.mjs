import { networkInterfaces } from 'node:os';

export const title = 'Chat and tasks on a plain http address';
export const hosted = false;
// The browser says this on every page of a plain http address.
export const expected = ['The Cross-Origin-Opener-Policy header has been ignored, because the URL\'s origin was untrustworthy.'];

const ip = Object.values(networkInterfaces()).flat().find((entry) => entry.family === 'IPv4' && !entry.internal)?.address;

/** Opens the page by this machine's address. The build here names localhost for the API, so its requests are passed on with that origin. */
async function byAddress(page, web) {
  const here = new URL(web);
  const origin = `http://${ip}:${here.port}`;
  const api = String(Number(here.port) + 1);
  await page.context().route((url) => url.port === api, async (route) => {
    const response = await route.fetch({ headers: { ...await route.request().allHeaders(), origin: web } });
    await route.fulfill({ response, headers: { ...response.headers(), 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true' } });
  });
  // The live connection stays on requests, which are passed on above.
  await page.context().addInitScript(() => { window.WebSocket = undefined; });
  return origin;
}

export async function run({ open, photo, video, step, check, seen, api, company, until, web }) {
  const room = `/chat?space=${company.spaces.launch}`;
  const board = `/tasks?project=${company.project}`;
  const plain = (page) => check('The browser treats the page as plain http', () => page.evaluate(() => !isSecureContext && !crypto.subtle));
  const write = async (page, text) => {
    await page.locator('.deft-composer-editor').last().click();
    await page.keyboard.type(text, { delay: 40 });
  };
  const messages = async (text) => {
    const answer = await api('member', 'GET', `/api/messages/${company.spaces.launch}`);
    return (answer.messages ?? answer).filter((message) => message.content.includes(text)).length;
  };
  const tasks = async (name) => {
    const answer = await api('member', 'GET', `/api/projects/${company.project}/tasks`);
    return (answer.tasks ?? answer).filter((task) => task.title === name).length;
  };
  const makeTask = async (page, name) => {
    await page.getByRole('button', { name: 'New task' }).first().click();
    await page.getByRole('dialog', { name: 'New task' }).getByLabel('Task title').pressSequentially(name, { delay: 40 });
  };
  const save = (page) => page.getByRole('dialog', { name: 'New task' }).getByRole('button', { name: 'Create task' }).click();

  await video('A message and a task on a plain http address', ['member'], async (priya) => {
    const at = await byAddress(priya, web);
    await priya.goto(at + room);
    await seen(priya, 'The poster draft is ready');

    await step(priya, 'Priya opens Deft by a plain http address');
    await plain(priya);
    await step(priya, 'Priya writes a message');
    await write(priya, 'The lanterns arrive on Friday.');
    await check('The text is in the box', () => seen(priya, 'The lanterns arrive on Friday.'));
    await step(priya, 'Priya sends it');
    await priya.keyboard.press('Enter');
    await check('The message is in the room once', () => until(async () => await messages('The lanterns arrive') === 1, 'the message is saved'));
    await step(priya, 'Priya opens the tasks');
    await priya.goto(at + board);
    await check('The board shows', () => seen(priya, 'Print the posters'));
    await step(priya, 'Priya fills in a new task');
    await makeTask(priya, 'Hang up the lanterns');
    await check('The form can be saved', () => priya.getByRole('button', { name: 'Create task' }).isEnabled());
    await step(priya, 'Priya saves it');
    await save(priya);
    await check('The task is on the board', () => seen(priya, 'Hang up the lanterns'));
    await check('The task exists once', async () => await tasks('Hang up the lanterns') === 1);
    await step(priya, 'Priya looks at the board again after a reload');
    await priya.reload();
    await check('The task is still there', () => seen(priya, 'Hang up the lanterns'));
  });

  for (const [screen, name] of [[{}, 'desk'], [{ phone: true }, 'phone'], [{ theme: 'dark' }, 'evening']]) {
    const page = await open('member', screen);
    const at = await byAddress(page, web);
    const message = `I checked the list from my ${name}.`;
    const task = `Pack the ${name} box`;

    await page.goto(at + room);
    await seen(page, 'The poster draft is ready');
    await plain(page);
    await write(page, message);
    if (screen.phone) await page.getByRole('button', { name: /^Send/ }).last().click(); else await page.keyboard.press('Enter');
    await check(`The message is saved once: ${name}`, () => until(async () => await messages(message) === 1, 'the message is saved'));
    await seen(page, message);
    await photo(page, 'A sent message');

    await page.goto(at + board);
    await makeTask(page, task);
    await save(page);
    await check(`The task is saved once: ${name}`, () => until(async () => await tasks(task) === 1, 'the task is saved'));
    await page.getByRole('dialog', { name: 'New task' }).waitFor({ state: 'hidden' });
    if (screen.phone) await page.getByText(/^Backlog/).filter({ visible: true }).first().click();
    await seen(page, task);
    await photo(page, 'A made task');
  }
}
