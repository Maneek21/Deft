import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// The shared controls (170) in a browser: sizes, what is in view, the keyboard, high contrast and reduced motion.
// controls.test.tsx holds the rules themselves and their colours.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const LONG = 'Donaudampfschifffahrtsgesellschaftskapitaen';
const HARNESS = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { SegmentedTabs } from './src/components/segmented-tabs';
import { RecordPath } from './src/components/record-key';
import { PageHeader } from './src/components/page-header';
import { ConfirmDangerous } from './src/components/confirm-dangerous';
import { OverflowMenu } from './src/components/overflow-menu';
import { MenuSelect } from './src/components/controls/menu-select';
import { ChevronDown } from 'lucide-react';
const VIEWS = [{ id: 'all', label: 'Everything waiting for you', count: 12 }, { id: 'hi', label: 'आपकी स्वीकृति की प्रतीक्षा में' }, { id: 'long', label: '${LONG}' }, { id: 'done', label: 'Finished by somebody else' }, { id: 'old', label: 'Archived conversations', count: 3 }];
const icon = <svg width="14" height="14" viewBox="0 0 14 14"><circle cx="7" cy="7" r="6" fill="currentColor"/></svg>;
function Harness() {
 const [view, setView] = useState('all'), [pair, setPair] = useState('chat'), [asking, setAsking] = useState(false);
 return <main style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 12 }}>
 <PageHeader title={'Plans for the ' + '${LONG}'.repeat(2)} note="One quiet line." actions={<button className="deft-btn deft-btn-primary">Create a drive</button>} tabs={<SegmentedTabs label="Lists" items={VIEWS} value={view} onChange={v => { window.__views = [...(window.__views || []), v]; setView(v); }} panelId="panel"/>}/>
 <div id="panel" role="tabpanel" aria-labelledby={'panel-tab-' + view}>{view}</div>
 <SegmentedTabs label="Pair" items={[{ id: 'chat', label: 'Chat', icon }, { id: 'docs', label: 'Docs', icon }]} value={pair} onChange={setPair}/>
 <div style={{ width: 200 }}><RecordPath parts={['A project with quite a long name', { key: 'BCN-17' }]}/></div>
 <nav><a className="deft-nav-row" href="#a" aria-current="page">{icon}Home</a><a className="deft-nav-row" href="#b">{icon}Tasks</a></nav>
 <div><button className="deft-list-row" data-selected={true}>Chosen row</button><button className="deft-list-row" data-selected={false}>Other row</button></div>
 <button className="deft-pill" data-active={true} style={{ background: 'var(--accent-fill)', color: 'white' }}>Filter on</button>
 <button className="deft-pill" data-active={false}>Filter off</button>
 <div style={{ display: 'flex', gap: 8 }}>{[true, false].map(on => <React.Fragment key={String(on)}>
  <button className="deft-pill" data-active={on ? 'true' : undefined} data-drawn={on}>Owner<ChevronDown size={12} aria-hidden="true"/></button>
  <span data-shared={on}><MenuSelect variant="filter" active={on} ariaLabel={on ? 'Chosen owner' : 'Any owner'} value="a" options={[{ value: 'a', label: 'Owner' }, { value: 'b', label: 'Me' }]} onChange={() => {}}/></span></React.Fragment>)}</div>
 <button className="deft-chip">Chip</button>
 <button className="deft-btn deft-btn-secondary">Secondary</button><button className="deft-btn deft-btn-ghost deft-btn-sm">Small</button>
 <button className="deft-btn deft-btn-primary" aria-busy="true">Saving</button>
 <button className="deft-icon-button" aria-label="Icon">{icon}</button>
 <button className="deft-icon-button" aria-label="Star" aria-pressed="true" aria-busy="true">{icon}</button>
 <section aria-label="Short"><PageHeader title="Drives" actions={<button className="deft-btn deft-btn-primary">New drive</button>}/><PageHeader title="Hidden name" note="Hidden note" compact actions={<button className="deft-btn deft-btn-secondary">Import</button>}/></section>
 <label>Name<input className="deft-input"/></label>
 <OverflowMenu label="More" items={[{ label: 'Rename', onClick() {} }, { label: 'Delete', danger: true, onClick() {} }]}/>
 <button className="deft-btn deft-btn-danger" onClick={() => setAsking(true)}>Ask</button>
 <ConfirmDangerous open={asking} onClose={() => setAsking(false)} title="Delete Forge?" body="It cannot come back." confirmWord="forge" confirmLabel="Delete" variant="danger"
   onConfirm={async () => { window.__runs = (window.__runs || 0) + 1; if (window.__runs === 1) throw new Error('Not now'); }}/>
 <div style={{ height: 1200 }}/></main>;
}
createRoot(document.getElementById('root')).render(<Harness/>);`;

let css = '';
let js = '';
let browser: any;
before(async () => {
  css = await appStyles(['src/components/segmented-tabs.tsx', 'src/components/record-key.tsx', 'src/components/page-header.tsx', 'src/components/confirm-dangerous.tsx', 'src/components/overflow-menu.tsx', 'src/components/controls/menu-select.tsx']);
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: HARNESS },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' }, alias: { '@': path.join(web, 'src') }, define: { 'process.env.NODE_ENV': '"test"' },
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

async function open(t: any, { width = 1280, touch = false, theme = 'light', ...options }: { width?: number; touch?: boolean; theme?: 'light' | 'dark'; forcedColors?: 'active'; reducedMotion?: 'no-preference' | 'reduce' } = {}) {
  const context = await browser.newContext({ viewport: { width, height: 800 }, hasTouch: touch, ...options });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', (e: Error) => errors.push(e.message));
  await page.setContent(appHtml({ theme, css }));
  await page.addScriptTag({ content: js });
  await page.getByRole('tab', { name: 'Chat' }).waitFor();
  return { page, errors };
}
const style = (locator: any, ...names: string[]) => locator.evaluate((el: Element, keys: string[]) => { const s = getComputedStyle(el); return Object.fromEntries(keys.map((k) => [k, s.getPropertyValue(k)])); }, names);
const inView = (page: any) => page.waitForFunction(() => {
  const track = document.querySelector('[role="tablist"][aria-label="Lists"]')!;
  const [a, b] = [track.querySelector('[aria-selected="true"]')!.getBoundingClientRect(), track.getBoundingClientRect()];
  return a.left >= b.left - 0.5 && a.right <= b.right + 0.5;
});

for (const width of [320, 360]) test(`${width} px: long tabs scroll inside their own track, the open one is in view and the page never moves sideways`, async (t) => {
  const { page, errors } = await open(t, { width, touch: true });
  const list = page.getByRole('tablist', { name: 'Lists' });
  await inView(page);
  assert.ok(await list.evaluate((el: HTMLElement) => el.scrollWidth > el.clientWidth), 'the track scrolls');
  await list.getByRole('tab').first().focus();
  for (const id of ['hi', 'long', 'done', 'old', 'all', 'old']) {
    await page.keyboard.press(id === 'old' && (await page.evaluate(() => (window as any).__views?.at(-1))) === 'all' ? 'ArrowLeft' : 'ArrowRight');
    await page.waitForFunction((want: string) => (window as any).__views.at(-1) === want && document.activeElement?.id === `panel-tab-${want}` && document.activeElement?.getAttribute('aria-selected') === 'true', id);
    await inView(page);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${id}: no sideways scroll`);
  }
  assert.equal(await page.evaluate(() => window.scrollY), 0, 'the page stays where it was');
  await page.keyboard.press('Home');
  await page.waitForFunction(() => (window as any).__views.at(-1) === 'all');
  assert.equal(await page.getByRole('tabpanel').getAttribute('aria-labelledby'), 'panel-tab-all');
  assert.deepEqual(errors, []);
});

for (const width of [360, 390]) test(`${width} px: a short title and its button share one line; a compact header keeps its actions`, async (t) => {
  const { page } = await open(t, { width, touch: true });
  const part = page.getByRole('region', { name: 'Short' });
  const title = (await part.getByRole('heading', { name: 'Drives' }).boundingBox())!;
  const button = (await part.getByRole('button', { name: 'New drive' }).boundingBox())!;
  assert.ok(button.y < title.y + title.height && button.x >= title.x + title.width - 1, JSON.stringify({ title, button }));
  assert.equal(await part.getByText('Hidden name').isVisible(), false);
  assert.equal(await part.getByText('Hidden note').isVisible(), false);
  assert.equal(await part.getByRole('button', { name: 'Import' }).isVisible(), true);
});

test('a filter made with MenuSelect is the pill of the filter row, on and off; a busy toggle keeps its icon', async (t) => {
  const { page } = await open(t);
  for (const on of [true, false]) {
    const looks = [page.locator(`[data-drawn="${on}"]`), page.locator(`[data-shared="${on}"] > button`)].map(async (pill) => {
      const box = (await pill.boundingBox())!;
      return { width: Math.round(box.width), height: Math.round(box.height), ...(await style(pill, 'color', 'background-color', 'border-top-color', 'border-top-left-radius', 'font-size', 'font-weight', 'padding-left', 'column-gap')) };
    });
    assert.deepEqual(await looks[1], await looks[0]);
  }
  const star = page.getByRole('button', { name: 'Star' });
  assert.equal(await star.locator('svg').isVisible(), true);
  assert.equal(await star.evaluate((el: Element) => getComputedStyle(el, '::before').content), 'none');
});

test('touch: every control is at least 44 px', async (t) => {
  const { page } = await open(t, { width: 360, touch: true });
  const small = await page.evaluate(() => [...document.querySelectorAll('button, a, input')].map((el) => ({ name: el.textContent || el.getAttribute('aria-label') || el.tagName, box: el.getBoundingClientRect() }))
    .filter(({ box }) => box.width < 44 || box.height < 44).map(({ name, box }) => `${name} ${box.width}x${box.height}`));
  assert.deepEqual(small, []);
});

test('laptop: button, input and tab sizes; the tabs hug their labels and do not shift when another is chosen', async (t) => {
  const { page } = await open(t);
  const height = async (locator: any) => Math.round((await locator.boundingBox())!.height);
  assert.equal(await height(page.getByRole('button', { name: 'Secondary' })), 32);
  assert.equal(await height(page.getByRole('button', { name: 'Small' })), 28);
  assert.equal(await height(page.getByRole('textbox', { name: 'Name' })), 36);
  assert.equal(await height(page.getByRole('link', { name: 'Home' })), 32);
  const icon = (await page.getByRole('button', { name: 'Icon' }).boundingBox())!;
  assert.deepEqual([icon.width, icon.height], [32, 32]);
  const pair = page.getByRole('tablist', { name: 'Pair' });
  const widths = () => pair.getByRole('tab').evaluateAll((tabs: Element[]) => tabs.map((el) => el.getBoundingClientRect().width));
  const before = await widths();
  const track = (await pair.boundingBox())!;
  assert.ok(track.width <= before[0] + before[1] + 12, `the track hugs its tabs: ${track.width}`);
  await pair.getByRole('tab', { name: 'Docs' }).click();
  await page.waitForFunction(() => document.querySelector('[aria-label="Pair"] [aria-selected="true"]')!.textContent === 'Docs');
  const after = await widths();
  after.forEach((w: number, i: number) => assert.ok(Math.abs(w - before[i]) < 0.1, `${before} became ${after}`));
  const place = page.getByRole('list').first();
  assert.ok((await place.boundingBox())!.width <= 200, 'a long path stays in its box');
  assert.ok(await place.getByText('BCN-17').evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth + 1), 'the key is whole');
});

for (const theme of ['light', 'dark'] as const) test(`${theme}: what is chosen is raised or soft, also where a screen sets the old fill inline`, async (t) => {
  const { page } = await open(t, { theme });
  const value = (name: string) => page.evaluate((v: string) => { const p = document.createElement('i'); p.style.color = `var(${v})`; document.body.append(p); const c = getComputedStyle(p).color; p.remove(); return c; }, name);
  for (const chosen of [page.getByRole('tab', { name: 'Chat' }), page.getByRole('link', { name: 'Home' })]) {
    const got = await style(chosen, 'background-color', 'color', 'font-weight', 'box-shadow');
    assert.equal(got['background-color'], await value('--raised-bg'));
    assert.equal(got.color, await value('--on-surface'));
    assert.equal(got['font-weight'], '600');
    assert.notEqual(got['box-shadow'], 'none');
    assert.equal((await style(chosen.locator('svg'), 'color')).color, await value('--primary'));
  }
  const filter = await style(page.getByRole('button', { name: 'Filter on' }), 'background-color', 'color', 'font-weight');
  assert.deepEqual(filter, { 'background-color': await value('--bg-active'), color: await value('--primary'), 'font-weight': '600' });
  const row = page.getByRole('button', { name: 'Chosen row' });
  assert.equal((await style(row, 'background-color'))['background-color'], await value('--bg-active'));
  assert.equal(await row.evaluate((el: Element) => getComputedStyle(el, '::before').width), '2px');
  assert.equal(await page.getByRole('button', { name: 'Other row' }).evaluate((el: Element) => getComputedStyle(el, '::before').content), 'none');
});

test('the keyboard: every control shows the ring', async (t) => {
  const { page } = await open(t);
  const bare: string[] = [];
  for (let i = 0; i < 40; i += 1) {
    await page.keyboard.press('Tab');
    const seen = await page.evaluate(() => { const el = document.activeElement!; const s = getComputedStyle(el); return { name: el.textContent || el.getAttribute('aria-label') || el.tagName, field: el.tagName === 'INPUT', outline: `${s.outlineStyle} ${s.outlineWidth}`, shadow: s.boxShadow, body: el === document.body }; });
    if (seen.body) break;
    // A field's ring lies against its edge.
    if (seen.field ? seen.shadow === 'none' : seen.outline !== 'solid 2px') bare.push(`${seen.name}: ${seen.outline}`);
    if (seen.name === 'Ask') break;
    assert.ok(i < 39, 'the last control was reached');
  }
  assert.deepEqual(bare, []);
});

test('high contrast: an outline for what is chosen, a thicker one for focus', async (t) => {
  const { page } = await open(t, { forcedColors: 'active' });
  const outline = async (locator: any) => Object.values(await style(locator, 'outline-style', 'outline-width')).join(' ');
  for (const chosen of [page.getByRole('tab', { name: 'Chat' }), page.getByRole('link', { name: 'Home' }), page.getByRole('button', { name: 'Chosen row' }), page.getByRole('button', { name: 'Filter on' })]) assert.equal(await outline(chosen), 'solid 2px');
  for (const other of [page.getByRole('tab', { name: 'Docs' }), page.getByRole('link', { name: 'Tasks' }), page.getByRole('button', { name: 'Filter off' })]) assert.match(await outline(other), /^none/);
  await page.getByRole('tab', { name: 'Chat' }).focus();
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(() => document.activeElement?.textContent === 'Docs' && document.activeElement.getAttribute('aria-selected') === 'true');
  assert.equal(await outline(page.getByRole('tab', { name: 'Docs' })), 'solid 3px');
  assert.match((await style(page.getByRole('tab', { name: 'Docs' }), 'text-decoration-line'))['text-decoration-line'], /underline/, 'and it still says it is chosen');
});

for (const reducedMotion of ['no-preference', 'reduce'] as const) test(`busy, motion ${reducedMotion}: a ring beside the label`, async (t) => {
  const { page } = await open(t, { reducedMotion });
  const ring = await page.getByRole('button', { name: 'Saving' }).evaluate((el: Element) => { const s = getComputedStyle(el, '::before'); return [s.width, s.animationName]; });
  assert.deepEqual(ring, ['12px', reducedMotion === 'reduce' ? 'none' : 'deft-busy']);
});

test('ConfirmDangerous: the word unlocks the red button, a failure keeps the person in the dialog, and focus goes back', async (t) => {
  const { page } = await open(t);
  const ask = page.getByRole('button', { name: 'Ask' });
  await ask.click();
  const dialog = page.getByRole('dialog', { name: 'Delete Forge?' });
  const input = dialog.getByRole('textbox', { name: /Type forge to confirm/ });
  await page.waitForFunction(() => document.activeElement?.tagName === 'INPUT');
  const confirm = dialog.getByRole('button', { name: 'Delete', exact: true });
  await input.fill('Forge');
  assert.equal(await confirm.isDisabled(), true, 'the case matters');
  await input.fill('forge');
  await page.keyboard.press('Enter');
  await dialog.getByRole('alert').getByText('Not now').waitFor();
  await page.waitForFunction(() => document.activeElement?.tagName === 'INPUT');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.activeElement?.textContent === 'Ask');
  await ask.click();
  await input.fill('forge');
  await confirm.click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => (window as any).__runs), 2);
});
