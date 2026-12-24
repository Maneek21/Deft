export const title = 'Say how a project is doing';
export const hosted = false;

const made = {};

export async function setup({ api, company, clock }) {
  const project = (name, prefix, color) => api('owner', 'POST', '/api/projects', { name, prefix, color, description: '' }).then(({ id }) => id);
  made.fair = company.project;
  made.catalogue = await project('Winter catalogue', 'CAT', '#7c3aed');
  made.workshop = await project('Spring workshop', 'SPR', '#b45309');
  // Priya leads the fair. Hana, a guest, has a task in it and so can open it, but none in the other projects.
  await api('owner', 'PATCH', `/api/projects/${made.fair}`, { lead_id: company.people.member.id });
  await api('owner', 'POST', '/api/tasks', { project_id: made.fair, title: 'Take the photos', status: 'todo', priority: 'p2', assignee_id: company.people.guest.id });
  const say = (person, where, health, note) => api(person, 'POST', `/api/projects/${where}/updates`, { health, note }).then(({ update }) => update.id);
  const back = (id, days) => clock.back('project_updates', id, 'created_at', { days });
  await back(await say('owner', made.fair, 'on_track', '<p>The hall and the caterer are booked.</p>'), 9);
  await back(await say('member', made.fair, 'on_track', '<p>The posters are drawn. Next is the floor plan.</p>'), 4);
  await back(await say('owner', made.catalogue, 'on_track', '<p>The first photos are in.</p>'), 23);
}

export async function run({ open, photo, video, step, check, seen, until, api, company }) {
  const at = (id) => `/tasks?project=${id}`;
  const line = (page) => page.getByRole('region', { name: 'How this project is doing' });
  const inList = (page, name) => page.getByRole('button', { name: new RegExp(name) }).filter({ visible: true }).first();
  const updates = `/api/projects/${made.fair}/updates`;
  const refused = (person, method, path, body, status) => api(person, method, path, body).then(() => false, (error) => error.status === status);
  const atRisk = { health: 'at_risk', note: '<p>Hello</p>' };

  await video('The lead says that a project is at risk', ['member', 'member2'], async (priya, tomas) => {
    for (const page of [priya, tomas]) { await page.goto(at(made.fair)); await seen(page, 'The posters are drawn.'); }

    await step(priya, 'Priya, on the left, leads the Autumn fair. The page says On track');
    await check('Only Priya has the button for a new update', async () => await line(priya).getByRole('button', { name: 'Add an update' }).count() === 1 && await line(tomas).getByRole('button', { name: 'Add an update' }).count() === 0);

    await step(priya, 'Priya has bad news and chooses Add an update');
    await line(priya).getByRole('button', { name: 'Add an update' }).click();
    const form = priya.getByRole('dialog', { name: 'Add an update' });
    await check('The form says who can read it', () => form.getByText('Everyone who can open this project can read this, guests too.').waitFor());

    await step(priya, 'Priya chooses At risk');
    await form.getByText('At risk', { exact: true }).click();
    await check('At risk is chosen', () => form.getByRole('radio', { name: 'At risk' }).isChecked());

    await step(priya, 'Priya writes why. Below the note stands who can read it');
    await form.getByRole('textbox', { name: 'Note (optional)' }).click();
    await priya.keyboard.type('The printer is a week late, so the posters arrive on Friday.', { delay: 55 });
    await check('The note is written', () => form.getByText('the posters arrive on Friday.').waitFor());

    await step(priya, 'Priya posts it. The project now says At risk');
    await form.getByRole('button', { name: 'Post update' }).click();
    await check('The line shows the new word and note', async () => { await line(priya).getByText('At risk').waitFor(); await line(priya).getByText('The printer is a week late').waitFor(); });

    await step(tomas, 'Tomas, on the right, opens the page again and sees it beside the name and in the list of projects');
    await tomas.reload();
    await check('The project page says At risk', () => line(tomas).getByText('At risk').waitFor());
    await check('The list of projects says At risk', () => inList(tomas, 'Autumn fair').getByText('At risk').waitFor());

    await step(tomas, 'Tomas opens Earlier updates');
    await line(tomas).getByRole('button', { name: 'Earlier updates' }).click();
    const list = tomas.getByRole('dialog', { name: 'Updates' });
    await check('All three updates are there, the newest first', async () => {
      await list.getByRole('listitem').nth(2).waitFor();
      return /printer is a week late/.test(await list.getByRole('listitem').first().innerText());
    });
    await check('Tomas can change none of them', async () => await list.getByRole('listitem').getByRole('button').count() === 0);
  });

  await video('The lead corrects the note', ['member'], async (priya) => {
    await priya.goto(at(made.fair));
    await line(priya).getByText('The printer is a week late').waitFor();

    await step(priya, 'The project page says that the posters arrive on Friday. The printer now promises Thursday');
    await check('The line does not say edited yet', async () => await line(priya).getByText(/edited/).count() === 0);

    await step(priya, 'Priya wants to correct the note and opens Earlier updates');
    await line(priya).getByRole('button', { name: 'Earlier updates' }).click();
    const list = priya.getByRole('dialog', { name: 'Updates' });
    const newest = list.getByRole('listitem').first();
    await check('The list opens', () => newest.getByText('The printer is a week late').waitFor());

    await step(priya, 'Priya opens the menu of the newest update');
    await newest.getByRole('button').click();
    await check('The menu has Edit and Delete', () => priya.getByRole('menuitem', { name: 'Edit' }).waitFor());

    await step(priya, 'Priya chooses Edit. The status and the note are as they were');
    await priya.getByRole('menuitem', { name: 'Edit' }).click();
    const form = priya.getByRole('dialog', { name: 'Edit update' });
    await check('At risk is still chosen, and the keyboard starts there', () => until(() => form.getByRole('radio', { name: 'At risk' }).evaluate((radio) => radio.checked && document.activeElement === radio), 'the focus is on At risk'));

    await step(priya, 'Priya puts Thursday in the place of Friday');
    await form.getByRole('textbox', { name: 'Note (optional)' }).click();
    await priya.keyboard.press('Control+End');
    for (let n = 0; n < 'Friday.'.length; n += 1) await priya.keyboard.press('Backspace', { delay: 60 });
    await priya.keyboard.type('Thursday.', { delay: 90 });
    await check('The note says Thursday', () => form.getByText('the posters arrive on Thursday.').waitFor());

    await step(priya, 'Priya saves it. The list says that it was edited');
    await form.getByRole('button', { name: 'Save' }).click();
    await check('The update says edited', () => newest.getByText(/edited/).waitFor());

    await step(priya, 'Priya closes the list. The project page says edited too');
    await list.getByRole('button', { name: 'Close' }).click();
    await check('The line has the new note and says edited', async () => { await line(priya).getByText('arrive on Thursday.').waitFor(); await line(priya).getByText(/edited/).waitFor(); });
  });

  const { updates: [latest] } = await api('member', 'GET', updates);
  await check('A member who does not lead the project cannot post an update', () => refused('member2', 'POST', updates, atRisk, 403));
  await check('A guest cannot post an update', () => refused('guest', 'POST', updates, atRisk, 403));
  await check('An owner cannot change the words of someone else', () => refused('owner', 'PATCH', `${updates}/${latest.id}`, atRisk, 403));
  await check('Someone in another workspace cannot read the updates', () => refused('outsider', 'GET', updates, undefined, 404));
  await check('A guest cannot read the updates of a project they cannot open', () => refused('guest', 'GET', `/api/projects/${made.catalogue}/updates`, undefined, 404));
  await check('A guest gets the word of one project only', async () => { const { projects } = await api('guest', 'GET', '/api/project-health'); return projects.length === 1 && projects[0].project_id === made.fair; });

  for (const screen of [{}, { theme: 'dark' }, { phone: true }, { phone: true, theme: 'dark' }]) {
    const page = await open('member', screen);
    await page.goto(at(made.fair));
    await line(page).getByText('arrive on Thursday.').waitFor();
    await photo(page, 'A project that is at risk, as its lead sees it');
    await line(page).getByRole('button', { name: 'Earlier updates' }).click();
    await page.getByRole('dialog', { name: 'Updates' }).getByRole('listitem').nth(2).waitFor();
    await photo(page, 'Earlier updates');
    await page.keyboard.press('Escape');
    await line(page).getByRole('button', { name: 'Add an update' }).click();
    const form = page.getByRole('dialog', { name: 'Add an update' });
    await form.getByText('At risk', { exact: true }).click();
    await check('The form says who can read the note', () => form.getByText('Everyone who can open this project can read this, guests too.').waitFor());
    await photo(page, 'The form for a new update');
  }

  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('member2', screen);
    await page.goto(at(made.catalogue));
    await check('An update of 23 days ago says its age', () => line(page).getByText('On track, 23 days old').waitFor());
    await photo(page, 'An old update is grey and says its age');
  }

  const phone = await open('member2', { phone: true });
  await phone.goto(at(made.fair));
  await line(phone).getByText('At risk').waitFor();
  await phone.getByRole('button', { name: /Autumn fair/ }).filter({ visible: true }).first().click();
  const projects = phone.getByRole('dialog', { name: 'Choose a project' });
  await check('The list of projects on a phone shows each word', async () => { await projects.getByText('At risk').waitFor(); await projects.getByText(/On track/).waitFor(); });
  await photo(phone, 'The list of projects on a phone');

  for (const screen of [{}, { phone: true }]) {
    const page = await open('member2', screen);
    await page.goto(at(made.workshop));
    await line(page).getByText('No update yet').waitFor();
    await photo(page, 'A project without an update');
  }

  for (const screen of [{}, { phone: true }]) {
    const guest = await open('guest', screen);
    await guest.goto(at(made.fair));
    await line(guest).getByText('arrive on Thursday.').waitFor();
    await check('The guest reads the update and has no button to add one', async () => await line(guest).getByRole('button', { name: 'Add an update' }).count() === 0);
    await check('The guest does not see the other projects', async () => await guest.getByText('Winter catalogue').count() === 0);
    await photo(guest, 'A guest reads the update and has no button');
  }

  const other = await open('outsider');
  await other.goto(at(made.fair));
  await seen(other, /project/i);
  await check('Someone in another workspace sees nothing of it', async () => await other.getByText('The printer is a week late').count() === 0 && await other.getByText('At risk').count() === 0);
  await photo(other, 'The same address for someone in another workspace');
}
