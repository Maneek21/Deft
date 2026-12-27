export const title = 'Teams, groups, tags, people and agents in the settings, and the @ list';
export const hosted = false;
// Inviting an address that is invited already is refused on purpose.
export const expected = [/409 POST \/api\/members\/invite$/, /status of 409 \(Conflict\) \/api\/members\/invite/];

const ROBIN = 'robin@fernhill.example';
const ids = {};

export async function setup({ api, company }) {
  const { people } = company;
  ids.team = (await api('owner', 'POST', '/api/teams', { name: 'Press desk', description: 'Talks to the papers', lead_user_id: people.member.id })).id;
  // Made first, so that it is the first of the list for a search that finds a task and the group.
  await api('owner', 'POST', '/api/tasks', { project_id: company.project, title: 'Launch the ticket page', status: 'todo', priority: 'p2' });
  await api('owner', 'POST', '/api/groups', { name: 'Launch crew', handle: 'launch-crew', description: 'Everyone who opens the fair', member_ids: [people.admin.id, people.member.id] });
  await api('owner', 'POST', '/api/groups', { name: 'Lunch orderz', handle: 'lunch-orderz', member_ids: [people.owner.id, people.member2.id] });
  await api('owner', 'POST', '/api/groups', { name: 'Dor crew', handle: 'dor-crew', member_ids: [people.admin.id, people.member.id] });
  await api('owner', 'POST', '/api/tags', { name: 'Big Move' });
  await api('owner', 'POST', '/api/tags', { name: 'Paperwork' });
  await api('owner', 'POST', '/api/members/invite', { email: ROBIN, role: 'guest' });

  // Tomas was removed, is invited again, and signs in with the password he has.
  await api('owner', 'DELETE', `/api/members/${people.member2.id}`, {});
  await api('owner', 'POST', '/api/members/invite', { email: people.member2.email, role: 'member' });

  const agent = (body) => api('owner', 'POST', '/api/agent-employees', { role: 'custom', runtime_kind: 'custom_mcp', system_prompt: 'A made-up agent.', ...body });
  await agent({ name: 'Notice Board', expertise_description: 'Posts the daily notice', disabled_tools: ['deft:post-messages-only'], space_ids: [company.spaces.general] });
  const checker = await agent({ name: 'Release Checker', role: 'qa_engineer', trust_level: 'standard', space_ids: [] });
  await api('owner', 'POST', `/api/agent-employees/${checker.employee.id}/save-as-template`, { slug: 'release-checker', name: 'Release checker template', description: 'Checks every release before it goes out' });
}

export async function run({ open, photo, video, step, check, seen, api, company }) {
  /** A page that does not wait long for something that is not there. */
  const page = async (who, screen, address) => {
    const opened = await open(who, screen);
    opened.setDefaultTimeout(8_000);
    await opened.goto(address);
    return opened;
  };
  const room = `/chat?space=${company.spaces.launch}`;
  const box = (at) => at.locator('.deft-composer-editor').last();
  const list = (at) => at.getByRole('listbox', { name: /^Mention/ });
  const write = async (at, text) => { await box(at).click(); await at.keyboard.type(text, { delay: 60 }); };
  const clear = async (at) => { await at.keyboard.press('Escape'); await at.keyboard.press('Control+A'); await at.keyboard.press('Backspace'); };

  // A team is made private.
  const teams = await page('admin', {}, '/settings/teams');
  await seen(teams, 'Talks to the papers');
  await check('An open team can be made private, after a sentence about who still sees it', async () => {
    await teams.getByRole('button', { name: 'Edit team' }).click();
    await teams.getByLabel('Who can see it').selectOption('private');
    await teams.getByText('Only its members and the workspace’s owners and admins will still see this team.').waitFor();
  });
  await photo(teams, 'An open team is made private');
  await check('It is private once saved', async () => {
    await teams.getByRole('button', { name: 'Save', exact: true }).click();
    await teams.getByLabel('Who can see it').waitFor({ state: 'hidden' });
    await seen(teams, 'Talks to the papers');
    return (await api('owner', 'GET', `/api/teams/${ids.team}`)).team.visibility === 'private';
  });
  await photo(teams, 'The team is private');

  // A mention group is renamed.
  for (const [screen, was, will] of [[{}, ['Lunch orderz', 'lunch-orderz'], ['Lunch orders', 'lunch-orders']], [{ phone: true }, ['Dor crew', 'dor-crew'], ['Door crew', 'door-crew']]]) {
    const groups = await page('admin', screen, '/settings/groups');
    await seen(groups, `@${was[1]}`);
    await check('A mention group can get another name and handle', async () => {
      await groups.getByRole('button', { name: `Edit ${was[0]}` }).click();
      await groups.getByLabel('Name', { exact: true }).fill(will[0]);
      await groups.getByLabel('Handle', { exact: true }).fill(will[1]);
      await groups.getByText(`@${was[1]} will no longer notify this group.`).waitFor();
    });
    await photo(groups, 'A mention group is renamed');
    await check('The new name and handle are saved', async () => {
      await groups.getByRole('button', { name: 'Save', exact: true }).click();
      await groups.getByLabel('Handle', { exact: true }).waitFor({ state: 'hidden' });
      return (await api('owner', 'GET', '/api/groups')).some((group) => group.name === will[0] && group.handle === will[1]);
    });
  }

  // The @ list: a name with a space, and a group before a task.
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const chat = await page('admin', screen, room);
    await seen(chat, 'Thanks, reading it now.');
    await write(chat, '@Priya A');
    await check('The list goes on after a space', () => list(chat).getByRole('option', { name: 'Priya Anand' }).waitFor());
    await photo(chat, 'The @ list after a space');
    await clear(chat);
    await write(chat, '@launch');
    await check('The mention group stands first, before a task', async () => {
      await list(chat).getByRole('option').first().waitFor();
      return /@launch-crew/.test(await list(chat).locator('[aria-selected="true"]').innerText());
    });
    await photo(chat, 'A mention group in the @ list');
    await clear(chat);
  }

  // A tag of two words.
  const task = await page('admin', {}, `/tasks?task=${company.tasks['Print the posters']}`);
  await task.getByRole('button', { name: 'Tag', exact: true }).click();
  await task.getByLabel('Search or create tag').pressSequentially('Big Move', { delay: 60 });
  await check('A tag of two words is found by its words', () => task.getByRole('button', { name: '#big-move', exact: true }).waitFor());
  await photo(task, 'A tag of two words is found');

  // An address that is invited already.
  for (const screen of [{}, { phone: true }]) {
    const invite = await page('admin', screen, '/settings/members');
    await seen(invite, ROBIN);
    await invite.getByRole('button', { name: 'Invite', exact: true }).or(invite.getByRole('button', { name: 'Invite teammate' })).first().click();
    await invite.getByPlaceholder('name@company.com').fill(ROBIN);
    await invite.getByRole('button', { name: 'Generate' }).click();
    await invite.getByRole('alert').first().waitFor();
    await check('An invited address is called invited, and the invitation can be sent again', async () => {
      await invite.getByText('Already invited as a guest, and not here yet.').waitFor();
      await invite.getByRole('button', { name: 'Send the invitation again' }).waitFor();
    });
    await photo(invite, 'An address that is invited already');
  }

  // Someone who came back.
  const tomas = await page('member2', {}, '/chat');
  await seen(tomas, 'general');
  const people = await page('admin', {}, '/settings/members');
  await seen(people, company.people.member2.name);
  await people.getByRole('button', { name: new RegExp(company.people.member2.name) }).first().click();
  await check('Someone who came back is active, without an open invitation', async () => {
    const { members, invites } = await api('owner', 'GET', '/api/members/directory');
    const back = members.find((person) => person.id === company.people.member2.id);
    if (invites.some((row) => row.status === 'pending' && row.email === company.people.member2.email)) throw new Error('The invitation is still open');
    return back.lifecycle_status === 'active';
  });
  await photo(people, 'Someone who came back is active');

  // An agent that only posts.
  for (const screen of [{}, { theme: 'dark' }]) {
    const agents = await page('owner', screen, '/settings/agent-employees');
    await seen(agents, 'Notice Board');
    await check('The list says that the agent only posts messages', () => agents.getByText('Post messages only', { exact: true }).first().waitFor());
    await photo(agents, 'An agent that only posts messages');
  }

  // A saved template.
  const connect = await page('owner', {}, '/settings/agent-employees/create');
  await seen(connect, 'Setup notes');
  await check('A saved template can be chosen and fills in the form', async () => {
    await connect.getByLabel('Saved template').selectOption({ label: 'Release checker template' });
    if (await connect.getByLabel('Expertise (optional)').inputValue() !== 'Checks every release before it goes out') throw new Error('The expertise is not filled in');
    return await connect.getByLabel('Role', { exact: true }).inputValue() === 'qa_engineer';
  });
  await photo(connect, 'A saved template is chosen');

  await video('A name of two words and a mention group', ['admin', 'member'], async (leo, priya) => {
    for (const at of [leo, priya]) { at.setDefaultTimeout(8_000); await at.goto(room); await seen(at, 'Thanks, reading it now.'); }

    await step(leo, 'Leo, on the left, types @Priya and a space');
    await write(leo, '@Priya ');
    await check('The list is still open', () => list(leo).getByRole('option', { name: 'Priya Anand' }).waitFor());

    await step(leo, 'Leo types the first letters of the last name and presses Enter');
    await leo.keyboard.type('An', { delay: 120 });
    await list(leo).getByRole('option', { name: 'Priya Anand' }).waitFor();
    await leo.keyboard.press('Enter');
    await check('The name is in the message, which is not sent yet', async () => { await box(leo).getByText('Priya Anand').waitFor(); await list(leo).waitFor({ state: 'hidden' }); });

    await step(leo, 'Leo looks for the mention group with @launch');
    await leo.keyboard.type('please tell @launch', { delay: 60 });
    await check('The group stands first', async () => { await list(leo).getByRole('option').first().waitFor(); return /@launch-crew/.test(await list(leo).locator('[aria-selected="true"]').innerText()); });

    await step(leo, 'Enter puts the group in');
    await leo.keyboard.press('Enter');
    await check('The handle of the group is in the message', () => box(leo).getByText(/@launch-crew/).waitFor());

    await step(leo, 'Leo writes the rest. Nothing fits, so the list stays closed');
    await leo.keyboard.type('that the doors open at nine', { delay: 60 });
    await check('There is no list', () => list(leo).waitFor({ state: 'hidden' }));

    await step(leo, 'Enter sends the message, and Priya sees it');
    await leo.keyboard.press('Enter');
    await check('The message is with Priya', () => seen(priya, /that the doors open at nine/));
    // Long enough to read the sent message on both sides.
    await priya.waitForTimeout(4_000);
  });
}
