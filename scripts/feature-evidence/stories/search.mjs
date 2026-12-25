import { API, Session } from '../lib.mjs';

export const title = 'Find a file or a message with search';
export const hosted = false;

const DAY = 86_400_000;
// Long enough to read a short list.
const LOOK_MS = 1_500;
const PLAN = 'Fair_floor-plan-east.csv';
const PHOTOS = 'Stage photo list.csv';
const BUDGET = 'Stage costs.csv';
const SECRET = 'The stage costs 900. Let us keep that in this space.';
const OPENED = 'All forty lanterns fit on two lines above the entrance.';
const ids = {};

// Who, where, how many days ago, what. Nine about lanterns: five by Leo, three of those in launch, two of those this week.
// Three about the stage: two in launch, where the guest is, and one in design, where the guest is not.
const MESSAGES = [
  ['admin', 'launch', 12, 'The lantern supplier can deliver on a Friday.'],
  ['admin', 'design', 10, 'The lantern sketch needs a darker green.'],
  ['member2', 'general', 9, 'Which cable do the lanterns need?'],
  ['owner', 'design', 6, 'I like the round lantern best.'],
  ['admin', 'general', 5, 'Please keep the lantern boxes out of the hall.'],
  ['admin', 'launch', 4, OPENED],
  ['guest', 'launch', 3, 'I will photograph the lanterns at dusk.'],
  ['member', 'launch', 2, 'The lantern poster is with the printer.'],
  ['admin', 'launch', 1, 'The lantern crew starts at eight.'],
  ['member2', 'launch', 3, 'The stage is ready on Friday evening.'],
  ['guest', 'launch', 2, 'I will stand on the left of the stage.'],
  ['owner', 'design', 1, SECRET],
];

export async function setup({ api, clock, company }) {
  const { spaces, people } = company;
  for (const [who, space, days, text] of MESSAGES) {
    const { id } = await api(who, 'POST', `/api/messages/${spaces[space]}`, { content: `<p>${text}</p>` });
    ids[text] = id;
    await clock.back('messages', id, 'created_at', { days });
  }

  // A file is sent as it is, with its name in a header, so this goes past api().
  const priya = await new Session(people.member).login();
  const upload = async (name, drive, folder, lines) => {
    const body = lines.join('\n');
    const answer = await fetch(`${API}/api/drive-files?drive_id=${drive}&folder_id=${folder}`, {
      method: 'POST', body,
      headers: { authorization: `Bearer ${priya.access}`, 'content-type': 'text/csv', 'content-length': String(body.length), 'x-deft-file-name': encodeURIComponent(name) },
    });
    if (!answer.ok) throw new Error(`The file ${name} was not taken: ${answer.status} ${await answer.text()}`);
    ids[name] = (await answer.json()).file.id;
  };
  const folder = async (drive, name) => (await api('member', 'POST', '/api/doc-folders', { drive_id: drive, name })).folder.id;
  const { drive } = await api('member', 'POST', '/api/drives', { name: 'Autumn fair', kind: 'open' });
  await upload(PLAN, drive.id, await folder(drive.id, 'Hall'), ['Stand,Who,Metres', 'E1,Bakery,4', 'E2,Print workshop,6', 'E3,Bicycle repair,5', 'E4,Lantern makers,6', 'E5,Honey and jam,3']);
  const closed = (await api('member', 'POST', '/api/drives', { name: 'Money', kind: 'private' })).drive;
  await upload(BUDGET, closed.id, await folder(closed.id, 'Plans'), ['Item,Cost', 'Stage,900', 'Cables,120']);
  // The folder of the launch space: everyone in that space may open what is in it, the guest too.
  const shared = await folder(drive.id, 'Photos');
  await api('member', 'POST', `/api/spaces/${spaces.launch}/folder-link`, { role: 'view', folder_id: shared });
  await upload(PHOTOS, drive.id, shared, ['Picture,When', 'The band,Noon', 'The whole stage,Dusk']);
}

const field = (page) => page.getByPlaceholder('Search anything...');
const rows = (page) => page.locator('[data-index]');
const filter = (page, name) => page.getByRole('button', { name: `Filter messages: ${name}` });
const isSet = (page, name) => page.getByRole('button', { name: `Remove filter ${name}` }).waitFor();
const choice = (page, name) => page.getByRole('option', { name });

export async function run({ open, photo, video, step, check, seen, api, company, until, expect, sleep }) {
  const { spaces, people } = company;
  /** Exactly these many rows, and the search is over. */
  const listed = (page, count) => expect(rows(page)).toHaveCount(count, { timeout: 15_000 });
  const type = (page, text) => field(page).pressSequentially(text, { delay: 90 });

  await video('Priya finds a file by its name, then one message among many', ['member'], async (priya) => {
    await priya.goto('/dashboard');
    await seen(priya, 'Priya');

    await step(priya, 'Priya presses Ctrl+K, and search opens');
    await priya.keyboard.press('Control+k');
    await check('The keyboard is in the search box', () => expect(field(priya)).toBeFocused());

    await step(priya, 'She types a part of a file’s name');
    await type(priya, 'floor plan');
    await check('The file is listed with its drive and folder', async () => { await seen(priya, PLAN); await seen(priya, 'Autumn fair · Hall'); });

    await step(priya, 'She goes down to the file and presses Enter. The file opens');
    const at = Number(await rows(priya).filter({ hasText: PLAN }).getAttribute('data-index'));
    for (let n = 0; n < at; n += 1) await priya.keyboard.press('ArrowDown');
    await priya.keyboard.press('Enter');
    await check('The page of the file shows what is in it', async () => { await priya.getByRole('heading', { name: PLAN }).waitFor(); await seen(priya, 'Bicycle repair'); });

    await step(priya, 'Now she looks for a message about the lanterns. Nine messages have the word');
    await priya.keyboard.press('Control+k');
    await type(priya, 'lantern');
    await check('Nine messages are listed', () => listed(priya, 9));

    await step(priya, 'Leo wrote it, so she chooses From and then Leo');
    await filter(priya, 'From').click();
    await type(priya, 'le');
    await choice(priya, /Leo Marchetti/).waitFor();
    await sleep(LOOK_MS);
    await choice(priya, /Leo Marchetti/).click();
    await check('Only the five messages Leo wrote are left', async () => { await isSet(priya, 'From: Leo Marchetti'); await listed(priya, 5); });

    await step(priya, 'It was in the launch space, so she chooses In and then launch');
    await filter(priya, 'In').click();
    await choice(priya, /launch/).waitFor();
    await sleep(LOOK_MS);
    await choice(priya, /launch/).click();
    await check('Three messages are left', async () => { await isSet(priya, 'In: launch'); await listed(priya, 3); });

    await step(priya, 'It was this week: After, 7 days ago');
    await filter(priya, 'After').click();
    await sleep(LOOK_MS);
    await choice(priya, /7 days ago/).click();
    // Away from the list: a row under the mouse is the selected one.
    await priya.mouse.move(1100, 700);
    await check('Two messages are left', async () => { await isSet(priya, 'After'); await listed(priya, 2); });

    await step(priya, 'At the start of the box, Backspace takes the date away again');
    await priya.keyboard.press('Home');
    await priya.keyboard.press('Backspace');
    await check('Three messages again, and the word is still there', async () => { await filter(priya, 'After').waitFor(); await listed(priya, 3); await expect(field(priya)).toHaveValue(/^lantern ?$/); });

    await step(priya, 'She goes down to the second message and presses Enter');
    await priya.keyboard.press('ArrowDown');
    await priya.keyboard.press('Enter');
    await check('The launch space opens at this message', async () => { await field(priya).waitFor({ state: 'hidden' }); await until(() => priya.url().includes(ids[OPENED]), 'the address of this message'); await seen(priya, OPENED); });
  });

  await video('A guest gets only what they may open', ['member', 'guest'], async (priya, hana) => {
    for (const page of [priya, hana]) { await page.goto(`/chat?space=${spaces.launch}`); await seen(page, 'The lantern crew starts at eight.'); }

    await step(priya, 'Priya, on the left, is a member. She searches for stage');
    await priya.keyboard.press('Control+k');
    await type(priya, 'stage');
    await check('Priya gets three messages and two files, the costs too', async () => { await listed(priya, 5); await rows(priya).filter({ hasText: BUDGET }).waitFor(); await rows(priya).filter({ hasText: SECRET }).waitFor(); });

    await step(hana, 'Hana, on the right, is a guest in the launch space. She searches for the same word');
    await hana.keyboard.press('Control+k');
    await type(hana, 'stage');
    await check('Hana gets the two messages of launch and the file shared there', async () => { await listed(hana, 3); await rows(hana).filter({ hasText: PHOTOS }).waitFor(); });
    await check('No costs on her list', async () => await rows(hana).filter({ hasText: /cost/i }).count() === 0);
    await sleep(LOOK_MS);

    await step(priya, 'Both choose In. Priya is offered every space she can read');
    await filter(priya, 'In').click();
    await check('Three spaces for Priya', () => expect(priya.getByRole('listbox', { name: 'Spaces' }).getByRole('option')).toHaveCount(3));
    await sleep(LOOK_MS);

    await step(hana, 'Hana is offered only launch, and chooses it');
    await filter(hana, 'In').click();
    await check('One space for Hana', () => expect(hana.getByRole('listbox', { name: 'Spaces' }).getByRole('option')).toHaveCount(1));
    await sleep(LOOK_MS);
    await choice(hana, /launch/).click();
    await check('Her two messages are listed', async () => { await isSet(hana, 'In: launch'); await listed(hana, 2); });

    await step(hana, 'She takes the filter away and searches for costs. She finds nothing');
    await hana.getByRole('button', { name: 'Remove filter In: launch' }).click();
    await field(hana).selectText();
    await type(hana, 'costs');
    await check('Nothing is listed for Hana', async () => { await seen(hana, 'App records are not included'); await listed(hana, 0); });
    await sleep(LOOK_MS);

    await step(hana, 'She searches for stage again and opens the file she may see');
    await field(hana).selectText();
    await type(hana, 'stage');
    await rows(hana).filter({ hasText: PHOTOS }).click();
    await check('The file opens for the guest', async () => { await hana.getByRole('heading', { name: PHOTOS }).waitFor(); await seen(hana, 'The whole stage'); });
  });

  // The API itself refuses, whatever a page shows.
  const words = (answer) => JSON.stringify(answer);
  await check('The API gives a guest neither the closed file nor the closed message', async () => {
    const answer = await api('guest', 'GET', '/api/search?q=stage');
    return answer.files.length === 1 && answer.files[0].name === PHOTOS && answer.messages.length === 2 && !/cost/i.test(words(answer));
  });
  await check('A guest who asks for the design space by its id gets nothing', async () => (await api('guest', 'GET', `/api/search?q=stage&space_id=${spaces.design}`)).messages.length === 0);
  await check('A guest cannot open the closed file by its address', () => api('guest', 'GET', `/api/drive-files/${ids[BUDGET]}`).then(() => false, (error) => error.status === 404));
  await check('Another member, not in the closed drive, does not find its file', async () => !words((await api('member2', 'GET', '/api/search?q=stage')).files).includes(BUDGET));
  await check('Someone in another workspace finds nothing, with or without a filter', async () => {
    const all = await api('outsider', 'GET', '/api/search?q=stage');
    const leo = await api('outsider', 'GET', `/api/search?q=lantern&author_id=${people.admin.id}`);
    return !all.files.length && !all.messages.length && !leo.messages.length;
  });

  const day = new Date(Date.now() - 7 * DAY).toISOString().slice(0, 10);
  const search = async (page, text) => {
    await page.goto(`/chat?space=${spaces.launch}`);
    await seen(page, 'The lantern crew starts at eight.');
    await page.getByRole('button', { name: /^Search/ }).filter({ visible: true }).first().click();
    await field(page).fill(text);
  };
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('member', screen);
    await search(page, 'floor plan');
    await seen(page, PLAN);
    await photo(page, 'A file found by a part of its name');
    await field(page).fill('lantern in:');
    await choice(page, /launch/).waitFor();
    await photo(page, 'The spaces to choose from');
    await field(page).fill(`lantern from:leo in:launch after:${day} `);
    await isSet(page, 'In: launch');
    await listed(page, 2);
    await photo(page, 'Three filters and the two messages that fit');
    await page.getByRole('button', { name: 'Remove filter After' }).click();
    await field(page).fill('umbrella');
    await seen(page, 'No messages match.');
    await photo(page, 'Nothing matches');
  }
  for (const [person, name, count] of [['member', 'The word stage for a member', 5], ['guest', 'The same word for a guest', 3]]) {
    const page = await open(person);
    await search(page, 'stage');
    await listed(page, count);
    await photo(page, name);
  }
}
