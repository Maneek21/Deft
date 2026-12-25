import { API } from '../lib.mjs';

export const title = 'Who has overdue tasks: the Team card on Home';
export const hosted = false;
// A member opens the address of somebody else's list on purpose, and is refused.
export const expected = [/^403 GET \/api\/tasks\/my$/, /^console: Failed to load resource: .*403.* \/api\/tasks\/my$/];

const COUNTS = [['overdue', 'overdue'], ['due_this_week', 'due this week'], ['active', 'active']];
const FAIR = { late: 'Send the poster to print', shared: 'Confirm the food stalls' };
const MANY = ['Ada Lindholm', 'Bruno Castel', 'Chiara Bellini', 'Dmitri Novak', 'Esra Yilmaz', 'Farid Haddad', 'Greta Olsson', 'Hugo Fontaine', 'Ivana Petrovic', 'Jonas Weber', 'Kamala Raghunathan',
  'Lars Henriksen', 'Maximiliana Oberhauser-Lindenbaum', 'Nora Kelly', 'Omar Siddiqui', 'Petra Novotna', 'Quentin Moreau', 'Rosa Jimenez', 'Stefan Ionescu', 'Teresa Almeida'];

const dayAfter = (day, days) => new Date(Date.parse(day) + days * 86_400_000).toISOString().slice(0, 10);
const teamOf = (api, person) => api(person, 'GET', '/api/manager/team-workload');
const refused = (request, ...statuses) => request.then(() => false, (error) => statuses.includes(error.status));

/** Home as Leo keeps it: the Team card is large and comes first. `small` is the least it can be. */
const homeLayout = (small) => JSON.stringify({
  version: 2,
  placements: [
    { id: 'team', x: 0, y: 0, w: small ? 3 : 7, h: small ? 3 : 7 }, { id: 'needs-you', x: small ? 3 : 7, y: 0, w: 5, h: 3 }, { id: 'today', x: small ? 8 : 7, y: small ? 0 : 3, w: small ? 4 : 5, h: small ? 3 : 4 },
    { id: 'calendar', x: 0, y: 7, w: 6, h: 6 }, { id: 'agent', x: 6, y: 7, w: 6, h: 6 },
  ].map(({ id, ...place }) => ({ instanceId: id, widgetId: `deft.${id}`, ...place })),
});

export async function setup({ api, company, db, clock }) {
  const { people, project } = company;
  const { today } = await teamOf(api, 'admin');
  const add = async (title, status, who, days, also) => {
    const task = await api('admin', 'POST', '/api/tasks', { project_id: project, title, status, priority: 'p1', assignee_id: people[who].id, due_date: dayAfter(today, days) });
    if (also) await api('admin', 'POST', `/api/tasks/${task.id}/assignees`, { user_id: people[also].id });
  };
  await add(FAIR.late, 'in_progress', 'member', -3);
  await add(FAIR.shared, 'in_review', 'member', -1, 'member2');
  await add('Paint the welcome sign', 'todo', 'member', 2);
  await add('Collect the keys of the hall', 'backlog', 'member2', 5);
  await add('Sign the insurance', 'todo', 'owner', 1);
  await add('Photograph the stands', 'todo', 'guest', 4);
  // The words beside the names come once a day.
  await clock.run('manager-pulse');
  // The other workspace has one person only, and it is theirs.
  await db(`UPDATE org_members SET role = 'owner' WHERE user_id = $1`, [people.outsider.id]);
}

export async function run({ open, photo, video, step, check, seen, until, sleep, api, company }) {
  const { people } = company;
  const card = (page) => page.locator('.widget-shell').filter({ has: page.getByRole('heading', { name: 'Team', exact: true }) });
  const number = (page, who, said) => card(page).getByRole('link', { name: new RegExp(`^${people[who].name}: \\d+ ${said}$`) });
  const shows = (page, who, said, count) => card(page).getByRole('link', { name: `${people[who].name}: ${count} ${said}`, exact: true }).waitFor();
  const cards = (page) => page.locator('[data-task-card]').filter({ visible: true });
  /** Opens Home with the person's own layout, which is kept in their browser. */
  const goHome = async (page, person, small = false) => {
    await page.addInitScript(([key, value]) => { if (location.origin.startsWith('http')) localStorage.setItem(key, value); }, [`dashboard4:layout:${people[person].id}`, homeLayout(small)]);
    await page.goto('/dashboard');
    await card(page).waitFor();
  };
  /** The list that is open is this person's and has exactly so many tasks. */
  const lists = async (page, name, count) => {
    await page.getByRole('heading', { level: 1, name: `${name}’s tasks` }).waitFor();
    await page.getByText(new RegExp(`^${count} tasks?(,.*)?$`)).first().waitFor();
    await until(async () => await cards(page).count() === count, `${count} tasks are in the list of ${name}`);
  };

  // Every number of the card, one after the other.
  const leo = await open('admin');
  await goHome(leo, 'admin');
  await photo(leo, 'Home with the Team card');
  const team = await teamOf(api, 'admin');
  for (const person of team.people) for (const [key, said] of COUNTS) {
    const count = person[key];
    await check(`${person.name}, ${said}: the card says ${count}, and ${count ? `its list has exactly ${count}` : 'there is nothing to open'}`, async () => {
      await leo.goto('/dashboard');
      await card(leo).getByRole('rowheader').getByText(person.name).waitFor();
      const link = card(leo).getByRole('link', { name: `${person.name}: ${count} ${said}`, exact: true });
      if (!count) return await card(leo).getByRole('link', { name: new RegExp(`^${person.name}: \\d+ ${said}$`) }).count() === 0;
      await link.click();
      await lists(leo, person.name, count);
    });
  }
  const list = await open('admin');
  await goHome(list, 'admin');
  await number(list, 'member', 'active').click();
  await lists(list, people.member.name, 5);
  await photo(list, 'The list a number opens');
  const small = await open('admin');
  await goHome(small, 'admin', true);
  await photo(small, 'The Team card at its smallest');

  const dark = await open('admin', { theme: 'dark' });
  await goHome(dark, 'admin');
  await photo(dark, 'Home with the Team card');
  const phone = await open('admin', { phone: true });
  await goHome(phone, 'admin');
  await card(phone).scrollIntoViewIfNeeded();
  await photo(phone, 'Home with the Team card');
  await number(phone, 'member', 'active').tap();
  await phone.getByRole('heading', { level: 1, name: `${people.member.name}’s tasks` }).waitFor();
  await photo(phone, 'The list a number opens');

  await video('A number on the Team card opens exactly those tasks', ['admin'], async (leo) => {
    await goHome(leo, 'admin');

    await step(leo, 'Leo opens Home. The Team card shows what each person has, the most overdue first');
    await card(leo).getByRole('columnheader', { name: 'Overdue' }).hover();
    await check('Priya comes first, then Tomas', async () => {
      for (const [at, who] of ['member', 'member2'].entries()) await card(leo).getByRole('rowheader').nth(at).getByText(people[who].name).waitFor();
      return await card(leo).getByRole('rowheader').count() === 4;
    });

    await step(leo, 'Priya has 2 overdue tasks. Leo presses the 2');
    await number(leo, 'member', 'overdue').click();
    await check('The list of Priya opens with exactly these 2 tasks', async () => {
      await lists(leo, people.member.name, 2);
      await Promise.all(Object.values(FAIR).map((task) => cards(leo).getByText(task).waitFor()));
    });

    await step(leo, 'Leo opens the food stalls. They were due yesterday');
    await cards(leo).getByText(FAIR.shared).click();
    await check('The open task says that it is overdue', async () => { await leo.getByRole('button', { name: 'Task options' }).waitFor(); await leo.getByRole('button', { name: /^Due date: .*Overdue/ }).waitFor(); });

    await step(leo, 'Leo closes it, goes back to Home and presses the 1 that Tomas has');
    await leo.keyboard.press('Escape');
    await leo.getByRole('button', { name: 'Task options' }).waitFor({ state: 'hidden' });
    await leo.getByRole('link', { name: `Deft ${company.name}` }).click();
    await number(leo, 'member2', 'overdue').click();
    await check('It is the food stalls again: Tomas shares this task with Priya, so it counts for both', async () => { await lists(leo, people.member2.name, 1); await cards(leo).getByText(FAIR.shared).waitFor(); });

    await step(leo, 'Back on Home, Leo presses what Priya has to do this week');
    await leo.getByRole('link', { name: `Deft ${company.name}` }).click();
    await number(leo, 'member', 'due this week').click();
    await check('The list has the 1 task that is due in these days', async () => { await lists(leo, people.member.name, 1); await cards(leo).getByText('Paint the welcome sign').waitFor(); });

    await step(leo, 'Last, everything Priya is working on now');
    await leo.getByRole('link', { name: `Deft ${company.name}` }).click();
    await number(leo, 'member', 'active').click();
    await check('The list has all 5 active tasks of Priya', () => lists(leo, people.member.name, 5));

    await step(leo, 'Leo is back on Home, with the whole team in view');
    await leo.getByRole('link', { name: `Deft ${company.name}` }).click();
    await check('The numbers are still there', () => shows(leo, 'member', 'overdue', 2));
    await sleep(2_500); // The result stays in view.
  });

  await video('Finish a shared task and the numbers of both people go down', ['admin', 'member'], async (leo, priya) => {
    await goHome(leo, 'admin');
    await priya.goto('/tasks?view=my');
    await cards(priya).getByText(FAIR.shared).waitFor();

    await step(leo, 'Leo, on the left, sees 2 overdue tasks for Priya and 1 for Tomas');
    await card(leo).getByRole('columnheader', { name: 'Overdue' }).hover();
    await check('The card says 2 and 1', () => Promise.all([shows(leo, 'member', 'overdue', 2), shows(leo, 'member2', 'overdue', 1)]));

    await step(priya, 'Priya, on the right, opens the task shared with Tomas');
    await cards(priya).getByText(FAIR.shared).click();
    await check('The task is open', () => priya.getByRole('button', { name: 'Task options' }).waitFor());

    await step(priya, 'The stalls are confirmed. Priya sets the task to Done');
    await priya.getByRole('group', { name: 'Status' }).getByRole('button').first().click();
    await priya.getByRole('dialog', { name: 'Status' }).getByRole('button', { name: 'Done' }).click();
    await check('It is saved as done', () => until(async () => (await api('member', 'GET', '/api/tasks/my')).find((task) => task.title === FAIR.shared)?.status === 'done', 'the task is done'));

    await step(priya, 'Priya closes it. It now stands under Done');
    await priya.keyboard.press('Escape');
    await check('The task is in the column Done', async () => { await priya.getByRole('button', { name: 'Task options' }).waitFor({ state: 'hidden' }); await priya.locator('[data-column="done"]').getByText(FAIR.shared).waitFor(); });

    await step(leo, 'Leo opens Home again. Priya has 1 overdue task left and Tomas has none');
    await leo.reload();
    await check('Both numbers went down by one', async () => {
      await shows(leo, 'member', 'overdue', 1);
      await shows(leo, 'member', 'active', 4);
      return await number(leo, 'member2', 'overdue').count() === 0;
    });

    await step(leo, 'Leo presses the 1 to see what is left');
    await number(leo, 'member', 'overdue').click();
    await check('Only the poster is still late', async () => { await lists(leo, people.member.name, 1); await cards(leo).getByText(FAIR.late).waitFor(); });

    await step(leo, 'Leo goes back to Home and knows whom to ask about the poster');
    await leo.getByRole('link', { name: `Deft ${company.name}` }).click();
    await check('Priya is the only one with an overdue task', async () => { await shows(leo, 'member', 'overdue', 1); return await card(leo).getByRole('link', { name: /overdue$/ }).count() === 1; });
    await sleep(3_500); // The result stays in view.
  });

  // Who does not have it.
  const priya = await open('member');
  await priya.goto('/dashboard');
  await seen(priya, 'My work');
  await check('A member has no Team card on Home', async () => await card(priya).count() === 0);
  await photo(priya, 'Home of a member has no Team card', { whole: true });
  await priya.goto(`/tasks?view=my&person=${people.member2.id}`);
  await check('A member who has the address of another person’s list is told that it is not theirs', () => seen(priya, 'These tasks are not available to you'));
  await photo(priya, 'A member opens the list of another person');
  for (const who of ['member', 'guest']) {
    await check(`The API gives a ${who} neither the card nor another person’s list`, async () => await refused(teamOf(api, who), 403)
      && await refused(api(who, 'GET', `/api/tasks/my?person=${people.member2.id}`), 403) && refused(api(who, 'GET', `/api/tasks/table?mine=true&person=${people.member2.id}`), 403));
  }
  await check('The owner of another workspace cannot open the list of a person here', async () => await refused(api('outsider', 'GET', `/api/tasks/my?person=${people.member.id}`), 404)
    && (await teamOf(api, 'outsider')).people.length === 0);

  // A workspace with one person, and the same one after twenty others joined.
  const ruben = await open('outsider');
  await goHome(ruben, 'outsider');
  await check('A workspace with one person says that no one else is there', () => card(ruben).getByText('No one else is in this workspace yet.').waitFor());
  await photo(ruben, 'The Team card before anyone else is here');
  const made = await api('outsider', 'POST', '/api/projects', { name: 'Winter catalogue', prefix: 'WINT', color: '#7c3aed' });
  for (const [at, name] of MANY.entries()) {
    const email = `${name.split(' ')[0].toLowerCase()}@northgate.example`;
    const { invite_url } = await api('outsider', 'POST', '/api/members/invite', { email, role: 'member' });
    const token = new URLSearchParams(new URL(invite_url).hash.slice(1)).get('token');
    const joined = await fetch(`${API}/api/invites/accept`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, name, password: 'made-up-people-only-1' }) });
    if (!joined.ok) throw new Error(`${name} could not join: ${joined.status}`);
    const { user } = await joined.json();
    for (let n = 0; n < (at * 7) % 4; n += 1) {
      await api('outsider', 'POST', '/api/tasks', { project_id: made.id, title: `Page ${at * 4 + n + 1}`, status: 'todo', priority: 'p2', assignee_id: user.id, due_date: dayAfter(team.today, n * 3 - (at % 5)) });
    }
  }
  await goHome(ruben, 'outsider');
  await check('All twenty people are on the card', async () => await card(ruben).getByRole('rowheader').count() === MANY.length);
  await photo(ruben, 'The Team card with twenty people');
  await card(ruben).getByRole('rowheader').last().scrollIntoViewIfNeeded();
  await photo(ruben, 'The end of the long list');
  const pocket = await open('outsider', { phone: true, theme: 'dark' });
  await goHome(pocket, 'outsider');
  await card(pocket).scrollIntoViewIfNeeded();
  await photo(pocket, 'The Team card with twenty people');
}
