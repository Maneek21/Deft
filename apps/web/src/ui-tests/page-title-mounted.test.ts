import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { launch, openPage, pageScript } from './real-page';

// Names a browser writes differently in document.title: it joins runs of spaces, tabs and line breaks into one space.
let browser: any;
let script = '';
before(async () => {
  script = await pageScript(`import { useState } from 'react';
import { flushSync } from 'react-dom';
import { usePageTitle } from '@/lib/use-page-title';
function Named({ name }) { usePageTitle(name); return null; }
function Page() {
  const [name, setName] = useState(null);
  window.__name = (next) => flushSync(() => setName(next));
  return name === undefined ? <p>Left</p> : <><p>Open</p><Named name={name} /></>;
}`, '<Page />');
  browser = await launch();
});
after(async () => { await browser?.close(); });

for (const name of ['Floor  plan', 'Floor\tplan', 'Floor\r\nplan', ' Floor \n\t plan ']) {
  test(`the tab is written once for ${JSON.stringify(name)}, and gets its own title back`, async () => {
    const { tab } = await openPage(browser, script, '/f/file-1', () => null);
    await tab.getByText('Open').waitFor();
    await tab.evaluate(() => {
      const title = Object.getOwnPropertyDescriptor(Document.prototype, 'title')!;
      (window as any).__writes = 0;
      Object.defineProperty(document, 'title', {
        configurable: true,
        get() { return title.get!.call(document); },
        set(value) {
          // An endless run of writes ends here, so that the test can say so.
          if (++(window as any).__writes > 20) throw new Error('written again and again');
          title.set!.call(document, value);
        },
      });
    });
    const show = async (next: string | null | undefined) => {
      await tab.evaluate((to: string | null | undefined) => { (window as any).__writes = 0; (window as any).__name(to); }, next);
      await tab.waitForTimeout(50);
    };
    const now = () => tab.evaluate(() => [document.title, (window as any).__writes]);
    await show(name);
    assert.deepEqual(await now(), ['Floor plan — Deft', 1]);
    // The page's own title arrives after the content, not through this hook.
    await tab.evaluate(() => { (window as any).__writes = 0; document.querySelector('title')!.textContent = 'File — Deft'; });
    await tab.waitForTimeout(50);
    assert.deepEqual(await now(), ['Floor plan — Deft', 1]);
    await show(null);
    assert.deepEqual(await now(), ['File — Deft', 1], 'access lost');
    await show(name);
    await show(undefined);
    await tab.getByText('Left').waitFor();
    assert.deepEqual(await now(), ['File — Deft', 1], 'the page was left');
    await tab.close();
  });
}
