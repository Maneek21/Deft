import { readFile } from 'node:fs/promises';
import { API, Session } from '../lib.mjs';

export const title = 'Share a file with someone who has no account';
export const hosted = false;
// A link that stopped is answered 404, and the page then says so.
export const expected = ['404 POST /api/file-links/open', /Failed to load resource.*404.*\/api\/file-links\/open/];

const NAME = 'Stall list.csv';
const FIRST = 'Stall,Place,Fee\nWillow Bakery,A1,40\nHoney and Hive,A2,35\nPaper Birds,B1,30\n';
const SECOND = 'Stall,Place,Fee\nWillow Bakery,A1,40\nHoney and Hive,A2,35\nPaper Birds,B1,30\nOld Mill Cider,B2,45\nRiver Pottery,C1,40\n';
const INES = { to: 'ines@quayside.example' };
const letter = (link) => ({ subject: 'The stall list for the fair', link, button: 'Open the stall list' });

let drive;
let file;
let budget;
let shareable;

export async function setup({ api, company }) {
  const leo = new Session(company.people.admin);
  await leo.login();
  const upload = async (driveId, name, text) => {
    const answer = await fetch(`${API}/api/drive-files?drive_id=${driveId}`, {
      method: 'POST', body: text, headers: { authorization: `Bearer ${leo.access}`, 'content-type': name.endsWith('.csv') ? 'text/csv' : 'text/plain', 'x-deft-file-name': encodeURIComponent(name) },
    });
    if (!answer.ok) throw new Error(`The upload answered ${answer.status}`);
    return (await answer.json()).file.id;
  };
  const makeDrive = async (name, members) => {
    const made = await api('admin', 'POST', '/api/drives', { name, kind: 'private' });
    const id = made.drive?.id ?? made.id;
    for (const [person, role] of members) await api('admin', 'POST', `/api/drives/${id}/members`, { principal_type: 'user', principal_id: company.people[person].id, role });
    return id;
  };
  // Priya and Hana, a guest, can edit; Nadia and Tomas can only view. Nadia is not in the second drive.
  drive = await makeDrive('Autumn fair', [['member', 'edit'], ['guest', 'edit'], ['owner', 'view'], ['member2', 'view']]);
  file = await upload(drive, NAME, FIRST);
  shareable = await upload(drive, 'Opening hours.txt', 'Saturday and Sunday, ten to six.\n');
  budget = await upload(await makeDrive('Accounts', []), 'Fair budget.csv', 'Item,Cost\nHall,900\nLights,240\n');
}

export async function run({ open, visitor, photo, video, step, check, seen, api, web, mailApp, until }) {
  const linksOf = (id) => `/api/drive-files/${id}/links`;
  const share = async (person, id, days, version = 1) => {
    const made = await api(person, 'POST', linksOf(id), { days, version });
    return { id: made.link.id, url: `${web}${made.path}` };
  };
  const saved = async (page, act) => {
    const [download] = await Promise.all([page.waitForEvent('download'), act()]);
    return { name: download.suggestedFilename(), text: await readFile(await download.path(), 'utf8') };
  };
  const refused = (person, status, method, address, body) => api(person, method, address, body).then(() => false, (error) => error.status === status);
  const gone = (page) => seen(page, 'This link doesn’t work any more');
  const menuOf = (page, name) => page.getByRole('treegrid').getByRole('button', { name: `Actions for ${name}` });

  await video('Priya shares a file with Ines, who has no account', ['member', { person: 'visitor', phone: true, name: 'Ines, no account' }], async (priya, ines) => {
    let url;
    await priya.goto(`/drive/${drive}`);
    await seen(priya, NAME);
    await mailApp(ines);

    await step(priya, 'Priya opens the stall list in the drive');
    await priya.getByRole('treegrid').getByRole('link', { name: NAME }).click();
    await check('The page of the file opens', () => priya.getByRole('heading', { name: NAME }).waitFor());

    await step(priya, 'Priya chooses Share outside');
    await priya.getByRole('button', { name: 'Share outside' }).click();
    const dialog = priya.getByRole('dialog');
    await check('The form says what the link gives', () => dialog.getByText('Anyone with this link can download this version of the file until it ends.').waitFor());

    await step(priya, 'Priya picks how long the link works: 30 days');
    await dialog.getByRole('button', { name: /^Ends after/ }).click();
    await priya.getByRole('menuitemradio', { name: '30 days' }).click();
    await check('The form says 30 days', () => dialog.getByRole('button', { name: 'Ends after: 30 days' }).waitFor());

    await step(priya, 'Priya makes the link and copies it');
    await dialog.getByRole('button', { name: 'Make link' }).click();
    await dialog.getByRole('button', { name: 'Copy' }).click();
    await check('The link is copied', async () => {
      await dialog.getByText('Link copied.').waitFor();
      url = await priya.evaluate(() => navigator.clipboard.readText());
      return url.startsWith(`${web}/f/link#`);
    });

    await step(ines, 'Ines, on the phone, gets the link by email');
    await dialog.getByRole('button', { name: 'Done' }).click();
    await mailApp(ines, INES, letter(url));
    await check('The email has the link', () => ines.getByRole('link', { name: 'Open the stall list' }).waitFor());

    await step(ines, 'Ines opens it and sees the file’s name, its size and when the link ends');
    await ines.getByRole('link', { name: 'Open the stall list' }).tap();
    await check('The page names the file, its size and the end of the link', async () => {
      await ines.getByRole('heading', { name: NAME }).waitFor();
      await seen(ines, `${FIRST.length} B`);
      await seen(ines, /This link ends on .+ at .+ (GMT|UTC)/);
    });

    await step(ines, 'Ines downloads the file');
    await check('It is the same file, byte for byte', async () => {
      const got = await saved(ines, () => ines.getByRole('button', { name: 'Download' }).tap());
      await seen(ines, 'Downloaded.');
      return got.name === NAME && got.text === FIRST;
    });

    await step(priya, 'Priya adds two stalls and uploads a new version');
    await priya.locator('input[type=file]').first().setInputFiles({ name: NAME, mimeType: 'text/csv', buffer: Buffer.from(SECOND) });
    await check('The page shows the new version', async () => { await seen(priya, 'Old Mill Cider'); await seen(priya, 'Version 2 · Current'); });

    await step(ines, 'Ines downloads again. The link still gives the first version');
    await check('It is still the first version, byte for byte', async () => (await saved(ines, () => ines.getByRole('button', { name: 'Download' }).tap())).text === FIRST);

    await step(priya, 'Priya turns the link off');
    await priya.getByRole('button', { name: /^Turn off the link/ }).click();
    await priya.getByRole('dialog', { name: 'Turn off this link?' }).getByRole('button', { name: 'Turn off' }).click();
    await check('The file has no links any more', () => seen(priya, 'Link turned off.'));

    await step(ines, 'Ines loads the page again. The link doesn’t work any more');
    await ines.reload();
    await check('Ines reads that the link doesn’t work', () => gone(ines));
  });

  const kept = await share('member', file, 7, 2);
  const old = await share('member', shareable, 90);
  await share('admin', budget, 1);

  await video('Nadia, the owner, sees every link and switches them all off', ['owner', 'member', { person: 'visitor', phone: true, name: 'Ines, no account' }], async (nadia, priya, ines) => {
    await nadia.goto('/settings/profile');
    await nadia.getByRole('link', { name: 'Links outside' }).waitFor();
    await priya.goto(`/drive/${drive}`);
    await seen(priya, NAME);
    await ines.goto(kept.url);
    await seen(ines, NAME);
    const rows = nadia.locator('[data-workspace-link]');

    await step(nadia, 'Nadia, on the left, opens Links outside in Settings and sees every link');
    await nadia.getByRole('link', { name: 'Links outside' }).click();
    await check('All three links are there; the file Nadia can’t open has no name', async () => {
      await rows.nth(2).waitFor();
      await seen(nadia, 'A file you can’t open');
      return await rows.count() === 3 && await nadia.getByText('Fair budget').count() === 0;
    });

    await step(priya, 'In the middle, Priya opens the menu of a file. It has Share outside');
    await menuOf(priya, NAME).click();
    await check('Share outside is in the menu', () => priya.getByRole('menuitem', { name: 'Share outside' }).waitFor());

    await step(nadia, 'Nadia turns off the link to the opening hours');
    await priya.keyboard.press('Escape');
    await rows.filter({ hasText: 'Opening hours.txt' }).getByRole('button', { name: /^Turn off/ }).click();
    await nadia.getByRole('dialog').getByRole('button', { name: 'Turn off' }).click();
    await check('Two links are left', () => until(async () => await rows.count() === 2, 'the link leaves the list'));
    await check('That link gives nothing any more', async () => (await fetch(`${API}/api/file-links/download`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: old.url.split('#')[1] }),
    })).status === 404);

    await step(nadia, 'Nadia switches links off for the whole workspace');
    await nadia.getByRole('switch', { name: 'Allow links outside' }).click();
    await check('The page says that no link works', () => seen(nadia, /^No link works\./));

    await step(ines, 'Ines, on the right, loads the page again. The link doesn’t work any more');
    await ines.reload();
    await check('Ines reads that the link doesn’t work', () => gone(ines));

    await step(priya, 'Priya loads the drive again. Share outside has left the menu');
    await priya.reload();
    await menuOf(priya, NAME).click();
    await check('The menu has no Share outside', async () => { await priya.getByRole('menuitem', { name: 'Move…' }).waitFor(); return await priya.getByRole('menuitem', { name: 'Share outside' }).count() === 0; });
    await check('Priya can’t make a link through the API either', () => refused('member', 403, 'POST', linksOf(file), { days: 7, version: 2 }));

    await step(nadia, 'Nadia switches links on again');
    await priya.keyboard.press('Escape');
    await nadia.getByRole('switch', { name: 'Allow links outside' }).click();
    await check('The page says that off would stop every link', () => seen(nadia, 'Off stops every link at once.'));

    await step(ines, 'Ines loads the page once more. The link works again');
    await ines.reload();
    await check('Ines can download the file again', () => ines.getByRole('button', { name: 'Download' }).waitFor());
  });

  await api('owner', 'PATCH', '/api/file-links', { enabled: false });
  const offPage = await open('member');
  await offPage.goto(`/f/${file}`);
  await seen(offPage, 'An owner or admin turned links off for this workspace.');
  await photo(offPage, 'The file’s page while links are off');
  await api('owner', 'PATCH', '/api/file-links', { enabled: true });

  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('member', screen);
    await page.goto(`/f/${file}`);
    await page.locator('[data-file-link]').first().waitFor();
    if (screen.phone) await page.locator('[data-file-link]').first().evaluate((row) => row.closest('section').scrollIntoView({ block: 'center' }));
    await photo(page, 'The file and its links');
    await page.getByRole('button', { name: 'Share outside' }).click();
    await seen(page, 'Ends after');
    await photo(page, 'The form that makes a link');
  }
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await visitor(screen);
    await page.goto(kept.url);
    await page.getByRole('heading', { name: NAME }).waitFor();
    await photo(page, 'What someone with the link sees');
  }
  const late = await visitor();
  await late.goto(old.url);
  await gone(late);
  await photo(late, 'A link that was turned off');

  // A file in the trash: its link stops, and works again when the file is back.
  await share('member', shareable, 30);
  await api('member', 'DELETE', `/api/drive-files/${shareable}`);
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('owner', screen);
    await page.goto('/settings/links');
    await page.locator('[data-workspace-link]').nth(2).waitFor();
    await photo(page, 'Links outside, as the owner');
  }
  const leo = await open('admin');
  await leo.goto('/settings/links');
  await check('An admin who edits that drive reads that the file is in the trash', () => seen(leo, 'A file in the trash'));
  await photo(leo, 'Links outside, as an admin who edits the drive');
  const editor = await open('member', { phone: true });
  await editor.goto(`/drive/${drive}?tab=trash`);
  await editor.getByRole('button', { name: 'Restore Opening hours.txt' }).tap();
  await check('Whoever restores a file reads that its links work again', () => seen(editor, 'Its links for people outside work again.'));
  await photo(editor, 'After restoring a file that has a link');

  // The people who must not have it.
  for (const [person, who] of [['guest', 'a guest who can edit the drive'], ['member2', 'a member who can only view']]) {
    const page = await open(person);
    await page.goto(`/f/${file}`);
    await page.getByRole('heading', { name: NAME }).waitFor();
    await photo(page, `The same file for ${who}`);
    await check(`Nothing about links shows for ${who}`, async () => {
      if (person === 'guest') { await page.getByRole('button', { name: `More actions for ${NAME}` }).click(); await page.getByRole('menuitem', { name: 'Rename' }).waitFor(); }
      return await page.getByText(/Share outside|Links outside/).count() === 0;
    });
    await check(`The API refuses ${who}: seeing, making and turning off links`, async () => await refused(person, 403, 'GET', linksOf(file))
      && await refused(person, 403, 'POST', linksOf(file), { days: 7, version: 2 }) && await refused(person, 403, 'DELETE', `${linksOf(file)}/${kept.id}`));
  }
  await check('Someone in another workspace doesn’t find the file or its links', () => refused('outsider', 404, 'GET', linksOf(file)));
  const member = await open('member');
  await member.goto('/settings/links');
  await check('A member can’t open Links outside in Settings', async () => { await seen(member, 'Only workspace owners and admins can see this page.'); return refused('member', 403, 'GET', '/api/file-links'); });
  await check('The audit log says who downloaded: someone with a link', async () => (await api('owner', 'GET', `/api/audit?entity_type=drive_file&entity_id=${file}&actor_type=someone_with_a_link`))
    .some((entry) => entry.actor_name === 'Someone with a link'));
}
