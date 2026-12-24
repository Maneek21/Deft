import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const title = 'Download your data';
export const hosted = false;

const PAGE = '/settings/your-data';
const CHANNEL = 'Budget talks';
const SECRET = 'The caterer asks for 4,200';
const LOCKED = 'Salary plan 2027';
const DIRECT = 'Shall we surprise Leo with a cake?';
/** How long a list stays, so that it can be read. */
const READ_MS = 4_000;
const COMMON = 'The hall is booked and the caterer said yes.';

export async function setup({ api, company, db, until }) {
  const { people } = company;
  const money = await api('admin', 'POST', '/api/spaces', { name: CHANNEL, type: 'private', user_ids: [people.member2.id] });
  await api('admin', 'POST', `/api/messages/${money.id}`, { content: `<p>${SECRET}</p>` });
  const drive = (answer) => answer.drive ?? answer;
  const closed = drive(await api('admin', 'POST', '/api/drives', { name: 'Payroll', kind: 'private' }));
  await api('admin', 'POST', '/api/documents', { drive_id: closed.id, title: LOCKED });
  const open = drive(await api('admin', 'POST', '/api/drives', { name: 'Fair papers', kind: 'open', default_role: 'edit' }));
  await api('admin', 'POST', '/api/documents', { drive_id: open.id, title: 'Plan for the day' });
  const direct = await api('member', 'POST', '/api/spaces', { name: 'dm', type: 'dm', user_ids: [people.member2.id] });
  await api('member', 'POST', `/api/messages/${direct.id}`, { content: `<p>${DIRECT}</p>` });
  // A long history, so that a file takes a few seconds to make and the steps on the way can be seen.
  const old = await api('owner', 'POST', '/api/spaces', { name: 'fair-2025', type: 'public', description: 'Last year' });
  await db(`INSERT INTO messages (id, org_id, space_id, user_id, content, created_at, updated_at)
    SELECT gen_random_uuid()::text, space.org_id, space.id, space.created_by, '<p>Note ' || n || ' from last year: stands, lights and tickets.</p>', now() - interval '300 days' + n * interval '1 minute', now() - interval '300 days' + n * interval '1 minute'
    FROM spaces space, generate_series(1, 40000) n WHERE space.id = $1`, [old.id]);
  await db('UPDATE space_members SET last_read_at = now() WHERE space_id = $1', [old.id]);
  await until(async () => (await api('member', 'GET', '/api/member-exports')).enabled, 'the page of downloads answers');
}

/** The zip, unpacked: its name, its files with their sizes, and where a text is. */
async function unpack(download) {
  const folder = mkdtempSync(path.join(tmpdir(), 'story-export-'));
  const zip = path.join(folder, download.suggestedFilename());
  await download.saveAs(zip);
  execFileSync('unzip', ['-q', zip, '-d', path.join(folder, 'files')]);
  const files = readdirSync(path.join(folder, 'files'), { recursive: true }).map(String).filter((name) => statSync(path.join(folder, 'files', name)).isFile()).sort()
    .map((name) => ({ name: name.slice(name.indexOf('/') + 1), size: statSync(path.join(folder, 'files', name)).size, text: readFileSync(path.join(folder, 'files', name), 'utf8') }));
  const size = statSync(zip).size;
  rmSync(folder, { recursive: true, force: true });
  return { name: download.suggestedFilename(), size, files, has: (text) => files.some((file) => file.text.includes(text) || file.name.includes(text)) };
}
const amount = (bytes) => (bytes >= 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);
const safe = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;');

/** A stand-in for the person's own computer: a window with a list. */
async function onTheComputer(page, heading, note, head, rows) {
  await page.goto('about:blank');
  await page.setContent(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>Files</title>
    <style>body{margin:0;font:16px/1.45 system-ui,'Liberation Sans',sans-serif;background:#e5e7eb;color:#111827}main{max-width:980px;margin:28px auto;background:#fff;border:1px solid #d1d5db;border-radius:10px;overflow:hidden}
    header{padding:14px 20px;border-bottom:1px solid #d1d5db}h1{font-size:19px;margin:0;overflow-wrap:anywhere}small{color:#4b5563}table{width:100%;border-collapse:collapse}td,th{padding:7px 20px;text-align:left;border-bottom:1px solid #eef0f2;overflow-wrap:anywhere}
    th{font-size:14px;color:#4b5563}td+td,th+th{white-space:nowrap}.no{color:#b91c1c;font-weight:600}.yes{color:#166534;font-weight:600}</style>
    <main><header><h1>${safe(heading)}</h1><small>${safe(note)}</small></header><table><tr>${head.map((text) => `<th>${safe(text)}</th>`).join('')}</tr>
    ${rows.map((row) => `<tr>${row.map((cell) => (typeof cell === 'boolean' ? `<td class="${cell ? 'yes' : 'no'}">${cell ? 'Found' : 'Not there'}</td>` : `<td>${safe(cell)}</td>`)).join('')}</tr>`).join('')}</table></main></html>`);
}

export async function run({ open, photo, video, step, check, seen, api, company, until, sleep }) {
  const at = '/api/member-exports';
  const mine = async (person) => (await api(person, 'GET', at)).export;
  const ready = (person) => until(async () => (await mine(person))?.status === 'ready', `the file of ${company.people[person].name} is ready`, 60_000);
  const refused = (status, person, method, address, body) => api(person, method, address, body).then(() => false, (error) => error.status === status);
  const status = (page, text) => page.getByRole('status').filter({ hasText: text }).waitFor({ timeout: 60_000 });
  const card = (page, name) => page.getByRole('region', { name });
  const show = (page, name) => card(page, name).evaluate((node) => node.scrollIntoView({ behavior: 'smooth', block: 'center' }));
  const save = async (page) => {
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download', exact: true }).click()]);
    return unpack(download);
  };
  let priyas;

  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('member2', screen);
    await page.goto(PAGE);
    await seen(page, 'What is not in it');
    await photo(page, 'Before the first file', { whole: true });
  }

  await video('Priya downloads what she can see', ['member'], async (priya) => {
    await priya.goto('/settings');
    await priya.getByRole('link', { name: 'Download your data' }).first().waitFor();

    await step(priya, 'Priya, a member, is in Settings and opens Download your data');
    await priya.getByRole('link', { name: 'Download your data' }).first().click();
    await check('The page opens', () => priya.getByRole('heading', { name: 'Download your data' }).waitFor());

    await step(priya, 'She reads what will be in the file');
    await show(priya, 'What is in it');
    await sleep(READ_MS / 2);
    await check('It says the file holds what she can see', () => seen(priya, /It holds what you could see/));

    await step(priya, 'And what will not be in it');
    await show(priya, 'What is not in it');
    await sleep(READ_MS / 2);
    await check('It names files and mail', async () => { await seen(priya, /The files themselves/); await seen(priya, 'Mail and mail attachments.'); });

    await step(priya, 'She presses Make my file. Leo asked just before her, so hers waits');
    await api('admin', 'POST', at);
    await priya.getByRole('button', { name: 'Make my file' }).click();
    await check('The page says Waiting', () => status(priya, 'Waiting'));

    await step(priya, 'When Leo’s is done, the server makes hers');
    await check('The page says that her file is being made', () => status(priya, 'Making your file'));

    await step(priya, 'She does not have to stay. She looks at her Notifications, under Updates');
    await priya.goto('/inbox');
    await priya.getByRole('tab', { name: /^Updates/ }).or(priya.getByRole('button', { name: /^Updates/ })).first().click();
    const notice = priya.getByText('Your data is ready to download').filter({ visible: true }).first();
    await check('A notice says her data is ready', () => notice.waitFor({ timeout: 60_000 }));

    await step(priya, 'She opens the notice');
    await notice.click();
    await check('It leads to her file', () => status(priya, 'Your file is ready'));

    await step(priya, 'She presses Download, and her browser saves the zip');
    priyas = await save(priya);
    await check('The page says the download has started', () => status(priya, 'The download has started'));
    await check('The whole zip arrived', async () => priyas.size === (await mine('member')).size_bytes);

    await step(priya, 'She opens the zip on her computer. These files are in it');
    // Pages to read first, then data; not the lists that are empty here.
    const top = priyas.files.filter((file) => file.size > 0 && /^(README\.html|conversations\/|documents\/|data\/(messages|tasks|projects|people|members|spaces|notes|drives|documents|events|files)\.|manifest\.json)/.test(file.name))
      .sort((a, b) => a.name.startsWith('data/') - b.name.startsWith('data/'));
    await onTheComputer(priya, priyas.name, `${amount(priyas.size)}, ${priyas.files.length} files. The main ones:`, ['File', 'Size'], top.slice(0, 17).map((file) => [file.name, amount(file.size)]));
    await sleep(READ_MS);
    await check('It has pages to read and data for a program', () => ['README.html', 'data/messages.jsonl', 'data/tasks.jsonl', 'manifest.json'].every((name) => priyas.files.some((file) => file.name === name)));

    await step(priya, 'She searches all files. What she cannot open in Deft is not there');
    await onTheComputer(priya, priyas.name, 'Search in all files', ['Looked for', 'Result'], [
      [`“${COMMON}” (in #general)`, priyas.has(COMMON)], [`“${DIRECT}” (her direct message to Tomas)`, priyas.has(DIRECT)], ['“Plan for the day” (a doc she can open)', priyas.has('Plan for the day')],
      [`“${CHANNEL}” (a private channel she is not in)`, priyas.has(CHANNEL)], [`“${SECRET}” (a message in that channel)`, priyas.has(SECRET)], [`“${LOCKED}” (a doc she cannot open)`, priyas.has(LOCKED)],
    ]);
    await sleep(READ_MS);
    await check('Her own messages and docs are in it', () => [COMMON, DIRECT, 'Plan for the day'].every(priyas.has));
    await check('The private channel and the doc she cannot open are not in it', () => ![CHANNEL, SECRET, LOCKED].some(priyas.has));
  });

  const file = await mine('member');
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('member', screen);
    await page.goto(PAGE);
    await status(page, 'Your file is ready');
    await photo(page, 'The file is ready');
  }
  await check('The owner cannot get Priya’s file', () => refused(404, 'owner', 'POST', `${at}/${file.id}/pass`));
  await check('Someone in another workspace cannot get it', () => refused(404, 'outsider', 'POST', `${at}/${file.id}/pass`));
  await check('A guest cannot ask for a file', () => refused(403, 'guest', 'POST', at));
  await check('A guest cannot read the page’s data', () => refused(403, 'guest', 'GET', at));
  await check('A member cannot turn the switch', () => refused(403, 'member', 'PUT', `${at}/setting`, { enabled: false }));

  await video('The owner gets only what she can see', ['owner'], async (nadia) => {
    await nadia.goto(PAGE);
    await nadia.getByRole('button', { name: 'Make my file' }).waitFor();

    await step(nadia, 'Nadia owns the workspace. For her too, the file holds only what she can see');
    await show(nadia, 'What is in it');
    await check('The page says so', () => seen(nadia, /not more, also for owners and admins/));

    await step(nadia, 'She asks for her file');
    await nadia.getByRole('button', { name: 'Make my file' }).click();
    await check('Her file is being made', () => status(nadia, /Making your file|Waiting/));

    await step(nadia, 'A few seconds later it is ready');
    await check('The page says so without a reload', () => status(nadia, 'Your file is ready'));

    await step(nadia, 'She downloads it');
    const nadias = await save(nadia);
    await check('The page says the download has started', () => status(nadia, 'The download has started'));

    await step(nadia, 'Next to Priya’s file: Nadia’s has no direct messages of others');
    await onTheComputer(nadia, 'Two files, the same search', 'Priya is a member, Nadia is the owner', ['Looked for', 'Priya’s file', 'Nadia’s file'], [
      [`“${COMMON}” (in #general)`, priyas.has(COMMON), nadias.has(COMMON)],
      [`“${DIRECT}” (Priya to Tomas, direct message)`, priyas.has(DIRECT), nadias.has(DIRECT)],
      [`“${SECRET}” (private channel of Leo and Tomas)`, priyas.has(SECRET), nadias.has(SECRET)],
      [`“${LOCKED}” (a doc only Leo can open)`, priyas.has(LOCKED), nadias.has(LOCKED)],
    ]);
    await sleep(READ_MS);
    await check('What everyone reads is in the owner’s file', () => nadias.has(COMMON));
    await check('The direct message between two others is not', () => !nadias.has(DIRECT) && priyas.has(DIRECT));
    await check('Nor are the private channel and the locked doc', () => ![CHANNEL, SECRET, LOCKED].some(nadias.has));

    await step(nadia, 'Back in Deft, she deletes her file from the server');
    await nadia.goto(PAGE);
    await nadia.getByRole('button', { name: 'Delete' }).click();
    await nadia.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
    await check('The page says she deleted it', () => seen(nadia, 'You deleted it.'));
    await check('She can ask again a day after the first time', () => seen(nadia, /You can ask once in 24 hours/));
  });

  await check('A second try within 24 hours is refused', () => refused(429, 'owner', 'POST', at));
  for (const screen of [{}, { phone: true, theme: 'dark' }]) {
    const page = await open('owner', screen);
    await page.goto(PAGE);
    await seen(page, /You can ask once in 24 hours/);
    await photo(page, 'A second try within 24 hours');
  }
  const storage = await open('owner');
  await storage.goto('/settings/storage');
  await seen(storage, 'Downloads of your data');
  await photo(storage, 'Storage names the files that are kept', { whole: true });
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('admin', screen);
    await page.goto('/settings/workspace');
    await page.getByRole('switch', { name: 'Download your data' }).scrollIntoViewIfNeeded();
    await photo(page, 'The switch in Settings, Workspace');
  }

  await api('member2', 'POST', at);
  await ready('member2');
  const tomass = await mine('member2');
  await video('The switch turns downloads off for everyone', ['owner', 'member2'], async (nadia, tomas) => {
    const control = nadia.getByRole('switch', { name: 'Download your data' });
    await nadia.goto('/settings/workspace');
    await tomas.goto(PAGE);
    await control.scrollIntoViewIfNeeded();
    await status(tomas, 'Your file is ready');

    await step(nadia, 'Nadia, on the left, has the switch. Tomas, on the right, has a file ready');
    await check('The switch is on', async () => await control.getAttribute('aria-checked') === 'true');

    await step(nadia, 'Nadia turns it off, and Deft says what that does');
    await control.click();
    await check('It asks first', () => nadia.getByRole('dialog').getByText(/deleted now/).waitFor());
    await sleep(READ_MS / 2);

    await step(nadia, 'She confirms');
    await nadia.getByRole('dialog').getByRole('button', { name: 'Turn off' }).click();
    await check('The switch is off', () => until(async () => await control.getAttribute('aria-checked') === 'false', 'the switch is off'));
    await check('Tomas’s file is gone from the server', () => refused(404, 'member2', 'POST', `${at}/${tomass.id}/pass`));

    await step(tomas, 'Tomas opens his page again. There is nothing to download');
    await tomas.reload();
    await check('The page says downloads are turned off', () => status(tomas, 'Downloads are turned off'));
    await sleep(READ_MS);
    await check('He cannot ask for a file', () => refused(403, 'member2', 'POST', at));
    await check('There is no button', async () => await tomas.getByRole('button', { name: /Make my file|^Download$/ }).count() === 0);

    await step(nadia, 'Later Nadia turns it on again');
    await control.click();
    await check('The switch is on', () => until(async () => await control.getAttribute('aria-checked') === 'true', 'the switch is on'));

    await step(tomas, 'Tomas looks again. The old file stays deleted, and he can make a new one tomorrow');
    await tomas.reload();
    await check('His file was deleted', () => status(tomas, 'Your file was deleted'));
    await check('The page says when he can ask again', () => seen(tomas, /You can ask once in 24 hours/));
    await sleep(READ_MS / 2);
  });

  await api('owner', 'PUT', `${at}/setting`, { enabled: false });
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('member2', screen);
    await page.goto(PAGE);
    await status(page, 'Downloads are turned off');
    await photo(page, 'The page with the switch off');
  }
  await api('owner', 'PUT', `${at}/setting`, { enabled: true });

  for (const screen of [{}, { phone: true }]) {
    const page = await open('guest', screen);
    await page.goto('/settings');
    await seen(page, 'Appearance');
    await check('A guest’s Settings do not list the page', async () => await page.getByRole('link', { name: 'Download your data' }).count() === 0);
    await photo(page, 'Settings of a guest, without the page');
  }
  const direct = await open('guest');
  await direct.goto(PAGE);
  await check('A guest who types the address gets nothing', () => seen(direct, 'Guests can’t download their data here.'));
  await photo(direct, 'A guest who types the address');
}
