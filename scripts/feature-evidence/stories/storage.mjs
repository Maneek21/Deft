// Settings, Storage in a hosted workspace. The uploads folder is a link to a folder in /dev/shm, so it is on a small disk
// that nothing else fills, as a hosted workspace's own disk is. The limit is set so that 480 MB can be used on it.
import { closeSync, existsSync, mkdtempSync, openSync, rmSync, statfsSync, symlinkSync, truncateSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { option } from '../lib.mjs';

export const title = 'See what takes the storage, and make room';
export const hosted = true;

const MB = 1024 ** 2;
const SPACE_MB = 480;
if (!existsSync('/dev/shm')) throw new Error('This story needs /dev/shm (Linux)');
const shm = statfsSync('/dev/shm');
const freeMb = Math.floor((shm.blocks - shm.bfree + shm.bavail) * shm.bsize / MB) - SPACE_MB;
if (freeMb < SPACE_MB) throw new Error('/dev/shm is too small for this story');
export const settings = { DEFT_HOSTED_LIMIT_STORAGE_FREE_MB: String(freeMb) };

const disk = mkdtempSync('/dev/shm/deft-story-');
const desk = mkdtempSync(path.join(tmpdir(), 'deft-story-'));
process.on('exit', () => { for (const folder of [disk, desk]) rmSync(folder, { recursive: true, force: true }); });

/** A file on the desk of whoever uploads it, with this many MB in it. */
function made(name, mb) {
  const file = path.join(desk, name);
  const open = openSync(file, 'w');
  writeSync(open, name.endsWith('.pdf') ? '%PDF-1.7\n' : 'PK\u0003\u0004');
  const block = randomBytes(MB);
  for (let n = 0; n < mb; n += 1) writeSync(open, block);
  closeSync(open);
  truncateSync(file, mb * MB);
  return file;
}

const row = (page, name) => page.getByRole('treegrid').getByText(name).first();
const pointAt = (page, label) => page.locator('dt', { hasText: new RegExp(`^${label}`) }).hover({ position: { x: 60, y: 10 } });
const inKinds = (page, label) => page.locator('dl > div').filter({ has: page.locator('dt', { hasText: new RegExp(`^${label}`) }) }).locator('dd');
const mbOf = (text) => { const [, value, unit] = /([\d.]+) (MB|GB)/.exec(text); return Number(value) * (unit === 'GB' ? 1024 : 1); };
const kind = async (page, label) => mbOf(await inKinds(page, label).innerText());
const used = async (page) => mbOf(await page.getByLabel('Storage use').locator('p', { hasText: 'used' }).first().innerText());

async function upload(page, ...files) {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Upload files' }).click()]);
  await chooser.setFiles(files);
  for (const file of files) await row(page, path.basename(file)).waitFor({ timeout: 30_000 });
}
async function toTrash(page, name) {
  await page.getByRole('button', { name: `Actions for ${name}` }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
  await row(page, name).waitFor({ state: 'detached' });
}
async function openStorage(page) {
  await page.goto('/settings');
  await page.getByRole('link', { name: 'Storage', exact: true }).click();
  await page.getByRole('meter').waitFor();
}

let drive;
let film;
let photos;

export async function setup({ open, api, company }) {
  const uploads = path.join(path.resolve(option('app')), 'apps/api/uploads');
  rmSync(uploads, { recursive: true, force: true });
  symlinkSync(disk, uploads);
  const { drives } = await api('admin', 'GET', '/api/drives');
  drive = `/drive/${drives.find((one) => one.kind === 'open').id}`;

  const leo = await open('admin');
  await leo.goto(drive);
  await upload(leo, made('Hall film.zip', 46), made('Photos of last year.zip', 48));
  await upload(leo, made('Poster print files.zip', 40), made('Fair handbook.pdf', 30));
  await upload(leo, made('Old banner drafts.zip', 44));
  await toTrash(leo, 'Old banner drafts.zip');
  await row(leo, 'Hall film.zip').click();
  const replace = leo.getByRole('button', { name: 'Upload new version' });
  await replace.waitFor();
  const [chooser] = await Promise.all([leo.waitForEvent('filechooser'), replace.click()]);
  await chooser.setFiles(made('Hall film, second cut.zip', 47));
  await leo.getByText('Version 2 · Current').first().waitFor({ timeout: 30_000 });

  const form = (name, type, mb, more) => {
    const body = new FormData();
    body.append('file', new Blob([Buffer.from(name.endsWith('.zip') ? 'PK\u0003\u0004' : ''), randomBytes(mb * MB - 4)], { type }), name);
    for (const [key, value] of Object.entries(more)) body.append(key, value);
    return body;
  };
  const sent = await api('member2', 'POST', '/api/upload', form('Sound check.zip', 'application/zip', 42, {}));
  await api('member2', 'POST', `/api/messages/${company.spaces.general}`, { content: '<p>The recordings of the sound check.</p>', file_ids: [(sent.file ?? sent).id] });
  film = made('Fair film, first cut.zip', 48);
  photos = [made('Stage photos.zip', 45), made('Visitor photos.zip', 30)];
}

export async function run({ open, photo, video, step, check, seen, api, until, sleep }) {
  // The list of kinds is kept for a minute. This is when it was last read anew.
  let readAt = 0;
  const readNow = async () => { await sleep(Math.max(0, readAt + 61_000 - Date.now())); await api('owner', 'GET', '/api/storage'); readAt = Date.now(); };
  const nextRead = async () => { await sleep(Math.max(0, readAt + 61_000 - Date.now())); readAt = Date.now(); };

  await readNow();
  await video('An upload, and the numbers that change', ['owner'], async (nadia) => {
    let before;
    let files;
    await nadia.goto('/settings');
    await nadia.getByRole('link', { name: 'Storage', exact: true }).waitFor();
    await sleep(Math.max(0, readAt + 24_000 - Date.now())); // so that the wait in the video is short

    await step(nadia, 'Nadia, the owner, opens Storage in Settings');
    await nadia.getByRole('link', { name: 'Storage', exact: true }).click();
    await check('The page says what is used and what can still be uploaded', async () => { await seen(nadia, 'can still be uploaded'); before = await used(nadia); return before > 250; });

    await step(nadia, 'Below, Nadia reads what takes the space');
    await inKinds(nadia, 'Clips').scrollIntoViewIfNeeded();
    await pointAt(nadia, 'Files in drives');
    await check('Drives, older versions, trash and chat each have their size', async () => {
      files = await kind(nadia, 'Files in drives');
      return files > 160 && await kind(nadia, 'Older versions') === 46 && await kind(nadia, 'Trash') === 44 && await kind(nadia, 'Files in chat') === 42;
    });

    await step(nadia, 'Nadia opens the drive of the workspace');
    await nadia.goto(drive);
    await check('The drive lists its files', () => row(nadia, 'Poster print files.zip').waitFor());

    await step(nadia, 'Nadia uploads a film of 48 MB');
    await upload(nadia, film);
    await check('The film is in the drive', () => row(nadia, 'Fair film, first cut.zip').waitFor());

    await step(nadia, 'The list in Storage is updated once a minute, so Nadia waits a moment');
    await nextRead();
    await openStorage(nadia);
    await check('48 MB more are used', async () => { const more = await used(nadia) - before; if (Math.abs(more - 48) > 2) throw new Error(`${more} MB more`); });

    await step(nadia, 'Files in drives grew by the size of the film');
    await pointAt(nadia, 'Files in drives');
    await check('Files in drives has 48 MB more', async () => Math.abs(await kind(nadia, 'Files in drives') - files - 48) <= 1);
    await sleep(2_000);
  });

  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('owner', screen);
    await page.goto('/settings/storage');
    await page.getByRole('meter').waitFor();
    await photo(page, 'Storage of a hosted workspace', { whole: true });
  }

  await readNow();
  await video('The notice above 80 percent, and making room', ['owner', 'member'], async (nadia, priya) => {
    let before;
    await nadia.goto('/chat');
    await nadia.getByRole('button', { name: /^Notifications/ }).first().waitFor();
    await priya.goto(drive);
    await row(priya, 'Fair handbook.pdf').waitFor();
    await sleep(Math.max(0, readAt + 18_000 - Date.now()));

    await step(priya, 'Priya, on the right, uploads photos. Now more than 80% is used');
    await upload(priya, photos[0]);
    await check('The photos are in the drive', () => row(priya, 'Stage photos.zip').waitFor());

    await step(priya, 'Priya uploads more. Deft tells the owner and the admin');
    await upload(priya, photos[1]);
    await check('The second file is in the drive too', () => row(priya, 'Visitor photos.zip').waitFor());

    await step(nadia, 'Nadia, the owner, on the left, opens Notifications, then Updates');
    await nadia.getByRole('link', { name: 'Notifications', exact: true }).click();
    await nadia.getByRole('tab', { name: /^Updates/ }).click();
    const notice = nadia.getByText('File storage is over 80% used').first();
    await check('The notice says that storage is over 80% used', () => notice.waitFor());

    await step(nadia, 'Nadia opens the notice');
    await notice.click();
    await check('It leads to Storage, with a warning', () => seen(nadia, 'More than 80% of the file storage is used.'));
    before = await used(nadia);

    await step(nadia, 'Nadia deletes last year\'s photos from the drive');
    await nadia.goto(drive);
    await toTrash(nadia, 'Photos of last year.zip');
    await check('The file is gone from the list', async () => await row(nadia, 'Photos of last year.zip').count() === 0);

    await step(nadia, 'A minute after the last count, Storage has the file under Trash. It still takes space');
    await nextRead();
    await openStorage(nadia);
    await pointAt(nadia, 'Trash');
    await check('Trash is now 92 MB, and as much is used as before', async () => await kind(nadia, 'Trash') === 92 && Math.abs(await used(nadia) - before) < 2);

    await step(nadia, 'In the trash of the drive, Nadia deletes the file forever');
    await nadia.goto(`${drive}?tab=trash`);
    await nadia.getByRole('button', { name: 'Delete Photos of last year.zip forever' }).click();
    await nadia.getByRole('dialog').getByRole('button', { name: 'Delete forever' }).click();
    await check('The file is gone for good', () => nadia.getByText('Photos of last year.zip').first().waitFor({ state: 'detached' }));

    await step(nadia, 'There is room again and the warning is gone. The list below follows within a minute');
    await openStorage(nadia);
    await check('48 MB less are used and no warning shows', async () => Math.abs(before - 48 - await used(nadia)) < 2 && await nadia.getByText('More than 80%').count() === 0);
    await sleep(2_000);
  });

  // Above 80 % once more, for the photos of the warning.
  const leo = await open('admin');
  await leo.goto(drive);
  await upload(leo, made('Stage plan.zip', 49));
  await readNow();
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('admin', screen);
    await page.goto('/settings/storage');
    await seen(page, 'More than 80% of the file storage is used.');
    await photo(page, 'The warning above 80 percent');
  }

  const notices = async (person) => JSON.stringify(await api(person, 'GET', '/api/notifications')).split('File storage is over 80% used').length - 1;
  await check('The owner and the admin each got one notice', async () => await notices('owner') === 1 && await notices('admin') === 1);
  await check('A member and a guest got none', async () => await notices('member') === 0 && await notices('guest') === 0);
  for (const [person, who] of [['member', 'A member'], ['guest', 'A guest'], ['outsider', 'A member of another workspace']]) {
    await check(`${who} is refused by the API`, () => api(person, 'GET', '/api/storage').then(() => false, (error) => error.status === 403 && error.code === 'FORBIDDEN'));
  }
  const priya = await open('member');
  await priya.goto('/settings/storage');
  await check('A member who opens the address sees no numbers', async () => {
    await until(async () => await priya.getByText(/Only workspace owners and admins|That page is not available/).count(), 'the page says so');
    return await priya.getByRole('meter').count() === 0 && await priya.getByRole('link', { name: 'Storage', exact: true }).count() === 0;
  });
  await photo(priya, 'The same address, opened by a member');
}
