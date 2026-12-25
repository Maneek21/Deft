export const title = 'The name, logo and time zone of a workspace';
export const hosted = false;

const NAME = 'Fernhill & Daughters';
const PAGE = '/settings/workspace';
let logo;

export async function setup({ api, open }) {
  // The owner lives in Lisbon. The workspace is as one from before this feature: on UTC, and nobody chose it.
  await api('owner', 'PATCH', '/api/auth/me', { timezone: 'Europe/Lisbon' });
  // The logo file: a pale fern on green.
  const page = await open('owner');
  logo = Buffer.from(await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    [canvas.width, canvas.height] = [512, 512];
    const draw = canvas.getContext('2d');
    draw.fillStyle = '#166534';
    draw.beginPath();
    draw.roundRect(0, 0, 512, 512, 96);
    draw.fill();
    draw.strokeStyle = draw.fillStyle = '#fef9c3';
    draw.lineWidth = 22;
    draw.lineCap = 'round';
    draw.beginPath();
    draw.moveTo(256, 440);
    draw.lineTo(256, 90);
    draw.stroke();
    for (let n = 0; n < 5; n += 1) {
      for (const side of [-1, 1]) {
        draw.beginPath();
        draw.ellipse(256 + side * (92 - n * 14), 350 - n * 62, 84 - n * 14, 24, side * -0.5, 0, Math.PI * 2);
        draw.fill();
      }
    }
    return canvas.toDataURL('image/png').split(',')[1];
  }), 'base64');
}

export async function run({ open, visitor, photo, video, step, check, seen, api, mailApp, until, sleep, company, web }) {
  const menu = (page) => page.locator('aside').filter({ visible: true }).first();
  const named = (page, name) => menu(page).locator('[data-workspace-name]').filter({ hasText: name }).waitFor();
  const ownLogo = (page) => menu(page).locator('img[data-workspace-logo]').waitFor();
  const deftLogo = async (page) => { await menu(page).locator('img[alt="Deft"]').filter({ visible: true }).first().waitFor(); return await menu(page).locator('[data-workspace-logo]').count() === 0; };
  const refused = (person, method, path, body, status = 403) => api(person, method, path, body).then(() => false, (error) => error.status === status);
  const button = (page, name) => page.getByRole('button', { name, exact: true });

  await video('A new name and logo show at once for a member who is online', ['owner', 'member'], async (nadia, priya) => {
    await nadia.goto(PAGE);
    await priya.goto('/dashboard');
    await named(nadia, company.name);
    await named(priya, company.name);
    const field = nadia.getByLabel('Workspace name');
    await field.waitFor();

    await step(nadia, 'Nadia, the owner, is on the left. Priya, a member, is on the right');
    await check('Both side menus show Deft’s logo and the name Fernhill Studio', async () => await deftLogo(nadia) && await deftLogo(priya));

    await step(nadia, 'Nadia types a new name for the workspace');
    await field.click();
    await field.fill('');
    await field.pressSequentially(NAME, { delay: 60 });
    await check('The field has the new name', async () => await field.inputValue() === NAME);

    await step(nadia, 'Nadia saves it. Priya’s side menu changes too, without a reload');
    await button(nadia, 'Save name').click();
    await check('Both side menus show the new name', () => Promise.all([named(nadia, NAME), named(priya, NAME)]));

    await step(nadia, 'Nadia uploads a logo');
    const choosing = nadia.waitForEvent('filechooser');
    await button(nadia, 'Upload logo').click();
    await (await choosing).setFiles({ name: 'fernhill.png', mimeType: 'image/png', buffer: logo });
    await check('Nadia sees the logo on the page and in the side menu', async () => { await nadia.getByRole('img', { name: 'Workspace logo' }).waitFor(); await ownLogo(nadia); });

    await step(priya, 'Priya has it as well, at the top of the side menu');
    await menu(priya).locator('[data-workspace-name]').hover();
    await check('Priya’s side menu shows the logo beside the name', () => ownLogo(priya));

    await step(priya, 'Priya opens the settings. A member finds no Workspace page there');
    await priya.goto('/settings');
    await check('The list of settings has no Workspace', async () => { await seen(priya, 'Profile'); return await priya.getByRole('link', { name: /^Workspace/ }).count() === 0; });

    await step(priya, 'Typing the address of that page does not help either');
    await priya.goto(PAGE);
    await check('Priya reads that the page is not available', () => seen(priya, 'That page is not available.'));
  });

  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('owner', screen);
    await page.goto(PAGE);
    await button(page, 'Keep UTC').waitFor();
    await page.getByRole('img', { name: 'Workspace logo' }).waitFor();
    await photo(page, 'The Workspace page, still on UTC', { whole: true });
  }
  for (const theme of ['light', 'dark']) {
    const phone = await open('member', { phone: true, theme });
    await phone.goto('/dashboard');
    await check(`The bar on a phone shows the logo and name (${theme})`, () => phone.locator('[data-app-bar] img[data-workspace-logo]').waitFor());
    await photo(phone, `The top bar on a phone, ${theme}`);
  }

  const address = (await api('owner', 'GET', '/api/workspace')).logo_url;
  for (const person of ['member', 'guest']) {
    await check(`The API refuses a ${person} who wants to change the name, the time zone or the logo`, async () => (await Promise.all([
      refused(person, 'GET', '/api/workspace'), refused(person, 'PATCH', '/api/workspace', { name: 'Mine' }),
      refused(person, 'PATCH', '/api/workspace', { timezone: 'UTC' }), refused(person, 'DELETE', '/api/workspace/logo'),
    ])).every(Boolean));
  }
  await check('The API gives this logo to nobody from another workspace', () => refused('outsider', 'GET', address, undefined, 404));
  const other = await open('outsider');
  await other.goto('/dashboard');
  await check('Someone in another workspace still sees their own name and Deft’s logo', async () => { await named(other, company.otherName); return deftLogo(other); });
  await photo(other, 'Someone in another workspace');
  const guest = await open('guest');
  await guest.goto(PAGE);
  await check('A guest who opens the page by its address is sent away', async () => { await seen(guest, 'That page is not available.'); return await guest.getByLabel('Workspace name').count() === 0; });
  await photo(guest, 'A guest who opens the page by its address');

  const to = 'ines@fernhill.example';
  const link = (await api('owner', 'POST', '/api/members/invite', { email: to, role: 'member' })).invite_url;
  if (!link.startsWith(`${web}/invite`)) throw new Error('The invitation leads elsewhere');
  await video('The invitation shows the logo, until the owner removes it', ['owner', { person: 'visitor', phone: true, name: 'Ines, invited' }], async (nadia, phone) => {
    await nadia.goto(PAGE);
    await ownLogo(nadia);
    // From an empty page: the link would otherwise only change the address of the page that is still open below.
    const letter = async () => { await phone.goto('about:blank'); await mailApp(phone, { to }, { subject: `Join ${NAME} on Deft`, link, button: 'Open the invitation' }); };
    await letter();
    const heading = phone.getByRole('heading', { name: `Join ${NAME}` });
    const shown = phone.locator(`img[alt="${NAME}"]`);

    await step(phone, 'Ines, on the phone, has an invitation from Nadia');
    await check('The message is for Ines', () => seen(phone, `To: ${to}`));

    await step(phone, 'Ines opens it and sees who invites: the name and the logo');
    await phone.getByRole('link', { name: 'Open the invitation' }).tap();
    await check('The invitation shows the workspace’s name and logo', () => Promise.all([heading.waitFor(), shown.waitFor()]));

    await step(nadia, 'Nadia, on the left, removes the logo again');
    await button(nadia, 'Remove logo').click();
    const dialog = nadia.getByRole('dialog', { name: 'Remove the logo?' });
    await check('Nadia is asked first', () => dialog.waitFor());

    await step(nadia, 'Nadia says yes, and Deft’s logo is back in the side menu');
    await button(dialog, 'Remove logo').click();
    await check('The side menu shows Deft’s logo and still the new name', async () => { await seen(nadia, 'Logo removed'); await named(nadia, NAME); return deftLogo(nadia); });

    await step(phone, 'Ines goes back to the message and opens the invitation again');
    await letter();
    await sleep(1_500);
    await phone.getByRole('link', { name: 'Open the invitation' }).tap();
    await check('It shows Deft’s logo and still the name', async () => { await heading.waitFor(); await phone.locator('img[alt="Deft"]').filter({ visible: true }).first().waitFor(); return await shown.count() === 0; });

    await step(phone, 'The invitation still works: Ines fills it in and joins');
    await phone.getByLabel('Your name').fill('');
    await phone.getByLabel('Your name').pressSequentially('Ines Duarte', { delay: 60 });
    await phone.getByLabel('Choose a password').pressSequentially('made-up-people-only-2', { delay: 40 });
    await phone.getByRole('button', { name: /^Join/ }).tap();
    await check('Ines is signed in', () => phone.waitForURL('**/welcome'));

    await step(nadia, 'Nadia finds Ines in the list of people');
    await nadia.getByRole('link', { name: 'People', exact: true }).click();
    await check('The list has Ines Duarte', () => seen(nadia, 'Ines Duarte'));
  });

  await video('The owner sets the time zone', ['owner'], async (nadia) => {
    await nadia.goto(PAGE);
    const zone = nadia.getByRole('combobox', { name: 'Workspace time zone' });
    await button(nadia, 'Use Europe/Lisbon').waitFor();
    await zone.scrollIntoViewIfNeeded();
    // The film starts with the picture from before the first step, so the page is still by then.
    await sleep(1_500);

    await step(nadia, 'This workspace is older and still on UTC. The page offers Nadia’s own time zone');
    await button(nadia, 'Use Europe/Lisbon').hover();
    await check('The page offers Lisbon, and to keep UTC', async () => { await seen(nadia, 'This workspace still uses UTC. Your time zone is Europe/Lisbon.'); await button(nadia, 'Keep UTC').waitFor(); });

    await step(nadia, 'One press on Use Europe/Lisbon saves it, and the offer is gone');
    await button(nadia, 'Use Europe/Lisbon').click();
    await check('Lisbon is saved', async () => { await seen(nadia, 'Time zone saved'); return await zone.inputValue() === 'Europe/Lisbon' && await button(nadia, 'Keep UTC').count() === 0; });

    await step(nadia, 'The studio moves. Nadia opens the list and types a place that is not in it');
    await zone.click();
    await zone.pressSequentially('fernhill', { delay: 90 });
    await check('The page says that nothing matches', () => seen(nadia, 'No time zone matches “fernhill”.'));

    await step(nadia, 'Nadia searches for New York instead');
    await zone.fill('');
    await zone.pressSequentially('new york', { delay: 90 });
    await check('One time zone is left in the list', async () => (await nadia.getByRole('option').allInnerTexts()).join() === 'America/New York');

    await step(nadia, 'Nadia picks it. The line below says what time it is there');
    await nadia.getByRole('option', { name: 'America/New York' }).click();
    await check('The field and the time below are New York’s', async () => { await seen(nadia, /The time there is \d\d:\d\d \(GMT-[45]\)/); return await zone.inputValue() === 'America/New York'; });

    await step(nadia, 'Nadia saves');
    await button(nadia, 'Save time zone').click();
    await check('The server has the new time zone', () => until(async () => (await api('owner', 'GET', '/api/workspace')).timezone === 'America/New_York', 'New York is saved'));

    await step(nadia, 'After a reload New York is still there, and nothing is offered any more');
    await nadia.reload();
    await zone.waitFor();
    await zone.scrollIntoViewIfNeeded();
    await check('The page shows New York and no offer', async () => await zone.inputValue() === 'America/New York' && await nadia.getByText('This workspace still uses UTC.').count() === 0);
  });

  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('owner', screen);
    await page.goto(PAGE);
    const zone = page.getByRole('combobox', { name: 'Workspace time zone' });
    await zone.click();
    await zone.pressSequentially('europe');
    await page.getByRole('option', { name: 'Europe/Athens' }).waitFor();
    await page.getByRole('listbox').evaluate((list) => list.scrollIntoView({ block: 'center' }));
    await photo(page, 'Searching the time zone list');
  }
}
