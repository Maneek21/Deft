// Settings, Storage on a self-hosted install: what files take and what is free on the disk, without a limit.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const title = 'Storage on a self-hosted install';
export const hosted = false;

const MB = 1024 ** 2;
const desk = mkdtempSync(path.join(tmpdir(), 'deft-story-'));
process.on('exit', () => rmSync(desk, { recursive: true, force: true }));
function made(name, mb) {
  const file = path.join(desk, name);
  writeFileSync(file, Buffer.concat([Buffer.from('PK\u0003\u0004'), randomBytes(mb * MB - 4)]));
  return file;
}
const row = (page, name) => page.getByRole('treegrid').getByText(name).first();
const pointAt = (page, label) => page.locator('dt', { hasText: new RegExp(`^${label}`) }).hover({ position: { x: 60, y: 10 } });
const inKinds = (page, label) => page.locator('dl > div').filter({ has: page.locator('dt', { hasText: new RegExp(`^${label}`) }) }).locator('dd');
async function upload(page, ...files) {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Upload files' }).click()]);
  await chooser.setFiles(files);
  for (const file of files) await row(page, path.basename(file)).waitFor({ timeout: 30_000 });
}

let drive;
export async function setup({ api }) {
  const { drives } = await api('admin', 'GET', '/api/drives');
  drive = `/drive/${drives.find((one) => one.kind === 'open').id}`;
}

export async function run({ open, photo, video, step, check, seen, api, sleep }) {
  await api('owner', 'GET', '/api/storage');
  const readAt = Date.now();
  await video('From no files to the first one', ['owner'], async (nadia) => {
    await nadia.goto('/settings');
    await nadia.getByRole('link', { name: 'Storage', exact: true }).waitFor();
    await sleep(Math.max(0, readAt + 24_000 - Date.now())); // so that the wait in the video is short

    await step(nadia, 'Nadia, the owner, opens Storage in Settings');
    await nadia.getByRole('link', { name: 'Storage', exact: true }).click();
    await check('The page says what is free on the disk', () => seen(nadia, 'free on the disk'));

    await step(nadia, 'There is no limit and no bar, and there are no files yet');
    await nadia.getByText('No files yet.').hover();
    await check('No files yet, and no bar', async () => { await seen(nadia, 'No files yet.'); return await nadia.getByRole('meter').count() === 0; });

    await step(nadia, 'From this page Nadia opens Drive, then the drive of the workspace');
    await nadia.getByRole('link', { name: 'Open Drive' }).click();
    await nadia.waitForURL('**/drive');
    await nadia.locator(`a[href="${drive}"]`).filter({ visible: true }).first().click();
    await check('The drive is open', () => nadia.getByRole('button', { name: 'Upload files' }).waitFor());

    await step(nadia, 'Nadia uploads the poster files, 40 MB');
    await upload(nadia, made('Poster print files.zip', 40));
    await check('The file is in the drive', () => row(nadia, 'Poster print files.zip').waitFor());

    await step(nadia, 'The sizes are updated once a minute, so Nadia waits a moment');
    await sleep(Math.max(0, readAt + 61_000 - Date.now()));
    await nadia.goto('/settings/storage');
    await check('Files take 40 MB', () => nadia.getByLabel('Storage use').getByText('40 MB').waitFor());

    await step(nadia, 'The list shows them under Files in drives');
    await pointAt(nadia, 'Files in drives');
    await check('Files in drives has 40 MB', async () => await inKinds(nadia, 'Files in drives').innerText() === '40 MB');
    await sleep(2_000);
  });

  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('admin', screen);
    await page.goto('/settings/storage');
    await seen(page, 'free on the disk');
    await photo(page, 'Storage of a self-hosted install', { whole: true });
  }
  for (const [person, who] of [['member', 'A member'], ['guest', 'A guest'], ['outsider', 'A member of another workspace']]) {
    await check(`${who} is refused by the API`, () => api(person, 'GET', '/api/storage').then(() => false, (error) => error.status === 403 && error.code === 'FORBIDDEN'));
  }
}
