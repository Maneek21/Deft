export const title = 'Guests who lead a project or team';
export const hosted = false;

const PHOTOS = 'Take photos of the hall';
const HOLD = 2200;
const LONG = 5000;
const teams = {};
let ticketPage = '';

export async function setup({ api, company }) {
  const { member, member2, guest } = company.people;
  await api('owner', 'POST', '/api/tasks', { project_id: company.project, title: PHOTOS, status: 'todo', priority: 'p2', assignee_id: guest.id });
  await api('owner', 'PATCH', `/api/projects/${company.project}`, { lead_id: guest.id });
  const made = await api('owner', 'POST', '/api/projects', { name: 'Ticket page', prefix: 'TICK', color: '#7c3aed', lead_id: member2.id });
  ticketPage = (made.project ?? made).id;
  for (const [name, handle, lead, people, color] of [['Photo', 'photo', guest, [member], '#0f766e'], ['Stage', 'stage', member2, [member, guest], '#b45309']]) {
    const made = await api('owner', 'POST', '/api/teams', { name, handle, color, lead_user_id: lead.id, member_ids: people.map((one) => one.id) });
    teams[name] = (made.team ?? made).id;
  }
}

export async function run({ open, photo, video, step, check, seen, until, sleep, api, company }) {
  const { member2, guest } = company.people;
  const board = `/tasks?project=${company.project}&view=board`;
  const question = (page, name) => page.getByRole('dialog', { name });
  const button = (page, name) => page.getByRole('button', { name, exact: true });
  const people = async (page) => { await page.goto('/settings/members'); await page.getByRole('heading', { name: /guests? leads? a project or team/ }).waitFor(); };
  const team = async (page, name) => {
    await page.goto('/settings/teams');
    await page.getByRole('button').filter({ hasText: `#${name.toLowerCase()}` }).first().click();
    await page.getByTestId(`team-member-role-${guest.id}`).waitFor();
  };
  // The project Tomas leads: Hana leads the other one already, so nothing would be new there.
  const projectSettings = async (page) => {
    await page.goto(`/tasks?project=${ticketPage}&view=board`);
    await page.locator('h1 button[aria-haspopup="dialog"]').click();
    await question(page, 'Choose a project').getByRole('button', { name: 'Project settings' }).click();
    await question(page, 'Project settings').getByRole('combobox', { name: 'Project lead' }).waitFor();
    await until(async () => await lead(page).locator('option', { hasText: guest.name }).count() === 1, 'the list of people is there');
  };
  const lead = (page) => question(page, 'Project settings').getByRole('combobox', { name: 'Project lead' });
  const leads = async (id) => (await api('owner', 'GET', '/api/members/leading-guests')).guests.some((one) => one.id === id);

  // 1. Photos first: nothing is saved here.
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('admin', screen);
    await people(page);
    await photo(page, 'People, the line as it comes');
    await button(page, 'Show the guests who lead').click();
    await check('It names what Hana leads', () => seen(page, 'Leads the project Autumn fair, and the team Photo'));
    await photo(page, 'People, the line opened');
    await button(page, `End lead of ${guest.name}`).click();
    await question(page, `End the lead of ${guest.name}?`).waitFor();
    await photo(page, 'The question before a lead ends');
    await button(page, 'Cancel').click();

    await team(page, 'Stage');
    await page.getByTestId(`team-member-role-${guest.id}`).selectOption('lead');
    await check('The question says what a guest gets', () => question(page, `Make ${guest.name} a lead of this team?`).getByText('As lead they can change this team and who is in it.').waitFor());
    await photo(page, 'Teams, a guest is about to become lead');
    await button(page, 'Cancel').click();

    if (!screen.phone) {
      await projectSettings(page);
      await lead(page).selectOption({ label: guest.name });
      await check('The text says what a guest gets', () => seen(page, `${guest.name} is a guest. As lead they will see every task in this project.`));
      await photo(page, 'Project settings with a guest as lead');
    }
  }
  await check('A member cannot ask who leads', () => api('member', 'GET', '/api/members/leading-guests').then(() => false, (error) => error.status === 403));

  // 2. Whoever names a guest reads what they get.
  await video('Nadia reads what a guest gets as lead', ['owner'], async (nadia) => {
    await projectSettings(nadia);
    await step(nadia, 'Nadia is in the settings of a project. Tomas, a member, leads it');
    await check('The usual text', () => seen(nadia, /unless they are a guest, can archive or delete it/));
    await sleep(LONG * 0.8);
    await step(nadia, 'She picks Hana, a guest');
    await lead(nadia).selectOption({ label: guest.name });
    await check('It says that Hana will see every task', () => seen(nadia, `${guest.name} is a guest. As lead they will see every task in this project.`));
    await sleep(LONG);
    await step(nadia, 'Now the team Stage. Hana is in it as a member');
    await team(nadia, 'Stage');
    const role = nadia.getByTestId(`team-member-role-${guest.id}`);
    await role.scrollIntoViewIfNeeded();
    await check('She is a member of the team', async () => await role.inputValue() === 'member');
    await sleep(HOLD);
    await step(nadia, 'Nadia picks "lead" for her');
    await role.selectOption('lead');
    await check('A question comes first', () => question(nadia, `Make ${guest.name} a lead of this team?`).waitFor());
    await sleep(LONG);
    await step(nadia, 'She cancels');
    await button(nadia, 'Cancel').click();
    await check('Hana is still a member of the team', async () => await role.inputValue() === 'member');
    await sleep(HOLD);
    await step(nadia, 'For Priya, a member of the workspace, it is saved at once');
    await nadia.getByTestId(`team-member-role-${company.people.member.id}`).selectOption('lead');
    await check('Priya leads too', () => until(async () => (await api('owner', 'GET', `/api/teams/${teams.Stage}`)).members.some((one) => one.user_id === company.people.member.id && one.role === 'lead'), 'the role is saved'));
    await sleep(LONG * 0.8);
  });

  // 3. An owner finds a guest who leads, and ends it.
  await video('Nadia finds a guest who leads something and ends it', ['owner', 'guest'], async (nadia, hana) => {
    await people(nadia);
    await hana.goto(board);
    for (const text of [PHOTOS, 'Print the posters']) await seen(hana, text);
    await step(nadia, 'Nadia, the owner, is on the left. Under People one line says that a guest leads something');
    await check('One guest', () => nadia.getByRole('heading', { name: '1 guest leads a project or team' }).waitFor());
    await sleep(LONG * 0.8);
    await step(nadia, 'She opens it');
    await button(nadia, 'Show the guests who lead').click();
    await check('It names the project and the team', () => seen(nadia, 'Leads the project Autumn fair, and the team Photo'));
    await sleep(LONG * 0.8);
    await step(hana, 'Hana, the guest on the right, sees every task of the project, because she leads it');
    await check('Tasks of other people too', () => seen(hana, 'Draw the floor plan'));
    await sleep(LONG);
    await step(nadia, 'Nadia presses "End lead"');
    await button(nadia, `End lead of ${guest.name}`).click();
    await check('The question says what goes and what stays', () => question(nadia, `End the lead of ${guest.name}?`).getByText(/They stop seeing the tasks they saw only as lead\. Any place they have in a team stays, and so do the tasks given to them\./).waitFor());
    await sleep(LONG * 1.4);
    await step(nadia, 'She says yes');
    await question(nadia, `End the lead of ${guest.name}?`).getByRole('button', { name: 'End lead' }).click();
    await check('The line is gone', async () => {
      await seen(nadia, `${guest.name} no longer leads a project or team.`);
      return await nadia.getByRole('heading', { name: /guests? leads? a project or team/ }).count() === 0 && !(await leads(guest.id));
    });
    await sleep(LONG * 0.8);
    await step(hana, 'Hana opens the project again');
    await hana.goto(board);
    await check('Only the task given to her is left', async () => { await seen(hana, PHOTOS); return await hana.getByText('Draw the floor plan').count() === 0; });
    await sleep(LONG);
  });
  await check('Hana is still in both teams, as a member', async () => {
    for (const id of Object.values(teams)) if (!(await api('owner', 'GET', `/api/teams/${id}`)).members.some((one) => one.user_id === guest.id && one.role === 'member')) return false;
    return true;
  });

  // 4. Somebody who leads is made a guest.
  await video('Tomas is made a guest and leads nothing any more', ['owner'], async (nadia) => {
    await nadia.goto('/settings/members');
    await nadia.getByRole('button', { name: new RegExp(member2.name) }).first().click();
    await nadia.getByRole('heading', { name: member2.name, exact: true }).waitFor();
    await step(nadia, 'Tomas leads the project Ticket page and the team Stage. Nadia makes him a guest');
    await nadia.getByRole('button', { name: 'Member', exact: true }).last().click();
    await nadia.getByRole('button', { name: 'Guest', exact: true }).last().click();
    const asks = question(nadia, `Make ${member2.name} a guest?`);
    await check('The question names both', async () => { await asks.getByText(/The project Ticket page will have no lead\. They stop leading the team Stage\./).waitFor(); });
    await sleep(LONG * 1.4);
    await step(nadia, 'She says yes');
    await asks.getByRole('button').filter({ hasNotText: /cancel/i }).last().click();
    await check('He is a guest and leads nothing', async () => {
      await until(async () => (await api('owner', 'GET', '/api/members')).some((one) => one.id === member2.id && one.role === 'guest'), 'the role is saved');
      return !(await leads(member2.id));
    });
    await sleep(LONG * 0.8);
    await step(nadia, 'Under People no line speaks of a guest who leads');
    await nadia.goto('/settings/members');
    await seen(nadia, member2.name);
    await sleep(HOLD);
    await check('No such line', async () => await nadia.getByRole('heading', { name: /guests? leads? a project or team/ }).count() === 0);
    await sleep(HOLD);
    await step(nadia, 'In the team he is a member');
    await nadia.goto('/settings/teams');
    await nadia.getByRole('button').filter({ hasText: '#stage' }).first().click();
    const role = nadia.getByTestId(`team-member-role-${member2.id}`);
    await role.scrollIntoViewIfNeeded();
    await check('He kept his place, as a member', async () => await role.inputValue() === 'member');
    await sleep(LONG);
  });
}
