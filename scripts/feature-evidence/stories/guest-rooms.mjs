import { API } from '../lib.mjs';

export const title = 'What a guest sees, and what happens when someone leaves a room';
export const hosted = false;
// Hana asks for a label by a number that is not hers, on purpose.
export const expected = [/^404 /, /^403 /, /^console: Failed to load resource: .*40[34]/];

const PHOTOS = 'Take photos of the hall';
const CHOOSE = 'Choose ten photos';
const SHARED = 'Agree on the photo prices';
const NOTES = 'Photo day';
const HOLD = 2200;
const LONG = 5000;
const put = {};

/** One tool call of the made-up agent, over the address a real one uses. */
async function tool(name, args) {
  const response = await fetch(`${API}/api/mcp/v1`, {
    method: 'POST', headers: { authorization: `Bearer ${put.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const answer = await response.json();
  const text = answer?.result?.content?.[0]?.text ?? JSON.stringify(answer);
  if (!answer?.result || answer.result.isError) throw new Error(`${name}: ${text.slice(0, 300)}`);
  return text;
}

export async function setup({ api, company, db }) {
  const { owner, admin, member, guest } = company.people;
  // The fair is the project of #launch, where Hana is. The books are a project of the owner's and Leo's own room.
  await db('INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)', [company.project, company.spaces.launch]);
  const books = await api('owner', 'POST', '/api/spaces', { name: 'books', type: 'private', description: 'Money of the studio' });
  // Whoever is there already, as an agent for the whole workspace is, stays.
  const join = (room, user_id) => api('owner', 'POST', `/api/spaces/${room}/members`, { user_id }).catch((error) => { if (error.status !== 409) throw error; });
  await join(books.id, admin.id);
  const money = await api('owner', 'POST', '/api/projects', { name: 'Studio books', prefix: 'BOOK', color: '#7c3aed' });
  await db('INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)', [money.id, books.id]);

  const task = async (as, project_id, title, more = {}) => (await api(as, 'POST', '/api/tasks', { project_id, title, status: 'todo', priority: 'p2', ...more })).id;
  put.photos = await task('owner', company.project, PHOTOS, { assignee_id: guest.id });
  put.choose = await task('guest', company.project, CHOOSE, { assignee_id: member.id });
  put.shared = await task('owner', company.project, SHARED, { assignee_id: owner.id, metadata: { visibility: 'restricted', visible_user_ids: [guest.id] } });
  put.rent = await task('owner', money.id, 'Pay the rent', { assignee_id: admin.id });

  for (const [name, color, on] of [['Photos', '#0f766e', put.photos], ['Print', '#b45309', company.tasks['Print the posters']], ['Rent', '#7c3aed', put.rent]]) {
    const label = await api('owner', 'POST', '/api/tasks/labels', { name, color });
    await api('owner', 'POST', `/api/tasks/${on}/labels`, { label_id: label.id });
    put[name] = label.id;
  }
  await api('owner', 'POST', '/api/groups', { name: 'Fair crew', handle: 'fair-crew', member_ids: [member.id, guest.id] });
  await api('owner', 'POST', '/api/groups', { name: 'Bookkeeping', handle: 'bookkeeping', member_ids: [owner.id, admin.id] });

  // An agent employee that may change documents by itself, and a doc that Hana can open.
  const made = await api('owner', 'POST', '/api/agent-employees', { name: 'Rita', role: 'custom', job_title: 'Studio assistant', runtime_kind: 'custom_mcp', system_prompt: 'Helps the studio.',
    trust_level: 'autonomous', access_preset: 'workspace',
    // "Can read" and "Can edit workspace documents", as on the page of the agent.
    mcp_resource_scopes: ['read:workspace', 'write:workspace'] });
  put.key = made.api_key;
  put.rita = made.user_id;
  await join(company.spaces.launch, made.user_id);
  // An agent asked in a room reads what everyone there may open, so Priya asks in a room of hers with Rita alone.
  put.desk = (await api('member', 'POST', '/api/spaces', { name: 'desk', type: 'private', description: 'Priya and Rita' })).id;
  await api('member', 'POST', `/api/spaces/${put.desk}/members`, { user_id: made.user_id }).catch((error) => { if (error.status !== 409) throw error; });
  // On "Conservative", as a workspace starts, agents only ever suggest.
  await api('owner', 'PATCH', '/api/agent/settings', { trust_level: 'standard' });
  await api('member', 'PATCH', '/api/document-settings', { agent_edit_mode: 'direct' });
  for (const [name, people] of [['With Hana', [guest.id]], ['Priya only', []]]) {
    const { drive } = await api('member', 'POST', '/api/drives', { name, kind: 'private' });
    for (const id of [...people, made.user_id]) await api('member', 'POST', `/api/drives/${drive.id}/members`, { principal_type: 'user', principal_id: id, role: 'edit' });
    const { document } = await api('member', 'POST', '/api/documents', { drive_id: drive.id, title: people.length ? NOTES : 'My own list' });
    put[name] = document.id;
  }
}

export async function run({ open, photo, video, step, check, seen, until, sleep, api, company }) {
  const { member, member2, guest } = company.people;
  const launch = `/chat?space=${company.spaces.launch}`;
  const refused = (call) => call.then(() => false, (error) => [403, 404].includes(error.status));
  const members = (page) => page.getByRole('dialog', { name: 'Members' });
  const question = (page, name) => page.getByRole('dialog', { name });
  const named = (page) => question(page, 'Remove Hana Mori').getByRole('list', { name: 'Tasks that name Hana Mori' }).getByRole('listitem');
  const askRemove = async (page) => {
    await page.getByRole('button', { name: 'More', exact: true }).first().waitFor({ timeout: 1 }).catch(() => {});
    const count = page.getByTitle('View members');
    if (await count.isVisible().catch(() => false)) await count.click();
    else {
      await page.locator('header, [data-chat-header]').getByRole('button', { name: /more|options/i }).first().click();
      await page.getByRole('menuitem', { name: /^Members/ }).click();
    }
    await members(page).getByText(guest.name).waitFor();
    await members(page).getByRole('button', { name: `Remove ${guest.name}` }).click();
    await question(page, `Remove ${guest.name}`).waitFor();
    await named(page).first().waitFor();
  };
  const taskPanel = (page) => page.getByRole('region', { name: 'Task', exact: true });
  const labels = async (page) => {
    // On a phone the labels are below "More details".
    const more = taskPanel(page).getByRole('button', { name: 'More details' });
    if (await more.isVisible()) await more.click();
    await taskPanel(page).getByRole('button', { name: 'Label', exact: true }).click();
    const list = page.getByRole('dialog', { name: 'Labels' });
    await list.getByRole('button', { name: 'Print' }).waitFor();
    return list;
  };
  const openSettings = async (page, name) => {
    await page.goto('/settings/members');
    await page.getByRole('button', { name: new RegExp(name) }).first().click();
    await page.getByRole('heading', { name, exact: true }).waitFor();
  };
  const askGuest = async (page) => {
    await page.getByRole('button', { name: 'Member', exact: true }).last().click();
    await page.getByRole('button', { name: 'Guest', exact: true }).last().click();
    await question(page, `Make ${member2.name} a guest?`).waitFor();
  };

  // 1. What a guest finds.
  await video('Hana, a guest, finds only the labels and groups of her own rooms', ['guest', 'owner'], async (hana, nadia) => {
    await hana.goto(`/tasks?task=${put.photos}`);
    await nadia.goto(`/tasks?task=${put.photos}`);
    for (const page of [hana, nadia]) await taskPanel(page).getByRole('heading', { name: PHOTOS, exact: true }).waitFor();
    await step(hana, 'Hana, on the left, adds a label to her task');
    const hers = await labels(hana);
    await check('She is offered "Print", which is on a task of her room', () => hers.getByRole('button', { name: 'Print' }).waitFor());
    await check('She is not offered "Rent", which is on a task of another room', async () => await hers.getByText('Rent', { exact: true }).count() === 0);
    await sleep(HOLD);
    await step(nadia, 'Nadia, the owner, sees all of them');
    const all = await labels(nadia);
    await check('"Print" and "Rent"', async () => { await all.getByRole('button', { name: 'Rent' }).waitFor(); await all.getByRole('button', { name: 'Print' }).waitFor(); });
    await sleep(HOLD);
    for (const page of [hana, nadia]) { await page.keyboard.press('Escape'); await page.goto(launch); await seen(page, 'I can take photos from ten.'); }
    await step(hana, 'In the room, Hana types an @');
    const type = async (page, text) => { await page.locator('.deft-composer-editor').filter({ visible: true }).last().click(); await page.keyboard.type(text, { delay: 90 }); };
    await type(hana, '@fair');
    await check('The group she is in comes up', () => seen(hana, 'Fair crew'));
    await sleep(HOLD);
    for (let n = 0; n < 5; n += 1) await hana.keyboard.press('Backspace');
    await type(hana, '@book');
    await sleep(HOLD);
    await check('A group of other people does not', async () => await hana.getByText('Bookkeeping').count() === 0);
    await step(nadia, 'Nadia finds it');
    await type(nadia, '@book');
    await check('The group comes up for her', () => seen(nadia, 'Bookkeeping'));
    await sleep(HOLD);
  });
  await check('A label of another room cannot be put on a task by its number either', () => refused(api('guest', 'POST', `/api/tasks/${put.photos}/labels`, { label_id: put.Rent })));

  // 2. The agent.
  await video('An agent suggests in a doc that a guest can open', ['member', 'guest'], async (priya, hana) => {
    await priya.goto(`/chat?space=${put.desk}`);
    await seen(priya, 'Priya and Rita');
    await hana.goto(`/d/${put['With Hana']}`);
    await seen(hana, NOTES);
    await step(priya, 'Priya, on the left, asked Rita, an agent, to write into the doc. Priya lets agents write straight into her docs');
    await api('member', 'POST', `/api/messages/${put.desk}`, { content: `<p><@${put.rita}|Rita> please add "Doors open at ten" to Photo day and to my own list.</p>` });
    await check('The question is in the room', () => seen(priya, 'please add'));
    let item;
    await until(async () => { item = JSON.parse(await tool('fetch_unread', {})).pending_actions?.[0]; return Boolean(item); }, 'the agent has the question');
    const landed = {};
    for (const where of ['With Hana', 'Priya only']) {
      await tool('document_get', { document_id: put[where] });
      landed[where] = await tool('document_edit', { document_id: put[where], work_item_id: item.id, summary: 'Add the opening time', ops: [{ op: 'append', markdown: 'Doors open at ten.' }] });
    }
    await sleep(LONG * 0.8);
    await step(priya, 'In her own doc the words are there at once');
    await priya.goto(`/d/${put['Priya only']}`);
    await check('Rita wrote them', () => seen(priya, 'Doors open at ten.'));
    await sleep(LONG * 0.8);
    await step(priya, 'In the doc with Hana they wait for Priya');
    await priya.goto(`/d/${put['With Hana']}`);
    await check('Rita has a suggested change for her', () => seen(priya, /Rita has \d+ suggested change/));
    await check('Hana does not see the words yet', async () => await hana.getByText('Doors open at ten.').count() === 0);
    await check('The agent is told that it waits', () => /suggest/.test(landed['With Hana']) && /direct/.test(landed['Priya only']));
    await sleep(LONG * 0.8);
    await step(priya, 'Priya looks at it and accepts');
    await priya.getByRole('button', { name: 'Review changes' }).click();
    await priya.getByRole('button', { name: /^Accept/ }).first().click();
    await check('Now Hana reads them too', () => seen(hana, 'Doors open at ten.'));
    await sleep(LONG * 0.8);
  });

  // 3. Photos of both questions, before anybody leaves.
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('owner', screen);
    await page.goto(launch);
    await seen(page, 'I can take photos from ten.');
    await askRemove(page);
    await check('The question names three tasks', async () => await named(page).count() === 3);
    await photo(page, 'Taking a guest out of a room');
    await openSettings(page, member2.name);
    await askGuest(page);
    await check('The question names the room they leave', () => seen(page, 'They leave #general and see only the rooms they are in.'));
    await photo(page, 'Making a member a guest');
    const hers = await open('guest', screen);
    await hers.goto(`/tasks?task=${put.photos}`);
    await taskPanel(hers).getByRole('heading', { name: PHOTOS, exact: true }).waitFor();
    await labels(hers);
    await photo(hers, 'The labels a guest is offered');
  }

  // 4. Hana leaves the room.
  await video('Nadia takes Hana out of a room and sees what still names her', ['owner', 'guest'], async (nadia, hana) => {
    for (const page of [nadia, hana]) { await page.goto(launch); await seen(page, 'I can take photos from ten.'); }
    await step(nadia, 'Nadia, on the left, takes Hana out of #launch');
    await askRemove(nadia);
    await check('The question lists the three tasks Hana goes on seeing, and why', async () => {
      const texts = await named(nadia).allInnerTexts();
      return texts.length === 3 && [PHOTOS, CHOOSE, SHARED].every((title) => texts.some((text) => text.includes(title))) && /assigned/.test(texts.join()) && /created/.test(texts.join()) && /viewer/.test(texts.join());
    });
    await sleep(LONG * 1.5);
    await step(nadia, 'She takes her out');
    await question(nadia, `Remove ${guest.name}`).getByRole('button', { name: 'Remove' }).click();
    await check('The room is gone from Hana’s screen', () => until(async () => await hana.getByText('I can take photos from ten.').count() === 0, 'the room closes'));
    await sleep(LONG);
    await step(hana, 'Hana still opens her own task, as the question said');
    await hana.goto(`/tasks?task=${put.photos}`);
    await check('It is there', () => taskPanel(hana).getByRole('heading', { name: PHOTOS, exact: true }).waitFor());
    await sleep(LONG);
  });

  // 5. Tomas becomes a guest.
  await video('Tomas becomes a guest and leaves #general', ['owner', 'member2'], async (nadia, tomas) => {
    await tomas.goto(`/chat?space=${company.spaces.general}`);
    await seen(tomas, 'I will bring the big screen.');
    await openSettings(nadia, member2.name);
    await step(nadia, 'Tomas, on the right, reads #general. Nadia makes him a guest');
    await askGuest(nadia);
    await check('The question says what changes', () => seen(nadia, 'They leave #general and see only the rooms they are in.'));
    await sleep(LONG * 1.5);
    await step(nadia, 'She says yes');
    await question(nadia, `Make ${member2.name} a guest?`).getByRole('button').filter({ hasNotText: /cancel/i }).last().click();
    await check('#general is gone for Tomas', async () => {
      await until(async () => await tomas.getByText('I will bring the big screen.').count() === 0, 'the room closes');
      return refused(api('member2', 'GET', `/api/messages/${company.spaces.general}`));
    });
    await sleep(LONG);
    await step(tomas, 'His other rooms stay');
    await tomas.goto(launch);
    await check('He reads #launch', () => seen(tomas, 'Thanks, reading it now.'));
    await sleep(LONG);
  });
  await check('Priya is still in #general', () => api('member', 'GET', `/api/messages/${company.spaces.general}`).then(() => Boolean(member.id)));
}
