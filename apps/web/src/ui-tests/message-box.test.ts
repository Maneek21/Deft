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

test('the message box is drawn with its tools, and its schedule popup takes the focus and gives it back', async (t) => {
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { RichComposer } from './src/components/rich-composer';
      const none = () => {};
      createRoot(document.getElementById('root')).render(
        <RichComposer placeholder="Message #launch" onSend={async () => {}} onScheduleSend={async () => {}} pendingFiles={[{ id: 'f1', name: 'plan.pdf', url: '/f1', type: 'application/pdf', size: 10 }]}
          onRemovePendingFile={none} onFileSelect={none} onPaste={none} uploading={false} uploadProgress={0} />);` },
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
  schedule().click();
  await until(() => popup()?.contains(window.document.activeElement), 'the popup has the focus');
  window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await until(() => !popup(), 'Escape closes it');
  await until(() => window.document.activeElement === schedule(), 'the focus is back on its button');
  assert.deepEqual(errors, []);
});
