import { twoStepCode } from '../lib.mjs';

export const title = 'Sign-in, settings and Contacts';
export const hosted = false;
export const expected = [
  // A document of another workspace.
  /404 .*\/api\/documents\//, /404 \(Not Found\) \/api\/documents\//,
  // The page of a contact asks for it once more while it is being archived.
  /404 .*\/api\/modules\/contacts\/records\//, /404 \(Not Found\) \/api\/modules\/contacts\/records\//,
  // The save of the welcome tour that the story lets fail.
  /500 .*\/api\/auth\/me$/, /500 \(Internal Server Error\) \/api\/auth\/me$/,
];

const store = {};

export async function setup({ api, company, db }) {
  const { module } = await api('owner', 'POST', '/api/modules/bundled/contacts/install', {});
  for (const [name, role, tags, last_contacted_at] of [
    ['Mira Holt', 'Florist', ['fair', 'flowers'], '2026-11-02T10:00:00.000Z'], ['Jonas Beck', 'Caterer', ['fair'], '2026-12-01T10:00:00.000Z'],
    ['Aiko Tanabe', 'Printer', ['posters'], '2026-09-14T10:00:00.000Z'], ['Sofia Lund', 'Sound engineer', ['stage'], '2026-10-20T10:00:00.000Z'],
  ]) {
    await api('owner', 'POST', '/api/modules/contacts/records', {
      collection_key: 'contacts', data: { name, role, tags, last_contacted_at }, expected_manifest_digest: module.manifest_digest, idempotency_key: `story-${name.toLowerCase().replace(' ', '-')}`,
    });
  }
  const { drives } = await api('owner', 'GET', '/api/drives');
  store.drive = drives.find((one) => one.kind === 'open').id;
  store.document = (await api('owner', 'POST', '/api/documents', { drive_id: store.drive, title: 'Fair opening plan' })).document.id;
  store.sheet = (await api('owner', 'POST', '/api/documents', { drive_id: store.drive, title: 'Stand prices', kind: 'spreadsheet' })).document.id;
  // Two people who have not finished the welcome tour.
  await db('UPDATE onboarding_state SET completed = false WHERE user_id = ANY($1)', [[company.people.guest.id, company.people.outsider.id]]);
}

export async function run({ api, open, visitor, photo, video, step, check, seen, until, company, web }) {
  const task = `/tasks?project=${company.project}&task=${company.tasks['Draw the floor plan']}`;
  const room = `/chat?space=${company.spaces.launch}`;
  const contacts = '/modules/contacts/contacts';
  const { member, member2, admin } = company.people;
  const signIn = async (page, person) => {
    await page.getByLabel('Email address').fill(person.email);
    await page.getByLabel('Password', { exact: true }).fill(person.password);
    await page.getByRole('button', { name: 'Sign in' }).click();
  };
  const at = (page, address) => until(() => page.url().startsWith(`${web}${address}`), `the address starts with ${address}`);
  const signInPage = (page) => page.getByRole('heading', { name: 'Sign in to your workspace' }).waitFor();
  const backToList = (page) => page.getByRole('link', { name: 'Contacts', exact: true }).last().click();
  /** A page of the story's own, for what a photo of the app cannot hold: a tab's name, a list the browser draws itself. */
  const listed = async (heading, rows) => {
    const page = await visitor();
    await page.route('**/story-list', (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html><link rel="icon" href="data:,"><title>${heading}</title><style>body{font:16px/1.6 system-ui,'Liberation Sans',sans-serif;margin:40px;color:#111827}td{padding:6px 32px 6px 0;border-bottom:1px solid #d1d5db}</style>
      <h1>${heading}</h1><table>${rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join('')}</tr>`).join('')}</table>` }));
    await page.goto('/story-list');
    await photo(page, heading);
  };

  await video('A link opened signed out, then a contact', ['visitor'], async (page) => {
    await page.goto(task);
    await signInPage(page);
    await step(page, 'Priya opened the link to a task and is asked to sign in');
    await page.getByLabel('Email address').pressSequentially(member.email, { delay: 40 });
    await check('The email is typed', async () => await page.getByLabel('Email address').inputValue() === member.email);
    await step(page, 'Priya types the password');
    await page.getByLabel('Password', { exact: true }).pressSequentially(member.password, { delay: 40 });
    await check('Sign in can be pressed', () => page.getByRole('button', { name: 'Sign in' }).isEnabled());
    await step(page, 'After signing in, the task from the link opens');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await check('The task is open', () => page.getByRole('button', { name: 'Task options' }).waitFor());
    await step(page, 'Priya closes the task. The board of the project is behind it');
    await page.keyboard.press('Escape');
    await check('The board is there', async () => { await page.getByRole('button', { name: 'Task options' }).waitFor({ state: 'hidden' }); await seen(page, 'Print the posters'); });
    await step(page, 'Priya goes on to Contacts');
    await page.goto(contacts);
    await check('The list shows Mira as Florist', () => seen(page, 'Florist'));
    await step(page, 'Priya opens Mira and writes a new role');
    await page.getByRole('link', { name: 'Mira Holt', exact: true }).first().click();
    await page.getByRole('button', { name: 'Edit', exact: true }).first().click();
    const role = page.getByRole('dialog').getByRole('textbox', { name: 'Role' });
    await role.fill('');
    await role.pressSequentially('Head florist', { delay: 60 });
    await page.getByRole('dialog').getByRole('button', { name: 'Save changes' }).click();
    await check('The change is saved', () => seen(page, 'Changes saved.'));
    await step(page, 'Back in the list, the new role is there');
    await backToList(page);
    await check('The list shows Head florist', () => seen(page, 'Head florist'));
  });

  await check('START-007 A task link opens after signing in', async () => {
    const page = await visitor();
    await page.goto(task);
    await signInPage(page);
    await signIn(page, member);
    await page.waitForURL((url) => url.pathname !== '/login');
    await photo(page, 'After signing in from a task link');
    await at(page, task);
    await page.getByRole('button', { name: 'Task options' }).waitFor();
  });
  await check('START-007 A room link opens after signing in, on a phone', async () => {
    const page = await visitor({ phone: true });
    await page.goto(room);
    await signInPage(page);
    await signIn(page, member2);
    await page.waitForURL((url) => url.pathname !== '/login');
    await photo(page, 'After signing in from a room link');
    await at(page, room);
    await seen(page, 'I can take photos from ten.');
  });

  for (const screen of [{}, { phone: true, theme: 'dark' }]) {
    await check(`START-122 A copy with no account starts with the workspace${screen.phone ? ', on a phone' : ''}`, async () => {
      const page = await visitor(screen);
      // This install has a workspace: the story answers as a new one does.
      await page.route('**/api/auth/has-workspace', (route) => route.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': web }, body: '{"hasWorkspace":false,"open_signup":true}' }));
      await page.goto('/login');
      await page.getByRole('heading', { level: 1 }).waitFor();
      await page.waitForTimeout(500);
      await photo(page, 'The first page of a new copy');
      await page.getByRole('heading', { name: 'Create your workspace' }).waitFor();
      await page.getByRole('link', { name: 'Create workspace' }).click();
      await page.waitForURL('**/signup');
    });
  }
  await check('START-122 A copy with a workspace shows sign-in', async () => {
    const page = await visitor();
    await page.goto('/login');
    await signInPage(page);
    await photo(page, 'Sign-in where a workspace exists');
    await page.getByRole('link', { name: 'Sign up' }).waitFor();
  });

  for (const [person, screen, typed] of [['guest', {}, 'Moon'], ['outsider', { theme: 'dark' }, 'kol']]) {
    await check(`START-025 The welcome tour offers real time zones: "${typed}"`, async () => {
      const page = await open(person, screen);
      await page.goto('/welcome');
      await page.getByRole('button', { name: "Let's go" }).click();
      const field = page.getByLabel('Time zone', { exact: true });
      await field.click();
      await field.fill('');
      await field.pressSequentially(typed);
      await photo(page, `The time zone in the welcome tour, ${typed} typed`);
      if (typed === 'Moon') return seen(page, 'No time zone matches “Moon”.');
      await page.getByRole('option', { name: 'Asia/Kolkata' }).click();
      if (await field.inputValue() !== 'Asia/Kolkata') throw new Error(await field.inputValue());
    });
  }

  await check('START-025 A profile that is not saved keeps the step, and the person can go on', async () => {
    const page = await open('guest', { phone: true });
    await page.route('**/api/auth/me', (route) => (route.request().method() === 'PATCH'
      ? route.fulfill({ status: 500, contentType: 'application/json', headers: { 'access-control-allow-origin': web }, body: '{"error":"Internal server error","code":"INTERNAL"}' }) : route.fallback()));
    await page.goto('/welcome');
    await page.getByRole('button', { name: "Let's go" }).click();
    await page.getByRole('button', { name: 'Save and continue' }).click();
    await seen(page, /were not saved/);
    await photo(page, 'The welcome tour when the profile is not saved');
    await page.getByRole('button', { name: 'Continue without saving' }).click();
    await seen(page, 'How Deft is laid out');
  });

  const security = async (page) => {
    await page.goto('/settings/profile');
    await page.getByRole('tab', { name: 'Security' }).click();
    await page.getByRole('heading', { name: 'Two-step verification' }).waitFor();
  };
  const leo = await open('admin');
  let secret = '';
  await check('START-039 After the last step Security says that two-step sign-in is on', async () => {
    await security(leo);
    await leo.getByRole('button', { name: 'Set up two-step verification' }).click();
    await leo.getByRole('textbox', { name: 'Current password' }).last().fill(admin.password);
    await leo.getByRole('button', { name: 'Set up two-step verification' }).click();
    secret = (await leo.getByTestId('two-step-secret').innerText()).replace(/\s/g, '');
    await leo.getByLabel('Code from the app').fill(twoStepCode(secret));
    await leo.getByRole('button', { name: 'Turn on two-step verification' }).click();
    await leo.getByText('I have saved these').click();
    await leo.getByRole('button', { name: 'Done' }).click();
    await leo.getByRole('button', { name: 'Done' }).waitFor({ state: 'detached' });
    await photo(leo, 'After the last step of two-step set-up');
    await seen(leo, 'Two-step verification is on.');
    await seen(leo, /^On since/);
  });
  await check('START-045 Changing the authenticator app can be left with Cancel and Esc', async () => {
    await security(leo);
    await leo.getByRole('button', { name: 'Replace authenticator' }).click();
    await leo.getByLabel('Current code or a recovery code').waitFor();
    await photo(leo, 'Changing the authenticator app');
    await leo.getByRole('button', { name: 'Cancel', exact: true }).click();
    await seen(leo, /^On since/);
    await leo.getByRole('button', { name: 'Replace authenticator' }).click();
    await leo.keyboard.press('Escape');
    await seen(leo, /^On since/);
  });
  await check('START-007 The link also opens after a two-step code', async () => {
    const page = await visitor();
    await page.goto(room);
    await signInPage(page);
    await signIn(page, admin);
    const code = page.getByLabel('Code from your authenticator app');
    await code.waitFor();
    // A code works once: the next one comes with the next half minute.
    await page.waitForTimeout(30_500 - (Date.now() % 30_000));
    await code.fill(twoStepCode(secret));
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.waitForURL((url) => url.pathname !== '/login');
    await at(page, room);
  });

  await check('START-116 The phone menu closes after Settings', async () => {
    const page = await open('member', { phone: true });
    await page.goto('/dashboard');
    await page.getByRole('button', { name: 'Open navigation' }).click();
    const menu = page.getByRole('dialog', { name: 'Navigation' });
    await menu.getByRole('button', { name: 'More options' }).click();
    await page.getByRole('menuitem', { name: 'Settings', exact: true }).click();
    await page.waitForURL('**/settings');
    await photo(page, 'After choosing Settings in the menu');
    await menu.waitFor({ state: 'detached' });
  });

  const nadia = await open('owner');
  await check('START-105 Every tab has the name of its page', async () => {
    const rows = [];
    for (const [address, name] of [
      ['/drive', 'Drive'], ['/inbox', 'Notifications'], [`/d/${store.document}`, 'Fair opening plan'], [`/d/${store.sheet}`, 'Stand prices'],
      ['/settings', 'Settings'], ['/settings/profile', 'Profile'], ['/settings/mcp-access', 'Personal AI connections'], ['/settings/integrations', 'Tool connections'],
      ['/settings/library', 'Task templates'], ['/settings/api-access', 'Service API access'], ['/settings/members', 'People'], ['/settings/workflows', 'Task rules'],
    ]) {
      await nadia.goto(address);
      await until(async () => await nadia.title() === `${name} — Deft`, name, 4_000).catch(() => {});
      rows.push([address.replace(/[0-9a-f-]{30,}/, '…'), await nadia.title(), `${name} — Deft`]);
    }
    await listed('What the browser tabs are called', rows.map(([address, name]) => [`<code>${address}</code>`, name]));
    const wrong = rows.filter(([, name, right]) => name !== right);
    if (wrong.length) throw new Error(wrong.map(([address, name]) => `${address}: ${name}`).join('; '));
  });
  await check('START-105 The tab follows a rename, and gives the name back on leaving', async () => {
    await nadia.goto(`/d/${store.document}`);
    const field = nadia.getByRole('textbox', { name: 'Document title' });
    await field.fill('Fair opening plan, final');
    await field.press('Enter');
    await until(async () => await nadia.title() === 'Fair opening plan, final — Deft', 'the new title');
    await nadia.getByRole('link', { name: 'Drive', exact: true }).first().click();
    await until(async () => await nadia.title() === 'Drive — Deft', 'the title of Drive');
  });
  await check('START-105 Someone who cannot open a document does not read its name on the tab', async () => {
    await api('outsider', 'PATCH', '/api/auth/onboarding', { completed: true });
    const page = await open('outsider');
    await page.goto(`/d/${store.document}`);
    await page.getByRole('link', { name: /drive/i }).first().waitFor();
    await page.waitForTimeout(500);
    if (await page.title() !== 'Document — Deft') throw new Error(await page.title());
  });
  await check('WORK-061 Service API access names Personal AI connections', async () => {
    const page = await open('owner');
    await page.goto('/settings/api-access');
    await seen(page, /New service keys are not created/);
    await photo(page, 'Service API access');
    await page.locator('p').getByRole('link', { name: 'Personal AI connections' }).click();
    await page.waitForURL('**/settings/mcp-access');
  });

  await check('WORK-081 The list shows a saved role and drops an archived contact', async () => {
    const page = await open('member2');
    await page.goto(contacts);
    await seen(page, 'Printer');
    await page.getByRole('link', { name: 'Aiko Tanabe', exact: true }).first().click();
    await page.getByRole('button', { name: 'Edit', exact: true }).first().click();
    await page.getByRole('dialog').getByRole('textbox', { name: 'Role' }).fill('Print shop owner');
    await page.getByRole('dialog').getByRole('button', { name: 'Save changes' }).click();
    await seen(page, 'Changes saved.');
    await backToList(page);
    await seen(page, 'Jonas Beck');
    await page.waitForTimeout(1_000);
    await photo(page, 'The list after a role was saved');
    const saved = await page.getByText('Print shop owner').count();
    await page.getByRole('link', { name: 'Sofia Lund', exact: true }).first().click();
    await page.getByRole('button', { name: 'More record actions' }).click();
    await page.getByRole('menuitem', { name: 'Archive' }).click();
    await page.getByRole('button', { name: 'Archive', exact: true }).last().click();
    await seen(page, 'Jonas Beck');
    await page.waitForTimeout(1_000);
    await photo(page, 'The list after Sofia was archived');
    if (!saved) throw new Error('The old role shows');
    if (await page.getByText('Sofia Lund').count()) throw new Error('The archived contact shows');
  });
  await check('WORK-065 Contacts are sorted in words that fit, without tags', async () => {
    const page = await open('member', { theme: 'dark' });
    await page.goto(contacts);
    const sort = page.getByRole('combobox', { name: 'Sort records' }).first();
    await sort.waitFor();
    const choices = await sort.locator('option').allInnerTexts();
    await sort.selectOption('last_contacted_at:desc');
    await until(async () => (await page.locator('tbody tr td:first-child a').allInnerTexts())[0] === 'Jonas Beck', 'Jonas, the last one contacted, is first');
    await photo(page, 'Contacts by the date of the last contact');
    await listed('What Contacts can be sorted by', choices.map((choice) => [choice]));
    if (!choices.includes('Last contacted (manual) · newest first') || choices.some((choice) => /^Tags/.test(choice))) throw new Error(choices.join(', '));
    await page.goto(`${contacts}?sort=tags&direction=asc`);
    await seen(page, 'Jonas Beck');
  });
}
