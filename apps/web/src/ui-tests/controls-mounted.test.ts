import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { takes44 } from '../../test/mounted/tap-area';

// The shared controls (170) in a browser: sizes, what is in view, the keyboard, high contrast and reduced motion.
// controls.test.tsx holds the rules themselves and their colours.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const LONG = 'Donaudampfschifffahrtsgesellschaftskapitaen';
const HARNESS = `
import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { SegmentedTabs } from './src/components/segmented-tabs';
import { RecordPath } from './src/components/record-key';
import { PageHeader } from './src/components/page-header';
import { ConfirmDangerous } from './src/components/confirm-dangerous';
import { OverflowMenu } from './src/components/overflow-menu';
import { MenuSelect } from './src/components/controls/menu-select';
import { AnchoredOverlay, AppBottomSheet, AppDialog, AppMenu } from './src/components/overlay-primitives';
import { TabStrip } from './src/components/tab-strip';
import { ChevronDown } from 'lucide-react';
const VIEWS = [{ id: 'all', label: 'Everything waiting for you', count: 12 }, { id: 'hi', label: 'आपकी स्वीकृति की प्रतीक्षा में' }, { id: 'long', label: '${LONG}' }, { id: 'done', label: 'Finished by somebody else' }, { id: 'old', label: 'Archived conversations', count: 3 }];
const icon = <svg width="14" height="14" viewBox="0 0 14 14"><circle cx="7" cy="7" r="6" fill="currentColor"/></svg>;
function Harness() {
 const [view, setView] = useState('all'), [pair, setPair] = useState('chat'), [asking, setAsking] = useState(false);
 return <main data-ready style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 12 }}>
 <PageHeader title={'Plans for the ' + '${LONG}'.repeat(2)} note="One quiet line." actions={<button className="deft-btn deft-btn-primary">Create a drive</button>} tabs={<SegmentedTabs label="Lists" items={VIEWS} value={view} onChange={v => { window.__views = [...(window.__views || []), v]; setView(v); }} panelId="panel"/>}/>
 <div id="panel" role="tabpanel" aria-labelledby={'panel-tab-' + view}>{view}</div>
 <SegmentedTabs label="Pair" items={[{ id: 'chat', label: 'Chat', icon }, { id: 'docs', label: 'Docs', icon }]} value={pair} onChange={setPair}/>
 <div style={{ width: 200 }}><RecordPath parts={['A project with quite a long name', { key: 'BCN-17' }]}/></div>
 <nav><a className="deft-nav-row" href="#a" aria-current="page">{icon}Home</a><a className="deft-nav-row" href="#b">{icon}Tasks</a></nav>
 <div><button className="deft-list-row" data-selected={true}>Chosen row</button><button className="deft-list-row" data-selected={false}>Other row</button></div>
 <button className="deft-pill" data-active={true} style={{ background: 'var(--accent-fill)', color: 'white' }}>Filter on</button>
 <button className="deft-pill" data-active={false}>Filter off</button>
 <div className="flex-wrap" style={{ display: 'flex', flexWrap: 'wrap', columnGap: 8 }}>{[true, false].map(on => <React.Fragment key={String(on)}>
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
const LONG = '${LONG}'.repeat(2);
function States() {
 return <main data-ready style={{ padding: 12 }}>
 <section aria-label="Long" style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
  <button className="deft-btn deft-btn-primary">{LONG}</button><button className="deft-btn deft-btn-secondary deft-btn-sm">Approve every change that Forge has asked for today</button>
  <button className="deft-pill">{LONG}</button><button className="deft-pill" data-active={true}>{icon}Waiting for somebody in the product team to answer<span className="deft-count">3</span></button>
  <button className="deft-chip">{LONG}</button><span className="deft-chip">A fact that goes on for rather longer than most of them do</span>
  {['field', 'flat', 'filter'].map(variant => <MenuSelect key={variant} variant={variant} ariaLabel={variant} value="a" options={[{ value: 'a', label: LONG, description: 'One line about it.' }, { value: 'b', label: 'Short', description: 'Another.' }, { value: 'c', label: 'Not now', description: 'Switched off.', disabled: true }]} onChange={() => {}}/>)}
 </section>
 <section aria-label="Crowded" style={{ display: 'flex', gap: 8 }}><span style={{ minWidth: 0, overflow: 'hidden', whiteSpace: 'nowrap' }}>{LONG}</span><div style={{ display: 'flex', gap: 8 }}><button className="deft-btn deft-btn-primary">New drive</button></div></section>
 <input className="deft-input" type="date" aria-label="Day"/><button className="deft-chip" aria-label="Add reaction" style={{ margin: '6px 0' }}>{icon}</button>
 <section aria-label="States">
  <div role="tablist" className="deft-tabs"><button role="tab" className="deft-tab" aria-selected={true}>On tab</button><button role="tab" className="deft-tab" aria-disabled="true">Off tab</button></div>
  <button className="deft-pill" data-active={true}>On pill</button><button className="deft-pill" disabled>Off pill</button>
  <button className="deft-chip" aria-pressed={true}>On chip</button><button className="deft-chip" disabled>Off chip</button>
  <button className="deft-list-row" data-selected={true}>On row</button><button className="deft-list-row" aria-disabled="true">Off row</button>
  <button className="deft-nav-row" aria-current="page">On place</button><button className="deft-nav-row" aria-disabled="true">Off place</button>
  <button className="deft-list-row" data-selected={true} disabled>Chosen off row</button><button className="deft-nav-row" aria-current="page" aria-disabled="true">{icon}Chosen off place</button>
  <button className="deft-btn deft-btn-danger">On delete</button><button className="deft-btn deft-btn-danger" disabled>Off delete</button>
  <button className="deft-pill deft-pill-active">Old main</button>
  <button className="deft-icon-button" aria-label="Toggled" aria-pressed="true">{icon}</button><button className="deft-icon-button" aria-label="Opened" aria-expanded="true">{icon}</button>
  {['pill', 'tab', 'chip', 'menu-item'].map(kind => <button key={kind} className={'deft-' + kind} aria-busy="true">{'Busy ' + kind}</button>)}
 </section></main>;
}
const TITLES = { words: 'Plans '.repeat(34).trim(), letters: 'x'.repeat(200), short: 'Plans' };
function Focus() {
 const [open, setOpen] = useState(''), [rows, setRows] = useState(['Trust', 'Sheet']), [view, setView] = useState('two');
 const menu = useRef(null), more = useRef(null);
 const [inner, setInner] = useState(''), [part, setPart] = useState(true), [extra, setExtra] = useState(false);
 const close = () => setOpen('');
 return <main data-ready style={{ padding: 12 }}><h1>Agents</h1>
 {rows.includes('Trust') && <button onClick={() => setOpen('trust')}>Delete Forge</button>}
 {rows.includes('Sheet') && <button onClick={() => setOpen('sheet')}>Open sheet</button>}
 <button onClick={() => setOpen('dialog')}>Open dialog</button>
 {['words', 'letters', 'short'].map(kind => <React.Fragment key={kind}><button onClick={() => setOpen(kind)}>{'Open ' + kind}</button>
  <AppDialog open={open === kind} onClose={close} title={TITLES[kind]} description={kind === 'short' ? undefined : TITLES[kind].repeat(4)} headerActions={<button className="deft-icon-button" aria-label="Close">{icon}</button>}
   footer={<button className="deft-btn deft-btn-primary">Save</button>}><label>Field<input className="deft-input"/></label></AppDialog></React.Fragment>)}
 <button onClick={() => setOpen('name')}>New name</button><button onClick={() => setOpen('note')}>New note</button>
 <AppDialog open={open === 'name'} onClose={close} title="Name"><input autoFocus className="deft-input" aria-label="Its name"/></AppDialog>
 {open === 'note' && <AppBottomSheet open onClose={close} title="Note"><input autoFocus className="deft-input" aria-label="Its note"/><input className="deft-input" aria-label="Field"/></AppBottomSheet>}
 <button onClick={() => setOpen('outer')}>Open outer</button>
 <AppDialog open={open === 'outer'} onClose={close} title="Outer"><button>First</button>{part && <button onClick={() => setInner('part')}>Remove part</button>}
  <button ref={more} onClick={() => setExtra(true)}>More parts</button>
  <AnchoredOverlay open={extra} onClose={() => setExtra(false)} anchorRef={more} ariaLabel="Parts"><button onClick={() => setInner('ask')}>Ask in the popover</button></AnchoredOverlay>
  <AppDialog open={inner === 'part'} onClose={() => setInner('')} title="Remove it?"><button onClick={() => { setPart(false); setInner(''); }}>Yes, remove</button></AppDialog>
  <AppDialog open={inner === 'ask'} onClose={() => setInner('')} title="Sure?"><button>Sure</button></AppDialog>
 </AppDialog>
 <button onClick={() => setOpen('cut')}>Open cut</button><button onClick={() => setOpen('bare')}>Open bare</button>
 <AppDialog open={open === 'cut' || open === 'bare'} onClose={close} title={open === 'cut' ? TITLES.words : undefined} description="One line here."><button>Fine</button></AppDialog>
 <button ref={menu} onClick={() => setOpen('menu')}>Open menu</button>
 <ConfirmDangerous open={open === 'trust'} onClose={close} title="Delete Forge?" body="It cannot come back." confirmWord="forge" confirmLabel="Delete" variant="danger"
   onConfirm={async () => { await new Promise(done => { window.__finish = done; }); setRows(['Sheet']); }}/>
 <AppBottomSheet open={open === 'sheet'} onClose={close} title="Row"><button onClick={() => { setRows(['Trust']); close(); }}>Remove the row</button></AppBottomSheet>
 <AppMenu open={open === 'menu'} onClose={() => setOpen(now => now === 'menu' ? '' : now)} anchorRef={menu} ariaLabel="Row menu" items={[{ label: 'Rename', onSelect: () => setOpen('dialog') }, { label: 'Name', onSelect: () => setOpen('name') }]}/>
 <AppDialog open={open === 'dialog'} onClose={close} title="Edit" description={'Change ' + LONG + '?'}><p>{LONG}</p><SegmentedTabs label="Parts" items={[{ id: 'one', label: 'One' }, { id: 'two', label: 'Two' }]} value={view} onChange={setView}/>
  <MenuSelect ariaLabel="Trust" value="a" options={[{ value: 'a', label: 'Careful' }, { value: 'b', label: 'Standard' }]} onChange={() => {}}/><button>Last</button><button style={{ display: 'none' }}>Hidden</button></AppDialog>
 </main>;
}
function Narrow() {
 const [step, setStep] = useState(0), [menu, setMenu] = useState(false), row = useRef(null);
 window.__setStep = setStep;
 const items = [{ id: 'one', label: 'Everything waiting', count: step ? 101 : undefined }, { id: 'two', label: 'Finished by others', count: step ? 2048 : undefined }, { id: 'three', label: 'Open' }];
 const [place, setPlace] = useState('one');
 return <main data-ready style={{ padding: 12 }}><button onClick={() => setStep(now => now + 1)}>Next step</button>
 <SegmentedTabs label="Places" activation="manual" items={[{ id: 'one', label: 'Shared with me lately', count: step ? 4096 : undefined }, { id: 'two', label: 'Recent and starred' }, { id: 'three', label: 'Everything in the bin' }]} value={place} onChange={setPlace}/><button>After</button>
 <SegmentedTabs label="Lists" items={step === 2 ? [items[2], items[0], items[1]] : items} value="three" onChange={() => {}}/>
 <TabStrip data-strip>{['Everything waiting', 'Finished by others', 'Archived conversations', 'Last'].map(name => <button key={name} className="deft-pill">{name}</button>)}</TabStrip>
 <nav className="deft-tabs no-scrollbar" data-links>{['Everything here', 'Waiting for you', 'Finished lately', 'Archived ones'].map(name => <a key={name} href="#x" className="deft-tab">{name}</a>)}</nav>
 <TabStrip data-short><button className="deft-pill">Alone</button></TabStrip>
 <TabStrip data-plain fade={false}><button className="deft-control deft-control-md">Documents</button><button className="deft-control deft-control-md">Members</button></TabStrip>
 <button ref={row} onClick={() => setMenu(true)}>Row menu</button>
 <section aria-label="Header"><PageHeader title="Recommendations" note="One line." actions={<button className="deft-btn deft-btn-secondary" style={{ width: 150 }}>Read all</button>}/></section>
 <section aria-label="Wide word"><PageHeader title={LONG} actions={<button className="deft-btn deft-btn-secondary">Open it</button>}/></section>
 <AppMenu open={menu} onClose={() => setMenu(false)} anchorRef={row} ariaLabel={'Actions for ' + 'x'.repeat(200)} items={['Open', 'Rename', 'Move', 'Copy link', 'Share', 'Export', 'History', 'Delete'].map(label => ({ label, onSelect() {} }))}/></main>;
}
function Typed() {
 const [text, setText] = useState('');
 return <main data-ready><TabStrip><button className="deft-pill">Alone</button></TabStrip><input aria-label="Text" value={text} onChange={e => setText(e.target.value)}/></main>;
}
function TabScroll() {
 const init = window.__tabInit || {};
 const [selected, setSelected] = useState(init.initial || 'references');
 const [badge, setBadge] = useState(false);
 const [wideLabel, setWideLabel] = useState(false);
 const [boxWidth, setBoxWidth] = useState(init.boxWidth || null);
 window.__tabControls = { setSelected, setBadge, setWideLabel, setBoxWidth };
 const items = [
  { id: 'subtasks', label: 'Subtasks', count: badge ? 42 : undefined },
  { id: 'description', label: wideLabel ? 'Task description details' : 'Description', count: badge ? 128 : undefined },
  { id: 'attachments', label: 'Attachments', count: badge ? 15 : undefined },
  { id: 'comments', label: 'Comments', count: badge ? 99 : undefined },
  { id: 'dependencies', label: 'Dependencies' },
  { id: 'activity', label: 'Activity' },
  { id: 'docs', label: 'Docs' },
  { id: 'references', label: 'References' },
 ];
 return <main data-ready style={{ padding: boxWidth ? 16 : 12 }}>
  <div style={{ width: boxWidth ? boxWidth + 'px' : '100%' }}>
   <SegmentedTabs label="Task sections" items={items} value={selected} onChange={setSelected} panelId="task-section-panel"/>
  </div>
  <div id="task-section-panel" role="tabpanel" aria-labelledby={'task-section-panel-tab-' + selected}>{selected}</div>
 </main>;
}
const Part = { states: States, focus: Focus, narrow: Narrow, typed: Typed, tabScroll: TabScroll }[window.__part] || Harness;
createRoot(document.getElementById('root')).render(<Part/>);`;

let css = '';
let js = '';
let browser: any;
before(async () => {
  css = await appStyles(['src/components/segmented-tabs.tsx', 'src/components/record-key.tsx', 'src/components/page-header.tsx', 'src/components/confirm-dangerous.tsx', 'src/components/overflow-menu.tsx', 'src/components/controls/menu-select.tsx', 'src/components/tab-strip.tsx']);
  const extraNodePaths = process.env.NODE_PATH ? process.env.NODE_PATH.split(path.delimiter).filter(Boolean) : undefined;
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: HARNESS },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' },
    ...(extraNodePaths?.length ? { nodePaths: extraNodePaths } : {}),
    alias: { '@': path.join(web, 'src') }, define: { 'process.env.NODE_ENV': '"test"' },
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

async function open(t: any, { width = 1280, height = 800, touch = false, theme = 'light', part = '', tabInit, beforeScript, ...options }: { part?: string; width?: number; height?: number; touch?: boolean; theme?: 'light' | 'dark'; forcedColors?: 'active'; reducedMotion?: 'no-preference' | 'reduce'; tabInit?: { initial?: string; boxWidth?: number }; beforeScript?: string } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, ...options });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', (e: Error) => errors.push(e.message));
  await page.setContent(appHtml({ theme, css }));
  if (beforeScript) await page.addScriptTag({ content: beforeScript });
  await page.addScriptTag({ content: `window.__part = '${part}'; window.__tabInit = ${JSON.stringify(tabInit ?? {})};` });
  await page.addScriptTag({ content: js });
  await page.locator('[data-ready]').waitFor();
  return { page, errors };
}
const style = (locator: any, ...names: string[]) => locator.evaluate((el: Element, keys: string[]) => { const s = getComputedStyle(el); return Object.fromEntries(keys.map((k) => [k, s.getPropertyValue(k)])); }, names);
const inView = (page: any, list = 'Lists', tab = '[aria-selected="true"]') => page.waitForFunction(([name, which]: [string, string]) => {
  const track = document.querySelector(`[role="tablist"][aria-label="${name}"]`)!;
  const [a, b] = [track.querySelector(which)!.getBoundingClientRect(), track.getBoundingClientRect()];
  return a.left >= b.left - 0.5 && a.right <= b.right + 0.5;
}, [list, tab]);
/** Two frames: what the page does itself after a change, such as the first call of a size observer, is over. */
const settled = (page: any) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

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
    const wide = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth ? [] : [...document.querySelectorAll('button, a, input, div, li')].filter((el) => el.getBoundingClientRect().right > window.innerWidth && !el.parentElement!.closest('[role="tablist"]')).map((el) => `${el.className || el.tagName} ${el.textContent} to ${el.getBoundingClientRect().right}`));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${id}: no sideways scroll, but ${wide.join('; ')}`);
  }
  assert.equal(await page.evaluate(() => window.scrollY), 0, 'the page stays where it was');
  await page.keyboard.press('Home');
  await page.waitForFunction(() => (window as any).__views.at(-1) === 'all');
  assert.equal(await page.getByRole('tabpanel').getAttribute('aria-labelledby'), 'panel-tab-all');
  assert.deepEqual(errors, []);
});

test('a field beside a tab strip keeps every letter typed without a pause', async (t) => {
  const { page, errors } = await open(t, { part: 'typed' });
  await page.getByLabel('Text').click();
  const text = 'abcdefghij'.repeat(15);
  // Between the letters React draws the last one, and nothing it left for later gets its turn.
  await page.evaluate(async (letters: string) => {
    for (const letter of letters) {
      document.execCommand('insertText', false, letter);
      for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
    }
  }, text);
  assert.equal(await page.getByLabel('Text').inputValue(), text);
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

test('touch: every control is at least 44 px; a button, a pill, a tab and a chip show 32 px and take a tap over 44', async (t) => {
  const { page } = await open(t, { width: 360, touch: true });
  const PILL = '.deft-pill, .deft-tab, button.deft-chip, a.deft-chip, .deft-btn:not(.p-0, .px-0, .\\!p-0, .\\!px-0)';
  const small = await page.evaluate((pill: string) => [...document.querySelectorAll('button, a, input')].filter((el) => !el.matches(pill)).map((el) => ({ name: el.textContent || el.getAttribute('aria-label') || el.tagName, box: el.getBoundingClientRect() }))
    .filter(({ box }) => box.width < 44 || box.height < 44).map(({ name, box }) => `${name} ${box.width}x${box.height}`), PILL);
  assert.deepEqual(small, []);
  const pills = await page.locator(PILL).all();
  assert.ok(pills.length >= 10, `${pills.length} pills`);
  for (const pill of pills) {
    const name = await pill.textContent();
    assert.equal(Math.round((await pill.boundingBox())!.height), 32, `${name} shows 32 px`);
    assert.ok(await takes44(pill), `${name} takes a tap over 44 by 44`);
  }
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
  // 170: the stronger chosen fill and no bar on the leading edge.
  assert.equal((await style(row, 'background-color'))['background-color'], await value('--bg-chosen'));
  assert.equal(await row.evaluate((el: Element) => getComputedStyle(el, '::before').content), 'none');
  assert.equal(await page.getByRole('button', { name: 'Other row' }).evaluate((el: Element) => getComputedStyle(el, '::before').content), 'none');
});

test('the keyboard: every control in its order with the ring and its 2 px of air, and a menu that Tab leaves', async (t) => {
  const { page } = await open(t);
  const here = () => page.evaluate(() => { const el = document.activeElement as HTMLElement; const s = getComputedStyle(el); return { name: el.getAttribute('aria-label') || el.textContent || el.id, ring: `${s.outlineStyle} ${s.outlineWidth} ${s.outlineOffset}` }; });
  const stops = ['Create a drive', 'Everything waiting for you12', 'Chat', 'Home', 'Tasks', 'Chosen row', 'Other row', 'Filter on', 'Filter off', 'Owner', 'Chosen owner: Owner', 'Owner', 'Any owner: Owner',
    'Chip', 'Secondary', 'Small', 'Saving', 'Icon', 'Star', 'New drive', 'Import', 'INPUT', 'More', 'Ask'];
  const inside = ['Home', 'Tasks', 'Chosen row', 'Other row'];
  await page.getByRole('textbox', { name: 'Name' }).evaluate((el: Element) => { el.setAttribute('aria-label', 'INPUT'); });
  const seen = [];
  for (let i = 0; i < stops.length; i += 1) {
    await page.keyboard.press('Tab');
    seen.push(await here());
  }
  assert.deepEqual(seen, stops.map((name) => ({ name, ring: `solid 2px ${inside.includes(name) ? '-4px' : '2px'}` })));
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.activeElement?.textContent === 'Rename');
  assert.deepEqual(await here(), { name: 'Rename', ring: 'solid 2px -4px' });
  await page.keyboard.press('ArrowDown');
  assert.equal((await here()).name, 'Delete');
  await page.keyboard.press('Tab');
  await page.getByRole('menu').waitFor({ state: 'detached' });
  assert.equal((await here()).name, 'Ask', 'on from the menu button');
});

const rgb = (value: string) => { const n = value.match(/[\d.]+/g)!.map(Number); return value.startsWith('color(') ? n.slice(0, 3).map((c) => c * 255) : n.slice(0, 3); };
const contrast = (a: string, b: string) => { const [x, y] = [a, b].map((v) => rgb(v).map((c) => { const s = c / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; })).map(([r, g, bl]) => 0.2126 * r! + 0.7152 * g! + 0.0722 * bl! + 0.05); return Math.max(x!, y!) / Math.min(x!, y!); };

test('chosen answers to the pointer and to a press, off answers to neither, and the old main button stays dark from the keyboard', async (t) => {
  const { page } = await open(t, { part: 'states' });
  await page.addStyleTag({ content: '* { transition: none !important; }' });
  const look = (locator: any) => style(locator, 'background-color', 'color', 'border-top-color');
  for (const kind of ['tab', 'pill', 'chip', 'row', 'place', 'delete']) {
    const role = kind === 'tab' ? 'tab' : 'button';
    for (const word of ['On', 'Off']) {
      const control = page.getByRole(role, { name: `${word} ${kind}`, exact: true });
      await page.mouse.move(0, 0);
      const rest = await look(control);
      const box = (await control.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      const hover = await look(control);
      await page.mouse.down();
      const pressed = await look(control);
      await page.mouse.up();
      if (word === 'Off') assert.deepEqual([hover, pressed], [rest, rest], `off ${kind}`);
      else assert.equal(new Set([rest, hover, pressed].map((l) => l['background-color'])).size, 3, `${kind}: ${JSON.stringify([rest, hover, pressed])}`);
    }
  }
  await page.mouse.move(0, 0);
  const old = page.getByRole('button', { name: 'Old main' });
  await old.focus();
  await page.keyboard.down('Space');
  const held = await look(old);
  await page.keyboard.up('Space');
  assert.ok(contrast(held.color, held['background-color']) >= 4.5, JSON.stringify(held));
  assert.equal((await style(page.getByRole('button', { name: 'Toggled' }), 'background-color'))['background-color'], 'rgba(0, 0, 0, 0)');
  assert.notEqual((await style(page.getByRole('button', { name: 'Opened' }), 'background-color'))['background-color'], 'rgba(0, 0, 0, 0)');
  for (const kind of ['pill', 'tab', 'chip', 'menu-item']) assert.deepEqual(await page.getByRole('button', { name: `Busy ${kind}` }).evaluate((el: Element) => { const s = getComputedStyle(el, '::before'); return [s.width, s.animationName]; }), ['12px', 'deft-busy'], kind);
});

test('high contrast: a toggled icon and an open one have a line of their own, with the focus ring around it', async (t) => {
  const { page } = await open(t, { part: 'states', forcedColors: 'active' });
  for (const name of ['Toggled', 'Opened']) {
    const button = page.getByRole('button', { name });
    assert.equal((await style(button.locator('svg'), 'border-bottom-style'))['border-bottom-style'], 'solid');
    assert.match((await style(button, 'outline-style'))['outline-style'], /none/);
  }
});

test('360 px: a long label stays in its box and wraps; a short button in a crowded row keeps its one line', async (t) => {
  const { page } = await open(t, { part: 'states', width: 360, touch: true });
  const part = page.getByRole('region', { name: 'Long' });
  const out = await part.evaluate((box: Element) => [...box.querySelectorAll('button, span.deft-chip')].filter((el) => el.getBoundingClientRect().right > box.getBoundingClientRect().right + 0.5 || el.scrollWidth > el.clientWidth + 1).map((el) => `${el.className}: ${el.textContent}`));
  assert.deepEqual(out, []);
  assert.ok((await part.getByRole('button', { name: /^Approve every/ }).boundingBox())!.width > 250, 'it uses the room there is');
  const short = page.getByRole('button', { name: 'New drive' });
  assert.equal(await short.evaluate((el: HTMLElement) => { const r = document.createRange(); r.selectNodeContents(el); return r.getClientRects().length; }), 1);
  for (const name of ['field', 'flat', 'filter']) assert.ok((await part.getByRole('button', { name: new RegExp(`^${name}`) }).locator('span').boundingBox())!.width <= 240, name);
});

test('a menu: a long choice can be read whole, and only the name of the chosen one is bold', async (t) => {
  const { page } = await open(t, { part: 'states' });
  await page.getByRole('button', { name: /^field/ }).click();
  const chosen = page.getByRole('menuitemradio').first();
  await chosen.waitFor();
  assert.ok(await chosen.evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= el.closest('[role="menu"]')!.getBoundingClientRect().right), 'inside the menu');
  assert.equal(await chosen.locator('[id$="-label"]').evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth && getComputedStyle(el).textOverflow !== 'ellipsis'), true, 'whole');
  assert.equal((await style(chosen, 'font-weight'))['font-weight'], '600');
  assert.equal((await style(chosen.locator('[data-description]'), 'font-weight'))['font-weight'], '400');
  const off = page.getByRole('menuitemradio', { name: 'Not now' });
  assert.equal(await off.isDisabled(), true);
  const { color } = await style(off, 'color');
  assert.equal((await style(off.locator('[data-description]'), 'color')).color, color, 'a switched-off item dims as a whole');
  assert.notEqual((await style(chosen.locator('[data-description]'), 'color')).color, color);
});

test('a chosen row or place that is switched off dims, icon and all', async (t) => {
  const { page } = await open(t, { part: 'states' });
  for (const kind of ['row', 'place']) {
    const off = await style(page.getByRole('button', { name: `Off ${kind}`, exact: true }), 'color');
    const both = page.getByRole('button', { name: `Chosen off ${kind}` });
    assert.deepEqual(await style(both, 'color'), off, kind);
    assert.notEqual((await style(both, 'background-color'))['background-color'], 'rgba(0, 0, 0, 0)', `${kind} still looks chosen`);
  }
  const place = page.getByRole('button', { name: 'Chosen off place' });
  assert.deepEqual(await style(place.locator('svg'), 'color'), await style(place, 'color'), 'icon');
});

test('a MenuSelect in a form or a row answers to the pointer and to a press', async (t) => {
  const { page } = await open(t, { part: 'states' });
  await page.addStyleTag({ content: '* { transition: none !important; }' });
  for (const [variant, part] of [['field', 'border-top-color'], ['flat', 'background-color']] as const) {
    const control = page.getByRole('button', { name: new RegExp(`^${variant}:`) });
    const look = async () => (await style(control, part))[part];
    await page.mouse.move(0, 0);
    const rest = await look();
    const box = (await control.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    const hover = await look();
    await page.mouse.down();
    const pressed = await look();
    await page.mouse.move(0, 0);
    await page.mouse.up();
    assert.equal(new Set([rest, hover, pressed]).size, 3, `${variant}: ${JSON.stringify([rest, hover, pressed])}`);
  }
});

const active = (page: any, text: string) => page.waitForFunction((want: string) => document.activeElement?.textContent === want, text);

for (const theme of ['light', 'dark'] as const) test(`${theme}: while a deletion runs the keyboard stays in the dialog and its button reads; then the page's title has the focus`, async (t) => {
  const { page } = await open(t, { part: 'focus', theme });
  await page.getByRole('button', { name: 'Delete Forge' }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete Forge?' });
  const input = dialog.getByRole('textbox');
  await page.waitForFunction(() => document.activeElement?.tagName === 'INPUT');
  await page.addStyleTag({ content: '* { transition: none !important; }' });
  await input.fill('Forge');
  const wrong = await style(input, 'border-top-color');
  await input.fill('forge');
  assert.notDeepEqual(await style(input, 'border-top-color'), wrong, 'the right word shows');
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
  const working = dialog.getByRole('button', { name: 'Working…' });
  await working.waitFor();
  const look = await style(working, 'color', 'background-color', 'opacity');
  assert.equal(look.opacity, '1');
  assert.ok(contrast(look.color, look['background-color']) >= 4.5, JSON.stringify(look));
  await page.waitForFunction(() => document.activeElement?.tagName === 'INPUT');
  for (const key of ['Tab', 'Tab', 'Shift+Tab', 'Shift+Tab', 'Escape', 'Tab']) {
    await page.keyboard.press(key);
    assert.equal(await page.evaluate(() => document.activeElement?.closest('[role="dialog"]') !== null), true, key);
  }
  await page.keyboard.type('x');
  assert.equal(await input.inputValue(), 'forge', 'read-only');
  await page.evaluate(() => { (window as any).__finish(); });
  await dialog.waitFor({ state: 'detached' });
  await active(page, 'Agents');
});

test('a sheet on a phone gives the focus back to its button, or to the title when the button is gone', async (t) => {
  const { page } = await open(t, { part: 'focus', width: 390 });
  const opener = page.getByRole('button', { name: 'Open sheet' });
  await opener.focus();
  await page.keyboard.press('Enter');
  await active(page, 'Remove the row');
  await page.keyboard.press('Escape');
  await active(page, 'Open sheet');
  await page.keyboard.press('Enter');
  await active(page, 'Remove the row');
  await page.keyboard.press('Enter');
  await active(page, 'Agents');
});

test('a dialog: Tab goes round only what it can reach, a menu inside closes on Tab, and a dialog from a menu gives the focus back to the menu button', async (t) => {
  const { page } = await open(t, { part: 'focus' });
  await page.getByRole('button', { name: 'Open menu' }).focus();
  await page.keyboard.press('Enter');
  await active(page, 'Rename');
  await page.keyboard.press('Enter');
  await active(page, 'Two');
  await page.keyboard.press('Shift+Tab');
  await active(page, 'Last');
  await page.keyboard.press('Tab');
  await active(page, 'Two');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await page.getByRole('menuitemradio', { name: 'Careful' }).waitFor();
  await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'menuitemradio');
  await page.keyboard.press('Tab');
  await page.getByRole('menuitemradio', { name: 'Careful' }).waitFor({ state: 'detached' });
  await active(page, 'Last');
  await page.keyboard.press('Escape');
  await active(page, 'Open menu');
});

test('a dialog or a sheet takes the focus with its first frame, but not from a person who is in it by then', async (t) => {
  for (const button of ['Open short', 'New note']) {
    const { page } = await open(t, { part: 'focus' });
    // On a busy computer that frame comes late.
    await page.evaluate(() => {
      (window as any).__held = [];
      window.requestAnimationFrame = (done) => (window as any).__held.push(done);
    });
    await page.getByRole('button', { name: button }).click();
    const field = page.getByRole('dialog').getByLabel('Field');
    await field.click();
    await page.keyboard.type('Pla');
    assert.ok(await page.evaluate(() => (window as any).__held.splice(0).map((done: FrameRequestCallback) => done(performance.now())).length) > 0, button);
    await page.keyboard.type('ns');
    assert.equal(await field.inputValue(), 'Plans', button);
  }
});

test('a dialog or a sheet whose own field takes the focus gives it back to what opened it', async (t) => {
  const { page } = await open(t, { part: 'focus' });
  const field = (name: string) => page.waitForFunction((label: string) => document.activeElement?.getAttribute('aria-label') === label, name);
  for (const [button, name] of [['New name', 'Its name'], ['New note', 'Its note'], ['New name', 'Its name']] as const) {
    await page.getByRole('button', { name: button }).focus();
    await page.keyboard.press('Enter');
    await field(name);
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    await active(page, button);
  }
  await page.getByRole('button', { name: 'Open menu' }).focus();
  await page.keyboard.press('Enter');
  await active(page, 'Rename');
  await page.keyboard.press('ArrowDown');
  await active(page, 'Name');
  await page.keyboard.press('Enter');
  await field('Its name');
  await page.keyboard.press('Escape');
  await active(page, 'Open menu');
});

test('a box inside a box: the focus stays in the one that is still open, also when the button inside is gone', async (t) => {
  const { page } = await open(t, { part: 'focus' });
  const press = async (name: string) => { await page.getByRole('button', { name }).focus(); await page.keyboard.press('Enter'); };
  await press('Open outer');
  await active(page, 'First');
  await press('Remove part');
  await active(page, 'Yes, remove');
  await page.keyboard.press('Escape');
  await active(page, 'Remove part');
  await press('Remove part');
  await active(page, 'Yes, remove');
  await page.keyboard.press('Enter');
  await active(page, 'First');
  await press('More parts');
  await press('Ask in the popover');
  await active(page, 'Sure');
  await page.keyboard.press('Escape');
  await active(page, 'Ask in the popover');
  await page.keyboard.press('Escape');
  await active(page, 'More parts');
  await page.keyboard.press('Escape');
  await active(page, 'Open outer');
});

test('a dialog that had a cut title keeps no trace of it when it opens without one', async (t) => {
  const { page } = await open(t, { part: 'focus', width: 390 });
  const line = page.getByRole('dialog').getByText('One line here.');
  const gap = async () => (await style(line, 'margin-top'))['margin-top'];
  await page.getByRole('button', { name: 'Open bare' }).click();
  await line.waitFor();
  const before = await gap();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Open cut' }).click();
  await page.locator('[data-full-title]').waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Open bare' }).click();
  await line.waitFor();
  assert.equal(await gap(), before);
  assert.notEqual(before, '0px');
});

for (const kind of ['words', 'letters', 'short']) test(`390 x 700: a dialog titled in ${kind} keeps Close at the top right, and its field and buttons in reach`, async (t) => {
  const { page } = await open(t, { part: 'focus', width: 390, height: 700, touch: true });
  await page.getByRole('button', { name: `Open ${kind}` }).click();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor();
  const full = kind === 'words' ? 'Plans '.repeat(34).trim() : kind === 'letters' ? 'x'.repeat(200) : 'Plans';
  const panel = (await dialog.boundingBox())!;
  const close = (await dialog.getByRole('button', { name: 'Close' }).boundingBox())!;
  const heading = dialog.getByRole('heading');
  const title = (await heading.boundingBox())!;
  const save = (await dialog.getByRole('button', { name: 'Save' }).boundingBox())!;
  assert.ok(close.y - panel.y < 24 && panel.x + panel.width - close.x - close.width < 24, JSON.stringify({ panel, close }));
  assert.ok(title.x + title.width <= close.x, 'the title ends before Close');
  assert.ok(title.height <= panel.height / 3, `${title.height} of ${panel.height}`);
  assert.ok(save.y + save.height <= panel.y + panel.height && panel.y + panel.height <= 700, 'Save is on the screen');
  if (kind === 'short') {
    assert.ok(Math.abs(title.y + title.height / 2 - close.y - close.height / 2) < 2, 'one line, level with Close');
    assert.equal(await dialog.locator('[data-full-title]').count(), 0);
  } else assert.equal(await dialog.locator('[data-full-title]').textContent(), full, 'the whole title is in the body');
  assert.equal(await heading.textContent(), full, 'the name is whole');
  const field = dialog.getByRole('textbox', { name: 'Field' });
  await field.scrollIntoViewIfNeeded();
  const at = (await field.boundingBox())!;
  assert.ok(at.y >= title.y + title.height && at.y + at.height <= save.y, 'the field can be reached');
});

for (const theme of ['light', 'dark'] as const) test(`${theme}: a date field is in the mode of the page`, async (t) => {
  const { page } = await open(t, { part: 'states', theme });
  assert.equal((await style(page.getByLabel('Day'), 'color-scheme'))['color-scheme'], theme);
});

test('360 px: a long name in a dialog wraps', async (t) => {
  const { page } = await open(t, { part: 'focus', width: 360, touch: true });
  await page.getByRole('button', { name: 'Open dialog' }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit' });
  await dialog.waitFor();
  assert.deepEqual(await dialog.locator('p').evaluateAll((all: Element[]) => all.map((el) => el.scrollWidth <= el.clientWidth)), [true, true]);
});

test('360 px: counts that arrive and a new order leave the open tab in view; a strip fades only while there is more and nobody is in it', async (t) => {
  const { page } = await open(t, { part: 'narrow', width: 360, touch: true });
  await inView(page);
  // The counts alone: the same tabs in the same order, only wider.
  await page.getByRole('button', { name: 'Next step' }).click();
  await page.getByText('2048').waitFor();
  await inView(page);
  // Then the order alone.
  await page.getByRole('button', { name: 'Next step' }).click();
  await page.waitForFunction(() => document.querySelector('[aria-label="Lists"] [role="tab"]')!.textContent === 'Open');
  await inView(page);
  const mask = (which: string) => style(page.locator(which), 'mask-image').then((s: any) => s['mask-image']);
  assert.match(await mask('[data-strip]'), /linear-gradient/);
  await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-short]')!).maskImage === 'none');
  await page.getByRole('button', { name: 'Everything waiting', exact: true }).focus();
  assert.equal(await mask('[data-strip]'), 'none', 'while the focus is inside');
  await page.getByRole('button', { name: 'Next step' }).focus();
  assert.match(await mask('[data-strip]'), /linear-gradient/);
  await page.locator('[data-strip]').evaluate((el: HTMLElement) => { el.scrollLeft = el.scrollWidth; });
  await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-strip]')!).maskImage === 'none');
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

test('360 px: manual tabs: the arrows move the focus alone, in view, and Enter, Space or a press opens', async (t) => {
  const { page } = await open(t, { part: 'narrow', width: 360, touch: true });
  const list = page.getByRole('tablist', { name: 'Places' });
  const state = () => list.getByRole('tab').evaluateAll((tabs: Element[]) => ({ open: tabs.findIndex((el) => el.getAttribute('aria-selected') === 'true'), focus: tabs.indexOf(document.activeElement!), stop: tabs.map((el) => (el as HTMLElement).tabIndex).join() }));
  await list.getByRole('tab').first().focus();
  await page.keyboard.press('End');
  assert.deepEqual(await state(), { open: 0, focus: 2, stop: '-1,-1,0' });
  await inView(page, 'Places', ':focus');
  await page.keyboard.press('Enter');
  assert.deepEqual(await state(), { open: 2, focus: 2, stop: '-1,-1,0' });
  await page.keyboard.press('ArrowLeft');
  assert.deepEqual(await state(), { open: 2, focus: 1, stop: '-1,0,-1' });
  await page.keyboard.press('Space');
  assert.deepEqual(await state(), { open: 1, focus: 1, stop: '-1,0,-1' });
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Tab');
  await active(page, 'After');
  assert.deepEqual(await state(), { open: 1, focus: -1, stop: '-1,0,-1' }, 'the way back in is the open tab');
  await list.getByRole('tab').first().click();
  assert.equal((await state()).open, 0);
});

test('360 px: manual tabs: the focused tab stays in view when a count arrives, and leaving brings the open one back', async (t) => {
  const { page } = await open(t, { part: 'narrow', width: 360, touch: true });
  const list = page.getByRole('tablist', { name: 'Places' });
  await list.getByRole('tab').first().focus();
  await page.keyboard.press('End');
  await inView(page, 'Places', ':focus');
  await page.evaluate(() => { (window as any).__setStep(1); });
  await list.getByText('4096').waitFor();
  await settled(page);
  await inView(page, 'Places', ':focus');
  await page.keyboard.press('Tab');
  await active(page, 'After');
  assert.equal(await list.getByRole('tab').first().getAttribute('aria-selected'), 'true');
  await inView(page, 'Places');
});

test('360 px: End pressed again after a scroll by hand shows the focused tab again', async (t) => {
  const { page } = await open(t, { part: 'narrow', width: 360, touch: true });
  for (const name of ['Places', 'Lists']) {
    const list = page.getByRole('tablist', { name });
    await list.getByRole('tab').last().focus();
    await page.keyboard.press('End');
    await inView(page, name, ':focus');
    await settled(page);
    await list.evaluate((track: Element) => { track.scrollLeft = 0; });
    assert.ok(await list.evaluate((track: Element) => document.activeElement!.getBoundingClientRect().right > track.getBoundingClientRect().right), `${name}: out of view first`);
    await page.keyboard.press('End');
    await inView(page, name, ':focus');
  }
});

test('360 px: the actions of a page go below its title before a word of it breaks', async (t) => {
  const { page } = await open(t, { part: 'narrow', width: 360, touch: true });
  const part = page.getByRole('region', { name: 'Header' });
  const title = (await part.getByRole('heading').boundingBox())!;
  const button = (await part.getByRole('button').boundingBox())!;
  assert.ok(title.height < 40 && button.y >= title.y + title.height, JSON.stringify({ title, button }));
  const word = (await page.getByRole('region', { name: 'Wide word' }).getByRole('heading').boundingBox())!;
  assert.ok(word.x + word.width <= 360 && word.height > 40, 'a word wider than the page still wraps');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);
});

test('360 px: a tab that is a link keeps room for its ring when it is scrolled into view', async (t) => {
  const { page } = await open(t, { part: 'narrow', width: 360 });
  const room = await page.locator('[data-links] a').evaluateAll((links: Element[]) => [...links, ...links.slice().reverse()].map((link) => {
    link.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const [a, b] = [link.getBoundingClientRect(), link.parentElement!.getBoundingClientRect()];
    return Math.min(a.left - b.left, b.right - a.right);
  }));
  assert.equal(room.length, 8);
  assert.ok(Math.min(...room) >= 3.5, JSON.stringify(room));
});

for (const theme of ['light', 'dark'] as const) test(`${theme}: the focus ring is whole in a strip, with the fade and without`, async (t) => {
  const { page } = await open(t, { part: 'narrow', width: 360, theme });
  for (const [strip, name] of [['[data-short]', 'Alone'], ['[data-plain]', 'Documents']] as const) {
    await page.locator(`${strip} button`).first().focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await active(page, name);
    const ring = await page.evaluate((which: string) => {
      const s = getComputedStyle(document.activeElement!), a = document.activeElement!.getBoundingClientRect(), b = document.querySelector(which)!.getBoundingClientRect();
      const out = parseFloat(s.outlineOffset) + parseFloat(s.outlineWidth);
      return { line: `${s.outlineStyle} ${s.outlineWidth}`, inside: a.left - out >= b.left - 0.5 && a.top - out >= b.top - 0.5 && a.right + out <= b.right + 0.5 && a.bottom + out <= b.bottom + 0.5 };
    }, strip);
    assert.deepEqual(ring, { line: 'solid 2px', inside: true }, strip);
  }
});

test('568 x 320: a sheet titled with a 200-letter name shows its last action', async (t) => {
  const { page } = await open(t, { part: 'narrow', width: 568, height: 320, touch: true });
  await page.getByRole('button', { name: 'Row menu' }).click();
  const sheet = page.getByRole('dialog');
  await sheet.waitFor();
  // The sheet slides up as it opens (motion 170): measured where it comes to rest.
  await sheet.evaluate((el: Element) => Promise.all(el.getAnimations().map((run) => run.finished)));
  await active(page, 'Open');
  const last = page.getByRole('menuitem', { name: 'Delete' });
  // As a finger would: the list scrolls, nothing else does.
  await last.evaluate((el: Element) => { const list = el.closest('.overflow-y-auto')!; list.scrollTop = list.scrollHeight; });
  const [a, b] = [(await last.boundingBox())!, (await sheet.boundingBox())!];
  assert.ok(a.y >= b.y && a.y + a.height <= b.y + b.height && b.y + b.height <= 320.5, JSON.stringify([a, b]));
  assert.ok((await sheet.getAttribute('aria-labelledby')) !== null);
  assert.ok((await sheet.evaluate((el: Element) => document.getElementById(el.getAttribute('aria-labelledby')!)!.textContent!.length)) > 200, 'the name is whole');
});

test('touch: a chip with only an icon has it in the middle', async (t) => {
  const { page } = await open(t, { part: 'states', width: 360, touch: true });
  const chip = page.getByRole('button', { name: 'Add reaction' });
  const [box, mark] = [(await chip.boundingBox())!, (await chip.locator('svg').boundingBox())!];
  assert.ok(box.width >= 36 && await takes44(chip) && Math.abs(box.x + box.width / 2 - mark.x - mark.width / 2) < 1 && Math.abs(box.y + box.height / 2 - mark.y - mark.height / 2) < 1, JSON.stringify([box, mark]));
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

const TAB_LAYOUTS = [
  { name: 'phone (360 px)', width: 360, height: 800, touch: true, boxWidth: undefined as number | undefined },
  { name: 'panel (418 px in 1190 px)', width: 1190, height: 800, touch: false, boxWidth: 418 },
] as const;

for (const layout of TAB_LAYOUTS) test(`${layout.name}: the chosen right-side tab opens in view and stays in view as badges, labels, font, or width change`, async (t) => {
  const { page, errors } = await open(t, {
    part: 'tabScroll',
    width: layout.width,
    height: layout.height,
    touch: layout.touch,
    reducedMotion: 'no-preference',
    tabInit: { initial: 'references', boxWidth: layout.boxWidth },
  });
  const list = page.getByRole('tablist', { name: 'Task sections' });
  await inView(page, 'Task sections');
  const initial = await list.evaluate((el: HTMLElement) => ({
    scrollLeft: el.scrollLeft,
    overflows: el.scrollWidth > el.clientWidth,
  }));
  assert.equal(initial.overflows, true, 'tablist overflows horizontally');
  assert.ok(initial.scrollLeft > 0, `right-side tab starts scrolled into view: ${initial.scrollLeft}`);

  // A counter badge arrives on earlier tabs, making them wider.
  const scrollBeforeBadge = initial.scrollLeft;
  await page.evaluate(() => { (window as any).__tabControls.setBadge(true); });
  await list.getByText('128').waitFor();
  await settled(page);
  await inView(page, 'Task sections');
  const scrollAfterBadge = await list.evaluate((el: HTMLElement) => el.scrollLeft);
  assert.ok(scrollAfterBadge > scrollBeforeBadge, `scrollLeft grew after badges: ${scrollBeforeBadge} -> ${scrollAfterBadge}`);

  // A tab label widens and font metrics grow.
  const descTab = list.getByRole('tab', { name: /^Description/ });
  const descWidthBefore = (await descTab.boundingBox())!.width;
  await page.evaluate(() => { (window as any).__tabControls.setWideLabel(true); });
  await list.getByRole('tab', { name: /^Task description details/ }).waitFor();
  await page.addStyleTag({ content: '.deft-tab { font-size: 16px !important; letter-spacing: 0.08em !important; }' });
  await settled(page);
  const descWidthAfter = (await list.getByRole('tab', { name: /^Task description details/ }).boundingBox())!.width;
  assert.ok(descWidthAfter > descWidthBefore + 20, `tab widened: ${descWidthBefore} -> ${descWidthAfter}`);
  await inView(page, 'Task sections');

  // Container (panel) or viewport (phone) narrows.
  const clientBeforeNarrow = await list.evaluate((el: HTMLElement) => el.clientWidth);
  if (layout.boxWidth) {
    await page.evaluate(() => { (window as any).__tabControls.setBoxWidth(310); });
  } else {
    await page.setViewportSize({ width: 300, height: layout.height });
  }
  await page.waitForFunction((before: number) => {
    const el = document.querySelector<HTMLElement>('[role="tablist"][aria-label="Task sections"]')!;
    return el.clientWidth < before - 30;
  }, clientBeforeNarrow);
  await settled(page);
  await inView(page, 'Task sections');
  assert.deepEqual(errors, []);
});

for (const layout of TAB_LAYOUTS) test(`${layout.name}: user horizontal scroll is never undone by the tab indicator slide, and clicking an off-screen tab during the slide selects it`, async (t) => {
  const { page, errors } = await open(t, {
    part: 'tabScroll',
    width: layout.width,
    height: layout.height,
    touch: layout.touch,
    reducedMotion: 'no-preference',
    tabInit: { initial: 'attachments', boxWidth: layout.boxWidth },
  });
  const list = page.getByRole('tablist', { name: 'Task sections' });
  await inView(page, 'Task sections');
  assert.ok(await list.evaluate((el: HTMLElement) => el.scrollWidth > el.clientWidth), 'tablist overflows horizontally');

  // 1. Clicking a left-side tab starts the indicator slide; immediately scrolling right to References must hold throughout and after the slide finishes.
  const trace = await list.evaluate(async (el: HTMLElement) => {
    const subtasks = el.querySelector<HTMLElement>('[role="tab"]')!;
    const refs = [...el.querySelectorAll<HTMLElement>('[role="tab"]')].at(-1)!;
    const pill = el.querySelector<HTMLElement>('.deft-tab-indicator')!;
    const slideMs = Number.parseFloat(getComputedStyle(el).getPropertyValue('--motion-base')) || 0;
    subtasks.click();
    await Promise.resolve();
    await Promise.resolve();
    const slidingAtStart = el.hasAttribute('data-sliding');
    const animationsAtStart = pill.getAnimations().length;
    el.scrollLeft = el.scrollWidth - el.clientWidth;
    const target = el.scrollLeft;
    const samples: number[] = [target];
    const start = performance.now();
    let postFrames = 0;
    while (performance.now() - start <= 1500) {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
      samples.push(el.scrollLeft);
      const active = el.hasAttribute('data-sliding') || pill.getAnimations().length > 0;
      if (!active && performance.now() - start >= slideMs) {
        postFrames += 1;
        if (postFrames >= 3) break;
      }
    }
    const refBox = refs.getBoundingClientRect();
    const trackBox = el.getBoundingClientRect();
    return {
      slideMs,
      slidingAtStart,
      animationsAtStart,
      target,
      min: Math.min(...samples),
      final: el.scrollLeft,
      sampleCount: samples.length,
      refsInView: refBox.left >= trackBox.left - 0.5 && refBox.right <= trackBox.right + 0.5,
    };
  });
  assert.ok(trace.slideMs > 0, `motion base duration is active: ${trace.slideMs}`);
  assert.equal(trace.slidingAtStart, true, 'indicator slide animation started');
  assert.ok(trace.animationsAtStart > 0, 'indicator has a running Web Animation');
  assert.ok(trace.target > 100, `scrolled horizontally right: ${trace.target}`);
  assert.ok(trace.min >= trace.target - 1, `scrollLeft stayed at scrolled position during slide: target=${trace.target}, min=${trace.min}, final=${trace.final}`);
  assert.ok(trace.final >= trace.target - 1, `scrollLeft stayed at scrolled position after slide finished: target=${trace.target}, final=${trace.final}`);
  assert.equal(trace.refsInView, true, 'References stayed in view after slide finished');

  // 2. Clicking the off-screen right tab while the left-side slide animation is still running selects it.
  await list.evaluate((el: HTMLElement) => { el.scrollLeft = 0; });
  await list.getByRole('tab', { name: 'Attachments' }).click();
  await page.waitForFunction(() => {
    const el = document.querySelector<HTMLElement>('[role="tablist"][aria-label="Task sections"]')!;
    return !el.hasAttribute('data-sliding') && !el.hasAttribute('data-settling');
  });

  await list.getByRole('tab', { name: 'Subtasks' }).click();
  const clickTarget = await list.evaluate((el: HTMLElement) => {
    const refs = [...el.querySelectorAll<HTMLElement>('[role="tab"]')].at(-1)!;
    const pill = el.querySelector<HTMLElement>('.deft-tab-indicator')!;
    el.scrollLeft = el.scrollWidth - el.clientWidth;
    const box = refs.getBoundingClientRect();
    return {
      target: el.scrollLeft,
      sliding: el.hasAttribute('data-sliding') || pill.getAnimations().length > 0,
      x: box.left + box.width / 2,
      y: box.top + box.height / 2,
    };
  });
  assert.equal(clickTarget.sliding, true, 'slide animation is active when user scrolls right');
  await settled(page);
  const scrollMidSlide = await list.evaluate((el: HTMLElement) => el.scrollLeft);
  assert.ok(scrollMidSlide >= clickTarget.target - 1, `scrollLeft stayed put before click: target=${clickTarget.target}, now=${scrollMidSlide}`);
  await page.mouse.click(clickTarget.x, clickTarget.y);
  await page.waitForFunction(() => {
    const activeTab = document.querySelector('[role="tablist"][aria-label="Task sections"] [role="tab"][aria-selected="true"]');
    const panel = document.getElementById('task-section-panel');
    return activeTab?.textContent === 'References' && panel?.textContent === 'references';
  });
  await page.waitForFunction(() => {
    const el = document.querySelector<HTMLElement>('[role="tablist"][aria-label="Task sections"]')!;
    return !el.hasAttribute('data-sliding') && !el.hasAttribute('data-settling');
  });
  await inView(page, 'Task sections');
  assert.deepEqual(errors, []);
});

const HOLD_RESIZE_OBSERVER = `(() => {
  const NativeRO = window.ResizeObserver;
  const observers = [];
  window.__holdRO = true;
  window.__deliveredRO = 0;
  window.__hasPendingRO = () => observers.some((obs) => obs.pending.size > 0);
  window.__flushOneRO = () => {
    for (const obs of observers) {
      if (obs.pending.size === 0) continue;
      const entries = [...obs.pending.values()];
      obs.pending.clear();
      window.__deliveredRO += 1;
      obs.cb(entries, obs.self);
    }
  };
  window.ResizeObserver = class {
    constructor(cb) {
      const record = { cb, self: this, pending: new Map() };
      this._record = record;
      this._real = new NativeRO((entries) => {
        if (window.__holdRO) {
          for (const entry of entries) record.pending.set(entry.target, entry);
          return;
        }
        window.__deliveredRO += 1;
        cb(entries, this);
      });
      observers.push(record);
    }
    observe(target, options) { this._real.observe(target, options); }
    unobserve(target) { this._record.pending.delete(target); this._real.unobserve(target); }
    disconnect() {
      this._record.pending.clear();
      const idx = observers.indexOf(this._record);
      if (idx >= 0) observers.splice(idx, 1);
      this._real.disconnect();
    }
  };
})();`;

type HoldROWindow = Window & {
  __hasPendingRO: () => boolean;
  __deliveredRO: number;
  __flushOneRO: () => void;
  __tabControls: { setBadge: (on: boolean) => void };
};

test('a tab width change before initial ResizeObserver delivery still brings the chosen right-side tab into view, while unchanged initial delivery never undoes an immediate user scroll', async (t) => {
  // 1. Unchanged initial delivery must not undo an immediate user horizontal scroll (even though border-box and contentRect differ by padding).
  {
    const { page, errors } = await open(t, {
      part: 'tabScroll',
      width: 360,
      height: 800,
      touch: true,
      reducedMotion: 'no-preference',
      tabInit: { initial: 'subtasks' },
      beforeScript: HOLD_RESIZE_OBSERVER,
    });
    const list = page.getByRole('tablist', { name: 'Task sections' });
    await page.waitForFunction(() => (window as unknown as HoldROWindow).__hasPendingRO());
    assert.equal(await page.evaluate(() => (window as unknown as HoldROWindow).__deliveredRO), 0);
    const scrolled = await list.evaluate((el: HTMLElement) => {
      el.scrollLeft = el.scrollWidth - el.clientWidth;
      return el.scrollLeft;
    });
    assert.ok(scrolled > 100, `scrolled right before initial RO delivery: ${scrolled}`);
    await page.evaluate(() => { (window as unknown as HoldROWindow).__flushOneRO(); });
    await settled(page);
    const after = await list.evaluate((el: HTMLElement) => el.scrollLeft);
    assert.equal(await page.evaluate(() => (window as unknown as HoldROWindow).__deliveredRO), 1);
    assert.ok(after >= scrolled - 1, `unchanged initial RO delivery must not undo user scroll: ${scrolled} -> ${after}`);
    assert.deepEqual(errors, []);
  }

  // 2. A badge width change occurring before the very first ResizeObserver callback delivers must still bring the chosen right-side tab back into view.
  {
    const { page, errors } = await open(t, {
      part: 'tabScroll',
      width: 360,
      height: 800,
      touch: true,
      reducedMotion: 'no-preference',
      tabInit: { initial: 'references' },
      beforeScript: HOLD_RESIZE_OBSERVER,
    });
    const list = page.getByRole('tablist', { name: 'Task sections' });
    await inView(page, 'Task sections');
    await page.waitForFunction(() => (window as unknown as HoldROWindow).__hasPendingRO());
    assert.equal(await page.evaluate(() => (window as unknown as HoldROWindow).__deliveredRO), 0);

    // Earlier tabs widen while initial ResizeObserver delivery is still pending.
    await page.evaluate(() => { (window as unknown as HoldROWindow).__tabControls.setBadge(true); });
    await list.getByText('128').waitFor();
    await settled(page);
    assert.equal(await page.evaluate(() => (window as unknown as HoldROWindow).__deliveredRO), 0);
    const pushedOut = await list.evaluate((el: HTMLElement) => {
      const ref = el.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')!;
      const a = ref.getBoundingClientRect();
      const b = el.getBoundingClientRect();
      return { right: a.right, viewRight: b.right, scrollLeft: el.scrollLeft };
    });
    assert.ok(pushedOut.right > pushedOut.viewRight + 1, `references pushed past right edge before initial RO delivery: ${JSON.stringify(pushedOut)}`);

    // Deliver the single initial ResizeObserver callback; seeded widths catch the early growth and bring References back into view.
    await page.evaluate(() => { (window as unknown as HoldROWindow).__flushOneRO(); });
    assert.equal(await page.evaluate(() => (window as unknown as HoldROWindow).__deliveredRO), 1);
    await inView(page, 'Task sections');
    const after = await list.evaluate((el: HTMLElement) => el.scrollLeft);
    assert.ok(after > pushedOut.scrollLeft, `scrollLeft grew on initial RO delivery: ${pushedOut.scrollLeft} -> ${after}`);
    assert.deepEqual(errors, []);
  }
});
