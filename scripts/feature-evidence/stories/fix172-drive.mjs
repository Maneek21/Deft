// Drive: a document that is only read keeps its editor and its history, folders open by name and have a menu, and the
// side menu stays when a file is open. FEATURE_EVIDENCE_SET=before takes the same pictures of a commit from before
// this, with what is true there.
export const title = 'Drive: reading is not editing, and folders have a menu';
export const hosted = false;

const BEFORE = process.env.FEATURE_EVIDENCE_SET === 'before';
const named = (text) => `${BEFORE ? 'before' : 'after'}-${text}`;
const GUIDE = '# Hall guide\n\nWhat to know before the doors open.\n\n| Room | Opens |\n| --- | --- |\n| Main hall | 9:00 |\n| Workshop | 10:30 |\n';
const REPORT = 'Costs of the fair\n\nPosters 120\nBadges 45\n';

/** Sends a file as the page itself does: its bytes, with the person's own sign-in. */
const send = (page, address, body, headers) => page.evaluate(async ([url, text, more]) => {
  const answer = await fetch(`http://localhost:4011${url}`, { method: 'POST', body: text, headers: { authorization: `Bearer ${localStorage.getItem('deft-access-token')}`, ...more } });
  if (!answer.ok) throw new Error(`${url.split('?')[0]} answered ${answer.status}`);
  return answer.json();
}, [address, body, headers]);

const ids = {};
export async function setup({ api }) {
  ids.drive = (await api('admin', 'POST', '/api/drives', { name: 'Autumn fair', kind: 'open', default_role: 'edit' })).drive.id;
  const folder = async (name, parent) => (await api('admin', 'POST', '/api/doc-folders', { drive_id: ids.drive, name, ...(parent ? { parent_folder_id: parent } : {}) })).folder.id;
  ids.plans = await folder('Plans');
  ids.archive = await folder('Archive');
  ids.sketches = await folder('Sketches', ids.plans);
  const document = (name, place) => api('admin', 'POST', '/api/documents', { drive_id: ids.drive, title: name, ...(place ? { folder_id: place } : {}) });
  await document('Opening speech', ids.plans);
  await document('Stand map', ids.sketches);
  await document('Old price list', ids.archive);
}

export async function run({ open, photo, video, step, check, seen, clock, until, api }) {
  const drive = `/drive/${ids.drive}`;
  const row = (page, name) => page.locator('[data-row]').filter({ has: page.locator(`[title="${name}"]`) });
  const choose = async (page, name, item) => {
    await page.getByRole('button', { name: `Actions for ${name}`, exact: true }).click();
    await page.getByRole('menuitem', { name: item }).click();
  };

  const leo = await open('admin');
  await leo.goto(drive);
  await seen(leo, 'Opening speech');
  await send(leo, `/api/documents/import?drive_id=${ids.drive}&filename=hall-guide.md&format=markdown`, GUIDE, { 'content-type': 'text/markdown' });
  const guide = (await api('admin', 'GET', `/api/drives/${ids.drive}/tree`)).documents.find((document) => /hall.guide/i.test(document.title)).id;
  const { file } = await send(leo, `/api/drive-files?drive_id=${ids.drive}&folder_id=${ids.plans}`, REPORT, { 'content-type': 'text/plain', 'x-deft-file-name': 'costs.txt' });
  await clock.back('documents', guide, ['created_at', 'updated_at', 'last_edited_at'], { days: 3 });
  const stored = async () => (await api('admin', 'GET', `/api/documents/${guide}`)).document;
  const at = await stored();
  const guideTitle = at.title;

  // Tomas only reads it, for longer than the page needs to save a change.
  const reader = await open('member2');
  await reader.goto(`/d/${guide}`);
  await seen(reader, 'Workshop');
  await reader.getByText('What to know').click();
  await reader.waitForTimeout(8_000);
  const now = await stored();
  await check(BEFORE ? 'Before: reading made Tomas the last editor' : 'Reading changed neither the last editor nor the time', () => (BEFORE
    ? now.last_edited_at !== at.last_edited_at : now.last_edited_by === at.last_edited_by && now.last_edited_at === at.last_edited_at));
  await reader.goto(drive);
  await seen(reader, guideTitle);
  await check('The list says who edited it, and when', () => row(reader, guideTitle).getByText(BEFORE ? 'Tomas Lindqvist' : 'Leo Marchetti').filter({ visible: true }).waitFor());
  await photo(reader, named('An imported document after somebody read it'));
  await reader.goto(`/d/${guide}`);
  await seen(reader, 'Workshop');
  await reader.getByRole('button', { name: 'History' }).click();
  if (!BEFORE) await check('Its history has no entry by the reader', async () => { await reader.waitForTimeout(1_000); return (await reader.locator('main').getByText(/Tomas Lindqvist/).filter({ visible: true }).count()) === 0; });
  await photo(reader, named('The history of that document'));

  // Folders.
  await leo.goto(drive);
  await seen(leo, 'Opening speech');
  await leo.locator('[data-row] [title="Plans"]').click();
  await check(BEFORE ? 'Before: a click on the name of a folder does nothing' : 'A click on the name closes the folder', () => leo.locator('[data-row]').getByText('Opening speech').waitFor({ state: BEFORE ? 'visible' : 'detached' }));
  await photo(leo, named('A click on the name of a folder'));
  if (!BEFORE) await leo.locator('[data-row] [title="Plans"]').click();
  await leo.getByRole('button', { name: 'Actions for Plans' }).click();
  await check(BEFORE ? 'Before: the menu of a folder has one entry' : 'The menu of a folder renames, moves and deletes', async () => {
    const items = (await leo.getByRole('menuitem').allInnerTexts()).map((text) => text.trim()).join();
    return items === (BEFORE ? 'Upload files here' : 'Upload files here,Rename,Move…,Delete');
  });
  await photo(leo, named('The menu of a folder'));
  await leo.keyboard.press('Escape');

  // A file.
  for (const screen of [{}, { theme: 'dark' }]) {
    const page = await open('admin', screen);
    // From the drive, as a person does.
    await page.goto(drive);
    await page.locator('[data-row]').getByRole('link', { name: 'costs.txt' }).click();
    await page.waitForURL(`**/f/${file.id}`);
    await seen(page, 'Costs of the fair');
    const menu = page.locator('aside').getByRole('navigation', { name: 'Quick access' });
    await check(BEFORE ? 'Before: the Drive part of the side menu is gone' : 'The side menu still lists the other things in the drive', async () => {
      if (BEFORE) return (await menu.count()) === 0;
      await menu.waitFor();
      return page.locator('aside').getByRole('link', { name: 'Opening speech' }).isVisible();
    });
    await photo(page, named('A file with the side menu beside it'));
  }
  if (BEFORE) {
    const phone = await open('admin', { phone: true });
    await phone.goto(drive);
    await seen(phone, 'Opening speech');
    await photo(phone, named('The drive on a phone'));
    return;
  }

  await choose(leo, 'Plans', 'Move…');
  await leo.getByRole('dialog', { name: /Move/ }).getByText('Everything in it moves too: 2 documents, 1 file and 1 folder.').waitFor();
  await photo(leo, named('Moving a folder says what goes with it'));
  await leo.keyboard.press('Escape');

  await video('A folder is renamed, moved, deleted and brought back', ['admin'], async (page) => {
    await page.goto(drive);
    await seen(page, 'Opening speech');
    await step(page, 'Leo closes the folder Plans by its name');
    await page.locator('[data-row] [title="Plans"]').click();
    await check('What is in it is put away', () => page.locator('[data-row]').getByText('Opening speech').waitFor({ state: 'detached' }));
    await step(page, 'Another click opens it again');
    await page.locator('[data-row] [title="Plans"]').click();
    await check('What is in it shows', () => seen(page, 'Opening speech'));
    await step(page, 'He gives it a new name');
    await choose(page, 'Plans', 'Rename');
    const name = page.getByRole('textbox', { name: 'Folder name' });
    await name.press('Control+a');
    await name.pressSequentially('Plans 2026', { delay: 60 });
    await name.press('Enter');
    await check('The folder has the new name', () => seen(page, 'Plans 2026'));
    await step(page, 'He moves it into Archive');
    await choose(page, 'Plans 2026', 'Move…');
    const move = page.getByRole('dialog', { name: /Move/ });
    await move.getByRole('button', { name: /^Folder/ }).click();
    await page.getByRole('menuitemradio', { name: 'Archive' }).click();
    await move.getByRole('button', { name: 'Move', exact: true }).click();
    await check('It is in Archive', () => until(async () => (await api('admin', 'GET', `/api/drives/${ids.drive}/tree`)).folders.find((folder) => folder.id === ids.plans).parent_folder_id === ids.archive, 'the folder is in Archive'));
    await step(page, 'He deletes it. The question says how much is inside');
    await choose(page, 'Plans 2026', 'Delete');
    const remove = page.getByRole('dialog', { name: /Delete/ });
    await check('It counts what is inside', () => remove.getByText('2 documents, 1 file and 1 folder').waitFor());
    await page.waitForTimeout(1_500);
    await remove.getByRole('button', { name: 'Delete' }).click();
    await check('The folder is gone from the list', () => page.locator('[data-row] [title="Plans 2026"]').waitFor({ state: 'detached' }));
    await step(page, 'In the trash it is one row, and he restores it');
    await page.getByRole('tab', { name: /^Trash/ }).click();
    await seen(page, 'with 2 documents, 1 file and 1 folder');
    await page.waitForTimeout(1_500);
    await page.getByRole('button', { name: 'Restore Plans 2026' }).click();
    await check('The trash is empty', () => seen(page, 'Trash is empty.'));
    await step(page, 'It is back in Archive with everything in it');
    await page.getByRole('tab', { name: /^Documents/ }).click();
    await page.getByRole('button', { name: 'Plans 2026', exact: true }).click();
    await check('The documents and the file are there', async () => { await seen(page, 'Opening speech'); await seen(page, 'costs.txt'); });
  });

  const phone = await open('admin', { phone: true });
  await phone.goto(drive);
  await seen(phone, 'Plans 2026');
  await choose(phone, 'Plans 2026', 'Delete');
  await phone.getByRole('dialog', { name: /Delete/ }).getByText('It moves to the drive’s trash with everything in it: 2 documents, 1 file and 1 folder.', { exact: false }).waitFor();
  await photo(phone, named('Deleting a folder says how much is inside'));
  await phone.getByRole('dialog', { name: /Delete/ }).getByRole('button', { name: 'Delete' }).click();
  await phone.getByRole('tab', { name: /^Trash/ }).click();
  await check('A deleted folder is in the trash', () => seen(phone, 'Plans 2026'));
  for (const screen of [{}, { theme: 'dark' }]) {
    const page = await open('admin', screen);
    await page.goto(`${drive}?tab=trash`);
    await check('The trash says what comes back with it', () => seen(page, 'with 2 documents, 1 file and 1 folder'));
    await photo(page, named('A deleted folder in the trash'));
  }
  await check('Someone in another workspace cannot delete it', () => api('outsider', 'POST', `/api/doc-folders/${ids.archive}/trash`).then(() => false, (error) => error.status === 404));
}
