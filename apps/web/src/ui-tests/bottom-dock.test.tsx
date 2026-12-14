/**
 * The bottom of the screen (170): how high the message box reaches, and the toasts that stand above it.
 * The real sizes are measured in a browser by bottom-dock-mounted.test.ts.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dockHeight, type Span } from '../lib/bottom-dock';

const span = (left: number, right: number, top: number, bottom = 900): Span => ({ left, right, top, bottom });

test('the dock is the message box under the column', () => {
  const laptop = { left: 1064, right: 1424 };
  const channel = { box: span(240, 1440, 790) };
  assert.equal(dockHeight(900, laptop, []), 0, 'no message box');
  assert.equal(dockHeight(900, laptop, [channel]), 110);
  assert.equal(dockHeight(900, laptop, [{ box: span(0, 0, 0, 0) }]), 0, 'one that is hidden');
});

test('with a thread open, the thread counts first', () => {
  const laptop = { left: 1064, right: 1424 };
  const channel = span(240, 1040, 700);
  const thread = span(1040, 1440, 820);
  assert.equal(dockHeight(900, laptop, [{ box: channel }, { box: thread }]), 80, 'side by side, a tall channel draft is not in the way');
  assert.equal(dockHeight(900, { left: 900, right: 1424 }, [{ box: channel }, { box: thread }]), 200, 'unless the column stands over both');
  const phone = { left: 16, right: 374 };
  assert.equal(dockHeight(844, phone, [{ box: span(0, 390, 600, 844) }, { box: span(0, 390, 750, 844) }]), 94, 'on a phone the thread covers the channel');
});

test('an open menu of the message box is kept clear where the column would cover it', () => {
  const box = span(240, 1440, 800);
  assert.equal(dockHeight(900, { left: 1064, right: 1424 }, [{ box, popups: [span(260, 520, 560, 796)] }]), 100, 'a menu at the other end');
  assert.equal(dockHeight(844, { left: 16, right: 374 }, [{ box: span(0, 390, 750, 844), popups: [span(12, 272, 510, 746)] }]), 334);
});

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { Window } = createRequire(path.join(web, '../../packages/doc-schema/package.json'))('happy-dom');

let code = '';
before(async () => {
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { AuthContext } from './src/lib/auth-context';
      import { BottomNotices } from './src/components/bottom-notices';
      import { Toasts, useToast } from './src/components/toast';
      function Page() { window.toast = useToast(); return <><input aria-label="Message" /><BottomNotices><Toasts /></BottomNotices></>; }
      const root = createRoot(document.getElementById('root'));
      window.render = (who) => root.render(who && <AuthContext.Provider key={who} value={{ user: { id: who } }}><Page /></AuthContext.Provider>);
      window.render('nadia');` },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent',
    define: { 'process.env.NODE_ENV': '"test"' }, banner: { js: 'var process = { env: { NODE_ENV: "test" } };' }, alias: { '@': path.join(web, 'src') },
  });
  code = result.outputFiles[0].text;
});

async function page(t: { after: (run: () => unknown) => void }) {
  const window = new Window({ url: 'http://127.0.0.1/', settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  window.document.body.innerHTML = '<div id="root"></div>';
  window.console.timeStamp = () => {};
  // The page's clock, moved by the test: only what asks for a toast's time waits on it.
  const timers = new Map<number, { at: number; run: () => void }>();
  let now = 0;
  let next = 1;
  const { setTimeout: soon, clearTimeout: forget } = window;
  window.setTimeout = (run: () => void, ms = 0, ...rest: unknown[]) => {
    if (ms < 1000) return soon.call(window, run, ms, ...rest);
    timers.set(-next, { at: now + ms, run });
    return -next++;
  };
  window.clearTimeout = (id: any) => { if (typeof id === 'number') timers.delete(id); else forget.call(window, id); };
  window.eval(code);
  t.after(() => window.happyDOM.close());
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
  for (let wait = 0; wait < 100 && !window.document.querySelector('[role="region"]'); wait++) await settle();
  await settle();
  return {
    window, document: window.document, settle,
    toasts: () => [...window.document.querySelectorAll('[data-toast]')].map((toast: any) => toast.textContent),
    button: (name: string) => [...window.document.querySelectorAll('button')].find((button: any) => button.textContent.trim() === name || button.getAttribute('aria-label') === name) as any,
    pass: async (ms: number) => {
      now += ms;
      for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.run(); }
      await settle();
    },
  };
}

test('a toast is said politely and goes by itself; an error is an alert and stays', async (t) => {
  const f = await page(t);
  const region = f.document.querySelector('[role="region"][aria-label="Messages"]');
  assert.equal(region.getAttribute('aria-live'), 'polite', 'on the page before anything is said');
  f.window.toast({ message: 'Post undone' });
  f.window.toast({ message: 'Could not save', tone: 'error' });
  await f.settle();
  assert.deepEqual(f.toasts(), ['Post undone', 'Could not save']);
  assert.equal(f.document.querySelector('[role="alert"]').textContent, 'Could not save');
  await f.pass(5900);
  assert.equal(f.toasts().length, 2);
  await f.pass(200);
  assert.deepEqual(f.toasts(), ['Could not save']);
  f.button('Dismiss message').click();
  await f.settle();
  assert.deepEqual(f.toasts(), []);
});

test('a failed action says so, stays, and can be tried again', async (t) => {
  const f = await page(t);
  let runs = 0;
  f.window.toast({ message: 'Posted in #orders', action: { label: 'Undo', run: async () => { if (++runs === 1) throw new Error('Someone replied to it.'); } } });
  await f.settle();
  f.button('Undo').click();
  f.button('Undo')?.click();
  await f.settle();
  assert.equal(runs, 1, 'two quick clicks run it once');
  assert.match(f.toasts()[0]!, /Posted in #orders“Undo” did not work\. Someone replied to it\.Try again/);
  await f.pass(60_000);
  assert.equal(f.toasts().length, 1, 'a failure does not go by itself');
  f.button('Try again').click();
  await f.settle();
  assert.equal(runs, 2);
  assert.deepEqual(f.toasts(), [], 'done');
});

test('three at most, but nothing that went wrong is pushed out for a fourth', async (t) => {
  const f = await page(t);
  const texts = () => f.toasts().map((text: string) => text.replace(/“Undo.*/, ''));
  f.window.toast({ message: 'First' });
  f.window.toast({ message: 'Broken', tone: 'error' });
  f.window.toast({ message: 'Posted', action: { label: 'Undo', run: async () => { throw new Error('No.'); } } });
  await f.settle();
  f.button('Undo').click();
  await f.settle();
  for (const message of ['Second', 'Third']) f.window.toast({ message });
  await f.settle();
  assert.deepEqual(texts(), ['Broken', 'Posted', 'Third']);
  f.window.toast({ message: 'Broken again', tone: 'error' });
  f.window.toast({ message: 'And again', tone: 'error' });
  f.window.toast({ message: 'Fourth' });
  await f.settle();
  assert.deepEqual(texts(), ['Broken', 'Posted', 'Broken again', 'And again', 'Fourth'], 'what went wrong stays, and the new one is seen');
});

test('a message under the pointer is not pushed out by a new one', async (t) => {
  const f = await page(t);
  for (const message of ['First', 'Second', 'Third']) f.window.toast({ message });
  await f.settle();
  const first = f.document.querySelector('[data-toast]');
  const pointer = (type: string) => first.dispatchEvent(new f.window.MouseEvent(type, { bubbles: true, relatedTarget: f.document.body }));
  pointer('mouseover');
  f.window.toast({ message: 'Fourth' });
  await f.settle();
  assert.deepEqual(f.toasts(), ['First', 'Third', 'Fourth']);
  pointer('mouseout');
  f.window.toast({ message: 'Fifth' });
  await f.settle();
  assert.deepEqual(f.toasts(), ['Third', 'Fourth', 'Fifth'], 'once the pointer has left it, it goes like any other');
});

test('what is said to one person is never shown to the next', async (t) => {
  const f = await page(t);
  const late = f.window.toast;
  late({ message: 'For Nadia' });
  await f.settle();
  assert.deepEqual(f.toasts(), ['For Nadia']);
  f.window.render(null);
  await f.settle();
  late({ message: 'After signing out' });
  f.window.render('omar');
  await f.settle();
  late({ message: 'After Omar signed in' });
  await f.settle();
  assert.deepEqual(f.toasts(), []);
  f.window.toast({ message: 'For Omar' });
  await f.settle();
  assert.deepEqual(f.toasts(), ['For Omar']);
});

test('the keyboard keeps its place: the next message, else where it came from', async (t) => {
  const f = await page(t);
  const input = f.document.querySelector('input');
  const closing = (text: string) => ([...f.document.querySelectorAll('[data-toast]')] as any[]).find((toast) => toast.textContent.startsWith(text)).querySelector('[data-toast-close]');
  let end = () => {};
  f.window.toast({ message: 'Could not save', tone: 'error' });
  f.window.toast({ message: 'Posted', action: { label: 'Undo', run: () => new Promise<void>((resolve) => { end = resolve; }) } });
  await f.settle();
  input.focus();
  closing('Could not save').focus();
  closing('Could not save').click();
  await f.settle();
  assert.deepEqual(f.toasts(), ['PostedUndo']);
  assert.equal(f.document.activeElement, closing('Posted'), 'on to the next message');
  const undo = f.button('Undo');
  undo.focus();
  undo.click();
  await f.settle();
  assert.equal(undo.getAttribute('aria-disabled'), 'true');
  assert.equal(undo.disabled, false);
  assert.equal(f.document.activeElement, undo, 'it stays on the button while that runs');
  closing('Posted').click();
  await f.settle();
  assert.equal(f.toasts().length, 1, 'no closing while it runs');
  end();
  await f.settle();
  assert.deepEqual(f.toasts(), []);
  assert.equal(f.document.activeElement, input, 'back where it came from');
});
