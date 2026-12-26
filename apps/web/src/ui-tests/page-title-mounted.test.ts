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
  const [second, setSecond] = useState(undefined);
  window.__second = (next) => flushSync(() => setSecond(next));
  return <>{name === undefined ? <p>Left</p> : <><p>Open</p><Named name={name} /></>}{second !== undefined && <Named name={second} />}</>;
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

test('of two names the newer one is on the tab, and leaving gives back what is under it', async () => {
  const { tab } = await openPage(browser, script, '/f/file-1', () => null);
  await tab.getByText('Open').waitFor();
  const show = (which: '__name' | '__second', next: string | null | undefined) => tab.evaluate(async ([to, name]: [string, string | null | undefined]) => {
    (window as any)[to](name);
    // Two that write over each other would never stop.
    await new Promise((done) => setTimeout(done, 50));
    return document.title;
  }, [which, next]);
  const own = await tab.title();
  assert.equal(await show('__name', 'Floor plan'), 'Floor plan — Deft');
  assert.equal(await show('__second', 'Comment'), 'Comment — Deft');
  assert.equal(await show('__name', 'Site plan'), 'Comment — Deft', 'a rename of the one under it stays under it');
  await tab.evaluate(() => { document.querySelector('title')!.textContent = 'File — Deft'; });
  assert.equal(await show('__second', undefined), 'Site plan — Deft');
  assert.equal(await show('__second', 'Again'), 'Again — Deft');
  assert.equal(await show('__name', undefined), 'Again — Deft', 'the older one leaves first');
  assert.equal(await show('__second', undefined), 'File — Deft');
  assert.notEqual(own, 'File — Deft');
  await tab.close();
});
