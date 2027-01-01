export const title = 'An owner takes guests out of #general when the person who made it has left';
export const hosted = false;

const GUESTS = [['Ana Costa', 'ana'], ['Ben Ito', 'ben'], ['Cleo Marsh', 'cleo']];

export async function setup({ db, company }) {
  const add = async (id, name, role, active) => {
    await db(`INSERT INTO users (id, name, email, email_verified, password_hash) SELECT $1, $2, $3, true, password_hash FROM users WHERE id = $4`, [id, name, `${id}@fernhill.example`, company.people.guest.id]);
    await db(`INSERT INTO org_members (id, org_id, user_id, role, is_active) SELECT $1, org_id, $2, $3, $4 FROM spaces WHERE id = $5`, [`member-${id}`, id, role, active, company.spaces.general]);
  };
  // Marta made #general and left the workspace. Three guests joined the room earlier.
  await add('marta', 'Marta Silva', 'owner', false);
  await db(`UPDATE spaces SET created_by = 'marta' WHERE id = $1`, [company.spaces.general]);
  for (const [name, id] of GUESTS) {
    await add(id, name, 'guest', true);
    await db(`INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)`, [`seat-${id}`, company.spaces.general, id]);
  }
}

export async function run({ open, photo, video, step, check, api, company, until, expect }) {
  const people = '/settings/members';
  const general = company.spaces.general;
  const heading = (page, count) => page.getByRole('heading', { name: `${count} ${count === 1 ? 'guest' : 'guests'} can read #general` });
  const line = (page) => page.getByText('An owner can remove guests from it.');
  const refused = (person, target) => api(person, 'DELETE', `/api/spaces/${general}/members/${target}`).then(() => false, (error) => error.status === 403);

  for (const [person, screen] of [['owner', {}], ['owner', { theme: 'dark' }], ['owner', { phone: true }], ['admin', {}], ['admin', { phone: true }]]) {
    const page = await open(person, screen);
    await page.goto(people);
    await check(person === 'owner' ? 'The owner can remove each guest' : 'The admin reads that an owner can', async () => {
      await heading(page, 3).waitFor();
      await expect(page.getByRole('button', { name: /^Remove .* from #general$/ })).toHaveCount(person === 'owner' ? 3 : 0);
      await expect(line(page)).toHaveCount(person === 'owner' ? 0 : 1);
      return page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    });
    await photo(page, person === 'owner' ? 'The owner can remove guests' : 'The admin reads who can');
  }
  const asking = await open('owner');
  await asking.goto(people);
  await asking.getByRole('button', { name: 'Remove Ben Ito from #general' }).click();
  await check('The question names the guest and the room', () => asking.getByText('Remove Ben Ito from #general?').waitFor());
  await photo(asking, 'The question before a removal');
  await asking.getByRole('button', { name: 'Cancel', exact: true }).click();
  await check('Cancel removes nobody and gives the focus back to the button', async () => {
    await expect(asking.getByRole('button', { name: 'Remove Ben Ito from #general' })).toBeFocused();
    await expect(heading(asking, 3)).toBeVisible();
  });
  await photo(asking, 'The list after Cancel');
  await check('An admin, a member and a guest are refused', async () => (await refused('admin', 'ana')) && (await refused('member', 'ana')) && refused('guest', 'ana'));
  await check('A member of the workspace is not taken out this way', () => refused('owner', company.people.member2.id));

  await video('The owner takes one guest out and keeps the others', ['owner', 'admin'], async (nadia, leo) => {
    for (const page of [nadia, leo]) { await page.goto(people); await heading(page, 3).waitFor(); }

    await step(leo, 'Marta, who made #general, has left. Leo, on the right, is an admin and reads that an owner can remove guests');
    await check('Leo has the line and no Remove button', async () => { await line(leo).waitFor(); await expect(leo.getByRole('button', { name: /^Remove .* from #general$/ })).toHaveCount(0); });

    await step(nadia, 'Nadia, on the left, is an owner. She presses Remove from #general beside Ben');
    await nadia.getByRole('button', { name: 'Remove Ben Ito from #general' }).click();
    const dialog = nadia.getByRole('dialog', { name: 'Remove Ben Ito from #general?' }).or(nadia.getByRole('alertdialog', { name: 'Remove Ben Ito from #general?' }));
    await check('Deft asks first, by name', () => dialog.waitFor());

    await step(nadia, 'She confirms. Ben is gone from the list');
    await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
    await check('Two guests are left, and the focus is on the notice', async () => { await heading(nadia, 2).waitFor(); await expect(heading(nadia, 2)).toBeFocused(); });
    await check('Ben is out of the room, Ana and Cleo are in it', async () => {
      const here = (await api('owner', 'GET', `/api/spaces/${general}/members`)).map((member) => member.name);
      return !here.includes('Ben Ito') && here.includes('Ana Costa') && here.includes('Cleo Marsh');
    });

    await step(leo, 'Leo loads the page again and sees two guests');
    await leo.reload();
    await check('Leo sees two', () => heading(leo, 2).waitFor());

    await step(nadia, 'The other two are here on purpose. Nadia presses Keep all');
    await nadia.getByRole('button', { name: 'Keep all' }).click();
    await check('The notice is gone', () => heading(nadia, 2).waitFor({ state: 'hidden' }));
    await check('It says that the choice is saved', () => nadia.getByText('Your choice is saved for the workspace.').waitFor());

    await step(nadia, 'She opens Ana Costa. Ana still has #general');
    await nadia.getByRole('button', { name: /Ana Costa/ }).first().click();
    await check('Ana has #general', () => nadia.getByRole('complementary').filter({ hasText: 'Ana Costa' }).getByText('#general', { exact: true }).waitFor());

    await step(nadia, 'She opens Ben Ito. #general is not in the list any more');
    await nadia.getByRole('button', { name: /Ben Ito/ }).first().click();
    await check('Ben does not have #general', async () => {
      const side = nadia.getByRole('complementary').filter({ hasText: 'Ben Ito' });
      await side.waitFor();
      return until(async () => await side.getByText('#general', { exact: true }).count() === 0, 'the room is not listed');
    });

    await step(leo, 'Leo loads the page again. The notice is gone here too');
    await leo.reload();
    await check('No notice for Leo', async () => {
      await leo.getByText('Ana Costa').first().waitFor();
      return until(async () => await leo.getByText(/can read #general/).count() === 0, 'the notice is gone');
    });
  });
}
