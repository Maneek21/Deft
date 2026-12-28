export const title = 'The projects an agent works in';
export const hosted = false;

const HOLD = 2200;
const LONG = 5000;
const TICKETS = 'Sell the early tickets';
const POSTERS = 'Print the posters';
let scout, key, ticketPage;

/** What the agent itself gets from Deft, over the same road as a connected program. */
async function ask(name, args) {
  const response = await fetch('http://localhost:4011/api/mcp/v1', {
    method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { caller_employee_slug: scout.slug, ...args } } }),
  });
  const said = await response.text();
  return { ok: response.ok && !/"isError":\s*true/.test(said), said };
}
const allTasks = [TICKETS, 'Test the card payment', POSTERS, 'Order the name badges', 'Draw the floor plan'];
/** The agent reads its tasks and writes into #general which of these came. Nothing is made up here: only what came is named. */
async function tells(company) {
  const { ok, said } = await ask('task_query', { limit: 100 });
  if (!ok) throw new Error(`task_query: ${said.slice(0, 300)}`);
  const came = allTasks.filter((one) => said.includes(one));
  const sent = await ask('send_message', { target: { space_id: company.spaces.general }, content: `Tasks I can see: ${came.join(', ')}.` });
  if (!sent.ok) throw new Error(`send_message: ${sent.said.slice(0, 300)}`);
  return came;
}

export async function setup({ api, company }) {
  const made = await api('owner', 'POST', '/api/projects', { name: 'Ticket page', prefix: 'TICK', color: '#7c3aed' });
  ticketPage = (made.project ?? made).id;
  for (const name of [TICKETS, 'Test the card payment']) await api('owner', 'POST', '/api/tasks', { project_id: ticketPage, title: name, status: 'todo', priority: 'p2' });
  const agent = await api('owner', 'POST', '/api/agent-employees', {
    name: 'Scout', role: 'custom', job_title: 'Keeps the lists tidy', system_prompt: 'Keep the lists tidy.', trust_level: 'autonomous', access_preset: 'workspace',
  });
  scout = agent.employee ?? agent; key = agent.api_key;
  await api('owner', 'POST', `/api/spaces/${company.spaces.general}/members`, { user_id: scout.user_id }).catch((error) => { if (![400, 409].includes(error.status)) throw error; });
}

export async function run({ open, photo, video, step, check, seen, until, sleep, api, company }) {
  const access = `/settings/agent-employees/${scout.id}/access`;
  const part = (page) => page.getByRole('region', { name: 'Projects', exact: true });
  const choice = (page, name) => part(page).getByRole('radio', { name });
  const box = (page, name) => part(page).getByRole('checkbox', { name });
  const save = (page) => part(page).getByRole('button', { name: 'Save projects' });
  const show = async (page) => { await page.goto(access); await choice(page, /Every project/).waitFor(); await part(page).scrollIntoViewIfNeeded(); };
  const list = async () => (await api('owner', 'GET', `/api/agent-employees/${scout.id}`)).project_ids ?? [];

  // 1. Photos first: nothing is saved here.
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('owner', screen);
    await show(page);
    await check('It starts with every project', () => choice(page, /Every project/).isChecked());
    await photo(page, 'As it comes: every project');
    await choice(page, /Only some projects/).check();
    await box(page, /Autumn fair/).waitFor();
    await check('Nothing ticked cannot be saved', () => save(page).isDisabled());
    await save(page).scrollIntoViewIfNeeded();
    await photo(page, 'Only some projects, nothing ticked yet');
    await box(page, /Autumn fair/).check();
    await check('One ticked can be saved', () => save(page).isEnabled());
    await save(page).scrollIntoViewIfNeeded();
    await photo(page, 'One project ticked');
  }
  await check('Nothing was saved by looking', async () => (await list()).length === 0);

  // 2. The setting, and what the agent gets with it.
  await video('Nadia keeps an agent to one project', ['owner', 'admin'], async (nadia, leo) => {
    await show(nadia);
    await leo.goto(`/chat?space=${company.spaces.general}`);
    await seen(leo, 'I will bring the big screen.');
    await step(nadia, 'Nadia, on the left, has the Access page of the agent Scout open. Scout works in every project');
    await check('Every project is chosen', () => choice(nadia, /Every project/).isChecked());
    await sleep(HOLD);
    await step(leo, 'Scout reads its tasks and writes into #general what it can see');
    await check('Tasks of both projects', async () => { const came = await tells(company); return came.includes(TICKETS) && came.includes(POSTERS); });
    await seen(leo, TICKETS);
    await sleep(LONG);
    await step(nadia, 'Nadia picks "Only some projects" and ticks Autumn fair');
    await choice(nadia, /Only some projects/).check();
    await box(nadia, /Autumn fair/).waitFor();
    await sleep(HOLD);
    await box(nadia, /Autumn fair/).check();
    await sleep(HOLD);
    await save(nadia).click();
    await check('It is saved', async () => { await part(nadia).getByText('Saved.').waitFor(); return (await list()).join() === company.project; });
    await sleep(HOLD);
    await step(leo, 'Scout reads its tasks again. Those of the project Ticket page are gone');
    await check('Only the tasks of Autumn fair', async () => { const came = await tells(company); return came.includes(POSTERS) && !came.includes(TICKETS) && !came.includes('Test the card payment'); });
    await until(async () => await leo.getByText(/^Tasks I can see:/).count() === 2, 'the second message is there');
    await sleep(LONG);
    await check('Scout cannot add a task to Ticket page', async () => !(await ask('task_create', { title: 'Not here', project_id: ticketPage })).ok);
    await check('It can add one to Autumn fair', async () => (await ask('task_create', { title: 'Hang up the lamps', project_id: company.project })).ok);
    await step(nadia, 'Nadia lets Scout into every project again');
    await choice(nadia, /Every project/).check();
    await sleep(HOLD);
    await save(nadia).click();
    await check('It is saved again', () => until(async () => (await list()).length === 0, 'the limit is gone'));
    await sleep(HOLD);
    await step(leo, 'And Scout sees all the tasks again');
    await check('Tasks of both projects again', async () => (await tells(company)).includes(TICKETS));
    await until(async () => await leo.getByText(/^Tasks I can see:/).count() === 3, 'the third message is there');
    await sleep(LONG);
  });

  // 3. Whoever may not change it.
  await api('owner', 'PUT', `/api/agent-employees/${scout.id}`, { project_ids: [company.project] });
  for (const screen of [{}, { phone: true }]) {
    const page = await open('member', screen);
    await page.goto(access);
    await seen(page, 'This agent works only in the projects chosen for it.');
    await check('A member reads it and has nothing to press', async () => await part(page).getByRole('button').count() === 0);
    await part(page).scrollIntoViewIfNeeded();
    await photo(page, 'What a member reads');
  }
  // 4. Its only project is archived: it gets no other one instead.
  await api('owner', 'PUT', `/api/agent-employees/${scout.id}`, { project_ids: [ticketPage] });
  await check('With one project it sees the tasks of that one only', async () => { const { said } = await ask('task_query', { limit: 100 }); return said.includes(TICKETS) && !said.includes(POSTERS); });
  await api('owner', 'PATCH', `/api/projects/${ticketPage}`, { is_archived: true });
  await check('Archived: it sees no tasks of the other project', async () => { const { ok, said } = await ask('task_query', { limit: 100 }); return ok && !said.includes(POSTERS); });
  await check('Archived: it can add no task, with or without a project named', async () =>
    !(await ask('task_create', { title: 'Not here' })).ok && !(await ask('task_create', { title: 'Not here', project_id: company.project })).ok);
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('owner', screen);
    await show(page);
    await part(page).getByText('this agent can’t add tasks anywhere').waitFor();
    await check('It is not back at every project', () => choice(page, /Only some projects/).isChecked());
    await photo(page, 'Its only project was archived');
  }
  // 5. An agency with many clients: a search field, and how many are ticked.
  await api('owner', 'PUT', `/api/agent-employees/${scout.id}`, { project_ids: [company.project] });
  const clients = ['Aspen Dental', 'Birch Bakery', 'Cedar Hotels', 'Delta Tours', 'Elm Garden', 'Fir Fitness', 'Grove Books', 'Harbor Boats', 'Iris Flowers', 'Juniper Toys', 'Kestrel Bikes'];
  for (const [n, name] of clients.entries()) await api('owner', 'POST', '/api/projects', { name, prefix: `CL${String.fromCharCode(65 + n)}` });
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('owner', screen);
    await show(page);
    await part(page).getByText(`1 of ${clients.length + 1} ticked`).waitFor();
    await check('The one on its list comes first', () => part(page).getByRole('checkbox').first().isChecked());
    await photo(page, 'Many projects: the ones on its list come first');
    await part(page).getByRole('searchbox', { name: 'Find a project' }).fill('birch');
    await box(page, /Birch Bakery/).check();
    await check('Only the one found is shown, both are counted', async () => await part(page).getByRole('checkbox').count() === 1 && await part(page).getByText(`2 of ${clients.length + 1} ticked`).count() === 1);
    await photo(page, 'Many projects: one found and ticked');
  }
  await check('A member cannot change it', () => api('member', 'PUT', `/api/agent-employees/${scout.id}`, { project_ids: [] }).then(() => false, (error) => error.status === 403));
  await check('An unknown project is refused', () => api('owner', 'PUT', `/api/agent-employees/${scout.id}`, { project_ids: ['nothing-here'] }).then(() => false, (error) => error.status === 400));
}
