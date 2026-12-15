import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// Motion (170) in a browser: the tab pill slides by transform, a new screen fades in only on a real change, a new
// message rises in but the list at load does not, menus and dialogs grow in and leave at once, and under reduced motion
// all of it stops. motion.test.ts holds the tokens and the rules without a browser.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const HARNESS = `
import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { SegmentedTabs } from './src/components/segmented-tabs';
import { MenuSelect } from './src/components/controls/menu-select';
import { Checkbox } from './src/components/controls/checkbox';
import { AppDialog } from './src/components/overlay-primitives';
import { useArrivals, useScreenEnter } from './src/lib/motion';
// Counts what the screen hook plays.
const animate = Element.prototype.animate;
Element.prototype.animate = function (...args) { if (this.hasAttribute && this.hasAttribute("data-probe")) window.__screens = (window.__screens || 0) + 1; return animate.apply(this, args); };
function Screen() {
  const [route, setRoute] = useState('/tasks'), [, setTick] = useState(0), box = useRef(null);
  useScreenEnter(box, route);
  return <section>
    <button onClick={() => setRoute('/knowledge')}>Go to Knowledge</button>
    <button onClick={() => setTick(n => n + 1)}>Re-render</button>
    <div ref={box} data-probe="">{route}</div>
  </section>;
}
function Messages() {
  const [ids, setIds] = useState(['m1', 'm2', 'm3']);
  const arrived = useArrivals('room', ids);
  return <section>
    <button onClick={() => setIds(list => [...list, 'm' + (list.length + 1)])}>New message</button>
    <button onClick={() => setIds(list => ['o3', 'o2', 'o1', ...list])}>Older messages</button>
    <ol aria-label="Messages">{ids.map(id => <li key={id} data-id={id} className={arrived.has(id) ? 'deft-motion-arrive' : undefined}>{id}</li>)}</ol>
  </section>;
}
function Harness() {
  const [pair, setPair] = useState('chat'), [owner, setOwner] = useState('a'), [checked, setChecked] = useState(false), [open, setOpen] = useState(false), [on, setOn] = useState(false);
  return <main data-ready style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 12, padding: 12 }}>
    <SegmentedTabs label="Pair" items={[{ id: 'chat', label: 'Chat' }, { id: 'docs', label: 'Documents and files' }]} value={pair} onChange={setPair}/>
    <MenuSelect ariaLabel="Owner" value={owner} options={[{ value: 'a', label: 'Anyone' }, { value: 'b', label: 'Me' }]} onChange={setOwner}/>
    <Checkbox checked={checked} onChange={setChecked} ariaLabel="Done"/>
    <button type="button" role="switch" aria-checked={on} aria-label="Active" onClick={() => setOn(!on)} className="deft-control deft-control-sm flex items-center justify-center">
      <span className="deft-switch relative block h-[18px] w-8 rounded-full border" style={{ background: on ? 'var(--accent-fill)' : 'var(--outline)' }}>
        <span data-thumb="" className="deft-switch-thumb absolute top-px h-3.5 w-3.5 rounded-full" style={{ background: 'white', left: 1, transform: on ? 'translateX(14px)' : 'none' }}/>
      </span>
    </button>
    <button className="deft-btn deft-btn-secondary" onClick={() => setOpen(true)}>Open dialog</button>
    <AppDialog open={open} onClose={() => setOpen(false)} title="Rename"><button className="deft-btn deft-btn-primary" onClick={() => setOpen(false)}>Save</button></AppDialog>
    <Screen/>
    <Messages/>
  </main>;
}
createRoot(document.getElementById('root')).render(<Harness/>);
`;

let css = '';
let js = '';
let browser: any;
before(async () => {
  css = await appStyles(['src/components/segmented-tabs.tsx', 'src/components/controls/menu-select.tsx', 'src/components/controls/checkbox.tsx', 'src/ui-tests/motion-mounted.test.ts']);
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: HARNESS },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' }, alias: { '@': path.join(web, 'src') }, define: { 'process.env.NODE_ENV': '"test"' },
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

async function open(t: any, reducedMotion: 'no-preference' | 'reduce' = 'no-preference') {
  const context = await browser.newContext({ viewport: { width: 1024, height: 800 }, reducedMotion });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', (e: Error) => errors.push(e.message));
  await page.setContent(appHtml({ theme: 'light', css }));
  await page.addScriptTag({ content: js });
  await page.locator('[data-ready]').waitFor();
  t.after(() => assert.deepEqual(errors, []));
  return page;
}
const token = (page: any, name: string) => page.evaluate((n: string) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name);
const animationName = (locator: any) => locator.evaluate((el: Element) => getComputedStyle(el).animationName);

test('the tokens reach the page, and under reduced motion the central rule makes them 0', async (t) => {
  const page = await open(t);
  assert.deepEqual([await token(page, '--motion-fast'), await token(page, '--motion-base'), await token(page, '--motion-slow')], ['120ms', '180ms', '240ms']);
  const calm = await open(t, 'reduce');
  assert.deepEqual([await token(calm, '--motion-fast'), await token(calm, '--motion-base'), await token(calm, '--motion-slow'), await token(calm, '--motion-rise')], ['0ms', '0ms', '0ms', '0px']);
});

test('the tab pill slides to the chosen tab by transform, and at rest the chosen tab is raised as before', async (t) => {
  const page = await open(t);
  const track = page.getByRole('tablist', { name: 'Pair' });
  const docs = track.getByRole('tab', { name: 'Documents and files' });
  assert.equal(await track.evaluate((el: Element) => el.hasAttribute('data-sliding')), false, 'nothing slides on the first render');
  await docs.click();
  const flight = await track.evaluate((el: HTMLElement) => {
    const pill = el.querySelector<HTMLElement>('.deft-tab-indicator')!;
    const tab = el.querySelectorAll<HTMLElement>('[role="tab"]')[1]!;
    const [run] = pill.getAnimations();
    const frames = run ? (run.effect as KeyframeEffect).getKeyframes() : [];
    return { sliding: el.hasAttribute('data-sliding'), props: frames.flatMap((frame) => Object.keys(frame).filter((key) => !['offset', 'easing', 'composite', 'computedOffset'].includes(key))), last: frames.at(-1)?.transform, left: tab.offsetLeft, width: pill.style.width, tabWidth: `${tab.offsetWidth}px`, duration: run?.effect?.getTiming().duration };
  });
  assert.equal(flight.sliding, true, 'the track lends the chosen fill to the pill');
  assert.deepEqual([...new Set(flight.props)], ['transform'], 'only transform moves');
  assert.equal(flight.last, `translateX(${flight.left}px)`, 'it ends on the chosen tab');
  assert.equal(flight.width, flight.tabWidth);
  assert.equal(flight.duration, 180);
  await page.waitForFunction(() => !document.querySelector('[aria-label="Pair"]')!.hasAttribute('data-sliding'));
  const rest = await docs.evaluate((el: Element) => {
    const pill = el.parentElement!.querySelector('.deft-tab-indicator')!;
    return { tab: getComputedStyle(el).boxShadow !== 'none', pill: getComputedStyle(pill).opacity, transform: getComputedStyle(pill).transform };
  });
  assert.deepEqual([rest.tab, rest.pill], [true, '0'], 'the tab draws its own pill again');
  assert.match(rest.transform, /^matrix\(1, 0, 0, 1, [\d.]+, 0\)$/);
});

test('a new screen fades in on a route change, not on the first load and not on a re-render', async (t) => {
  const page = await open(t);
  const played = () => page.evaluate(() => (window as any).__screens ?? 0);
  assert.equal(await played(), 0, 'not on the first load');
  await page.getByRole('button', { name: 'Re-render' }).click();
  assert.equal(await played(), 0, 'not on a re-render');
  await page.getByRole('button', { name: 'Go to Knowledge' }).click();
  assert.equal(await played(), 1, 'on a new route');
  const run = await page.locator('[data-probe]').evaluate((el: Element) => { const [a] = el.getAnimations(); return a && { id: a.id, duration: a.effect!.getTiming().duration, props: Object.keys((a.effect as KeyframeEffect).getKeyframes()[0]!).sort() }; });
  assert.deepEqual(run, { id: 'deft-screen-enter', duration: 240, props: ['composite', 'computedOffset', 'easing', 'offset', 'opacity', 'translate'] });
  await page.getByRole('button', { name: 'Re-render' }).click();
  assert.equal(await played(), 1, 'once');
});

test('a message that arrives rises in; the list at load and older pages do not', async (t) => {
  const page = await open(t);
  const moving = () => page.locator('ol[aria-label="Messages"] li').evaluateAll((items: HTMLElement[]) => items.filter((li) => li.classList.contains('deft-motion-arrive')).map((li) => li.dataset.id));
  assert.deepEqual(await moving(), [], 'the list at load');
  await page.getByRole('button', { name: 'New message' }).click();
  assert.deepEqual(await moving(), ['m4']);
  assert.equal(await animationName(page.locator('li[data-id="m4"]')), 'deft-rise-in');
  await page.getByRole('button', { name: 'Older messages' }).click();
  assert.deepEqual(await moving(), ['m4'], 'older pages read back');
});

test('a menu grows from its button and a dialog grows in; both leave at once and the focus goes back', async (t) => {
  const page = await open(t);
  const button = page.getByRole('button', { name: /^Owner/ });
  await button.click();
  const menu = page.getByRole('menu');
  await menu.waitFor();
  assert.deepEqual(await menu.evaluate((el: Element) => { const s = getComputedStyle(el); return [s.animationName, s.animationDuration, s.transformOrigin.split(' ')[1]]; }), ['deft-pop-in', '0.18s', '0px'], 'from the top, at the button');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('[role="menu"]').count(), 0, 'gone at once');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Owner: Anyone');
  await page.getByRole('button', { name: 'Open dialog' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor();
  assert.equal(await animationName(dialog), 'deft-pop-in');
  assert.equal(await animationName(page.locator('.deft-scrim')), 'deft-fade-in');
  await dialog.getByRole('button', { name: 'Save' }).click();
  assert.equal(await page.locator('[role="dialog"]').count(), 0, 'gone at once');
});

test('a switch slides its thumb, a checkbox grows its tick, a button gives under a press', async (t) => {
  const page = await open(t);
  const tick = page.locator('.deft-check-mark');
  assert.equal(await tick.evaluate((el: Element) => getComputedStyle(el).opacity), '0', 'no tick while unchecked');
  await page.getByRole('checkbox', { name: 'Done' }).check({ force: true });
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.deft-check-mark')!).opacity === '1');
  const thumb = page.locator('[data-thumb]');
  assert.match(await thumb.evaluate((el: Element) => getComputedStyle(el).transitionProperty), /transform/);
  await page.getByRole('switch', { name: 'Active' }).click();
  await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-thumb]')!).transform === 'matrix(1, 0, 0, 1, 14, 0)');
  const press = page.getByRole('button', { name: 'Open dialog' });
  await press.hover();
  await page.mouse.down();
  await page.waitForFunction(() => getComputedStyle([...document.querySelectorAll('button')].find((b) => b.textContent === 'Open dialog')!).scale === '0.98');
  await page.mouse.up();
});

test('reduced motion: nothing slides, grows, rises or fades in', async (t) => {
  const page = await open(t, 'reduce');
  const track = page.getByRole('tablist', { name: 'Pair' });
  await track.getByRole('tab', { name: 'Documents and files' }).click();
  assert.deepEqual(await track.evaluate((el: HTMLElement) => [el.hasAttribute('data-sliding'), el.querySelector('.deft-tab-indicator')!.getAnimations().length]), [false, 0]);
  await page.getByRole('button', { name: 'Go to Knowledge' }).click();
  assert.equal(await page.evaluate(() => (window as any).__screens ?? 0), 0, 'the screen does not fade');
  await page.getByRole('button', { name: 'New message' }).click();
  assert.equal(await animationName(page.locator('li[data-id="m4"]')), 'none');
  await page.getByRole('button', { name: /^Owner/ }).click();
  assert.equal(await animationName(page.getByRole('menu')), 'none');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Open dialog' }).click();
  assert.equal(await animationName(page.getByRole('dialog')), 'none');
  assert.equal(await animationName(page.locator('.deft-scrim')), 'none');
  const durations = await page.evaluate(() => [...document.querySelectorAll('.deft-check-mark, [data-thumb], .deft-btn')].map((el) => getComputedStyle(el).transitionDuration.split(', ').map(Number.parseFloat).filter((d, i) => i > 2 || el.matches('.deft-check-mark, [data-thumb]'))).flat());
  assert.ok(durations.every((d: number) => d === 0), `instant: ${durations}`);
});
