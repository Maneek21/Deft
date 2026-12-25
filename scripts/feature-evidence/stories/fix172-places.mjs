import { randomUUID } from 'node:crypto';

export const title = 'Keep your place in a chat, and know what is sent';
export const hosted = false;

// "after" on the commit to show; "before" when the same story runs on an older one, where checks may fail.
const set = process.env.FEATURE_EVIDENCE_SET ?? 'after';

const TALK = ['The lamps are in crate %.', 'Crate % goes to the north gate.', 'I counted % chairs in the hall.', 'Table % has a short leg.', 'The label on box % is loose.'];
const unsent = 'Doors open at nine. Please use the side entrance.';
let given;

export async function setup({ db, api, company }) {
  const { people, spaces } = company;
  const [{ org_id: org }] = await db('SELECT org_id FROM spaces WHERE id = $1', [spaces.launch]);
  // A long talk in #launch, before the messages that are there.
  await db(`INSERT INTO messages (id, org_id, space_id, user_id, content, created_at)
    SELECT 'launch-' || n, $1, $2, CASE WHEN n % 3 = 0 THEN $3 WHEN n % 3 = 1 THEN $4 ELSE $5 END, '<p>' || replace(($6::text[])[1 + n % 5], '%', n::text) || '</p>',
      (now() at time zone 'utc') - make_interval(mins => 20 * (161 - n)) FROM generate_series(1, 160) AS n`,
  [org, spaces.launch, people.admin.id, people.member2.id, people.owner.id, TALK]);
  // A link whose card was made when it was sent.
  await db(`INSERT INTO messages (id, org_id, space_id, user_id, content, metadata) VALUES ($1, $2, $3, $4, $5, $6)`, [randomUUID(), org, spaces.design, people.owner.id,
    '<p>The hall sent their plan: <a href="https://hall.example/plan">https://hall.example/plan</a></p>',
    JSON.stringify({ link_previews: [{ url: 'https://hall.example/plan', title: 'Floor plan of the old hall', description: 'Two gates, one stage and room for forty tables.', image: null, favicon: null, siteName: 'The old hall' }] })]);
  await api('owner', 'POST', '/api/spaces', { name: 'budget', type: 'private', description: 'Numbers for the fair', user_ids: [] });
  // A message to be sent later that cannot be sent: its file is gone. One try is enough here.
  given = (await api('member2', 'POST', '/api/scheduled-messages', { space_id: spaces.launch, content: `<p>${unsent}</p>`, scheduled_for: new Date(Date.now() + 3_600_000).toISOString() })).id;
  await db(`UPDATE scheduled_messages SET content = content || E'\\n[[file:gone:plan.txt:text/plain:4:/api/files/gone]]' WHERE id = $1`, [given]);
  await db(`UPDATE job_queue SET max_attempts = 1 WHERE position($1 in data::text) > 0`, [given]);
}

export async function run({ open, photo: shoot, video, step, check, seen, api, company, until, clock, sleep }) {
  const { spaces } = company;
  const room = (name, more = '') => `/chat?space=${spaces[name]}${more}`;
  const photo = (page, name) => shoot(page, `${set} ${name}`);
  const row = (page, id) => page.locator(`[data-message-id="${id}"]`);
  const says = (page, text) => page.locator('[data-message-id]').filter({ hasText: text }).last();
  const box = (page) => page.locator('.deft-composer-editor').last();
  const soon = (read) => until(read, 'it is so', 5_000);
  const post = (person, name, text) => api(person, 'POST', `/api/messages/${spaces[name]}`, { content: `<p>${text}</p>` });
  const need = (is, found) => { if (!is) throw new Error(`Found ${JSON.stringify(found)}`); };
  const at = async (person, address, options) => {
    const page = await open(person, options);
    await page.goto(address);
    await box(page).waitFor();
    await page.locator('[data-message-id]').first().waitFor({ state: 'attached' });
    await sleep(600);
    return page;
  };
  const read = async (page, id) => { await row(page, id).evaluate((el) => el.scrollIntoView({ block: 'center' })); await sleep(300); };
  const top = async (page, id) => (await row(page, id).locator('.message-content').first().boundingBox())?.y;
  const stays = async (page, id, before) => { await sleep(600); const now = await top(page, id); need(now !== undefined && Math.abs(now - before) <= 3, { now, before }); };
  const inView = async (page, locator) => {
    const place = await locator.boundingBox({ timeout: 3_000 });
    const edge = await box(page).boundingBox();
    need(place && place.y > 60 && place.y + place.height < edge.y, place);
  };
  const menu = async (page, locator, item) => {
    await locator.scrollIntoViewIfNeeded();
    await locator.hover();
    await locator.getByRole('button', { name: 'More message actions' }).click();
    await page.getByRole('menuitem', { name: item, exact: true }).click();
  };
  /** Where the list of messages ends, above the message box. */
  const listEnd = (page) => page.evaluate(() => { let el = document.querySelector('[data-message-id]'); while (getComputedStyle(el).overflowY !== 'auto') el = el.parentElement; return el.getBoundingClientRect().bottom; });
  /** The message that has the red line above it. */
  const line = (page) => page.evaluate(() => [...document.querySelectorAll('[data-message-id]')].filter((el) => /New messages/.test(el.textContent)).map((el) => el.querySelector('.message-content')?.textContent.trim()));
  const marked = (page) => page.evaluate(() => [...document.querySelectorAll('a[href^="/chat?space="][aria-current="page"]')].map((el) => el.textContent.trim()));
  const inMenu = (page, name) => page.locator(`a[href="${room(name)}"]`).filter({ visible: true }).first();
  const files = (page, ...list) => page.locator('input[type="file"]').first().setInputFiles(list.map(([name, mimeType]) => ({ name, mimeType, buffer: Buffer.from('<p>Made up</p>') })));

  // Reading further up when a message comes
  let page = await at('member', room('launch'));
  await read(page, 'launch-140');
  let before = await top(page, 'launch-140');
  await post('admin', 'launch', 'The van leaves at four.');
  await says(page, 'The van leaves at four.').waitFor({ state: 'attached' });
  await check('What is read stays in place when a message comes', () => stays(page, 'launch-140', before));
  await check('A hint says that something new came', () => page.getByRole('button', { name: '↓ New messages' }).waitFor({ timeout: 3_000 }));
  await photo(page, 'a new message comes while reading further up');

  // Older messages
  page = await at('member', room('launch'), { theme: 'dark' });
  const first = await page.locator('[data-message-id]').first().getAttribute('data-message-id');
  await row(page, first).evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await page.getByRole('button', { name: 'Load earlier messages' }).scrollIntoViewIfNeeded();
  await sleep(300);
  before = await top(page, first);
  await page.getByRole('button', { name: 'Load earlier messages' }).click();
  await until(async () => await page.locator('[data-message-id]').first().getAttribute('data-message-id') !== first, 'older messages are there');
  await check('The message that was on top stays in place while older ones come in', () => stays(page, first, before));
  await photo(page, 'after loading earlier messages');

  // A link to an old message
  for (const options of [{}, { phone: true }]) {
    page = await at('member', room('launch', '&message=launch-12'), options);
    await check(`A link to a message far back shows it${options.phone ? ' on a phone' : ''}`, async () => {
      await row(page, 'launch-12').waitFor({ timeout: 8_000 });
      await sleep(300);
      await inView(page, row(page, 'launch-12'));
    });
    await photo(page, 'a link to a message far back');
  }

  // The red line
  page = await at('member2', room('general'));
  await inMenu(page, 'design').click();
  await seen(page, 'Agreed, take the green one.');
  await post('owner', 'general', 'The caterer needs the number of guests.');
  await post('admin', 'general', 'I will ask today.');
  await inMenu(page, 'general').click();
  await seen(page, 'I will ask today.');
  await check('On a second visit the line stands above the first unread message', () => soon(async () => (await line(page)).join() === 'The caterer needs the number of guests.'));
  await photo(page, 'the line on a second visit');
  await menu(page, says(page, 'I will ask today.'), 'Mark unread');
  await check('After "Mark unread" it stands above that message', () => soon(async () => (await line(page)).join() === 'I will ask today.'));
  await photo(page, 'the line after Mark unread');

  // The edit box
  page = await at('member', room('launch'));
  await box(page).click();
  await page.keyboard.type('We meet at the north gate at eight.');
  await page.keyboard.press('Enter');
  await until(async () => (await api('member', 'GET', `/api/messages/${spaces.launch}`)).messages.some(({ content }) => content.includes('north gate at eight')), 'it is sent');
  await sleep(500);
  await menu(page, says(page, 'We meet at the north gate at eight.'), 'Edit');
  await check('The whole edit box is above the message box', () => soon(async () => { const hint = await page.getByText('Escape to cancel').boundingBox(); return hint && hint.y + hint.height <= await listEnd(page); }));
  await photo(page, 'the newest message being edited');
  await page.keyboard.press('Control+a');
  await page.keyboard.press('Delete');
  await page.keyboard.press('Enter');
  await check('A message emptied while editing is offered for deletion', () => page.getByRole('dialog', { name: 'Delete message' }).waitFor({ timeout: 3_000 }));
  await photo(page, 'an emptied message');

  // Back and Forward in the menu
  page = await at('member', room('general'));
  await inMenu(page, 'launch').click();
  await page.waitForURL(/space=/);
  await seen(page, 'I can take photos from ten.');
  await inMenu(page, 'design').click();
  await seen(page, 'Agreed, take the green one.');
  await page.goBack();
  await seen(page, 'I can take photos from ten.');
  await sleep(500);
  await check('After Back the menu marks the room that is shown', () => soon(async () => (await marked(page)).join() === 'launch'));
  await photo(page, 'the menu after Back');

  // Back from a thread on a phone
  page = await at('member2', room('general'), { phone: true });
  await page.goto(room('launch'));
  await seen(page, 'I can take photos from ten.');
  await sleep(500);
  await read(page, 'launch-150');
  await row(page, 'launch-150').getByRole('button', { name: 'Open message actions' }).click();
  await page.getByRole('button', { name: 'Reply in thread' }).click();
  await page.waitForURL(/thread=/);
  await seen(page, 'Thread');
  await photo(page, 'a thread');
  await page.goBack();
  await sleep(800);
  await check('Back from a thread returns to its room, where it was read', async () => { need(page.url().includes(spaces.launch), page.url()); await inView(page, row(page, 'launch-150')); });
  await photo(page, 'the room after Back from the thread');

  // A thread in a narrower window
  page = await at('member', room('launch'));
  await page.setViewportSize({ width: 1180, height: 900 });
  await post('owner', 'launch', 'The hall opens at seven, the caterer comes at half past, and everybody who helps with the tables should be there by eight so that we are ready when the doors open.');
  const long = says(page, 'The hall opens at seven');
  await long.waitFor();
  await long.hover();
  await long.getByRole('button', { name: 'Reply', exact: true }).click();
  await page.waitForURL(/thread=/);
  await sleep(500);
  await check('The words wrap beside the thread', async () => {
    const [words, panel] = [await long.locator('.message-content').boundingBox(), await page.locator('[data-side-panel] > *').boundingBox()];
    need(words.x + words.width <= panel.x, { words, panel });
  });
  await photo(page, 'messages beside an open thread');

  // Files
  const name = 'Plan für den Sommer & Herbst (été).txt';
  page = await at('member', room('design'));
  await files(page, [name, 'text/plain'], ['flyer.html', 'text/html']);
  await page.getByText(/flyer/).first().waitFor();
  await check('A file keeps its accents and spaces', () => page.getByText(name).first().waitFor({ timeout: 5_000 }));
  await check('A file nobody can open is named before it is sent', () => page.getByText('Nobody will be able to open “flyer.html” here.').waitFor({ timeout: 3_000 }));
  await photo(page, 'two files before they are sent');
  await box(page).click();
  await page.keyboard.type('Both files for the printer');
  await page.getByRole('button', { name: /^Send message/ }).filter({ visible: true }).click();
  await until(async () => (await api('member', 'GET', `/api/messages/${spaces.design}`)).messages.some(({ content }) => content.includes('for the printer')), 'it is sent');
  await sleep(700);
  await menu(page, says(page, 'Both files for the printer'), 'Forward');
  await page.getByRole('dialog', { name: 'Forward to...' }).waitFor();
  await check('Forwarding says that the files stay', () => page.getByText('Only the words are forwarded. The 2 files stay in this chat.').waitFor({ timeout: 3_000 }));
  await photo(page, 'forwarding a message with files');

  page = await open('member', { theme: 'dark' });
  await page.goto(`/tasks?project=${company.project}&task=${company.tasks['Draw the floor plan']}`);
  await page.locator('.deft-editor').first().waitFor();
  await page.getByRole('tab', { name: /^Attachments/ }).or(page.getByRole('button', { name: /^Attachments/ })).first().click();
  await page.locator('input[type="file"]').first().setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from('Made up') });
  await check('A file on a task keeps its name too', () => page.getByText(name).first().waitFor({ timeout: 8_000 }));
  await page.getByText(/^Plan/).first().scrollIntoViewIfNeeded();
  await photo(page, 'a file on a task');

  // The card of a link
  page = await at('member', room('design'), { theme: 'dark' });
  await check('The card of a link is there when the room is opened', () => page.getByText('Floor plan of the old hall').waitFor({ timeout: 3_000 }));
  await photo(page, 'the card of a link');

  // Send later
  page = await at('member', room('general'));
  await box(page).click();
  await page.keyboard.type('Who has the keys?');
  await page.getByRole('button', { name: 'Schedule send' }).click();
  const popup = page.getByRole('dialog', { name: 'Schedule send' });
  await popup.getByLabel('Custom time').fill('2020-01-01T09:00');
  await popup.getByRole('button', { name: 'Send', exact: true }).click();
  await check('A time that has passed is refused beside the field', () => popup.getByText('This time has passed. Choose a later one.').waitFor({ timeout: 3_000 }));
  await photo(page, 'a time that has passed');
  await popup.getByRole('button', { name: 'Tomorrow 9:00 AM' }).click();
  await check('A notice says when the message is sent', () => page.getByText(/^Your message will be sent .* 9:00 AM\.$/).waitFor({ timeout: 5_000 }));
  await photo(page, 'the notice after scheduling');

  // Leave a room
  page = await open('owner');
  await page.goto(room('general'));
  await page.locator('a[href^="/chat?space="]').filter({ hasText: /^budget$/ }).first().click();
  await seen(page, 'This is the start of #budget');
  await page.getByTitle('View members').click();
  await page.getByRole('button', { name: 'Leave space' }).click();
  const question = page.getByRole('dialog', { name: 'Leave #budget?' });
  if (await check('Leaving a private room asks first', () => question.waitFor({ timeout: 3_000 }))) {
    await photo(page, 'the question before leaving');
    await question.getByRole('button', { name: 'Leave' }).click();
  } else await photo(page, 'the question before leaving');
  await sleep(1_500);
  await check('Another room opens after leaving', async () => { await seen(page, 'The fair opens in two weeks.'); need(page.url().includes(spaces.general), page.url()); });
  await photo(page, 'after leaving');

  // A scheduled message that could not be sent
  await clock.due('scheduled_messages', given, 'scheduled_for');
  await sleep(6_000);
  page = await open('member2');
  await page.goto('/inbox');
  await page.getByRole('tab', { name: /^Updates/ }).or(page.getByRole('button', { name: /^Updates/ })).first().click();
  await check('The sender is told that a scheduled message was not sent', () => page.getByText('Your scheduled message was not sent').filter({ visible: true }).first().waitFor({ timeout: 10_000 }));
  await photo(page, 'a scheduled message that was not sent');

  await video('Reading further up while others write', ['member', 'admin'], async (priya, leo) => {
    for (const screen of [priya, leo]) { await screen.goto(room('launch')); await box(screen).waitFor(); await screen.locator('[data-message-id]').first().waitFor({ state: 'attached' }); }

    await step(priya, 'Priya, on the left, reads further up');
    await priya.locator('[data-message-id]').last().hover();
    await priya.mouse.wheel(0, -900);
    await sleep(800);
    const reading = await priya.evaluate(() => [...document.querySelectorAll('[data-message-id]')].find((el) => el.getBoundingClientRect().top > 300)?.getAttribute('data-message-id'));
    const place = await top(priya, reading);
    await check('She is away from the end', () => need(place > 0, place));

    await step(leo, 'Leo, on the right, writes a message');
    await box(leo).click();
    await leo.keyboard.type('The badges are printed.', { delay: 60 });
    await leo.keyboard.press('Enter');
    await check('Priya still reads the same message', () => stays(priya, reading, place));

    await step(priya, 'A hint says that something new came, and leads to it');
    await check('The hint is there', () => priya.getByRole('button', { name: '↓ New messages' }).waitFor({ timeout: 3_000 }));
    await priya.getByRole('button', { name: /↓/ }).click();
    await sleep(900);
    await check('Now she sees it', () => inView(priya, says(priya, 'The badges are printed.')));

    await step(leo, 'At the end of the room the next message is followed');
    await leo.keyboard.type('I put them on your desk.', { delay: 60 });
    await leo.keyboard.press('Enter');
    await check('Priya sees it at once', async () => { await seen(priya, 'I put them on your desk.'); await sleep(700); await inView(priya, says(priya, 'I put them on your desk.')); });

    await step(priya, 'Priya opens a thread');
    await says(priya, 'I put them on your desk.').hover();
    await says(priya, 'I put them on your desk.').getByRole('button', { name: 'Reply', exact: true }).click();
    await check('The thread is open', () => priya.waitForURL(/thread=/));

    await step(priya, 'Back closes it, and the room is as before');
    await priya.goBack();
    await check('She is in the same room', async () => { await sleep(700); need(priya.url().includes(spaces.launch) && !priya.url().includes('thread='), priya.url()); });
  });
}
