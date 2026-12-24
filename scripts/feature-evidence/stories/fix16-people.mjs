export const title = 'A profile save keeps the status, and guests in #general are decided on once';
export const hosted = false;

const GUESTS = [['Ana Costa', 'ana'], ['Ben Ito', 'ben'], ['Cleo Marsh', 'cleo']];

export async function setup({ api, db, company }) {
  // Guests who joined #general earlier. New ones are not added, so they are written to the database.
  for (const [name, id] of GUESTS) {
    await db(`INSERT INTO users (id, name, email, email_verified, password_hash) SELECT $1, $2, $3, true, password_hash FROM users WHERE id = $4`, [`guest-${id}`, name, `${id}@fernhill.example`, company.people.guest.id]);
    await db(`INSERT INTO org_members (id, org_id, user_id, role) SELECT $1, org_id, $2, 'guest' FROM spaces WHERE id = $3`, [`member-${id}`, `guest-${id}`, company.spaces.general]);
    await db(`INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)`, [`seat-${id}`, company.spaces.general, `guest-${id}`]);
  }
  await db(`INSERT INTO space_members (id, space_id, user_id) VALUES ('seat-hana', $1, $2)`, [company.spaces.general, company.people.guest.id]);
  await api('member', 'PATCH', '/api/auth/me', { timezone: 'Europe/Lisbon' });
}

export async function run({ open, photo, video, step, check, seen, api, company, until, expect }) {
  const people = '/settings/members';
  const general = company.spaces.general;
  const heading = (page, count) => page.getByRole('heading', { name: `${count} ${count === 1 ? 'guest' : 'guests'} can read #general` });
  const status = async () => (await api('member', 'GET', '/api/auth/me')).user;

  await video('A status set in another window stays when the profile is saved', ['member', { person: 'member', name: 'Priya, second window' }], async (form, other) => {
    const text = form.getByLabel('Status text');
    await form.goto('/settings/profile');
    await expect(form.getByLabel('Title')).toHaveValue('Designer');
    await other.goto(`/chat?space=${general}`);
    await seen(other, 'I will bring the big screen.');

    await step(form, 'Priya has her profile open on the left. She has no status');
    await form.getByRole('tab', { name: 'Availability & notifications' }).click();
    await check('The status is empty', () => expect(text).toHaveValue(''));

    await step(other, 'In a second window she opens the status box');
    await other.getByRole('button', { name: 'More options' }).click();
    await other.getByRole('menuitem', { name: 'Set status' }).click();
    const dialog = other.getByRole('dialog', { name: 'Set your status' });
    await check('The status box is open', () => dialog.waitFor());

    await step(other, 'She chooses lunch, which ends in 30 minutes, and saves');
    await dialog.getByRole('button', { name: /On lunch/ }).click();
    await dialog.getByRole('button', { name: 'Save' }).click();
    await check('The status is saved with its end time', () => until(async () => {
      const now = await status();
      return now.status_text?.startsWith('On lunch') && now.status_expires_at;
    }, 'the status is saved'));
    const ends = (await status()).status_expires_at;

    await step(form, 'On the left she changes only her title');
    await form.getByRole('tab', { name: 'Identity' }).click();
    await form.getByLabel('Title').fill('');
    await form.getByLabel('Title').pressSequentially('Lead designer', { delay: 60 });
    await check('The new title is in the form', () => expect(form.getByLabel('Title')).toHaveValue('Lead designer'));

    await step(form, 'She saves the profile');
    await form.getByRole('button', { name: 'Save profile & preferences' }).click();
    await check('The profile is saved', () => seen(form, 'Profile saved'));

    await step(form, 'The lunch status is still there, with its end time');
    await form.getByRole('tab', { name: 'Availability & notifications' }).click();
    await check('The form shows the lunch status', () => expect(text).toHaveValue(/On lunch/));
    await check('Title, status and end time are all saved', async () => {
      const now = await status();
      return now.title === 'Lead designer' && now.status_text.startsWith('On lunch') && now.status_expires_at === ends;
    });

    await step(form, 'She loads the page again. Nothing is lost');
    await form.reload();
    await form.getByRole('tab', { name: 'Availability & notifications' }).click();
    await check('The lunch status is there after a reload', () => expect(text).toHaveValue(/On lunch/));
  });

  const saved = await open('member');
  await saved.goto('/settings/profile');
  await expect(saved.getByLabel('Title')).toHaveValue('Lead designer');
  await saved.getByLabel('Profile summary').fill('Posters, banners and signs.');
  await saved.getByRole('button', { name: 'Save profile & preferences' }).click();
  await seen(saved, 'Profile saved');
  await check('Another save keeps the status, its end time and the time zone', async () => {
    const now = await status();
    return now.status_text.startsWith('On lunch') && now.status_expires_at !== null && now.timezone === 'Europe/Lisbon' && now.profile_summary === 'Posters, banners and signs.';
  });
  await photo(saved, 'The saved profile with the status kept');

  await saved.getByRole('tab', { name: 'Availability & notifications' }).click();
  await saved.getByLabel('Status marker').fill('');
  await saved.getByLabel('Status text').fill('  At the printer  ');
  await saved.getByRole('button', { name: 'Save profile & preferences' }).click();
  await check('A new status replaces lunch: no old marker, no old end time, no spaces around it', () => until(async () => {
    const now = await status();
    return now.status_text === 'At the printer' && now.status_emoji === null && now.status_expires_at === null;
  }, 'the new status is saved'));
  await seen(saved, 'Profile saved');
  await saved.getByRole('heading', { name: 'Profile', exact: true }).scrollIntoViewIfNeeded();
  await photo(saved, 'A new status on the profile');
  await check('A text alone takes nothing from Do Not Disturb', async () => {
    await api('member', 'PATCH', '/api/users/dnd', { enabled: true });
    await api('member', 'PATCH', '/api/users/status', { text: 'Back at two' });
    const now = await status();
    return now.status_text === 'Back at two' && now.status_emoji === null;
  });

  for (const [person, screen] of [['owner', {}], ['owner', { theme: 'dark' }], ['owner', { phone: true }], ['admin', {}]]) {
    const page = await open(person, screen);
    await page.goto(people);
    await check(`${person} sees the four guests by name`, async () => {
      await heading(page, 4).waitFor();
      const notice = page.getByRole('region', { name: /guests can read #general/ });
      for (const name of ['Ana Costa', 'Ben Ito', 'Cleo Marsh', 'Hana Mori']) await notice.getByText(name, { exact: true }).waitFor();
      await expect(notice.getByRole('button', { name: /^Remove .* from #general$/ })).toHaveCount(person === 'owner' ? 4 : 0);
      if (person === 'admin') await notice.getByText('Only Nadia Okafor can remove people from it.').waitFor();
      return page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    });
    await photo(page, person === 'owner' ? 'Guests in the general room' : 'The same notice for an admin');
  }
  for (const person of ['member', 'guest']) {
    await check(`A ${person} cannot read or answer it`, async () => {
      for (const [method, path, body] of [['GET', '/api/members/general-guests'], ['POST', '/api/members/general-guests/keep', { room_id: general, guest_ids: ['guest-ana'] }]]) {
        if (await api(person, method, path, body).then(() => true, (error) => error.status !== 403)) return false;
      }
      return true;
    });
  }

  await video('One guest is removed from the general room, the others stay', ['owner', 'guest'], async (nadia, hana) => {
    await nadia.goto(people);
    await heading(nadia, 4).waitFor();
    await hana.goto(`/chat?space=${general}`);
    await seen(hana, 'I will bring the big screen.');

    await step(nadia, 'Nadia, on the left, sees four guests. Hana, on the right, reads #general');
    await check('Hana has the room', () => seen(hana, 'I will bring the big screen.'));

    await step(nadia, 'Nadia presses Remove from #general beside Hana');
    await nadia.getByRole('button', { name: 'Remove Hana Mori from #general' }).click();
    const dialog = nadia.getByRole('dialog', { name: /Remove Hana Mori/ }).or(nadia.getByRole('alertdialog', { name: /Remove Hana Mori/ }));
    await check('Deft asks first', () => dialog.waitFor());

    await step(nadia, 'She confirms, and the room is gone for Hana at once');
    await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
    await check('Three guests are left', () => heading(nadia, 3).waitFor());
    await check('Hana no longer sees the room or its messages', () => until(async () => await hana.getByText('I will bring the big screen.').filter({ visible: true }).count() === 0, 'the messages are gone'));

    await step(nadia, 'The other three are here on purpose. Nadia presses Keep all');
    await nadia.getByRole('button', { name: 'Keep all' }).click();
    await check('The notice is gone', () => heading(nadia, 3).waitFor({ state: 'hidden' }));

    await step(nadia, 'Nadia loads the page again. The notice does not come back');
    await nadia.reload();
    await nadia.getByRole('heading', { name: 'People', exact: true }).waitFor();
    await check('No notice', async () => { await seen(nadia, 'Ana Costa'); return await nadia.getByText(/can read #general/).count() === 0; });
    await check('It is gone for the admin too, and nobody else left the room', async () => {
      const left = await api('admin', 'GET', '/api/members/general-guests');
      const here = await api('admin', 'GET', `/api/spaces/${general}/members`);
      return left.guests.length === 0 && GUESTS.every(([name]) => here.some((member) => member.name === name)) && !here.some((member) => member.name === 'Hana Mori');
    });

    await step(nadia, 'She opens Ben Ito. He still has #general');
    await nadia.getByRole('button', { name: /Ben Ito/ }).first().click();
    await check('Ben has #general', () => nadia.getByRole('complementary').filter({ hasText: 'Ben Ito' }).getByText('#general', { exact: true }).waitFor());

    await step(hana, 'Hana still has the room she was invited to');
    await hana.goto(`/chat?space=${company.spaces.launch}`);
    await check('Hana reads #launch', () => seen(hana, 'The poster draft is ready for a first look.'));
  });

  const after = await open('owner');
  await after.goto(people);
  await seen(after, 'Ana Costa');
  await check('The page has no notice after the choice', async () => await after.getByText(/can read #general/).count() === 0);
  await photo(after, 'People after the choice');
}
