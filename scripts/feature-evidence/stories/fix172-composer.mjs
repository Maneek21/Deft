export const title = 'Write a message';
export const hosted = false;

// "after" on the commit to show; "before" when the same story runs on an older one, where checks may fail.
const set = process.env.FEATURE_EVIDENCE_SET ?? 'after';

export async function setup({ api, company }) {
  const project = await api('owner', 'POST', '/api/projects', { name: 'Shop orders', prefix: 'B2B', description: 'What the shops asked for', color: '#7c3aed' });
  await api('owner', 'POST', '/api/tasks', { project_id: project.id, title: 'Pack the lanterns', status: 'todo', priority: 'p2' });
  await api('owner', 'POST', '/api/groups', { name: 'Hall team', handle: 'hall-team', member_ids: [company.people.member.id, company.people.member2.id] });
  await api('member2', 'POST', `/api/messages/${company.spaces.design}`, {
    content: `<p><span data-deft-ref-kind="person" data-deft-ref-id="${company.people.admin.id}">@Person</span> can you look at the banner?</p>`,
  });
}

export async function run({ open, photo: shoot, video, step, check, seen, api, company, until }) {
  const room = (name) => `/chat?space=${company.spaces[name]}`;
  const photo = (page, name) => shoot(page, `${set} ${name}`);
  const box = (page) => page.locator('.deft-composer-editor').last();
  const at = async (person, name, options) => {
    const page = await open(person, options);
    await page.goto(room(name));
    await box(page).waitFor();
    await box(page).click();
    return page;
  };
  const type = (page, text) => page.keyboard.type(text, { delay: 20 });
  const words = async (page) => (await box(page).innerText()).trim().split(/\n+/).filter(Boolean);
  const soon = (read) => until(read, 'it is so', 5_000);
  const same = async (read, expected) => {
    const found = await read();
    if (JSON.stringify(found) !== JSON.stringify(expected)) throw new Error(`Found ${JSON.stringify(found)}`);
  };
  const row = (page, text) => page.locator('[data-message-id]').filter({ hasText: text }).last();

  // A list
  let page = await at('member', 'general');
  await type(page, '- Milk');
  await page.keyboard.press('Enter');
  await type(page, 'Bread');
  await page.keyboard.press('Enter');
  await type(page, 'Apples');
  await check('Enter starts the next point of a list', () => same(() => box(page).locator('li').allInnerTexts(), ['Milk', 'Bread', 'Apples']));
  await photo(page, 'three points in a list');
  await page.keyboard.press('Control+Enter');
  await check('Ctrl+Enter sends the list', () => soon(async () => {
    const answer = await api('member', 'GET', `/api/messages/${company.spaces.general}`);
    return (answer.messages ?? answer).some(({ content }) => /Milk.*Bread.*Apples/s.test(content));
  }));

  // Code
  page = await at('member', 'general', { theme: 'dark' });
  await page.keyboard.press('Control+Alt+c');
  await type(page, 'open(door);');
  await page.keyboard.press('Enter');
  await type(page, 'light(lamp);');
  await check('Enter makes the next line of code', () => same(async () => (await box(page).locator('pre').innerText({ timeout: 3_000 })).trim().split('\n'), ['open(door);', 'light(lamp);']));
  await photo(page, 'two lines of code');

  // A phone
  for (const theme of ['light', 'dark']) {
    page = await at('member2', 'general', { phone: true, theme });
    await type(page, 'I bring the screen.');
    await page.keyboard.press('Enter');
    await type(page, 'And two cables.');
    await check(`On a phone Enter makes a new line, ${theme}`, () => same(() => words(page), ['I bring the screen.', 'And two cables.']));
    await photo(page, `a second line on a phone, ${theme}`);
    if (theme === 'dark') continue;
    await page.getByRole('button', { name: 'Send message', exact: true }).click();
    await check('The button sends both lines', () => row(page, 'I bring the screen.').getByText('And two cables.').waitFor({ timeout: 5_000 }));
  }

  // A slash that is no command
  page = await at('member', 'general');
  await type(page, 'The addresses are in /etc');
  await page.getByText('No matching commands').waitFor();
  await page.keyboard.press('Enter');
  await check('A text that ends with /etc is sent', () => row(page, 'The addresses are in /etc').waitFor({ timeout: 5_000 }));
  await photo(page, 'a text that ends with a slash word');

  // The / menu of a task
  page = await open('member');
  await page.goto(`/tasks?project=${company.project}&task=${company.tasks['Draw the floor plan']}`);
  const description = page.locator('.deft-editor').first();
  await description.waitFor();
  await description.click();
  await type(page, '/list');
  await seen(page, 'Bullet list');
  await check('The / menu of a task has only lists that work there', async () => {
    if (await page.getByText('Task list', { exact: true }).count()) throw new Error('Task list is offered');
  });
  await photo(page, 'the lists offered in a task description');

  // @all
  page = await at('member', 'general');
  await type(page, 'Doors open at nine @all');
  const lines = (screen) => screen.locator('button').filter({ hasText: /^@/ });
  await lines(page).filter({ hasText: '@hall-team' }).waitFor();
  await check('@all is on top of the list', async () => { if (!(await lines(page).first().innerText()).startsWith('@all')) throw new Error(await lines(page).first().innerText()); });
  await photo(page, 'everybody in the list');

  // The shortcut on the button
  page = await at('member', 'design');
  await type(page, 'Two colours');
  await page.keyboard.press('Control+a');
  await page.keyboard.press('Control+Shift+X');
  await check('Ctrl+Shift+X crosses out', () => same(() => box(page).locator('s').allInnerTexts(), ['Two colours']));
  await photo(page, 'crossed out with the shortcut on the button');

  // The link window
  page = await at('member', 'design');
  await type(page, 'The hall: ');
  await page.getByTitle(/^Link/).filter({ visible: true }).last().click();
  await page.getByLabel('Address').fill('https://hall.example/plan');
  await page.getByRole('button', { name: 'Apply' }).click();
  await check('The address stands in the text as a link', () => same(() => box(page).locator('a').allInnerTexts(), ['https://hall.example/plan']));
  await photo(page, 'an address from the link window');

  // An address as the last word
  page = await at('member', 'design');
  await type(page, 'The plan is at https://hall.example/rooms');
  await page.keyboard.press('Enter');
  await row(page, 'The plan is at').waitFor();
  await check('The last word is a link', () => row(page, 'The plan is at').getByRole('link', { name: 'https://hall.example/rooms' }).waitFor({ timeout: 5_000 }));
  await photo(page, 'an address as the last word');

  // A task from the # list
  page = await at('member', 'design', { theme: 'dark' });
  await type(page, 'Next is #lanterns');
  await page.getByRole('button', { name: /Pack the lanterns/ }).waitFor();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await row(page, 'Next is').waitFor();
  await check('The task is a link', () => row(page, 'Next is').getByRole('link', { name: 'B2B-1' }).waitFor({ timeout: 5_000 }));
  await photo(page, 'a task from the list');

  // A quote
  page = await at('member', 'design');
  const ask = row(page, 'can you look at the banner?');
  await ask.hover();
  await ask.getByLabel('More message actions').click();
  await page.getByRole('menuitem', { name: 'Quote' }).click();
  await page.getByLabel('Remove quote').waitFor();
  await box(page).click();
  await type(page, 'It is on the desk.');
  await page.keyboard.press('Enter');
  const answer = row(page, 'It is on the desk.');
  await answer.waitFor();
  await check('The quote says the name', () => answer.locator('blockquote').getByText(`@${company.people.admin.name}`).waitFor({ timeout: 5_000 }));
  await photo(page, 'a quote of someone named');

  // A phone turned sideways
  page = await at('member2', 'launch', { phone: true });
  await page.setViewportSize({ width: 844, height: 390 });
  await type(page, 'See you on Saturday');
  await page.getByTitle('Schedule send').click();
  const menu = page.getByRole('dialog', { name: 'Schedule send' });
  await check('The menu is on the screen', async () => {
    const place = await menu.boundingBox();
    if (place.y < 0 || place.y + place.height > 390) throw new Error(JSON.stringify(place));
  });
  await photo(page, 'the schedule menu on a phone turned sideways');

  // A reload right after sending, and the same words again
  const sent = async (text) => (await api('member', 'GET', `/api/messages/${company.spaces.launch}`)).messages.filter(({ content }) => content.includes(text)).length;
  page = await at('member', 'launch');
  await type(page, 'The poster is printed.');
  await page.keyboard.press('Enter');
  await page.reload(); // No photo on this page: the tool waits for what the reload cut off.
  await row(page, 'The poster is printed.').waitFor();
  await box(page).waitFor();
  await check('A message sent just before a reload is there', () => soon(async () => await sent('The poster is printed.') === 1));
  await check('After the reload the box is empty', () => same(() => words(page), []));
  await box(page).click();
  await type(page, 'The poster is printed.');
  await page.keyboard.press('Enter');
  await check('The same words sent again are a second message', () => soon(async () => await sent('The poster is printed.') === 2));
  page = await at('member', 'launch');
  await check('The room shows both', () => soon(async () => await page.locator('[data-message-id]').filter({ hasText: 'The poster is printed.' }).count() === 2));
  await photo(page, 'the same words sent again after a reload');

  await video('A list, an address and everybody', ['member', 'admin'], async (priya, leo) => {
    for (const screen of [priya, leo]) { await screen.goto(room('launch')); await seen(screen, 'I can take photos from ten.'); }

    await step(priya, 'Priya, on the left, starts a list');
    await box(priya).click();
    await priya.keyboard.type('- Lamps', { delay: 60 });
    await check('The box has one point', () => soon(async () => await box(priya).locator('li').count() === 1));

    await step(priya, 'Enter starts the next point');
    await priya.keyboard.press('Enter');
    await priya.keyboard.type('Tables', { delay: 60 });
    await check('The box has two points', () => soon(async () => await box(priya).locator('li').count() === 2));

    await step(priya, 'Enter on an empty point ends the list');
    await priya.keyboard.press('Enter');
    await priya.keyboard.press('Enter');
    await priya.keyboard.type('Did I forget something?', { delay: 60 });
    await check('The line after the list is no point', async () => await box(priya).locator('li').count() === 2);

    await step(priya, 'Now Enter sends');
    await priya.keyboard.press('Enter');
    await check('Leo sees the list and the line', () => row(leo, 'Lamps').getByText('Did I forget something?').waitFor());

    await step(leo, 'Leo, on the right, answers with an address at the end');
    await box(leo).click();
    await leo.keyboard.type('See https://hall.example/list', { delay: 60 });
    await leo.keyboard.press('Enter');
    await check('Priya sees it as a link', () => row(priya, 'See https').getByRole('link', { name: 'https://hall.example/list' }).waitFor());

    await step(priya, 'Priya writes to everybody');
    await priya.keyboard.type('Thank you @all', { delay: 60 });
    await check('@all is on top of the list', () => soon(async () => (await lines(priya).first().innerText()).startsWith('@all')));

    await step(priya, 'Enter takes it, and the next Enter sends');
    await priya.keyboard.press('Enter');
    await priya.keyboard.press('Enter');
    await check('Leo sees it', () => row(leo, 'Thank you').getByText('@all').waitFor());
  });
}
