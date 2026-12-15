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
import { ChoiceList } from './src/components/controls/choice-list';
import { AppDialog } from './src/components/overlay-primitives';
import { useAnnounceScreen, useArrivalMotion, useScreenEntrance } from './src/lib/motion';
// Every Element.animate call, recorded as it is made: what played does not depend on when the test looks.
window.__played = [];
const animate = Element.prototype.animate;
Element.prototype.animate = function (frames, options) {
  const list = Array.isArray(frames) ? frames : [frames];
  window.__played.push({ on: this.getAttribute('data-probe') ?? this.getAttribute('data-message-id') ?? this.className, frames: JSON.parse(JSON.stringify(list)), duration: typeof options === 'number' ? options : options && options.duration });
  return animate.call(this, frames, options);
};
function Screen() {
  const [route, setRoute] = useState('/tasks'), [, setTick] = useState(0), [fixed, setFixed] = useState(false), box = useRef(null);
  const entrance = useScreenEntrance(box);
  useAnnounceScreen(route, entrance);
  return <section>
    <button onClick={() => setRoute((r) => r === '/knowledge' ? '/drive' : '/knowledge')}>Go elsewhere</button>
    <button onClick={() => setTick(n => n + 1)}>Re-render</button>
    <button onClick={() => setFixed(f => !f)}>Toggle fixed panel</button>
    <button onClick={() => { setRoute((r) => r + '/next'); setTimeout(() => setFixed(true), 40); }}>Go and open a panel</button>
    <div ref={box} data-probe="screen" style={{ overflow: 'hidden' }}>{route}{fixed && <div data-fixed="" className="fixed inset-0" style={{ background: 'transparent', pointerEvents: 'none' }}/>}</div>
  </section>;
}
function Messages() {
  const [ids, setIds] = useState(['m1', 'm2', 'm3']), [hidden, setHidden] = useState(false), box = useRef(null);
  const mark = useArrivalMotion('room', box);
  return <section>
    <button onClick={() => { const id = 'm' + (ids.length + 1); mark(id); setIds(list => [...list, id]); }}>New message</button>
    <button onClick={() => setIds(list => ['o3', 'o2', 'o1', ...list])}>Older messages</button>
    <button onClick={() => setHidden(h => !h)}>Toggle list</button>
    <ol ref={box} aria-label="Messages" hidden={hidden}>{ids.map(id => <li key={id} data-message-id={id}>{id}</li>)}</ol>
  </section>;
}
function Harness() {
  const [pair, setPair] = useState('chat'), [owner, setOwner] = useState('a'), [checked, setChecked] = useState(false), [open, setOpen] = useState(false), [on, setOn] = useState(false), [choice, setChoice] = useState('a');
  return <main data-ready style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 12, padding: 12 }}>
    <SegmentedTabs label="Pair" items={[{ id: 'chat', label: 'Chat' }, { id: 'docs', label: 'Documents and files' }]} value={pair} onChange={setPair}/>
    <MenuSelect ariaLabel="Owner" value={owner} options={[{ value: 'a', label: 'Anyone' }, { value: 'b', label: 'Me' }]} onChange={setOwner}/>
    <Checkbox checked={checked} onChange={setChecked} ariaLabel="Done"/>
    <ChoiceList name="pace" ariaLabel="Pace" value={choice} options={[{ value: 'a', label: 'Steady', description: 'One a day' }, { value: 'b', label: 'Quick', description: 'Two a day' }]} onChange={setChoice}/>
    <button type="button" role="switch" aria-checked={on} aria-label="Active" onClick={() => setOn(!on)} className="deft-control deft-control-sm flex items-center justify-center">
      <span className="deft-switch relative block h-[18px] w-8 rounded-full border" style={{ background: on ? 'var(--accent-fill)' : 'var(--outline)' }}>
        <span data-thumb="" className="deft-switch-thumb absolute top-px h-3.5 w-3.5 rounded-full" style={{ background: 'white', left: 1, transform: on ? 'translateX(14px)' : 'none' }}/>
      </span>
    </button>
    <button className="deft-btn deft-btn-secondary" onClick={() => setOpen(true)}>Open dialog</button>
    <button className="deft-icon-button" aria-label="Icon">+</button>
    <button className="deft-btn deft-btn-secondary">Press me</button>
    <button className="deft-pill" data-active="false">Filter</button>
    <div className="skeleton" data-skeleton="" style={{ width: 120, height: 16 }}/>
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
  css = await appStyles(['src/components/segmented-tabs.tsx', 'src/components/controls/menu-select.tsx', 'src/components/controls/checkbox.tsx', 'src/components/controls/choice-list.tsx', 'src/ui-tests/motion-mounted.test.ts']);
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

type Played = { on: string; frames: Record<string, unknown>[]; duration: number };
const played = (page: any): Promise<Played[]> => page.evaluate(() => (window as any).__played);
const props = (frames: Record<string, unknown>[]) => [...new Set(frames.flatMap((frame) => Object.keys(frame).filter((key) => !['offset', 'easing', 'composite'].includes(key))))].sort();

test('the tab pill slides to the chosen tab by translate and width, then hands the fill back and leaves no size behind', async (t) => {
  const page = await open(t);
  const track = page.getByRole('tablist', { name: 'Pair' });
  assert.equal(await track.evaluate((el: Element) => el.hasAttribute('data-sliding')), false, 'nothing slides on the first render');
  // Clicked and read in one step, with the slide paused: a slow runner cannot miss it.
  const flight = await track.evaluate(async (el: HTMLElement) => {
    const tabs = el.querySelectorAll<HTMLElement>('[role="tab"]');
    tabs[1]!.click();
    // React applies a click's update in a microtask: let it commit, then read before a frame passes.
    await Promise.resolve();
    await Promise.resolve();
    const pill = el.querySelector<HTMLElement>('.deft-tab-indicator')!;
    const [run] = pill.getAnimations();
    run?.pause();
    const chosen = getComputedStyle(tabs[1]!);
    return { sliding: el.hasAttribute('data-sliding'), pill: getComputedStyle(pill).opacity, chosenFill: chosen.backgroundColor, chosenRing: chosen.boxShadow, left: tabs[1]!.offsetLeft, width: tabs[1]!.offsetWidth, fromLeft: tabs[0]!.offsetLeft, fromWidth: tabs[0]!.offsetWidth };
  });
  assert.equal(flight.sliding, true, 'the track lends the chosen fill to the pill');
  assert.equal(flight.pill, '1');
  assert.deepEqual([flight.chosenFill, flight.chosenRing], ['rgba(0, 0, 0, 0)', 'none'], 'one pill: the chosen tab draws none of its own while it slides');
  const slide = (await played(page)).find((run) => String(run.on).includes('deft-tab-indicator'))!;
  assert.deepEqual(props(slide.frames), ['transform', 'width'], 'translate and the width of the lone indicator, nothing else');
  assert.deepEqual(slide.frames.map((frame) => [frame.transform, frame.width]), [[`translateX(${flight.fromLeft}px)`, `${flight.fromWidth}px`], [`translateX(${flight.left}px)`, `${flight.width}px`]]);
  assert.equal(slide.duration, 180);
  // The first frame of the hand-over: read as the track stops sliding, before anything paints. The chosen fill is back
  // solid, with no background transition fading it in from transparent.
  const handoff = await track.evaluate((el: HTMLElement) => new Promise<{ fill: string; transitions: string[] }>((resolve) => {
    const watch = new MutationObserver(() => {
      if (el.hasAttribute('data-sliding')) return;
      watch.disconnect();
      const chosen = el.querySelector('[aria-selected="true"]')!;
      resolve({ fill: getComputedStyle(chosen).backgroundColor, transitions: chosen.getAnimations().map((run) => String((run as CSSTransition).transitionProperty ?? run.id)) });
    });
    watch.observe(el, { attributes: true, attributeFilter: ['data-sliding'] });
    el.querySelector<HTMLElement>('.deft-tab-indicator')!.getAnimations()[0]!.play();
  }));
  await page.waitForFunction(() => {
    const el = document.querySelector('[aria-label="Pair"]')!;
    return !el.hasAttribute('data-sliding') && !el.hasAttribute('data-settling');
  });
  const rest = await track.evaluate((el: HTMLElement) => {
    const pill = el.querySelector<HTMLElement>('.deft-tab-indicator')!;
    const chosen = el.querySelector('[aria-selected="true"]')!;
    return { fill: getComputedStyle(chosen).backgroundColor, ring: getComputedStyle(chosen).boxShadow !== 'none', pill: getComputedStyle(pill).opacity, width: pill.getBoundingClientRect().width, style: pill.getAttribute('style') ?? '', running: pill.getAnimations().length, hoverFade: getComputedStyle(chosen).transitionProperty };
  });
  assert.deepEqual([rest.ring, rest.pill, rest.width, rest.style, rest.running], [true, '0', 0, '', 0], 'the tab draws its own pill again; the indicator keeps no size');
  assert.match(rest.hoverFade, /background-color/, 'the hover fade of 169 is back at rest');
  assert.notEqual(rest.fill, 'rgba(0, 0, 0, 0)');
  assert.deepEqual(handoff, { fill: rest.fill, transitions: [] }, 'no blink: the fill is whole on the first frame, and nothing fades it in');
});

test('a new screen fades in on a route change, not on the first load and not on a re-render', async (t) => {
  const page = await open(t);
  const screens = async () => (await played(page)).filter((run) => run.on === 'screen');
  assert.equal((await screens()).length, 0, 'not on the first load');
  await page.getByRole('button', { name: 'Re-render' }).click();
  assert.equal((await screens()).length, 0, 'not on a re-render');
  await page.getByRole('button', { name: 'Go elsewhere' }).click();
  const [run] = await screens();
  assert.equal((await screens()).length, 1, 'on a new route');
  assert.deepEqual([props(run!.frames), run!.duration], [['opacity', 'translate'], 240]);
  await page.getByRole('button', { name: 'Re-render' }).click();
  assert.equal((await screens()).length, 1, 'once');
});

test('with something fixed inside, the screen only fades, and what is fixed keeps the whole viewport during and after', async (t) => {
  const page = await open(t);
  const screens = async () => (await played(page)).filter((run) => run.on === 'screen');
  await page.getByRole('button', { name: 'Toggle fixed panel' }).click();
  // Moved and read in one step, with the entrance paused halfway.
  const during = await page.evaluate(async () => {
    [...document.querySelectorAll('button')].find((b) => b.textContent === 'Go elsewhere')!.click();
    await Promise.resolve();
    await Promise.resolve();
    const run = document.querySelector('[data-probe="screen"]')!.getAnimations()[0]!;
    run.pause();
    run.currentTime = 120;
    const box = document.querySelector('[data-fixed]')!.getBoundingClientRect();
    return { box: [box.left, box.top, box.width, box.height], viewport: [innerWidth, innerHeight] };
  });
  assert.deepEqual(props((await screens())[0]!.frames), ['opacity'], 'no translate: it would hold what is fixed');
  assert.deepEqual(during.box, [0, 0, ...during.viewport], 'the panel covers the viewport during the entrance');
  await page.evaluate(() => document.querySelector('[data-probe="screen"]')!.getAnimations()[0]!.finish());
  const box = await page.locator('[data-fixed]').boundingBox();
  assert.deepEqual([box.x, box.y, box.width, box.height], [0, 0, ...during.viewport], 'and after');
  await page.getByRole('button', { name: 'Toggle fixed panel' }).click();
  // A panel that opens while the screen rises: from then on only the fade.
  const late = await page.evaluate(async () => {
    [...document.querySelectorAll('button')].find((b) => b.textContent === 'Go and open a panel')!.click();
    await Promise.resolve();
    await Promise.resolve();
    const run = document.querySelector('[data-probe="screen"]')!.getAnimations()[0]!;
    run.pause();
    return new Promise<{ frames: string[]; box: number[] }>((done) => {
      new MutationObserver((_records, observer) => {
        if (!document.querySelector('[data-fixed]')) return;
        observer.disconnect();
        queueMicrotask(() => {
          const frames = (run.effect as KeyframeEffect).getKeyframes().flatMap((frame) => Object.keys(frame).filter((key) => !['offset', 'easing', 'composite', 'computedOffset'].includes(key)));
          const rect = document.querySelector('[data-fixed]')!.getBoundingClientRect();
          done({ frames: [...new Set(frames)].sort(), box: [rect.left, rect.top, rect.width, rect.height] });
        });
      }).observe(document.body, { subtree: true, childList: true });
    });
  });
  assert.deepEqual(late.frames, ['opacity'], 'the rise was dropped when the panel came');
  assert.deepEqual(late.box, [0, 0, ...during.viewport]);
});

test('a message that arrives rises in once; the list at load, older pages and a list shown again do not', async (t) => {
  const page = await open(t);
  const rows = async () => (await played(page)).filter((run) => /^[mo]\d/.test(String(run.on))).map((run) => run.on);
  assert.deepEqual(await rows(), [], 'the list at load');
  await page.getByRole('button', { name: 'New message' }).click();
  await page.locator('li[data-message-id="m4"]').waitFor();
  assert.deepEqual(await rows(), ['m4']);
  const rise = (await played(page)).find((run) => run.on === 'm4')!;
  assert.deepEqual([props(rise.frames), rise.duration], [['opacity', 'translate'], 180]);
  // Its own rise ends first, so whatever runs later is a replay.
  await page.locator('li[data-message-id="m4"]').evaluate((el: Element) => Promise.all(el.getAnimations().map((run) => run.finished)));
  await page.getByRole('button', { name: 'Older messages' }).click();
  await page.getByRole('button', { name: 'Toggle list' }).click();
  await page.getByRole('button', { name: 'New message' }).click();
  await page.getByRole('button', { name: 'Toggle list' }).click();
  await page.locator('li[data-message-id="m8"]').waitFor();
  assert.deepEqual(await rows(), ['m4'], 'older pages, and what came while the list was hidden, never play');
  assert.equal(await page.locator('ol[aria-label="Messages"]').evaluate((el: Element) => el.getAnimations({ subtree: true }).length), 0, 'showing the list again replays nothing');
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
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Owner: Anyone');
  await page.getByRole('button', { name: 'Open dialog' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor();
  assert.equal(await animationName(dialog), 'deft-pop-in');
  assert.equal(await animationName(page.locator('.deft-scrim')), 'deft-fade-in');
  await dialog.getByRole('button', { name: 'Save' }).click();
  assert.equal(await page.locator('[role="dialog"]').count(), 0, 'gone at once');
});

test('a switch slides its thumb, a checkbox and a radio grow their marks, a button and a pill give under a press', async (t) => {
  const page = await open(t);
  const tick = page.locator('label:has([aria-label="Done"]) .deft-check-mark');
  assert.equal(await tick.evaluate((el: Element) => getComputedStyle(el).opacity), '0', 'no tick while unchecked');
  await page.getByRole('checkbox', { name: 'Done' }).check({ force: true });
  await page.waitForFunction(() => getComputedStyle(document.querySelector('label:has([aria-label="Done"]) .deft-check-mark')!).opacity === '1');
  const dots = page.getByRole('radiogroup', { name: 'Pace' }).locator('.deft-check-mark');
  assert.equal(await dots.count(), 2, 'both dots are there, so the chosen one can grow in');
  assert.deepEqual(await dots.evaluateAll((all: Element[]) => all.map((el) => [el.getAttribute('data-on'), getComputedStyle(el).opacity, getComputedStyle(el).transitionProperty])), [['true', '1', 'opacity, scale'], ['false', '0', 'opacity, scale']]);
  await page.getByRole('radio', { name: /Quick/ }).check({ force: true });
  await page.waitForFunction(() => [...document.querySelectorAll('[aria-label="Pace"] .deft-check-mark')].map((el) => getComputedStyle(el).opacity).join() === '0,1');
  const thumb = page.locator('[data-thumb]');
  assert.match(await thumb.evaluate((el: Element) => getComputedStyle(el).transitionProperty), /transform/);
  await page.getByRole('switch', { name: 'Active' }).click();
  await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-thumb]')!).transform === 'matrix(1, 0, 0, 1, 14, 0)');
  for (const name of ['Press me', 'Filter']) {
    const press = page.getByRole('button', { name, exact: true });
    const timing = await press.evaluate((el: Element) => { const s = getComputedStyle(el); const list = s.transitionProperty.split(', '); return s.transitionDuration.split(', ')[list.indexOf('scale')]; });
    assert.equal(timing, '0.12s', `${name}: the press eases over the fast token`);
    await press.hover();
    await page.mouse.down();
    await page.waitForFunction((label: string) => getComputedStyle([...document.querySelectorAll('button')].find((b) => b.textContent === label)!).scale === '0.98', name);
    await page.mouse.up();
  }
});

test('the skeleton shimmer is a clipped highlight moved by translate', async (t) => {
  const page = await open(t);
  const shimmer = await page.locator('[data-skeleton]').evaluate((el: Element) => {
    const runs = el.getAnimations({ subtree: true });
    const frames = runs.flatMap((run) => (run.effect as KeyframeEffect).getKeyframes().flatMap((frame) => Object.keys(frame).filter((key) => !['offset', 'easing', 'composite', 'computedOffset'].includes(key))));
    return { count: runs.length, pseudo: runs.map((run) => (run.effect as KeyframeEffect).pseudoElement), frames: [...new Set(frames)], overflow: getComputedStyle(el).overflow, image: getComputedStyle(el).backgroundImage };
  });
  assert.deepEqual(shimmer, { count: 1, pseudo: ['::after'], frames: ['translate'], overflow: 'hidden', image: 'none' });
});

test('reduced motion: nothing slides, grows, rises or fades in; only colours may still fade', async (t) => {
  const page = await open(t, 'reduce');
  const track = page.getByRole('tablist', { name: 'Pair' });
  await track.getByRole('tab', { name: 'Documents and files' }).click();
  assert.deepEqual(await track.evaluate((el: HTMLElement) => [el.hasAttribute('data-sliding'), el.querySelector('.deft-tab-indicator')!.getAnimations().length]), [false, 0]);
  await page.getByRole('button', { name: 'Go elsewhere' }).click();
  await page.getByRole('button', { name: 'New message' }).click();
  await page.locator('li[data-message-id="m4"]').waitFor();
  assert.deepEqual(await played(page), [], 'no screen, row or pill animation was even started');
  await page.getByRole('button', { name: /^Owner/ }).click();
  assert.equal(await animationName(page.getByRole('menu')), 'none');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Open dialog' }).click();
  assert.equal(await animationName(page.getByRole('dialog')), 'none');
  assert.equal(await animationName(page.locator('.deft-scrim')), 'none');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('[data-skeleton]').evaluate((el: Element) => el.getAnimations({ subtree: true }).length), 0, 'the skeleton is still');
  // Every transition left on these controls is a colour: nothing moves or grows.
  const moving = await page.evaluate(() => [...document.querySelectorAll('.deft-btn, .deft-icon-button, .deft-pill, .deft-tab, .deft-switch, .deft-switch-thumb, .deft-check-box, .deft-check-mark')].flatMap((el) => {
    const style = getComputedStyle(el);
    const names = style.transitionProperty.split(', ');
    const times = style.transitionDuration.split(', ');
    return names.map((name, at) => [(el.getAttribute('class') ?? '').split(' ')[0], name, Number.parseFloat(times[at % times.length]!)] as const).filter(([, , time]) => time > 0).map(([owner, name]) => `${owner}:${name}`);
  }));
  const colours = new Set(['color', 'background-color', 'border-color']);
  assert.ok(moving.length > 0, 'colours still fade on buttons and tabs');
  assert.deepEqual(moving.filter((entry: string) => !colours.has(entry.split(':')[1]!)), [], `only colours: ${moving.join(' ')}`);
});
