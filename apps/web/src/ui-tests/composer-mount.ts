import { createRequire } from 'node:module';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// The real message box in Chromium. What it sends is in `window.sent`, as `{ html, text }`.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://composer.test';
export const LAPTOP = { viewport: { width: 1200, height: 800 } };
/** Touch alone: no mouse, no trackpad. */
export const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };

export async function mountComposer() {
  const css = await appStyles(['src/components/rich-composer.tsx', 'src/components/editor', 'src/components/task-autocomplete.tsx',
    'src/components/mention-autocomplete.tsx', 'src/components/overlay-primitives.tsx']);
  const result = await build({
    stdin: { loader: 'tsx', resolveDir: web, contents: `
      import { createRoot } from 'react-dom/client';
      import { RichComposer } from '@/components/rich-composer';
      import { nativeMentionsAvailable } from '@/lib/native-mentions';
      localStorage.setItem('deft-access-token', 'composer-test');
      window.sent = []; window.commands = []; window.scheduled = []; window.emptied = 0;
      nativeMentionsAvailable();
      window.addEventListener('deft-native-mention-capability', () => { window.ready = true; });
      const none = () => {};
      createRoot(document.getElementById('root')).render(
        <div style={{ height: '100vh', display: 'flex', flexDirection: 'column', justifyContent: 'flex-end' }}>
          <RichComposer spaceId="room" placeholder="Message #launch" draftKey={null} pendingFiles={[]} onRemovePendingFile={none} onFileSelect={none}
            onSend={async (html, text, turn) => { await turn.come(); window.sent.push({ html, text }); }}
            onScheduleSend={async (at, html) => { window.scheduled.push(html); }} onViewScheduled={none} onEmptied={() => { window.emptied += 1; }}
            onSlashCommand={(name, args) => { window.commands.push(name + ':' + args); }}
            onPaste={none} uploading={false} uploadProgress={0} />
        </div>);` },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent',
    banner: { js: 'var process = { env: {} };' }, loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    alias: { '@': path.join(web, 'src') },
  });
  const bundle: string = result.outputFiles[0].text;
  const browser = await chromium.launch(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {});

  /** `answers`: what the API says, by the start of the path. */
  const open = async (t: TestContext, options: object = LAPTOP, answers: Record<string, unknown> = {}) => {
    const context = await browser.newContext(options);
    t.after(() => context.close());
    const page: import('playwright').Page = await context.newPage();
    page.setDefaultTimeout(6000);
    await page.route('**/*', (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/chat') return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) });
      const known = Object.keys({ '/api/native-mentions/capabilities': 0, ...answers }).find((start) => pathname.startsWith(start));
      if (!known) return route.fulfill({ status: 404, json: {} });
      return route.fulfill({ json: answers[known] ?? { enabled: '/api/native-mentions/search' in answers } });
    });
    await page.goto(`${ORIGIN}/chat`);
    await page.addScriptTag({ content: 'window.__name = (value) => value;' });
    await page.addScriptTag({ content: bundle });
    await page.waitForFunction(() => (window as any).ready);
    const box = page.locator('.deft-composer-editor');
    await box.click();
    const keys = page.keyboard;
    return {
      page, box, keys,
      sent: (): Promise<Array<{ html: string; text: string }>> => page.evaluate(() => (window as any).sent),
      commands: (): Promise<string[]> => page.evaluate(() => (window as any).commands),
      /** The box as HTML, without the attributes that only style it. */
      html: () => box.evaluate((element) => {
        const copy = element.cloneNode(true) as HTMLElement;
        copy.querySelectorAll('.ProseMirror-trailingBreak, .ProseMirror-separator').forEach((node) => node.remove());
        copy.querySelectorAll('*').forEach((node) => { for (const { name } of [...node.attributes]) if (name !== 'href') node.removeAttribute(name); });
        return copy.innerHTML;
      }),
      send: () => page.getByRole('button', { name: /^Send message/ }).filter({ visible: true }).click(),
    };
  };
  return { open, close: () => browser.close() };
}
