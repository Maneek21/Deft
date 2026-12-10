import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appStyles, appHtml } from '../../test/mounted/app-styles';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
async function bundle() {
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ChevronDown } from 'lucide-react';
import { MenuSelect } from './src/components/controls/menu-select';
import { Checkbox } from './src/components/controls/checkbox';
import { ChoiceList } from './src/components/controls/choice-list';
import { Callout } from './src/components/controls/callout';
function Harness() {
 const [value, setValue] = useState('a'), [checked, setChecked] = useState(false), [choice, setChoice] = useState('a');
 const options = [{value:'a',label:'Alpha',description:'First'},{value:'b',label:'Beta',description:'Second'},{value:'c',label:'Disabled',disabled:true,description:'Unavailable'}];
 return <><MenuSelect value={value} options={options} onChange={v => { window.__changes = [...(window.__changes || []), v]; setValue(v); }} ariaLabel="Sort" trailing={{label:'Manage',onSelect(){window.__trailing = true;}}}/>
 <Checkbox checked={checked} onChange={setChecked} label="Select change"/>
 <Checkbox checked={false} onChange={()=>{}} ariaLabel="Select only"/>
 <Checkbox checked={false} indeterminate onChange={()=>{}} label="Mixed"/>
 <ChoiceList name="setting" ariaLabel="Edit setting" value={choice} options={options.slice(0,2)} onChange={v => {window.__choice = v; setChoice(v);}}/>
 <Callout tone="info" onClose={()=>{window.__closed = true;}}>Notice</Callout>
 <button aria-label="Icon" className="deft-icon-button"><ChevronDown size={12}/></button>
 <button aria-label="Disclosure" className="deft-control deft-control-sm"><ChevronDown size={12}/></button></>;
}
createRoot(document.getElementById('root')).render(<Harness/>);` },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') }, define: { 'process.env.NODE_ENV': '"test"' },
  });
  return result.outputFiles[0].text;
}
test('mounted controls: keyboard menus, native inputs, themes and target sizes', async () => {
  const css = await appStyles(['src/components/controls']);
  const js = await bundle();
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    for (const mobile of [false, true]) {
      const context = await browser.newContext({ viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 }, hasTouch: mobile, isMobile: mobile });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', (e: Error) => errors.push(e.message));
      await page.setContent(appHtml({ theme: 'dark', css }));
      await page.addScriptTag({ content: js });
      const trigger = page.getByRole('button', { name: /^Sort: / });
      // The trigger's name carries the chosen value (final review I2, WCAG 2.5.3).
      assert.equal(await trigger.getAttribute('aria-label'), 'Sort: Alpha');
      await trigger.focus();
      await page.keyboard.press('Enter');
      await page.getByRole('menu').waitFor();
      if (mobile) await page.getByRole('dialog', { name: 'Sort' }).waitFor();
      const alpha = page.getByRole('menuitemradio', { name: /Alpha/ });
      assert.equal(await alpha.getAttribute('aria-checked'), 'true');
      // The menu (and, on a phone, its sheet) moves focus to its first item on the next animation frame; let that land
      // before the keyboard moves on, so it can't take focus back from Beta.
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await alpha.focus();
      await page.keyboard.press('ArrowDown');
      await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'menuitemradio' && /Beta/.test(document.activeElement.textContent ?? ''));
      if (mobile) for (const item of await page.getByRole('menu').locator('button').all()) assert.ok((await item.boundingBox())!.height >= 44);
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => (window as any).__changes?.join() === 'b');
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Sort: Beta');
      await page.keyboard.press('Enter');
      await page.getByRole('menu').waitFor();
      await page.getByRole('menuitemradio', { name: /Beta/ }).click();
      await page.getByRole('menu').waitFor({ state: 'hidden' });
      assert.deepEqual(await page.evaluate(() => (window as any).__changes), ['b']);
      await trigger.click();
      await page.keyboard.press('Escape');
      await page.getByRole('menu').waitFor({ state: 'hidden' });
      assert.deepEqual(await page.evaluate(() => (window as any).__changes), ['b']);
      await trigger.click();
      assert.equal(await page.getByRole('separator').count(), 1);
      assert.equal(await page.getByRole('menuitem', { name: 'Manage' }).evaluate((el: HTMLElement) => el.previousElementSibling?.getAttribute('role')), 'separator');
      await page.getByRole('menuitem', { name: 'Manage' }).click();
      assert.equal(await page.evaluate(() => (window as any).__trailing), true);
      const checkbox = page.getByRole('checkbox', { name: 'Select change' });
      await checkbox.focus(); await page.keyboard.press('Space');
      assert.equal(await checkbox.isChecked(), true);
      assert.equal(await page.getByRole('checkbox', { name: 'Mixed' }).evaluate((el: HTMLInputElement) => el.indeterminate), true);
      await page.getByRole('radio', { name: /Alpha/ }).focus(); await page.keyboard.press('ArrowDown');
      assert.equal(await page.getByRole('radio', { name: /Beta/ }).isChecked(), true);
      assert.equal(await page.evaluate(() => (window as any).__choice), 'b');
      const targets = [page.getByRole('checkbox', { name: 'Select only' }).locator('..'), checkbox.locator('..'), trigger, page.getByRole('button', { name: 'Icon', exact: true }), page.getByRole('button', { name: 'Disclosure' }), page.getByRole('button', { name: 'Dismiss' })];
      if (mobile) for (const target of targets) { const box = (await target.boundingBox())!; assert.ok(box.width >= 44 && box.height >= 44, JSON.stringify(box)); }
      else { const box = (await targets[0].boundingBox())!; assert.equal(box.width, 32); assert.equal(box.height, 32); }
      for (const [theme, value] of [['dark', '#8FE3B4'], ['light', '#0E6B42']]) {
        await page.evaluate((t: string) => document.documentElement.className = t, theme);
        assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--diff-ins-fg').trim()), value);
      }
      await page.getByRole('button', { name: 'Dismiss' }).click();
      assert.equal(await page.evaluate(() => (window as any).__closed), true);
      assert.deepEqual(errors, []);
      await context.close();
    }
  } finally { await browser.close(); }
});

// Nested overlays (U8): a MenuSelect inside an AppDialog. The menu shows above
// the dialog; only the top overlay handles Escape, and a pointerdown closes a
// layer only outside it and every layer above it.
async function nestedBundle() {
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MenuSelect } from './src/components/controls/menu-select';
import { AppDialog, AppMenu } from './src/components/overlay-primitives';
function Harness() {
 const [open, setOpen] = useState(false), [value, setValue] = useState('view'), [lone, setLone] = useState('view');
 const [both, setBoth] = useState(false), [bothMenu, setBothMenu] = useState(false), bothAnchor = React.useRef(null);
 const options = [{value:'view',label:'Can view'},{value:'comment',label:'Can comment'},{value:'edit',label:'Can edit'}];
 return <><button type="button" onClick={() => setOpen(true)}>Open dialog</button>
 {open && <AppDialog title="Nested" onClose={() => { window.__dialogClosed = (window.__dialogClosed || 0) + 1; setOpen(false); }}>
   <p>Dialog body</p>
   <MenuSelect value={value} options={options} onChange={v => { window.__nestedChanges = [...(window.__nestedChanges || []), v]; setValue(v); }} ariaLabel="Role"/>
 </AppDialog>}
 <MenuSelect value={lone} options={options} onChange={setLone} ariaLabel="Lone"/>
 <button type="button">Elsewhere</button>
 <button type="button" onClick={() => { setBoth(true); setBothMenu(true); }}>Open both</button>
 <AppDialog open={both} title="Both" onClose={() => setBoth(false)}>
   <button ref={bothAnchor} type="button">Both anchor</button>
   <AppMenu open={bothMenu} onClose={() => setBothMenu(false)} anchorRef={bothAnchor} ariaLabel="Both menu" items={[{ label: 'First', onSelect() {} }, { label: 'Second', onSelect() {} }]}/>
 </AppDialog></>;
}
createRoot(document.getElementById('root')).render(<Harness/>);` },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') }, define: { 'process.env.NODE_ENV': '"test"' },
  });
  return result.outputFiles[0].text;
}
test('mounted controls: a MenuSelect inside an AppDialog: Escape and clicks close only the top overlay', async () => {
  const css = await appStyles(['src/components/controls']);
  const js = await nestedBundle();
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    for (const mobile of [false, true]) {
      const context = await browser.newContext({ viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 }, hasTouch: mobile, isMobile: mobile });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', (e: Error) => errors.push(e.message));
      await page.setContent(appHtml({ theme: 'dark', css }));
      await page.addScriptTag({ content: js });
      const dialog = page.getByRole('dialog', { name: 'Nested' });
      const trigger = dialog.getByRole('button', { name: /^Role: / });
      const menu = page.getByRole('menu');
      const closedCount = () => page.evaluate(() => (window as any).__dialogClosed ?? 0);

      // (0) A lone menu: focus that moved on before the menu's return-focus frame stays where it went.
      // Choose an option and focus another control in the same task; the trigger doesn't take focus back.
      const lone = page.getByRole('button', { name: /^Lone: / });
      await lone.click();
      await menu.waitFor();
      await page.locator('[role="menuitemradio"]:focus').waitFor();
      await page.evaluate(() => {
        [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((el) => el.textContent?.trim() === 'Can comment')!.click();
        [...document.querySelectorAll<HTMLElement>('button')].find((el) => el.textContent?.trim() === 'Elsewhere')!.focus();
      });
      await menu.waitFor({ state: 'hidden' });
      await page.waitForTimeout(250);
      assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), 'Elsewhere', `${mobile}: focus stays on the control it moved to`);
      // ...and with focus lost along with the menu (Escape), it does return to the trigger.
      await lone.click();
      await menu.waitFor();
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'hidden' });
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Lone: Can comment');
      assert.equal(await lone.textContent(), 'Can comment');

      // (1) Escape with the menu open closes only the menu, and focus returns to its trigger. A second Escape closes the dialog.
      await page.getByRole('button', { name: 'Open dialog' }).click();
      await dialog.waitFor();
      await trigger.click();
      await menu.waitFor();
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'hidden' });
      assert.equal(await dialog.count(), 1, `${mobile}: the dialog stays open`);
      assert.equal(await closedCount(), 0);
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label')?.startsWith('Role: '));
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached' });
      assert.equal(await closedCount(), 1, `${mobile}: the second Escape closed the dialog, once`);

      // (2) Choosing an option doesn't close the dialog: the menu shows above it and takes the click.
      await page.getByRole('button', { name: 'Open dialog' }).click();
      await trigger.click();
      await page.getByRole('menuitemradio', { name: 'Can edit' }).click();
      await menu.waitFor({ state: 'hidden' });
      assert.deepEqual(await page.evaluate(() => (window as any).__nestedChanges), ['edit']);
      assert.equal(await dialog.count(), 1, `${mobile}: choosing an option leaves the dialog open`);
      assert.equal(await closedCount(), 1);

      // (3) A click on the backdrop outside both closes both. Desktop only: on a phone the menu's sheet covers the dialog's backdrop.
      if (!mobile) {
        await trigger.click();
        await menu.waitFor();
        await page.mouse.click(8, 8);
        await menu.waitFor({ state: 'hidden' });
        await dialog.waitFor({ state: 'detached' });
        assert.equal(await closedCount(), 2);
        assert.deepEqual(await page.evaluate(() => (window as any).__nestedChanges), ['edit']);
      } else {
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'detached' });
      }

      // (5) A retained dialog (mounted closed) opens with its menu already open: both register in
      // the same commit, the menu's effects first. The menu still sits above the dialog: Escape closes
      // only the menu, then the dialog.
      const bothDialog = page.getByRole('dialog', { name: 'Both', exact: true });
      await page.getByRole('button', { name: 'Open both' }).click();
      await bothDialog.waitFor();
      await menu.waitFor();
      await page.getByRole('menuitem', { name: 'First' }).waitFor();
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'hidden' });
      assert.equal(await bothDialog.count(), 1, `${mobile}: Escape closed the menu, not the dialog it is in`);
      await page.keyboard.press('Escape');
      await bothDialog.waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
      await context.close();
    }
  } finally { await browser.close(); }
});
