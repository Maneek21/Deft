export const title = 'Chat: struck-through words, /remind, reminders and replies in a thread';
export const hosted = false;

const ZONE = 'America/New_York';
let root;

export async function setup({ api, company }) {
  const room = `/api/messages/${company.spaces.launch}`;
  // Priya's profile is in New York, and her Calendar notices are off.
  await api('member', 'PATCH', '/api/auth/me', {
    timezone: ZONE, notification_preferences: { keywords: [], channels: { chat: true, tasks: true, approvals: true, calendar: false, agents: true } },
  });
  root = await api('admin', 'POST', room, { content: '<p>We meet at the hall on <s>Monday</s> Tuesday at nine</p>' });
  await api('member', 'POST', room, { parent_id: root.id, content: '<p>I will bring <s>two</s> three lamps</p>' });
  await api('admin', 'POST', room, { parent_id: root.id, content: '<p>Thanks, that is plenty</p>' });
  await api('member', 'POST', '/api/bookmarks', { message_id: root.id, space_id: company.spaces.launch });
  // Forwarded, so the mark goes with it.
  await api('admin', 'POST', '/api/messages/forward', { message_id: root.id, target_space_id: company.spaces.design });
}

export async function run({ open, photo, video, step, check, seen, api, company, clock, until }) {
  const room = `/chat?space=${company.spaces.launch}`;
  const thread = `${room}&thread=${root.id}`;
  const reply = (page, text) => page.locator('[data-thread-reply]').filter({ hasText: text });
  const menu = (page) => page.getByRole('menu', { name: 'More message actions' });
  const openMenu = async (page, text) => { await reply(page, text).getByRole('button', { name: 'More message actions' }).click(); await menu(page).waitFor(); };
  const struck = (page, words) => until(() => page.locator('.message-content s').evaluateAll((all, wanted) => {
    const lines = all.filter((el) => getComputedStyle(el).textDecorationLine === 'line-through').map((el) => el.textContent);
    return wanted.every((word) => lines.includes(word));
  }, words), `${words.join(' and ')} struck through`);
  const box = (page) => page.locator('.deft-composer-editor').first();
  const command = async (page, words) => { await box(page).click(); await page.keyboard.press('ControlOrMeta+a'); await page.keyboard.type(words, { delay: 50 }); await page.keyboard.press('Enter'); };
  const HELP = 'When? Try "/remind 30m check email" or "/remind tomorrow 9am check email".';
  const UNCLEAR = 'That time is not clear. Try "/remind 1h30m check email" or "/remind tomorrow 3pm check email".';
  const ZONED = 'The time is read in your own time zone. Try it without the zone, as in "/remind tomorrow 3pm check email".';
  const pending = () => api('member', 'GET', '/api/reminders');

  // 1. Struck-through words.
  const laptop = await open('member');
  await laptop.goto(thread);
  await reply(laptop, 'three lamps').waitFor();
  await check('The words are struck through in the room and in the thread', () => struck(laptop, ['Monday', 'two']));
  await photo(laptop, 'Struck-through words in the room and the thread');
  const pocket = await open('member', { phone: true });
  await pocket.goto(`/chat?space=${company.spaces.design}`);
  await seen(pocket, 'Forwarded from');
  await check('The forwarded message keeps the struck-through word on a phone', () => struck(pocket, ['Monday']));
  await photo(pocket, 'A forwarded message on a phone');

  await laptop.getByRole('button', { name: 'More options' }).click();
  await laptop.getByRole('menuitem', { name: 'Saved messages' }).click();
  const saved = laptop.getByRole('dialog', { name: 'Saved messages' });
  await check('Saved lists the message in plain words', () => saved.getByText('We meet at the hall on Monday Tuesday at nine').waitFor());
  await photo(laptop, 'The same message in Saved');

  // 2. /remind.
  await laptop.goto(room);
  await seen(laptop, 'Tuesday at nine');
  await command(laptop, '/remind check email');
  await check('The box says what works', () => laptop.getByRole('alert').getByText(HELP).waitFor());
  await check('The typed text is still there and nothing was set', async () => (await box(laptop).innerText()).trim() === '/remind check email' && (await pending()).length === 0);
  await photo(laptop, 'Remind without a time');
  await command(laptop, '/remind tomorrow 9am check email');
  await check('The notice names the day and the time', () => laptop.getByText(/^Reminder set for \w+, \w{3} \d+(, \d{4})? at 9:00 AM: "check email"$/).waitFor());
  await check('It is nine in the morning in the time zone of the profile', async () => {
    const [set] = await pending();
    const clockTime = new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, hour: '2-digit', minute: '2-digit' }).format(new Date(set.remind_at));
    return set.message === 'check email' && clockTime === '09:00';
  });
  await photo(laptop, 'Remind tomorrow at nine');
  await command(laptop, '/remind tomorrow 3:30 p.m. call Kai');
  await check('The notice names the afternoon and keeps the words', () => laptop.getByText(/^Reminder set for \w+, \w{3} \d+(, \d{4})? at 3:30 PM: "call Kai"$/).waitFor());
  await check('It is half past three in the afternoon in the time zone of the profile', async () => {
    const set = (await pending()).find((one) => one.message === 'call Kai');
    return new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, hour: '2-digit', minute: '2-digit' }).format(new Date(set.remind_at)) === '15:30';
  });
  await photo(laptop, 'Remind tomorrow at 3.30 p.m.');
  await command(laptop, '/remind tomorrow 3 check mail');
  await check('A number that may be a time sets nothing, and the box says what works', async () => {
    await laptop.getByRole('alert').getByText(UNCLEAR).waitFor();
    return (await box(laptop).innerText()).trim() === '/remind tomorrow 3 check mail' && (await pending()).length === 2;
  });
  await photo(laptop, 'Remind with an unclear time');
  await command(laptop, '/remind tomorrow morning call Kai');
  await check('A part of the day sets nothing either', async () => {
    await laptop.getByRole('alert').getByText(UNCLEAR).waitFor();
    return (await box(laptop).innerText()).trim() === '/remind tomorrow morning call Kai' && (await pending()).length === 2;
  });
  await photo(laptop, 'Remind tomorrow morning');
  await command(laptop, '/remind 3pm EST call Kai');
  await check('A time zone sets nothing, and the box says how the time is read', async () => {
    await laptop.getByRole('alert').getByText(ZONED).waitFor();
    return (await box(laptop).innerText()).trim() === '/remind 3pm EST call Kai' && (await pending()).length === 2;
  });
  await photo(laptop, 'Remind with a time zone');
  await command(laptop, '/remind tomorrow noon, pack the lamps');
  await check('Noon with a comma is noon, and the comma is not in the text', () => laptop.getByText(/^Reminder set for \w+, \w{3} \d+(, \d{4})? at 12:00 PM: "pack the lamps"$/).waitFor());
  await photo(laptop, 'Remind tomorrow at noon');
  await command(laptop, '/remind 30m 3 things to check');
  await check('A number that starts the text stays in the text', () => laptop.getByText(/^Reminder set for .+ at .+: "3 things to check"$/).waitFor());
  await photo(laptop, 'Remind with a number in the text');
  await box(laptop).click();
  await laptop.keyboard.press('ControlOrMeta+a');
  await laptop.keyboard.type('/remi', { delay: 50 });
  await check('The menu names a duration and a day with a time', () => laptop.getByText('30m check email, tomorrow 9am check email').waitFor());
  await photo(laptop, 'Remind in the slash menu');
  await laptop.keyboard.press('Escape');
  await laptop.keyboard.press('ControlOrMeta+a');
  await laptop.keyboard.press('Backspace');

  await laptop.keyboard.press('ControlOrMeta+k');
  await laptop.getByPlaceholder('Search anything...').pressSequentially('/set reminder', { delay: 50 });
  await laptop.getByText('Set reminder', { exact: true }).waitFor();
  await laptop.keyboard.press('Enter');
  await check('The palette names a duration and a day with a time', () => laptop.getByPlaceholder('e.g. 30m check email, tomorrow 9am check email').waitFor());
  await photo(laptop, 'Set reminder in the palette');

  // 3. A reminder reaches the person with Calendar notices off.
  await video('A reminder comes with Calendar notices off', ['member'], async (priya) => {
    await priya.goto('/settings/profile');
    await priya.getByText('Availability & notifications', { exact: true }).click();

    await step(priya, 'Priya has Calendar notices off');
    const calendar = priya.getByRole('checkbox', { name: /^Calendar/ });
    await calendar.scrollIntoViewIfNeeded();
    await check('The Calendar switch is off', async () => !(await calendar.isChecked()));

    await step(priya, 'She opens a room');
    await priya.goto(room);
    await check('The room shows', () => seen(priya, 'Tuesday at nine'));

    await step(priya, 'She asks for a reminder and forgets to say when');
    await command(priya, '/remind order the lamps');
    await check('Nothing is set, and the box says what works', async () => { await priya.getByRole('alert').getByText(HELP).waitFor(); return (await pending()).length === 4; });

    await step(priya, 'She adds a time');
    await command(priya, '/remind 30m order the lamps');
    await check('The notice names the day and the time', () => priya.getByText(/^Reminder set for .+ at .+: "order the lamps"$/).waitFor());

    await step(priya, 'Half an hour later the reminder pops up');
    const lamps = (await pending()).find((one) => one.message === 'order the lamps');
    await clock.due('reminders', lamps.id, 'remind_at');
    await check('The pop-up shows', () => priya.getByText('order the lamps', { exact: true }).waitFor({ timeout: 40_000 }));
    await check('It was sent', () => until(async () => !(await pending()).some((one) => one.id === lamps.id), 'the reminder is sent', 30_000));

    await step(priya, 'It is in Notifications too');
    await priya.goto('/inbox');
    await check('The reminder is listed', () => seen(priya, 'order the lamps'));
  });
  const inbox = await open('member');
  await inbox.goto('/inbox');
  await check('The reminder is in Notifications', () => seen(inbox, 'order the lamps'));
  await photo(inbox, 'The reminder in Notifications');

  // 4. The menu of a reply.
  await laptop.goto(thread);
  await openMenu(laptop, 'three lamps');
  await check('An own reply has the whole menu', async () => {
    const names = (await menu(laptop).getByRole('menuitem').allInnerTexts()).map((name) => name.trim());
    return ['React', 'Edit', 'Create task', 'Save for later', 'Copy link', 'Quote', 'Forward', 'Save to Knowledge', 'Remind me', 'Delete'].every((name) => names.includes(name));
  });
  await photo(laptop, 'The menu of an own reply');
  await menu(laptop).getByRole('menuitem', { name: 'Remind me', exact: true }).click();
  await check('The first time is in view', () => menu(laptop).getByRole('menuitem', { name: 'In 20 minutes', exact: true }).evaluate(async (el) => {
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    const { left, top, width, height } = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(left + width / 2, top + height / 2));
  }));
  await photo(laptop, 'The times under Remind me');
  await laptop.goto(thread);
  await openMenu(laptop, 'three lamps');
  await menu(laptop).getByRole('menuitem', { name: 'Edit', exact: true }).click();
  const edited = laptop.getByRole('textbox', { name: 'Edit message' });
  await edited.waitFor();
  await laptop.getByRole('button', { name: 'Save message' }).focus();
  await photo(laptop, 'Editing a reply with Save focused');
  await laptop.keyboard.press('Escape');
  await check('Escape on Save ends the edit, and the thread stays open', async () => {
    await edited.waitFor({ state: 'detached' });
    await laptop.waitForTimeout(300);
    return await laptop.locator('[data-thread-reply]').count() === 2;
  });
  await photo(laptop, 'The thread after Escape on Save');
  const dark = await open('member', { theme: 'dark' });
  await dark.goto(thread);
  await openMenu(dark, 'that is plenty');
  await check('The reply of another person has no Edit and no Delete', async () => !(await menu(dark).getByRole('menuitem', { name: /^(Edit|Delete)$/ }).count()));
  await photo(dark, 'The menu of another person\'s reply');
  await pocket.goto(thread);
  await openMenu(pocket, 'three lamps');
  await check('The phone has the same menu', () => menu(pocket).getByRole('menuitem', { name: 'Delete', exact: true }).waitFor());
  await photo(pocket, 'The menu of an own reply on a phone');

  await video('A reply is edited, gets an emoji and is deleted', ['member', 'admin'], async (priya, leo) => {
    for (const page of [priya, leo]) { await page.goto(thread); await reply(page, 'three lamps').waitFor(); }

    await step(priya, 'Priya, on the left, and Leo read the same thread. Priya opens the menu of her reply');
    await openMenu(priya, 'three lamps');
    await check('The menu has Edit and Delete', async () => { for (const name of ['Edit', 'Delete']) await menu(priya).getByRole('menuitem', { name, exact: true }).waitFor(); });

    await step(leo, 'Leo opens the menu of the same reply. It is not his, so it has no Edit and no Delete');
    await openMenu(leo, 'three lamps');
    await check('Leo has neither', async () => !(await menu(leo).getByRole('menuitem', { name: /^(Edit|Delete)$/ }).count()));
    await leo.keyboard.press('Escape');

    await step(priya, 'Priya edits it and presses Enter');
    await menu(priya).getByRole('menuitem', { name: 'Edit', exact: true }).click();
    const edit = priya.getByRole('textbox', { name: 'Edit message' });
    await edit.waitFor();
    await priya.keyboard.press('End');
    await priya.keyboard.type(' and a cable', { delay: 60 });
    await priya.keyboard.press('Enter');
    await check('Leo sees the new text without a reload', () => reply(leo, 'three lamps and a cable').waitFor());
    await check('The box is closed', () => edit.waitFor({ state: 'detached' }));

    await step(priya, 'She gives it the first emoji');
    await openMenu(priya, 'three lamps');
    await menu(priya).getByRole('menuitem', { name: 'React', exact: true }).click();
    await priya.getByRole('textbox', { name: 'Search emoji' }).pressSequentially('rocket', { delay: 60 });
    await priya.keyboard.press('Tab');
    await priya.keyboard.press('Enter');
    await check('Both see the emoji', () => Promise.all([priya, leo].map((page) => reply(page, 'three lamps').locator('button[aria-pressed]').waitFor())));

    await step(priya, 'She deletes the reply. Deft asks first');
    await openMenu(priya, 'three lamps');
    await menu(priya).getByRole('menuitem', { name: 'Delete', exact: true }).click();
    const question = priya.getByRole('dialog', { name: 'Delete message' });
    await check('The question is the one of the room', () => question.getByText("Delete this message? This can't be undone.").waitFor());

    await step(priya, 'She confirms');
    await question.getByRole('button', { name: 'Delete' }).click();
    await check('Both see that it was deleted', () => Promise.all([priya, leo].map((page) => page.locator('[data-thread-reply]').getByText('This message was deleted').waitFor())));
    await check('The thread counts one reply', () => Promise.all([priya, leo].map((page) => page.getByText('1 reply', { exact: true }).waitFor())));

    await step(leo, 'Leo closes the thread. The room counts one reply too');
    await leo.getByRole('button', { name: 'Close thread' }).click();
    await check('The room counts one reply on both screens', () => Promise.all([priya, leo].map((page) => page.getByText('1 thread reply').waitFor())));
  });
  await laptop.goto(thread);
  await check('The deleted reply reads as in the room, and is not counted', async () => { await seen(laptop, 'This message was deleted'); await laptop.getByText('1 reply', { exact: true }).waitFor(); });
  await photo(laptop, 'A deleted reply');
}
