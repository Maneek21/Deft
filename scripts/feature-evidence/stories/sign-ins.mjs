export const title = 'See where you are signed in, and sign out there';
export const hosted = false;
// A browser that was signed out is refused when it tries to renew. That is what the story shows.
export const expected = [/^401 (GET|POST|PATCH|PUT|DELETE) \/api\//, /^console: Failed to load resource: the server responded with a status of 401 /];

/** A made-up sign-in from some days ago, as if made in another browser. */
const older = (db, person, days, workspace = 'Fernhill Studio') => db(`INSERT INTO web_sessions (id, user_id, org_id, refresh_token_hash, expires_at, created_at)
  SELECT gen_random_uuid()::text, $1, id, 'made-up', now() + interval '10 days', now() - make_interval(secs => $2) FROM orgs WHERE name = $3`, [person.id, days * 86_400, workspace]);

export async function setup({ db, company }) {
  const { owner, admin, member, member2, guest } = company.people;
  // Making the company signed everyone in once. These four start without that, so each list holds only what the story shows.
  await db('UPDATE web_sessions SET revoked_at = now() WHERE user_id = ANY($1)', [[admin.id, member.id, member2.id, guest.id]]);
  for (const days of [1.1, 3.31, 4.05, 8.2, 12.4, 15.17]) await older(db, owner, days);
  // Leo works in the other workspace too.
  await db(`INSERT INTO org_members (id, org_id, user_id, role) SELECT gen_random_uuid()::text, id, $1, 'member' FROM orgs WHERE name = $2`, [admin.id, company.otherName]);
  await older(db, admin, 2.13);
  await older(db, admin, 6.3, company.otherName);
}

export async function run({ open, photo, video, step, check, seen, api, clock, company, until }) {
  const card = (page) => page.locator('section[aria-labelledby="sign-ins-heading"]');
  const rows = (page) => card(page).getByRole('listitem');
  const all = (page) => card(page).getByRole('button', { name: 'Sign out everywhere else' });
  const count = (page, n) => until(async () => await rows(page).count() === n, `the list has ${n}`);
  const press = (page, target) => (page.viewportSize().width < 500 ? target.tap() : target.click());
  /** Opens Settings, Profile, Security and brings the list into the middle. */
  const openList = async (page) => {
    if (!new URL(page.url()).pathname.startsWith('/settings/profile')) await page.goto('/settings/profile');
    await press(page, page.getByRole('tab', { name: 'Security' }));
    await rows(page).first().waitFor();
    await card(page).evaluate((node) => node.scrollIntoView({ block: 'end' }));
  };
  /** Moves the sign-in of an open screen into the past, so the times in the list differ. */
  const signedInBefore = async (page, time) => {
    const token = await page.evaluate(() => localStorage.getItem('deft-access-token'));
    await clock.back('web_sessions', JSON.parse(Buffer.from(token.split('.')[1], 'base64url')).sid, 'created_at', time);
  };
  const signedOut = (page) => page.waitForURL('**/login**').then(() => page.getByRole('button', { name: 'Sign in', exact: true }).waitFor());
  /** The next step on a phone: its page is loaded again. An open page may have asked the server for something before that. */
  const goOn = (phone) => (new URL(phone.url()).pathname === '/login' ? null : phone.reload());
  /** The computer and two phones of one person, each somewhere in Deft. */
  const three = async (computer, phone, old) => {
    await computer.goto('/settings/profile');
    await phone.goto(`/chat?space=${company.spaces.launch}`);
    await old.goto(`/chat?space=${company.spaces.design}`);
    await seen(phone, 'I can take photos from ten.');
    await seen(old, 'Agreed, take the green one.');
    await signedInBefore(computer, { hours: 2, minutes: 41 });
    await signedInBefore(phone, { days: 1, hours: 2, minutes: 12 });
    await signedInBefore(old, { days: 12, hours: 1, minutes: 35 });
  };
  const devices = (person, name, other) => [{ person, name: `${name}, computer` }, { person, phone: true, name }, { person, phone: true, name: `${name}, ${other}` }];

  await video('Priya signs out the old phone from the computer', devices('member', 'Priya', 'the old one'), async (computer, phone, old) => {
    await three(computer, phone, old);

    await step(computer, 'Priya is signed in on a computer and on two phones. On the computer, Priya opens Security in the profile settings');
    await openList(computer);
    await check('The list has three sign-ins, and one of them is this browser', async () => { await count(computer, 3); return await card(computer).getByText('This browser', { exact: true }).count() === 1; });

    await step(computer, 'The list says when each one signed in. The oldest one is the old phone. Priya chooses Sign out');
    await rows(computer).last().getByRole('button').click();
    const question = computer.getByRole('dialog', { name: 'Sign out there?' });
    await check('Deft asks before it signs out', () => question.waitFor());

    await step(computer, 'Deft asks once. It says which sign-in it is and that notifications there go on');
    await question.getByRole('button', { name: 'Sign out' }).hover();
    await check('The question names the day and the notifications', () => question.getByText('Notifications there go on until you remove that browser').waitFor());

    await step(computer, 'Priya confirms, and the old phone leaves the list');
    await question.getByRole('button', { name: 'Sign out' }).click();
    await check('The old phone is gone from the list', async () => { await seen(computer, 'Signed out there.'); await count(computer, 2); });

    await step(old, 'On the old phone, on the right, someone wants to go on. Deft asks to sign in');
    await goOn(old);
    await check('The old phone shows the sign-in page and nothing of the chat', async () => { await signedOut(old); return await old.getByText('Agreed, take the green one.').count() === 0; });

    await step(phone, 'The phone in the middle was not touched. Priya writes a message on it');
    await phone.locator('.deft-composer-editor').last().tap();
    await phone.keyboard.type('On my way to the hall.', { delay: 60 });
    await phone.getByRole('button', { name: 'Send message', exact: true }).tap();
    await check('The message is sent', () => phone.locator('[data-message-id]').filter({ hasText: 'On my way to the hall.' }).first().waitFor());

    await step(computer, 'The computer is still signed in, and its list has the two that are left');
    await check('Two are left, this browser among them', async () => { await count(computer, 2); return await card(computer).getByText('This browser', { exact: true }).isVisible(); });
  });

  await video('Tomas lost a phone and signs out everywhere else', devices('member2', 'Tomas', 'the lost one'), async (computer, phone, lost) => {
    await three(computer, phone, lost);

    await step(computer, 'Tomas lost a phone and does not know which sign-in it was. On the computer, Tomas opens Security');
    await openList(computer);
    await check('The list has three sign-ins', () => count(computer, 3));

    await step(computer, 'Below the list, Tomas chooses Sign out everywhere else');
    await all(computer).click();
    const question = computer.getByRole('dialog', { name: 'Sign out everywhere else?' });
    await check('Deft asks before it signs out', () => question.waitFor());

    await step(computer, 'Deft asks once. The other browsers are signed out and their notifications stop; this one stays');
    await question.getByRole('button', { name: 'Sign out everywhere else' }).hover();
    await check('The question says that this browser stays signed in', () => question.getByText('This one stays signed in.').waitFor());

    await step(computer, 'Tomas confirms. Only this browser is left in the list');
    await question.getByRole('button', { name: 'Sign out everywhere else' }).click();
    await check('The list has one sign-in and says there is no other', async () => { await count(computer, 1); await seen(computer, 'You’re not signed in anywhere else.'); });

    await step(lost, 'On the lost phone, on the right, someone wants to go on. Deft asks to sign in');
    await goOn(lost);
    await check('The lost phone shows the sign-in page and nothing of the chat', async () => { await signedOut(lost); return await lost.getByText('Agreed, take the green one.').count() === 0; });

    await step(phone, 'The phone in the middle is signed out too. Tomas signs in on it again');
    await goOn(phone);
    await signedOut(phone);
    await phone.getByLabel('Email address').pressSequentially(company.people.member2.email, { delay: 40 });
    await phone.getByLabel('Password', { exact: true }).pressSequentially(company.people.member2.password, { delay: 40 });
    await phone.getByRole('button', { name: 'Sign in', exact: true }).tap();
    await check('The phone is signed in again', () => phone.waitForURL((url) => url.pathname !== '/login'));

    await step(computer, 'On the computer Tomas works on as before and opens a chat');
    await computer.goto(`/chat?space=${company.spaces.launch}`);
    await check('The chat opens on the computer', () => seen(computer, 'I can take photos from ten.'));
  });

  const list = async (person, screen, before) => {
    const page = await open(person, screen);
    await openList(page);
    if (before) { await signedInBefore(page, before); await page.reload(); await openList(page); }
    return page;
  };
  const ask = async (page, button) => { await press(page, button); await page.getByRole('dialog').waitFor(); };
  const cancel = async (page) => { await press(page, page.getByRole('dialog').getByRole('button', { name: 'Cancel' })); await page.getByRole('dialog').waitFor({ state: 'detached' }); };

  const priya = await list('member');
  await check('Priya sees three sign-ins', () => count(priya, 3));
  await photo(priya, 'Where Priya is signed in');
  await ask(priya, rows(priya).last().getByRole('button'));
  await photo(priya, 'The question before one is signed out');
  await cancel(priya);
  await ask(priya, all(priya));
  await photo(priya, 'The question before all others are signed out');
  await cancel(priya);

  const hana = await list('guest');
  await check('A guest sees the own sign-in and no other, with nothing to sign out', async () => { await count(hana, 1); await seen(hana, 'You’re not signed in anywhere else.'); return await all(hana).count() === 0; });
  await photo(hana, 'An account with only one sign-in');

  const dark = await list('admin', { theme: 'dark' }, { hours: 3, minutes: 20 });
  await check('A sign-in to another workspace has its name', () => rows(dark).filter({ hasText: company.otherName }).waitFor());
  await photo(dark, 'Where Leo is signed in, with another workspace');
  await ask(dark, rows(dark).filter({ hasText: company.otherName }).getByRole('button'));
  await check('The question names the workspace whose notifications go on', () => seen(dark, `Notifications of ${company.otherName} in that browser go on`));
  await photo(dark, 'The question for a sign-in to another workspace');
  await cancel(dark);

  const phone = await list('admin', { phone: true });
  await photo(phone, 'The list and the text about AI connections and agents');
  await ask(phone, all(phone));
  await photo(phone, 'The question on a phone');

  const nadia = await list('owner');
  await check('With many sign-ins the button for all of them stands above the list', async () => (await all(nadia).boundingBox()).y < (await rows(nadia).first().boundingBox()).y);
  await photo(nadia, 'Many sign-ins, with the button above them', { whole: true });
  await card(nadia).getByRole('button', { name: 'Availability & notifications' }).click();
  await check('The link to the notifications opens their section with the focus on its heading', () => until(() => nadia.evaluate(() => document.activeElement?.textContent.trim() === 'Availability and preferences'), 'the heading has the focus'));

  // Another person's entry: the owner of the workspace and someone of another workspace know its id and get nowhere.
  const [answer] = await Promise.all([priya.waitForResponse((response) => response.url().endsWith('/api/auth/sign-ins') && response.request().method() === 'GET'), priya.reload().then(() => openList(priya))]);
  const { sign_ins: hers } = await answer.json();
  const refusal = (person, id) => api(person, 'DELETE', `/api/auth/sign-ins/${id}`).then(() => 'ended', (error) => JSON.stringify([error.status, error.body]));
  for (const [person, who] of [['owner', 'The owner of the workspace'], ['outsider', 'Someone of another workspace']]) {
    await check(`${who} cannot end a sign-in of Priya, and the answer is the one for a sign-in that does not exist`, async () => {
      const [real, none] = [await refusal(person, hers.at(-1).id), await refusal(person, '0'.repeat(64))];
      return real === none && real.startsWith('[404,');
    });
    await check(`${who} sees none of the sign-ins of Priya`, async () => {
      const own = (await api(person, 'GET', '/api/auth/sign-ins')).sign_ins;
      return own.length > 0 && !own.some((row) => hers.some((other) => other.id === row.id));
    });
  }
  await check('All sign-ins of Priya are still there', async () => { await priya.reload(); await openList(priya); await count(priya, hers.length); });
  await check('The audit log has how many sign-ins ended, and nothing about where', async () => {
    const entries = (await api('owner', 'GET', '/api/audit?entity_type=user')).filter((entry) => entry.action === 'sign_ins.ended');
    return JSON.stringify(entries.map((entry) => entry.metadata)) === JSON.stringify([{ count: 2, everywhere_else: true }, { count: 1, everywhere_else: false }]);
  });
}
