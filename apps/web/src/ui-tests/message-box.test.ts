import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// The browser tests all need a message box on the page. This says within seconds, without a browser, whether it can be drawn.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { Window } = createRequire(path.join(web, '../../packages/doc-schema/package.json'))('happy-dom');

/** The message box with a file picked, in a panel that Escape closes, beside another box. */
async function open(t: { after: (run: () => unknown) => void }) {
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { useRef } from 'react';
      import { RichComposer } from './src/components/rich-composer';
      import { useOverlayDismiss } from './src/components/overlay-primitives';
      const none = () => {};
      function Panel({ children }) {
        useOverlayDismiss({ open: true, onClose: () => { window.shut = true; }, refs: [useRef(null)], closeOnOutside: false });
        return <>{children}<input aria-label="Reply" /></>;
      }
      createRoot(document.getElementById('root')).render(
        <Panel><RichComposer placeholder="Message #launch" onSend={async () => {}} onScheduleSend={() => new Promise((accept, refuse) => { window.accept = accept; window.refuse = refuse; })} pendingFiles={[{ id: 'f1', name: 'plan.pdf', url: '/f1', type: 'application/pdf', size: 10 }]}
          onRemovePendingFile={none} onFileSelect={none} onPaste={none} uploading={false} uploadProgress={0} /></Panel>);` },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent',
    define: { 'process.env.NODE_ENV': '"test"' },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
  });
  const window = new Window({ url: 'http://127.0.0.1/', width: 1440, height: 900, settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  t.after(() => window.happyDOM.close());
  window.console.timeStamp = () => {};
  window.document.body.innerHTML = '<div id="root"></div>';
  window.eval('var process = { env: {} };');
  const errors: string[] = [];
  window.addEventListener('error', (event: any) => { errors.push(String(event.error?.stack ?? event.message)); });
  window.eval(result.outputFiles[0].text);
  const until = async (seen: () => unknown, what: string) => {
    for (let i = 0; i < 100; i++) { if (seen()) return; await new Promise((resolve) => setTimeout(resolve, 30)); }
    assert.fail(`${what}: ${errors.join('\n') || window.document.body.innerHTML.slice(0, 500)}`);
  };
  const schedule = () => window.document.querySelector('button[title="Schedule send"]');
  const popup = () => window.document.querySelector('[role="dialog"][aria-label="Schedule send"]');
  await until(schedule, 'the message box is drawn');
  const escape = () => window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  return { window, errors, until, schedule, popup, escape };
}

test('the message box is drawn with its tools, and its schedule popup takes the focus and gives it back', async (t) => {
  const { window, errors, until, schedule, popup, escape } = await open(t);
  schedule().click();
  await until(() => popup()?.contains(window.document.activeElement), 'the popup has the focus');
  escape();
  await until(() => !popup(), 'Escape closes it');
  await until(() => window.document.activeElement === schedule(), 'the focus is back on its button');
  assert.deepEqual(errors, []);
});

test('while a message is being scheduled the focus stays on the choice, after a refusal too; it is not taken from another box', async (t) => {
  const { window, errors, until, schedule, popup } = await open(t);
  const active = () => window.document.activeElement;
  const choice = (words: string) => [...popup().querySelectorAll('button')].find((button: any) => button.textContent === words) as any;
  schedule().click();
  await until(() => popup()?.contains(active()), 'the popup has the focus');
  choice('In 1 hour').focus();
  choice('In 1 hour').click();
  await until(() => choice('In 1 hour').getAttribute('aria-disabled') === 'true', 'it is being saved');
  assert.equal(active()?.textContent, 'In 1 hour');
  window.refuse();
  await until(() => window.document.body.textContent.includes('Failed to schedule message'), 'says it failed');
  await until(() => !choice('In 1 hour').hasAttribute('aria-disabled'), 'and can be tried again');
  assert.equal(active()?.textContent, 'In 1 hour');

  choice('In 1 hour').click();
  await until(() => choice('In 1 hour').getAttribute('aria-disabled') === 'true', 'it is being saved');
  const reply = window.document.querySelector('[aria-label="Reply"]');
  reply.focus();
  window.accept();
  await until(() => !popup(), 'the popup goes once it is saved');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(active(), reply, 'the focus is left where the person is');
  assert.deepEqual(errors, []);
});

test('after a refusal a choice takes a click from the moment it can be chosen again', async (t) => {
  const { window, errors, until, schedule, popup } = await open(t);
  const choice = () => [...popup().querySelectorAll('button')].find((button: any) => button.textContent === 'In 1 hour') as any;
  schedule().click();
  await until(popup, 'the popup is open');
  choice().click();
  await until(() => choice().getAttribute('aria-disabled') === 'true', 'it is being saved');
  const refused = window.refuse;
  const button = choice();
  const removeAttribute = button.removeAttribute.bind(button);
  // Right after React has made the button usable, before anything else on the page runs.
  button.removeAttribute = (name: string) => {
    removeAttribute(name);
    if (name === 'aria-disabled') queueMicrotask(() => button.click());
  };
  refused();
  await until(() => window.refuse !== refused, 'the click is taken');
  window.accept();
  await until(() => !popup(), 'the popup goes once it is saved');
  assert.deepEqual(errors, []);
});

test('Escape in the emoji picker closes only the picker, and the focus goes back to its button', async (t) => {
  const { window, errors, until, escape } = await open(t);
  const button = window.document.querySelector('button[title="Emoji"]');
  const picker = () => window.document.querySelector('[role="dialog"][aria-label="Emoji"]');
  button.click();
  await until(() => picker()?.contains(window.document.activeElement), 'the picker has the focus');
  escape();
  await until(() => !picker(), 'Escape closes it');
  assert.equal(window.document.activeElement, button);
  assert.equal(window.shut, undefined, 'the panel under it stays');
  await new Promise((resolve) => setTimeout(resolve, 50));
  escape();
  await until(() => window.shut, 'the next one closes the panel');
  assert.deepEqual(errors, []);
});
