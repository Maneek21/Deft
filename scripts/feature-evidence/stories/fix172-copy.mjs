// Copy buttons on a page without the browser's clipboard, as on a plain http address, and a clear word where https is
// needed. FIX172_PHASE=before runs the same photos on the commit before this work, with what that commit does.
import { readFileSync } from 'node:fs';

const before = process.env.FIX172_PHASE === 'before';
const phase = before ? 'before' : 'after';

export const title = `Copy buttons on every address (${phase})`;
export const hosted = false;
export const expected = before ? [/reading 'writeText'/] : [];

const EMPTY = 'nothing was copied';
const APP_FILE = readFileSync(new URL('../../../apps/web/src/lib/app-templates/hiring-pipeline.json', import.meta.url));

/** What a page at a plain http address does not have. The install of this tool is at localhost, which has it. */
const plainAddress = () => {
  Object.defineProperty(Navigator.prototype, 'clipboard', { configurable: true, get: () => undefined });
  Object.defineProperty(Crypto.prototype, 'subtle', { configurable: true, get: () => undefined });
};
/** A browser that allows no copy at all. */
const noCopy = () => { document.execCommand = () => false; };

export async function run({ open, photo, video, step, check, seen, until, company, sleep }) {
  const shot = (page, name) => photo(page, `${phase} ${name}`);
  const both = (what, after, old) => check(before ? `The earlier commit does not do this yet: ${what}` : what, before ? old : after);
  const task = '/tasks?task=FAIR-1';
  const plain = async (person, screen, refuses = false) => {
    const page = await open(person, screen);
    await page.addInitScript(plainAddress);
    if (refuses) await page.addInitScript(noCopy);
    return page;
  };
  // Another page, with a clipboard, reads and empties it.
  const reader = await open('member');
  await reader.goto('/settings');
  const clipboard = async (page, text) => {
    await reader.bringToFront();
    const now = await reader.evaluate((value) => (value === null ? navigator.clipboard.readText() : navigator.clipboard.writeText(value)), text ?? null);
    await page.bringToFront();
    return now;
  };
  const copied = async (page, wanted) => { const now = await clipboard(page); if (!wanted.test(now ?? '')) throw new Error(`On the clipboard: ${now}`); };

  // ── An invite link ──
  for (const screen of [{}, { phone: true }]) {
    const page = await plain('owner', screen);
    await page.goto('/settings/members');
    await clipboard(page, EMPTY);
    await page.getByRole('button', { name: /^Invite/ }).first().click();
    await page.locator('input[type="email"]').first().fill(screen.phone ? 'ines@fernhill.example' : 'jonas@fernhill.example');
    await page.getByRole('button', { name: 'Generate', exact: true }).click();
    const copy = page.getByRole('button', { name: 'Copy', exact: true });
    await copy.waitFor();
    await copy.click();
    await both('The button says that the link is copied', () => page.getByRole('button', { name: 'Copied', exact: true }).waitFor(), () => copy.waitFor());
    await shot(page, 'an invite link is copied');
    await both('The link is on the clipboard', () => copied(page, /\/invite.*token=/), () => copied(page, new RegExp(EMPTY)));
  }

  // ── The setup code of an own agent ──
  for (const [name, screen] of [['Claude', {}], ['Claude two', { phone: true }], ['Claude three', { theme: 'dark' }]]) {
    const page = await plain('owner', screen);
    await page.goto('/settings/agent-employees/create');
    await page.getByRole('button', { name: /Claude/ }).first().click();
    await page.getByLabel('Name', { exact: true }).fill(name);
    await clipboard(page, EMPTY);
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    const copy = page.getByRole('button', { name: 'Copy setup code' });
    await copy.waitFor();
    const field = page.getByLabel('Setup code', { exact: true });
    await both('The code is on the page', async () => { if (!(await field.inputValue()).startsWith('deft_setup_')) throw new Error('No code'); }, async () => await field.count() === 0);
    await copy.click();
    await both('The code is copied', () => page.getByRole('button', { name: 'Copied' }).waitFor(), () => seen(page, /Could not copy/));
    await shot(page, 'the setup code of an own agent');
    await both('The code is on the clipboard', () => copied(page, /^deft_setup_/), () => copied(page, new RegExp(EMPTY)));
  }

  // ── A browser that refuses ──
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await plain('member', screen, true);
    await page.goto(task);
    await page.getByRole('button', { name: 'Task options' }).click();
    await page.getByRole('menuitem', { name: 'Copy link' }).click();
    const dialog = page.getByRole('dialog', { name: 'Couldn’t copy' });
    await both('The page says so and shows the link, selected', async () => {
      await dialog.waitFor();
      await until(() => page.evaluate(() => {
        const field = document.activeElement;
        return field?.tagName === 'TEXTAREA' && /task=FAIR-1$/.test(field.value) && field.selectionEnd - field.selectionStart === field.value.length;
      }), 'the link is selected');
    }, async () => { await sleep(1000); return await dialog.count() === 0; });
    await shot(page, 'a copy the browser refuses');
  }

  // ── An app file ──
  for (const screen of [{}, { theme: 'dark' }]) {
    const page = await plain('owner', screen);
    await page.goto('/settings/apps');
    await seen(page, 'Add apps that come with Deft, or build your own.');
    await page.getByLabel('Choose an app file').setInputFiles({ name: 'hiring.json', mimeType: 'application/json', buffer: APP_FILE });
    await both('The page says that it needs https', () => seen(page, 'Checking an app file needs an https address. Open this workspace with https.'), () => seen(page, /Web Crypto/));
    await shot(page, 'an app file on a plain address');
  }

  await video(`${phase} a task link from one page to a message`, ['member'], async (page) => {
    await page.addInitScript(plainAddress);
    await page.goto(task);
    await seen(page, 'Print the posters');

    await step(page, 'Priya opened a task on an address without https. She opens its menu');
    await page.getByRole('button', { name: 'Task options' }).click();
    await check('The menu has Copy link', () => page.getByRole('menuitem', { name: 'Copy link' }).waitFor());

    await step(page, 'She presses Copy link');
    await page.getByRole('menuitem', { name: 'Copy link' }).click();
    await both('The menu closes', () => page.getByRole('menuitem', { name: 'Copy link' }).waitFor({ state: 'detached' }), () => page.getByRole('menuitem', { name: 'Copy link' }).waitFor());

    await step(page, 'She goes to the room of the fair');
    await page.goto(`/chat?space=${company.spaces.launch}`);
    await check('The room is open', () => seen(page, 'The poster draft is ready for a first look.'));

    await step(page, 'She writes a message');
    const box = page.locator('.deft-composer-editor').last();
    await box.click();
    await box.pressSequentially('This one is next: ', { delay: 60 });
    await check('The words are there', () => until(async () => (await box.innerText()).includes('This one is next'), 'the words'));

    await step(page, 'She pastes');
    await page.keyboard.press('Control+V');
    await both('The link of the task is in the message', () => until(async () => /FAIR-1/.test(await box.innerHTML()), 'the link'),
      async () => { await sleep(1000); return !(await box.innerHTML()).includes('FAIR-1'); });

    await step(page, before ? 'What she copied is not there' : 'She sends it');
    if (!before) await page.keyboard.press('Enter');
    await both('The message is in the room', () => until(async () => !(await box.innerText()).includes('This one is next') && await page.getByText('This one is next').count() > 0, 'the message'),
      async () => { await sleep(1000); return !(await box.innerHTML()).includes('FAIR-1'); });
    await sleep(6000);
  });
}
