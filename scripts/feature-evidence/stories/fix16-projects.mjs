export const title = 'Paste a list of tasks, and settings for projects and drives';
export const hosted = false;
// A member whose access to a drive has just been taken away: the refused change, then the page that reads the drive again.
export const expected = [/404 (PATCH|GET) \/api\/drives\//, /status of 404 .*\/api\/drives\//];

const lines = (count) => Array.from({ length: count }, (_, i) => `Stand ${i + 1}: unpack and set up`);
const ids = {};

export async function setup({ api, company }) {
  const project = async (name, prefix) => (await api('admin', 'POST', '/api/projects', { name, prefix, color: '#3B82F6' })).id;
  ids.list = await project('Stand list', 'STA');
  ids.long = await project('Setup day', 'SET');
  ids.spring = await project('Spring fair', 'SPR');
  ids.old = await project('Old website', 'OLD');
  ids.led = await project('Lantern walk', 'LAN');
  ids.away = await project('Raffle', 'RAF');
  await api('admin', 'PATCH', `/api/projects/${ids.led}`, { lead_id: company.people.member.id });
  await api('admin', 'POST', `/api/projects/${ids.spring}/tasks`, { title: 'Ask for the permit' });
  await api('admin', 'DELETE', `/api/projects/${ids.old}`);
  ids.drive = (await api('admin', 'POST', '/api/drives', { name: 'Fair plans', kind: 'private' })).drive.id;
  ids.press = (await api('admin', 'POST', '/api/drives', { name: 'Press kit', kind: 'private' })).drive.id;
  ids.shared = (await api('admin', 'POST', '/api/drives', { name: 'Stage notes', kind: 'private' })).drive.id;
  ids.sharedMember = (await api('admin', 'POST', `/api/drives/${ids.shared}/members`, { principal_type: 'user', principal_id: company.people.member.id, role: 'full' })).member.id;
}

export async function run({ open, photo, video, step, check, seen, api, until }) {
  const dialog = (page, name) => page.getByRole('dialog', { name });
  const box = (page) => page.getByLabel('Task titles, one on each line');
  const board = (id) => `/tasks?project=${id}&view=board`;
  const made = async (id) => (await api('admin', 'GET', `/api/projects/${id}/tasks`)).map((task) => task.title);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const projectNames = async () => (await api('admin', 'GET', '/api/projects')).map((project) => project.name);

  // ── Pasting tasks
  await video('A pasted list becomes tasks in the same order', ['admin'], async (page) => {
    await page.goto(board(ids.list));
    await seen(page, 'No tasks');
    await step(page, 'A list of 212 lines is pasted');
    await page.getByRole('button', { name: 'Paste tasks' }).click();
    await box(page).fill(lines(212).join('\n'));
    await check('The window says how many lines are too many', () => seen(page, '12 lines over the limit of 200 tasks.'));
    await step(page, 'Create waits until the list fits');
    await check('Create cannot be pressed', () => dialog(page, 'Paste task titles').getByRole('button', { name: 'Create' }).isDisabled());
    await step(page, 'With 60 lines, the window shows 60 tasks before anything is made');
    await box(page).fill(lines(60).join('\n'));
    await check('The number is 60', () => dialog(page, 'Paste task titles').getByText('60 tasks', { exact: true }).waitFor());
    await step(page, 'Create makes them one after the other and shows how far it is');
    await page.getByRole('button', { name: 'Create 60' }).click();
    await check('It ends with 60 tasks created', () => page.getByText('60 tasks created').waitFor({ timeout: 40_000 }));
    await step(page, 'The board lists them in the order of the list');
    await check('All 60 are there, in order', async () => same(await made(ids.list), lines(60)));
    await check('The first card is the first line', async () => /^Stand 1:|Stand 1: /.test(await page.locator('[data-column="backlog"] [data-task-card]').first().innerText()));
    await step(page, 'Nothing is missing');
    await check('The page counts 60 tasks', () => seen(page, '60 tasks'));
    await step(page, 'After a reload the order is the same');
    await page.reload();
    await seen(page, 'Stand 1: unpack and set up');
    await check('The first card is still the first line', async () => /Stand 1: /.test(await page.locator('[data-column="backlog"] [data-task-card]').first().innerText()));
  });
  {
    const page = await open('admin');
    await page.goto(board(ids.long));
    await seen(page, 'No tasks');
    await page.getByRole('button', { name: 'Paste tasks' }).click();
    await box(page).fill(lines(60).join('\n'));
    await check('The number of tasks shows before they are made', () => page.getByRole('button', { name: 'Create 60' }).waitFor());
    await photo(page, 'Sixty pasted lines are sixty tasks');
    await box(page).fill(lines(212).join('\n'));
    await check('Too many lines are counted, and Create waits', async () => { await seen(page, '12 lines over the limit of 200 tasks.'); return dialog(page, 'Paste task titles').getByRole('button', { name: 'Create' }).isDisabled(); });
    await photo(page, 'More lines than fit');
    await check('Nothing was made', async () => (await made(ids.long)).length === 0);
    // The person leaves while the lines are being made.
    await dialog(page, 'Paste task titles').getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('button', { name: /Raffle/ }).first().click();
    await page.locator('h1').getByText('Raffle').waitFor();
    await page.getByRole('button', { name: 'Paste tasks' }).click();
    await check('Another project’s window has an empty box', async () => (await box(page).inputValue()) === '');
    await box(page).fill(lines(80).join('\n'));
    // Line 30 waits here before it is sent, so the picture shows the work half way.
    await page.evaluate(() => {
      const send = window.fetch;
      const open = new Promise((resolve) => { window.goOn = resolve; });
      window.fetch = async (...given) => { if (String(given[1]?.body ?? '').includes('Stand 30:')) await open; return send(...given); };
    });
    await page.getByRole('button', { name: 'Create 80' }).click();
    const pasting = dialog(page, 'Paste task titles');
    const half = () => pasting.getByText('29 of 80', { exact: true }).waitFor();
    await check('The window shows how far it is, and can be closed', async () => { await half(); return pasting.getByRole('button', { name: 'Close' }).isEnabled(); });
    // The photo waits for a page that loads; here the button is busy on purpose, so it is not marked as such.
    await pasting.getByRole('button', { name: 'Creating...' }).evaluate((button) => button.removeAttribute('aria-busy'));
    await photo(page, 'The window can be closed while tasks are made');
    await page.keyboard.press('Escape');
    await check('Escape closes it', () => pasting.waitFor({ state: 'detached' }));
    await check('The browser would ask before the tab closes', () => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))));
    await page.getByRole('button', { name: 'Paste tasks' }).click();
    await check('Opened again, it shows the progress', half);
    await pasting.getByRole('button', { name: 'Close' }).click();
    await page.evaluate(() => window.goOn());
    await page.goBack();
    await check('The other project shows, without the window', async () => { await page.locator('h1').getByText('Setup day').waitFor(); return await dialog(page, 'Paste task titles').count() === 0; });
    await check('A notice says how it ended', () => page.getByText('80 tasks created in Raffle').waitFor({ timeout: 40_000 }));
    await photo(page, 'The rest is made after leaving');
    await check('All 80 are there, in order', async () => same(await made(ids.away), lines(80)));
    await check('The browser no longer asks', () => page.evaluate(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true }))));
    await page.goForward();
    await check('Back in the project, the window stays closed', async () => { await page.locator('h1').getByText('Raffle').waitFor(); await seen(page, 'Stand 1: unpack and set up'); return await pasting.count() === 0; });
  }
  {
    const page = await open('admin', { theme: 'dark' });
    await page.goto(board(ids.long));
    await seen(page, 'No tasks');
    await page.getByRole('button', { name: 'Paste tasks' }).click();
    await box(page).fill(lines(201).join('\n'));
    await page.setViewportSize({ width: 390, height: 844 });
    await check('One line too many is one line', () => seen(page, '1 line over the limit of 200 tasks.'));
    await photo(page, 'Pasting on a narrow screen');
  }

  // ── A project
  const openSettings = async (page, name) => {
    await page.getByRole('button', { name: `More for ${name}` }).click();
    await page.getByRole('menuitem', { name: 'Project settings' }).click();
    await dialog(page, 'Project settings').waitFor();
  };
  await video('A project is renamed, archived and restored', ['admin'], async (page) => {
    await page.goto(board(ids.spring));
    await seen(page, 'Ask for the permit');
    await step(page, 'The settings open from the project in the side menu');
    await openSettings(page, 'Spring fair');
    await check('The window is open', () => dialog(page, 'Project settings').getByLabel('Name').waitFor());
    await step(page, 'The project gets a new name');
    await dialog(page, 'Project settings').getByLabel('Name').press('ControlOrMeta+a');
    await dialog(page, 'Project settings').getByLabel('Name').pressSequentially('Garden fair', { delay: 60 });
    await page.getByRole('button', { name: 'Save changes' }).click();
    await check('The page and the side menu show it', () => Promise.all([page.locator('h1').getByText('Garden fair').waitFor(), page.getByRole('button', { name: 'More for Garden fair' }).waitFor()]));
    await step(page, 'Archiving asks first and says what happens to the tasks');
    await openSettings(page, 'Garden fair');
    await dialog(page, 'Project settings').getByRole('button', { name: /^Archive project/ }).click();
    await check('The question names the project', () => dialog(page, 'Archive “Garden fair”?').getByText(/tasks are kept/).waitFor());
    await step(page, 'The project leaves the side menu');
    await dialog(page, 'Archive “Garden fair”?').getByRole('button', { name: 'Archive project' }).click();
    await check('It is gone from the menu', () => page.getByRole('button', { name: 'More for Garden fair' }).waitFor({ state: 'detached' }));
    await step(page, 'Archived and deleted projects are in one place');
    await page.locator('h1').getByRole('button').click();
    await page.getByRole('button', { name: 'Archived and deleted projects' }).click();
    await check('Both kinds are listed', () => Promise.all([page.getByRole('button', { name: 'Restore Garden fair' }).waitFor(), page.getByText(/days left to restore/).waitFor()]));
    await step(page, 'Restore brings it back');
    await page.getByRole('button', { name: 'Restore Garden fair' }).click();
    await check('It is a project again, with its task', async () => { await until(async () => (await projectNames()).includes('Garden fair'), 'the project is back'); return same(await made(ids.spring), ['Ask for the permit']); });
    await step(page, 'It is in the side menu again');
    await page.goto(board(ids.spring));
    await check('The menu and the page show it with its task', () => Promise.all([page.getByRole('button', { name: 'More for Garden fair' }).waitFor(), seen(page, 'Ask for the permit')]));
  });
  for (const [person, screen, name] of [['admin', {}, 'Project settings'], ['admin', { phone: true }, 'Project settings'], ['admin', { phone: true, theme: 'dark' }, 'Project settings']]) {
    const page = await open(person, screen);
    await page.goto(board(ids.spring));
    await page.locator('h1').getByRole('button', { name: 'Garden fair' }).click();
    await page.getByRole('button', { name: 'Project settings' }).click();
    await check('Rename, lead, archive and delete are there', async () => { for (const part of ['Archive project', 'Delete project']) await dialog(page, 'Project settings').getByRole('button', { name: new RegExp(`^${part}`) }).waitFor(); await dialog(page, 'Project settings').getByLabel(/Project lead/).waitFor(); });
    await photo(page, name);
  }
  {
    const page = await open('admin', { theme: 'dark' });
    await page.goto('/settings/projects');
    await check('A deleted project says how long it can be restored', () => seen(page, /7 days left to restore/));
    await photo(page, 'Archived and deleted projects');
    // A member who leads a project finds the page in Settings and restores it there.
    await api('member', 'PATCH', `/api/projects/${ids.led}`, { is_archived: true });
    for (const screen of [{}, { phone: true, theme: 'dark' }]) {
      const lead = await open('member', screen);
      await lead.goto('/settings/projects');
      await check('The lead can restore the project they lead, and no other', async () => { await lead.getByRole('button', { name: 'Restore Lantern walk' }).waitFor(); return await lead.getByRole('button', { name: 'Restore Old website' }).count() === 0; });
      if (!screen.phone) await check('Project recovery is in the menu', () => lead.getByRole('link', { name: 'Project recovery' }).first().waitFor());
      await photo(lead, 'A lead restores a project');
    }
    const guest = await open('guest');
    await guest.goto('/settings/projects');
    await check('A guest is not shown any', async () => { await seen(guest, 'Guests can’t restore projects'); return await guest.getByText('Old website').count() === 0; });
    await check('A member who does not lead it cannot archive it', () => api('member', 'PATCH', `/api/projects/${ids.spring}`, { is_archived: true }).then(() => false, (error) => error.status === 403));
  }

  // ── A drive
  await video('A drive is renamed and deleted', ['admin'], async (page) => {
    await page.goto(`/drive/${ids.drive}`);
    await page.locator('h1', { hasText: 'Fair plans' }).waitFor();
    await step(page, 'The drive’s page has its settings');
    await page.getByRole('button', { name: 'Drive settings' }).click();
    await check('The window is open', () => dialog(page, 'Drive settings').getByLabel('Name').waitFor());
    await step(page, 'The drive gets a new name');
    await dialog(page, 'Drive settings').getByLabel('Name').press('ControlOrMeta+a');
    await dialog(page, 'Drive settings').getByLabel('Name').pressSequentially('Garden plans', { delay: 60 });
    await page.getByRole('button', { name: 'Save changes' }).click();
    await check('The page and the side menu show it', () => Promise.all([page.locator('h1', { hasText: 'Garden plans' }).waitFor(), page.getByRole('button', { name: 'More for Garden plans' }).waitFor()]));
    await step(page, 'The same settings open from the side menu');
    await page.getByRole('button', { name: 'More for Garden plans' }).click();
    await page.getByRole('menuitem', { name: 'Drive settings' }).click();
    await check('The window is open again', () => dialog(page, 'Drive settings').waitFor());
    await step(page, 'Deleting asks first and says it cannot be taken back');
    await dialog(page, 'Drive settings').getByRole('button', { name: /^Delete drive/ }).click();
    await check('The question says so', () => dialog(page, 'Delete “Garden plans”?').getByText(/cannot be taken back/).waitFor());
    await step(page, 'The drive is gone and its page closes');
    await dialog(page, 'Delete “Garden plans”?').getByRole('button', { name: 'Delete drive' }).click();
    await check('The drives show without it', async () => { await page.waitForURL(/\/drive$/); await page.getByRole('button', { name: 'More for Garden plans' }).waitFor({ state: 'detached' }); });
    await step(page, 'My drive says why it cannot be renamed or deleted');
    await page.getByRole('button', { name: 'More for My drive' }).click();
    await page.getByRole('menuitem', { name: 'Drive settings' }).click();
    await check('It is said in one sentence', () => seen(page, 'It keeps its name and can’t be deleted.'));
    await step(page, 'Escape closes the window');
    await page.keyboard.press('Escape');
    await check('It is closed', () => dialog(page, 'Drive settings').waitFor({ state: 'detached' }));
  });
  for (const screen of [{}, { phone: true, theme: 'dark' }]) {
    const page = await open('admin', screen);
    await page.goto(`/drive/${ids.press}`);
    await page.getByRole('button', { name: 'Drive settings' }).click();
    if (!screen.phone) {
      await dialog(page, 'Drive settings').getByRole('button', { name: /^Delete drive/ }).click();
      await check('The question says that it is final', () => dialog(page, 'Delete “Press kit”?').getByText(/cannot be taken back/).waitFor());
    } else {
      await check('The name and Delete are there', () => dialog(page, 'Drive settings').getByRole('button', { name: /^Delete drive/ }).waitFor());
    }
    await photo(page, screen.phone ? 'Drive settings' : 'Deleting a drive asks first');
  }
  {
    const page = await open('member');
    await page.goto(`/drive/${ids.shared}`);
    await page.getByRole('button', { name: 'Drive settings' }).click();
    await dialog(page, 'Drive settings').getByLabel('Name').fill('Stage plan');
    await api('admin', 'DELETE', `/api/drives/${ids.shared}/members/${ids.sharedMember}`);
    await page.getByRole('button', { name: 'Save changes' }).click();
    await check('The window stays and says why', () => dialog(page, 'Drive settings').getByRole('alert').getByText('This drive is no longer there, or you can no longer open it.').waitFor());
    await photo(page, 'A refusal stays in the window');
    await dialog(page, 'Drive settings').getByRole('button', { name: 'Close' }).click();
    await check('Once it is closed, the drive is gone from the page and the menu', async () => { await seen(page, 'have access to this drive'); await page.getByRole('button', { name: 'More for Stage notes' }).waitFor({ state: 'detached' }); });
  }
}
