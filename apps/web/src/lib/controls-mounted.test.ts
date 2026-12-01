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
      const trigger = page.getByRole('button', { name: 'Sort', exact: true });
      await trigger.focus();
      await page.keyboard.press('Enter');
      await page.getByRole('menu').waitFor();
      if (mobile) await page.getByRole('dialog', { name: 'Sort' }).waitFor();
      const alpha = page.getByRole('menuitemradio', { name: /Alpha/ });
      assert.equal(await alpha.getAttribute('aria-checked'), 'true');
      await alpha.focus();
      await page.keyboard.press('ArrowDown');
      assert.equal(await page.getByRole('menuitemradio', { name: /Beta/ }).evaluate((el: HTMLElement) => el === document.activeElement), true);
      if (mobile) for (const item of await page.getByRole('menu').locator('button').all()) assert.ok((await item.boundingBox())!.height >= 44);
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => (window as any).__changes?.join() === 'b');
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Sort');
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
