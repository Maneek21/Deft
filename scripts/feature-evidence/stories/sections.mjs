export const title = 'Sort your channels into sections';
export const hosted = false;

const SECTIONS = '/api/space-sections';
const rooms = {};

export async function setup({ api, company }) {
  // More channels, so there is something to sort.
  for (const [name, text] of [['posters', 'The printer needs the files by Friday.'], ['catering', 'The caterer sends the menu this week.'], ['tent-hire', 'The tent comes on Thursday morning.'], ['reading-club', 'Next book: The Salt Path.']]) {
    const { id } = await api('owner', 'POST', '/api/spaces', { name, type: 'public' });
    rooms[name] = id;
    for (const key of ['member', 'member2']) await api('owner', 'POST', `/api/spaces/${id}/members`, { user_id: company.people[key].id });
    await api('owner', 'POST', `/api/messages/${id}`, { content: `<p>${text}</p>` });
    for (const key of ['member', 'member2']) await api(key, 'POST', `/api/spaces/${id}/read`);
  }
  Object.assign(rooms, company.spaces);
  for (const key of ['member', 'member2']) for (const id of [rooms.general, rooms.launch, rooms.design]) await api(key, 'POST', `/api/spaces/${id}/read`);
}

export async function run({ open, photo, video, step, check, seen, api, until, sleep, company }) {
  const home = `/chat?space=${rooms.general}`;
  const group = (page, name) => page.getByRole('group', { name, exact: true });
  const link = (page, name) => page.locator(`aside a[href="/chat?space=${rooms[name]}"]`);
  const inside = (page, section, name) => group(page, section).locator(`a[href="/chat?space=${rooms[name]}"]`);
  const toggle = (page, name) => group(page, name).locator('button[aria-expanded][aria-controls]');
  const options = (page, name) => page.getByRole('button', { name: `Options for ${name}`, exact: true });
  const inSpaces = async (page, name) => { await link(page, name).waitFor(); await until(async () => await page.locator(`aside [role="group"] a[href="/chat?space=${rooms[name]}"]`).count() === 0, `${name} is in Spaces`); };
  // Slower than drag(), with a stop over the section, so the video shows where the channel goes.
  const carry = async (page, name, section, y) => {
    const [from, to] = [await link(page, name).boundingBox(), await group(page, section).boundingBox()];
    await page.mouse.move(from.x + 60, from.y + from.height / 2, { steps: 8 });
    await page.mouse.down();
    await page.mouse.move(from.x + 72, from.y + from.height / 2 - 8, { steps: 4 });
    await page.mouse.move(to.x + 90, to.y + y, { steps: 20 });
    await sleep(900);
    await page.mouse.up();
  };
  const refused = (person, method, path, body, status = 404) => api(person, method, `${SECTIONS}${path}`, body).then(() => false, (error) => error.status === status);
  const sections = async (person = 'member') => (await api(person, 'GET', SECTIONS)).sections;
  const saved = (wanted, what) => until(async () => JSON.stringify((await sections()).map((one) => [one.name, one.space_ids.length])) === JSON.stringify(wanted), what);
  const makeSection = async (page, name) => {
    await page.getByRole('button', { name: 'New section' }).click();
    await page.getByRole('dialog', { name: 'New section' }).getByLabel('Name').pressSequentially(name, { delay: 70 });
  };
  const create = (page) => page.getByRole('dialog', { name: 'New section' }).getByRole('button', { name: 'Create section' }).click();

  await video('Priya sorts the channels into two sections', ['member'], async (priya) => {
    await priya.goto(home);
    await seen(priya, 'The hall is booked');
    await link(priya, 'reading-club').waitFor();

    await step(priya, 'Priya has seven channels in one list, and makes a section for the fair');
    await makeSection(priya, 'Autumn fair');
    await check('The window says that only Priya sees the sections', () => seen(priya, 'Only you see your sections.'));

    await step(priya, 'The new section is there, still empty');
    await create(priya);
    await check('Autumn fair is in the menu, without channels', () => group(priya, 'Autumn fair').getByText('No channels here yet.').waitFor());

    await step(priya, 'Priya drags launch into it');
    await carry(priya, 'launch', 'Autumn fair', 40);
    await check('launch is in Autumn fair', () => inside(priya, 'Autumn fair', 'launch').waitFor());

    await step(priya, 'And posters');
    await carry(priya, 'posters', 'Autumn fair', 50);
    await check('posters is in Autumn fair too', () => inside(priya, 'Autumn fair', 'posters').waitFor());

    await step(priya, 'Priya makes a second section');
    await makeSection(priya, 'Orders');
    await create(priya);
    await check('Orders is below Autumn fair', () => group(priya, 'Orders').waitFor());

    await step(priya, 'catering goes into it by dragging');
    await carry(priya, 'catering', 'Orders', 40);
    await check('catering is in Orders', () => inside(priya, 'Orders', 'catering').waitFor());

    await step(priya, 'For tent-hire, Priya opens the menu of the channel');
    await link(priya, 'tent-hire').hover();
    await options(priya, 'tent-hire').click();
    await check('The menu lists both sections', () => priya.getByRole('menuitemradio', { name: 'Orders' }).waitFor());

    await step(priya, 'Priya picks Orders');
    await priya.getByRole('menuitemradio', { name: 'Orders' }).click();
    await check('tent-hire is in Orders', () => inside(priya, 'Orders', 'tent-hire').waitFor());

    await step(priya, 'Orders gets a better name: Suppliers');
    await group(priya, 'Orders').hover();
    await priya.getByRole('button', { name: 'Options for section Orders' }).click();
    await priya.getByRole('menuitem', { name: 'Rename' }).click();
    const dialog = priya.getByRole('dialog', { name: 'Rename section' });
    await dialog.getByLabel('Name').fill('');
    await dialog.getByLabel('Name').pressSequentially('Suppliers', { delay: 70 });
    await dialog.getByRole('button', { name: 'Save' }).click();
    await check('The section is called Suppliers', () => group(priya, 'Suppliers').waitFor());

    await step(priya, 'Four channels are sorted, the other three stay in Spaces');
    await check('general, design and reading-club are in Spaces', () => Promise.all(['general', 'design', 'reading-club'].map((name) => inSpaces(priya, name))));
    await check('The server has the same two sections', () => saved([['Autumn fair', 2], ['Suppliers', 2]], 'the sections are saved'));
  });

  await video('A closed section shows what is new', ['member', 'member2'], async (priya, tomas) => {
    await priya.goto(home);
    await seen(priya, 'The hall is booked');
    await inside(priya, 'Suppliers', 'catering').waitFor();
    await tomas.goto(`/chat?space=${rooms.catering}`);
    await seen(tomas, 'The caterer sends the menu');

    await step(priya, 'Priya, on the left, closes the section Suppliers');
    await toggle(priya, 'Suppliers').click();
    // Away from the row: under the pointer its options stand in place of the number.
    await priya.mouse.move(640, 420, { steps: 12 });
    await check('Its two channels are out of sight', () => until(async () => await group(priya, 'Suppliers').getByRole('link').count() === 0, 'the section is closed'));

    await step(tomas, 'Tomas, on the right, has none of these sections, and writes in catering');
    await tomas.locator('.deft-composer-editor').last().click();
    await tomas.keyboard.type('The menu is here: soup, bread and two cakes.', { delay: 45 });
    await check('Tomas has no sections in the side menu', async () => { await link(tomas, 'launch').waitFor(); return await tomas.locator('aside [role="group"]').count() === 0; });

    await step(tomas, 'Tomas sends it. The closed section shows a 1 and the channel');
    await tomas.keyboard.press('Enter');
    await check('Suppliers has one unread message', () => priya.getByRole('button', { name: 'Suppliers 1 unread message', exact: true }).waitFor());
    await check('catering shows under it, tent-hire does not', async () => { await inside(priya, 'Suppliers', 'catering').waitFor(); return await link(priya, 'tent-hire').count() === 0; });

    await step(tomas, 'Tomas adds a line, and the number goes up to 2');
    await tomas.keyboard.type('The cakes are lemon and plum.', { delay: 45 });
    await tomas.keyboard.press('Enter');
    await check('Suppliers has two unread messages', () => priya.getByRole('button', { name: 'Suppliers 2 unread messages', exact: true }).waitFor());

    await step(priya, 'Priya opens catering from there and reads it');
    await inside(priya, 'Suppliers', 'catering').click();
    await check('The message is on the screen', () => seen(priya, 'soup, bread and two cakes'));
    await check('The number is gone', () => until(async () => !/unread/.test(await toggle(priya, 'Suppliers').textContent()), 'nothing is unread'));

    await step(priya, 'Back in general, the section is closed again, with nothing under it');
    await link(priya, 'general').click();
    await check('Suppliers shows no channel', () => until(async () => await group(priya, 'Suppliers').getByRole('link').count() === 0, 'the channel is read'));

    await step(priya, 'A click on the name opens it');
    await toggle(priya, 'Suppliers').click();
    await check('Both channels are back in sight', () => Promise.all(['catering', 'tent-hire'].map((name) => inside(priya, 'Suppliers', name).waitFor())));
  });

  // The photos: one section open, the other closed with something new in it.
  const suppliers = (await sections()).find((one) => one.name === 'Suppliers');
  await api('member', 'PATCH', `${SECTIONS}/${suppliers.id}`, { is_open: false });
  await api('member2', 'POST', `/api/messages/${rooms['tent-hire']}`, { content: '<p>They come at eight.</p>' });
  for (const screen of [{}, { theme: 'dark' }, { phone: true }, { phone: true, theme: 'dark' }]) {
    const page = await open('member', screen);
    await page.goto(home);
    await seen(page, 'The hall is booked');
    if (screen.phone) await page.getByRole('button', { name: /navigation|menu/i }).first().tap();
    await inside(page, 'Suppliers', 'tent-hire').waitFor();
    await check('Suppliers is closed and has one unread message', () => page.getByRole('button', { name: 'Suppliers 1 unread message', exact: true }).waitFor());
    await photo(page, screen.phone ? `Two sections on a phone${screen.theme ? ', dark' : ''}` : 'Two sections, one closed with something new in it');
    if (screen.phone && !screen.theme) {
      await options(page, 'design').tap();
      await page.getByRole('menuitemradio', { name: 'Autumn fair' }).waitFor();
      await photo(page, 'Moving a channel on a phone');
    }
    if (!screen.phone) {
      await link(page, 'design').focus();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Enter');
      await page.getByRole('menuitemradio', { name: 'Autumn fair' }).waitFor();
      const focused = (label) => until(() => page.evaluate((wanted) => document.activeElement?.textContent === wanted, label), `${label} has the focus`);
      await focused('Autumn fair');
      await page.keyboard.press('ArrowDown');
      await check('The arrow keys move through the menu', () => focused('Suppliers'));
      await photo(page, 'The menu of a channel, opened with the keyboard');
    }
  }

  const colleague = await open('member2');
  await colleague.goto(home);
  await seen(colleague, 'The hall is booked');
  await check('Tomas sees none of the sections of Priya', async () => { await link(colleague, 'catering').waitFor(); return await colleague.getByText('Autumn fair', { exact: true }).count() === 0 && (await sections('member2')).length === 0; });
  await photo(colleague, 'The side menu of a colleague, without these sections');

  for (const [person, who] of [['owner', 'The owner'], ['member2', 'Another member'], ['guest', 'A guest'], ['outsider', 'Someone in another workspace']]) {
    await check(`${who} gets none of the sections of Priya, and cannot rename or delete one`, async () => (await sections(person)).length === 0
      && await refused(person, 'PATCH', `/${suppliers.id}`, { name: 'Mine' }) && await refused(person, 'DELETE', `/${suppliers.id}`));
  }
  const own = await api('guest', 'POST', SECTIONS, { name: 'My channels' });
  await check('A guest can sort a channel they are in', async () => { await api('guest', 'PUT', `${SECTIONS}/channels/${rooms.launch}`, { section_id: own.section.id }); return (await sections('guest'))[0].space_ids.length === 1; });
  await check('A guest is refused a channel they are not in', () => refused('guest', 'PUT', `/channels/${rooms.design}`, { section_id: own.section.id }));
  const guest = await open('guest');
  await guest.goto(`/chat?space=${rooms.launch}`);
  await inside(guest, 'My channels', 'launch').waitFor();
  await photo(guest, 'A guest has sections of their own');

  await video('The same sections in a second browser', ['member', { person: 'member', name: `${company.people.member.name}, second browser` }], async (first, second) => {
    await first.goto(home);
    await seen(first, 'The hall is booked');
    await inside(first, 'Autumn fair', 'launch').waitFor();
    await second.goto('/settings');
    await seen(second, 'Settings');

    await step(first, 'On the left is the browser in which Priya made the two sections');
    await check('Autumn fair is open, Suppliers is closed', async () => { await inside(first, 'Autumn fair', 'posters').waitFor(); return await toggle(first, 'Suppliers').getAttribute('aria-expanded') === 'false'; });

    await step(second, 'Priya opens Deft in a second browser, on the right');
    await second.goto(home);
    await check('It has the same two sections, Suppliers closed', async () => {
      await Promise.all(['launch', 'posters'].map((name) => inside(second, 'Autumn fair', name).waitFor()));
      return await toggle(second, 'Suppliers').getAttribute('aria-expanded') === 'false';
    });

    await step(second, 'There, Priya opens the menu of Autumn fair and chooses Delete');
    await group(second, 'Autumn fair').locator('button').first().hover();
    await second.getByRole('button', { name: 'Options for section Autumn fair' }).click();
    await second.getByRole('menuitem', { name: 'Delete' }).click();
    await check('Deft says what happens to the channels', () => seen(second, 'Its channels go back to Spaces.'));

    await step(second, 'Priya confirms. launch and posters are back in Spaces');
    await second.getByRole('button', { name: 'Delete section' }).click();
    await check('Both channels are in Spaces', () => Promise.all(['launch', 'posters'].map((name) => inSpaces(second, name))));
    await check('Only Suppliers is left', () => saved([['Suppliers', 2]], 'the section is deleted'));

    await step(second, 'Nothing in them changed: Priya opens launch');
    await link(second, 'launch').click();
    await check('The messages are there', () => seen(second, 'The poster draft is ready'));

    await step(second, 'Priya opens the closed section Suppliers');
    await toggle(second, 'Suppliers').click();
    await check('Its channels are in sight', () => inside(second, 'Suppliers', 'catering').waitFor());

    await step(first, 'On the left, Priya loads the first browser again');
    await first.reload();
    await check('Autumn fair is gone here too', async () => { await inSpaces(first, 'launch'); await inSpaces(first, 'posters'); return await group(first, 'Autumn fair').count() === 0; });

    await step(first, 'Both browsers show the same side menu again');
    await check('Suppliers is open in both', () => Promise.all([first, second].map((page) => inside(page, 'Suppliers', 'catering').waitFor())));
  });
}
