import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fitsWith, keyboard, putFile, sideways, zip } from '../phone.mjs';

export const title = 'On a phone: files, docs, links for strangers, video, Excel and search';
export const hosted = false;
export const phones = true;

const made = {};
const toggle = { type: 'details', content: [{ type: 'detailsSummary', content: [{ type: 'text', text: 'What to bring' }] }, { type: 'detailsContent', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'A coat, and small change for the stalls.' }] }] }] };
const text = (value) => ({ type: 'paragraph', content: value ? [{ type: 'text', text: value }] : [] });

export async function setup({ api, company }) {
  const { drive } = await api('member', 'POST', '/api/drives', { name: 'Fair papers', kind: 'open', default_role: 'edit' });
  made.drive = drive.id;
  await putFile(company.people.member, drive.id, 'Stall list.csv', 'Stall,Place,Fee\nWillow Bakery,A1,40\nHoney and Hive,A2,35\n');
  const folder = mkdtempSync(path.join(tmpdir(), 'phone-story-'));
  const clip = path.join(folder, 'clip.webm');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=15:duration=4', '-c:v', 'libvpx', '-b:v', '400k', clip]);
  made.clip = await putFile(company.people.member, drive.id, 'Hall tour.webm', readFileSync(clip), 'video/webm');
  rmSync(folder, { recursive: true, force: true });
  for (const device of ['pixel', 'iphone']) {
    const doc = async (name, json, kind) => (await api('member', 'POST', '/api/documents', { drive_id: drive.id, title: name, ...(kind ? { kind } : { json: { type: 'doc', content: json } }) })).document.id;
    made[device] = {
      doc: await doc(`For our visitors, ${device}`, [text('The doors open at ten. Take tram 4 to Mill Lane.'), toggle, text('')]),
      sheet: await doc(`Budget, ${device}`, null, 'spreadsheet'),
    };
  }
  await api('admin', 'POST', `/api/messages/${company.spaces.launch}`, { content: '<p>The stall list is nearly full.</p>' });
}

export async function run({ open, visitor, photo, check, seen, until, company }) {
  const fits = fitsWith(check);
  for (const [device, theme] of [['pixel', 'light'], ['iphone', 'dark']]) {
    const page = await open('member', { device, theme });
    const { doc, sheet } = made[device];

    // A file for somebody without an account.
    await page.goto(`/drive/${made.drive}`);
    await page.getByRole('button', { name: 'Actions for Stall list.csv' }).tap();
    await page.getByRole('menuitem', { name: 'Share outside' }).tap();
    const dialog = page.getByRole('dialog');
    await fits(page, `Share a file outside, ${device}`);
    await dialog.getByRole('button', { name: 'Make link' }).tap();
    const address = await dialog.getByRole('textbox').first().inputValue();
    await photo(page, 'The link to a file');
    const ines = await visitor({ device: device === 'pixel' ? 'small' : device, theme });
    await ines.goto(address);
    await ines.getByRole('heading', { name: 'Stall list.csv' }).waitFor();
    await fits(ines, `The page of a stranger, ${device}`);
    await check(`The stranger gets the file, ${device}`, async () => (await Promise.all([ines.waitForEvent('download'), ines.getByRole('button', { name: 'Download' }).tap()]))[0].suggestedFilename() === 'Stall list.csv');

    // A doc for somebody without an account.
    await page.goto(`/d/${doc}`);
    await page.getByRole('button', { name: 'Share', exact: true }).tap();
    await page.getByRole('dialog').getByRole('button', { name: 'Share outside' }).tap();
    await page.getByRole('dialog').locator('[data-outside-preview] article').waitFor();
    await fits(page, `Share a doc outside, ${device}`);
    await photo(page, 'What a stranger will read');
    await page.getByRole('dialog').getByRole('button', { name: 'Make link' }).tap();
    const read = await page.getByRole('dialog').getByRole('textbox', { name: 'Link' }).inputValue();
    await ines.goto(read);
    await check(`The stranger reads the doc, ${device}`, () => seen(ines, 'The doors open at ten.'));
    await fits(ines, `The doc of a stranger, ${device}`);
    await photo(ines, 'The doc as a stranger reads it');
    const line = ines.locator('summary').filter({ hasText: 'What to bring' });
    await check(`The line that folds out is 44 px high, ${device}`, async () => (await line.boundingBox()).height >= 44);
    await line.tap();
    await check(`The stranger folds it out, ${device}`, () => seen(ines, 'A coat, and small change for the stalls.'));
    await photo(ines, 'A toggle block, folded out by a stranger');

    // A video in the doc. Nothing is loaded from another site.
    await page.goto(`/d/${doc}`);
    await page.locator('.deft-document-editor p').last().tap();
    await page.keyboard.type('/embed');
    await page.getByText('Figma, YouTube or Loom').last().tap();
    const form = page.getByRole('dialog', { name: 'Embed' });
    await form.getByLabel('Figma, YouTube or Loom address').fill('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    await fits(page, `Embed, ${device}`);
    await form.getByRole('button', { name: 'Add' }).tap();
    await check(`The embed is in the doc, ${device}`, () => page.getByRole('button', { name: /^Load/ }).waitFor());
    await photo(page, 'A YouTube film in a doc');

    // Docs in a zip.
    await page.goto(`/drive/${made.drive}`);
    await page.getByRole('button', { name: 'Import documents' }).tap();
    const docs = page.getByRole('dialog', { name: 'Import documents' });
    await docs.getByText('How to get a zip of your docs').tap();
    await fits(page, `Import documents, ${device}`);
    await sideways(page, async () => { await fits(page, `Import documents, sideways, ${device}`); });
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), docs.getByRole('button', { name: /Choose a file to import/ }).tap()]);
    await chooser.setFiles({ name: `Handbook ${device}.zip`, mimeType: 'application/zip', buffer: zip({ [`Welcome ${device}.md`]: '# Welcome\n\nCome at nine.', 'Site map.pdf': '%PDF-1.7' }) });
    await docs.getByRole('button', { name: 'Import', exact: true }).tap();
    await seen(page, '1 doc imported, 1 file skipped.');
    await photo(page, 'A zip is imported');

    // A sheet from a CSV, out as Excel and in again.
    await page.goto(`/d/${sheet}`);
    const choose = async (name, file) => { const [picker] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name }).tap()]); await picker.setFiles(file); };
    await choose('Import CSV', { name: 'budget.csv', mimeType: 'text/csv', buffer: Buffer.from('Item,Count\nLights,12\nTables,40\n') });
    await page.getByRole('dialog').getByRole('button', { name: 'Replace sheet' }).tap();
    await seen(page, 'Tables');
    await page.getByRole('button', { name: 'Export Excel' }).tap();
    const [excel] = await Promise.all([page.waitForEvent('download'), page.getByRole('dialog').getByRole('button', { name: 'Export', exact: true }).tap()]);
    await choose('Import Excel', { name: 'budget.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: readFileSync(await excel.path()) });
    await page.getByRole('dialog').getByRole('cell', { name: 'Tables' }).waitFor();
    await fits(page, `Import Excel, ${device}`);
    await photo(page, 'An Excel file is checked');
    await page.getByRole('dialog').getByRole('button', { name: 'Import', exact: true }).tap();
    await check(`The sheet has the file, ${device}`, () => seen(page, 'Tables'));

    // A video that plays.
    await page.goto(`/f/${made.clip}`);
    await page.getByRole('button', { name: /^Play \(/ }).tap();
    await check(`The video plays, ${device}`, () => until(() => page.locator('video').evaluate((video) => video.currentTime > 0.2 || (void video.play(), false)), 'it plays'));
    await fits(page, `A video, ${device}`);

    // Search: a file, and messages of one person in one space.
    await page.goto('/dashboard');
    await page.getByRole('button', { name: /^Search/ }).filter({ visible: true }).first().tap();
    const field = page.getByPlaceholder('Search anything...');
    await check(`Search is closed with a ×, ${device}`, async () => { await page.getByRole('button', { name: 'Close', exact: true }).waitFor(); return !await page.getByText('ESC', { exact: true }).isVisible(); });
    await fits(page, `Search, ${device}`);
    await photo(page, 'Search');
    await keyboard(page, async () => {
      await field.fill('stall');
      await page.locator('[data-index]').filter({ hasText: 'Stall list.csv' }).first().waitFor();
      await page.getByRole('button', { name: 'Filter messages: From' }).tap();
      await page.getByRole('option', { name: /Leo/ }).first().tap();
      await page.getByRole('button', { name: 'Filter messages: In' }).tap();
      await page.getByRole('option', { name: /launch/ }).first().tap();
      await page.locator('[data-index]').filter({ hasText: 'The stall list is nearly full.' }).waitFor();
      await photo(page, 'Search with filters, over the keyboard');
    });
    await page.locator('[data-index]').first().tap();
    await check(`The message opens, ${device}`, () => page.waitForURL(`**/chat?space=${company.spaces.launch}**`));
  }
}
