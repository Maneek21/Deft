export const title = 'Home, search and a person’s status';
export const hosted = false;

const LONG = 'Tomas Lindqvist of the Upper Workshop';
const day = (offset) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

export async function setup({ api, company }) {
  // Priya: one open late task, one finished, and one she shares.
  const late = { project_id: company.project, priority: 'p1', due_date: day(-2) };
  await api('admin', 'POST', '/api/tasks', { ...late, title: 'Send the hall contract', status: 'todo', assignee_id: company.people.member.id });
  const done = await api('admin', 'POST', '/api/tasks', { ...late, title: 'Choose the paper', status: 'todo', assignee_id: company.people.member.id });
  await api('member', 'PATCH', `/api/tasks/${done.id}`, { status: 'done' });
  const talk = (person, other) => api(person, 'POST', '/api/spaces', { type: 'dm', name: `${company.people[person].name}, ${company.people[other].name}`, user_ids: [company.people[other].id] });
  const dm = await talk('member', 'admin');
  await api('admin', 'POST', `/api/messages/${dm.id}`, { content: '<p>Can you bring the blank badges?</p>' });
  await api('member2', 'POST', `/api/messages/${company.spaces.launch}`, { content: '<p>The plan is <a target="_blank" rel="noopener noreferrer nofollow" href="https://fernhill.example/plan">on our page</a></p>' });
  await api('member2', 'PATCH', '/api/auth/me', { name: LONG });
  await api('member', 'PATCH', '/api/auth/me', { notification_preferences: { push: { enabled: true } } });
}

export async function run({ open, photo, video, step, check, seen, api, company, sleep }) {
  const quick = { timeout: 5_000 };
  const status = (person, emoji, text, minutes) => api(person, 'PATCH', '/api/users/status', { emoji, text, expires_at: minutes ? new Date(Date.now() + minutes * 60_000).toISOString() : null });
  const statusWindow = async (page) => {
    await page.getByRole('button', { name: 'More options' }).filter({ visible: true }).click(quick);
    await page.getByRole('menuitem', { name: 'Set status' }).click(quick);
    await page.getByRole('dialog', { name: 'Set your status' }).waitFor(quick);
  };
  const search = async (page, words) => {
    await page.keyboard.press('Control+k');
    await page.getByPlaceholder('Search anything...').fill(words);
    await page.locator('[data-index="0"]').waitFor(quick);
  };

  // Home and the page behind its number.
  const home = await open('member');
  await home.goto('/dashboard');
  await seen(home, 'Send the hall contract');
  await check('Home counts one late task', () => home.getByText(/One task is\s+overdue/).waitFor(quick));
  await photo(home, 'Home counts one late task');
  await check('The last week of the pace is what was shipped', async () => {
    const pace = await home.getByText(/\d+ this week/).first().innerText(quick);
    const shipped = await home.getByText('Shipped', { exact: true }).locator('xpath=preceding-sibling::*[1]').innerText(quick);
    if (pace !== `${shipped} this week` || shipped === '0') throw new Error(`Shipped ${shipped}, pace ${pace}`);
  });
  await home.getByText('Weekly pace', { exact: true }).scrollIntoViewIfNeeded();
  await photo(home, 'Shipped and weekly pace agree');
  await home.goto('/tasks?view=my&dueDate=overdue');
  await seen(home, 'Send the hall contract');
  await check('The page Home opens lists that one task, not the finished one', async () => { if (await home.getByText('Choose the paper').count()) throw new Error('A finished task is listed as overdue'); });
  await photo(home, 'The overdue tasks Home opens');

  const nudges = await open('member', { theme: 'dark' });
  await nudges.addInitScript(([key, value]) => localStorage.setItem(key, value), [`dashboard4:layout:${company.people.member.id}`,
    JSON.stringify({ version: 2, placements: [{ instanceId: 'n', widgetId: 'deft.agent-suggestions', x: 0, y: 0, w: 6, h: 4 }] })]);
  await nudges.goto('/dashboard');
  await seen(nudges, '1 overdue task');
  await photo(nudges, 'The hint about a late task');
  await check('The hint opens the late task', async () => {
    await nudges.getByText('1 overdue task').click(quick);
    await nudges.waitForURL(/\/tasks\?view=my&dueDate=overdue/, quick);
    await nudges.getByText('Send the hall contract').first().waitFor(quick);
  });
  await photo(nudges, 'After pressing the hint');

  // The kinds of alerts.
  const alerts = await open('member', { phone: true });
  await alerts.goto('/settings/profile');
  await alerts.getByRole('tab', { name: /Availability/ }).or(alerts.getByRole('button', { name: /Availability/ })).first().click();
  await alerts.getByRole('button', { name: 'Approvals', exact: true }).scrollIntoViewIfNeeded();
  await check('The kinds of alerts have no Email', async () => { if (await alerts.getByRole('button', { name: 'Email', exact: true }).count()) throw new Error('Email is offered'); });
  await photo(alerts, 'The kinds of alerts');

  // Search. Leo has a page open, Tomas has none.
  const leo = await open('admin');
  await leo.goto('/dashboard');
  await seen(leo, 'My work');
  const find = await open('member');
  await find.goto('/dashboard');
  await seen(find, 'Send the hall contract');
  await search(find, 'blank');
  await check('Only the message in which people read "blank" is found', async () => {
    await find.getByText('Can you bring the blank badges?').last().waitFor(quick);
    if (await find.locator('[data-index]').filter({ hasText: 'on our page' }).count()) throw new Error('A link’s hidden code is found');
  });
  await photo(find, 'Search for blank');
  await find.keyboard.press('Escape');
  for (const [page, screen] of [[find, ''], [await open('member', { phone: true }), ' on a phone']]) {
    if (page !== find) { await page.goto('/dashboard'); await seen(page, 'Send the hall contract'); }
    await search(page, 'leo');
    await check(`The direct message has Leo’s name alone and no #${screen}`, async () => {
      const row = await page.locator('[data-index="0"]').innerText(quick);
      if (row.trim() !== 'Leo Marchetti') throw new Error(row);
      await page.locator('[data-index="0"]').getByRole('img', { name: 'Direct message' }).waitFor(quick);
    });
    await check(`Leo, who has the page open, is active${screen}`, () => page.locator('[data-index]').filter({ hasText: /^Leo Marchetti\s*Active$/i }).waitFor(quick));
    await photo(page, `Search for Leo${screen}`);
  }
  await find.getByPlaceholder('Search anything...').fill('tomas');
  await find.locator('[data-index]').filter({ hasText: LONG }).first().waitFor(quick);
  await check('Tomas, who is away, is not active', async () => { if (await find.locator('[data-index]').filter({ hasText: LONG }).filter({ hasText: /active/i }).count()) throw new Error('He is called active'); });
  await photo(find, 'Search for someone who is away');

  // The person's status.
  await status('member', '🏠', 'Working remotely', 90);
  for (const [screen, said] of [[{}, ''], [{ theme: 'dark' }, ' in the dark']]) {
    const page = await open('member', screen);
    await page.goto('/dashboard');
    await seen(page, 'Send the hall contract');
    await statusWindow(page);
    const dialog = page.getByRole('dialog', { name: 'Set your status' });
    await check(`The window has the present status and its end${said}`, async () => {
      const [emoji, text] = [await dialog.getByLabel('Status emoji').inputValue(quick), await dialog.getByLabel('Status', { exact: true }).inputValue(quick)];
      const end = await dialog.locator('select').evaluate((select) => select.selectedOptions[0].textContent, undefined, quick);
      if (emoji !== '🏠' || text !== 'Working remotely' || !/\d:\d\d/.test(end)) throw new Error([emoji, text, end].join(' | '));
    });
    await photo(page, `Set your status${said}`);
  }

  await status('member', null, 'Back at three');
  const words = await open('member');
  await words.goto('/dashboard');
  await seen(words, 'Send the hall contract');
  await words.getByRole('button', { name: 'More options' }).click(quick);
  await check('A status without a picture is in the menu, with Clear', async () => { await words.getByText('Back at three').waitFor(quick); await words.getByRole('button', { name: 'Clear', exact: true }).waitFor(quick); });
  await photo(words, 'A status without a picture');
  await leo.goto(`/chat?space=${company.spaces.launch}`);
  await seen(leo, 'The poster draft is ready');
  await leo.getByRole('button', { name: company.people.member.name }).last().click(quick).catch(() => leo.getByText(company.people.member.name).last().click(quick));
  await seen(leo, 'designer').catch(() => undefined);
  await check('It is on the person’s card too', () => leo.getByText('Back at three').waitFor(quick));
  await photo(leo, 'The card of a person');

  await status('member2', '👩‍💻', 'Coding');
  const long = await open('member2');
  await long.goto('/dashboard');
  await check('The picture shows whole beside a long name', async () => {
    const [picture, name] = [await long.locator('aside').getByText('👩‍💻', { exact: true }).boundingBox(quick), await long.locator('aside').getByText(LONG, { exact: true }).boundingBox(quick)];
    if (!picture || picture.width < 10 || picture.x < name.x + name.width) throw new Error('It is cut away');
  });
  await photo(long, 'A picture beside a long name');

  const lunch = await open('member2', { phone: true });
  await lunch.goto('/dashboard');
  await lunch.getByRole('button', { name: 'Open navigation' }).click(quick);
  await statusWindow(lunch);
  await lunch.getByRole('button', { name: /On lunch/ }).click(quick);
  await check('The window says when lunch ends', async () => { const end = await lunch.locator('select').evaluate((select) => select.selectedOptions[0].textContent, undefined, quick); if (end !== '30 minutes after you save') throw new Error(end); });
  await photo(lunch, 'Lunch says when it ends');

  await video('A status from start to end', ['member2'], async (tomas) => {
    await tomas.goto('/dashboard');
    await seen(tomas, 'My work');
    const side = tomas.locator('aside');
    const dialog = tomas.getByRole('dialog', { name: 'Set your status' });

    await step(tomas, 'Tomas opens his status. The window has what is set now');
    await statusWindow(tomas);
    await check('It says Coding', async () => await dialog.getByLabel('Status', { exact: true }).inputValue(quick) === 'Coding');

    await step(tomas, 'He changes the picture to a flag');
    await dialog.getByLabel('Status emoji').fill('🇳🇴');
    await check('The flag stays whole', async () => await dialog.getByLabel('Status emoji').inputValue(quick) === '🇳🇴');

    await step(tomas, 'He changes the words');
    await dialog.getByLabel('Status', { exact: true }).fill('');
    await dialog.getByLabel('Status', { exact: true }).pressSequentially('In Bergen', { delay: 60 });
    await check('The new words are in the window', async () => await dialog.getByLabel('Status', { exact: true }).inputValue(quick) === 'In Bergen');

    await step(tomas, 'He saves it');
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await check('The flag stands beside his long name', () => side.getByText('🇳🇴', { exact: true }).waitFor(quick));

    await step(tomas, 'In another window he sets lunch, which ends in a few seconds');
    await status('member2', '🍜', 'Lunch', 0.15);
    await check('Lunch shows', () => side.getByText('🍜', { exact: true }).waitFor(quick));

    await step(tomas, 'Lunch is over: it goes by itself, without a reload');
    await check('It has gone', () => side.getByText('🍜', { exact: true }).waitFor({ state: 'hidden', timeout: 15_000 }));
    await sleep(2_000);

    await step(tomas, 'The window is empty again');
    await statusWindow(tomas);
    await check('Nothing is set', async () => await dialog.getByLabel('Status', { exact: true }).inputValue(quick) === '');
  });
}
