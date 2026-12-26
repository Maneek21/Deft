import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { registerBuiltInCommands } from '../lib/editor/built-in-commands';
import { slashRegistry } from '../lib/editor/commands';
import { LAPTOP, mountComposer, PHONE } from './composer-mount';

// What Enter does in the message box: it sends, except where a new line, a next point or a choice from a list is meant.
let composer: Awaited<ReturnType<typeof mountComposer>>;
before(async () => { composer = await mountComposer(); });
after(async () => { await composer?.close(); });

/** After a list or code the editor keeps an empty line to go on in. */
const END = '<p></p>';
const LIST = '<ul><li><p>milk</p></li><li><p>bread</p></li></ul>';

test('on a computer Enter sends, and Shift+Enter makes a new line', async (t) => {
  const { keys, html, sent } = await composer.open(t);
  await keys.type('one');
  await keys.press('Shift+Enter');
  await keys.type('two');
  assert.equal(await html(), '<p>one<br>two</p>');
  await keys.press('Enter');
  assert.deepEqual((await sent()).map(({ html }) => html), ['<p>one<br>two</p>']);
});

test('in a list Enter starts the next point, and on an empty point ends the list; the next Enter sends', async (t) => {
  const { keys, html, sent } = await composer.open(t);
  await keys.type('- milk');
  await keys.press('Enter');
  await keys.type('bread');
  assert.equal(await html(), LIST + END);
  await keys.press('Enter');
  await keys.press('Enter');
  assert.equal(await html(), LIST + END + END);
  assert.deepEqual(await sent(), []);
  await keys.press('Enter');
  assert.deepEqual((await sent()).map(({ html }) => html), [LIST]);
});

test('a numbered list counts on, and Shift+Enter stays inside its point', async (t) => {
  const { keys, html, sent } = await composer.open(t);
  await keys.type('1. first');
  await keys.press('Shift+Enter');
  await keys.type('more');
  await keys.press('Enter');
  await keys.type('second');
  assert.equal(await html(), '<ol><li><p>first<br>more</p></li><li><p>second</p></li></ol>' + END);
  assert.deepEqual(await sent(), []);
});

for (const enter of ['Enter', 'Shift+Enter']) {
  test(`in a code block ${enter} makes the next line`, async (t) => {
    const { keys, box, sent } = await composer.open(t);
    await keys.press('Control+Alt+c');
    await box.locator('pre').waitFor();
    await keys.type('let a;');
    await keys.press(enter);
    await keys.type('let b;');
    assert.equal(await box.locator('pre').innerText().then((code: string) => code.trim()), 'let a;\nlet b;');
    assert.equal((await box.locator('p').allInnerTexts()).join('').trim(), '');
    assert.deepEqual(await sent(), []);
  });
}

for (const chord of ['Control+Enter', 'Meta+Enter']) {
  test(`${chord} sends from a list and from a code block, on a phone too`, async (t) => {
    for (const device of [LAPTOP, PHONE]) {
      const { keys, sent, box } = await composer.open(t, device);
      await keys.type('- milk');
      await keys.press(chord);
      assert.deepEqual((await sent()).map(({ html }) => html), ['<ul><li><p>milk</p></li></ul>']);
      await keys.press('Control+Alt+c');
      await box.locator('pre').waitFor();
      await keys.type('let a;');
      await keys.press(chord);
      assert.match((await sent())[1]!.html, /^<pre.*let a;<\/code><\/pre>$/);
    }
  });
}

test('on a phone Enter makes a new line, and the button sends', async (t) => {
  const { keys, html, sent, send, box } = await composer.open(t, PHONE);
  await keys.type('one');
  await keys.press('Enter');
  await keys.type('two');
  assert.equal(await html(), '<p>one</p><p>two</p>');
  assert.deepEqual(await sent(), []);
  await send();
  assert.deepEqual((await sent()).map(({ html }) => html), ['<p>one</p><p>two</p>']);
  assert.equal(await box.evaluate((element) => element === document.activeElement), true, 'the cursor stays');
});

test('a touch screen with a mouse or trackpad keeps Enter as send', async (t) => {
  const { page, keys, sent } = await composer.open(t, PHONE);
  await page.evaluate(() => {
    const real = window.matchMedia.bind(window);
    window.matchMedia = (query) => (query === '(any-pointer: fine)' ? { matches: true } as MediaQueryList : real(query));
  });
  await keys.type('one');
  await keys.press('Enter');
  assert.equal((await sent()).length, 1);
});

test('a tablet sends with Enter while its touch keyboard is closed, as a real one is in use', async (t) => {
  const { page, keys, sent, html } = await composer.open(t, { viewport: { width: 820, height: 1180 }, isMobile: true, hasTouch: true });
  await keys.type('one');
  await keys.press('Enter');
  assert.equal((await sent()).length, 1);
  await page.evaluate(() => { Object.defineProperty(window, 'visualViewport', { value: { height: 700, scale: 1, addEventListener() {}, removeEventListener() {} } }); });
  await keys.type('two');
  await keys.press('Enter');
  await keys.type('three');
  assert.equal(await html(), '<p>two</p><p>three</p>');
  assert.equal((await sent()).length, 1);
});

test('an Enter that accepts a word of an input method does not send', async (t) => {
  const { box, keys, html, sent } = await composer.open(t);
  await keys.type('one');
  for (const init of [{ keyCode: 13, isComposing: true }, { keyCode: 229 }]) {
    await box.evaluate((element, detail) => element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...detail })), init);
  }
  assert.equal(await html(), '<p>one</p>');
  assert.deepEqual(await sent(), []);
});

test('Enter sends when the / menu has nothing to offer, and chooses when it does', async (t) => {
  const { page, keys, sent, html, commands } = await composer.open(t);
  await keys.type('see /etc');
  await page.getByText('No matching commands').waitFor();
  await keys.press('Enter');
  assert.deepEqual((await sent()).map(({ text }) => text), ['see /etc']);
  await keys.type('/etc/hosts');
  await keys.press('Enter');
  assert.deepEqual((await sent()).map(({ text }) => text), ['see /etc', '/etc/hosts']);
  assert.deepEqual(await commands(), []);
  await keys.type('/bullet');
  await page.getByText('Unordered list').waitFor();
  await keys.press('Enter');
  assert.equal(await html(), '<ul><li><p></p></li></ul>' + END);
  assert.equal((await sent()).length, 2);
});

test('Escape closes an empty / menu and nothing around it', async (t) => {
  const { page, keys, sent } = await composer.open(t);
  await page.evaluate(() => { document.addEventListener('keydown', (event) => { if (event.key === 'Escape') (window as any).outer = true; }); });
  await keys.type('see /etc');
  await page.getByText('No matching commands').waitFor();
  await keys.press('Escape');
  await page.getByText('No matching commands').waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => (window as any).outer), undefined);
  await keys.press('Enter');
  assert.equal((await sent()).length, 1);
});

test('after Escape on the / menu Enter sends the text', async (t) => {
  const { page, keys, sent, commands } = await composer.open(t);
  for (const text of ['/bul', 'see /quo']) {
    await keys.type(text);
    await page.locator('[data-tippy-root]').waitFor();
    await keys.press('Escape');
    await page.locator('[data-tippy-root]').waitFor({ state: 'hidden' });
    await keys.press('Enter');
  }
  assert.deepEqual((await sent()).map(({ text }) => text), ['/bul', 'see /quo']);
  assert.deepEqual(await commands(), []);
});

test('Enter sends when the @ list has nothing to offer', async (t) => {
  const { page, keys, sent } = await composer.open(t, LAPTOP, { '/api/native-mentions/search': { items: [] }, '/api/groups': [] });
  await keys.type('ask @nobody');
  await page.getByText('No matching references').waitFor();
  await keys.press('Enter');
  assert.deepEqual((await sent()).map(({ text }) => text), ['ask @nobody']);
});

test('groups that could not be read say so in the @ list, and Enter still sends', async (t) => {
  const { page, keys, sent } = await composer.open(t, LAPTOP, { '/api/native-mentions/search': { items: [] } });
  await keys.type('ask @nobody');
  await page.getByRole('alert').getByText('Could not load references').waitFor();
  await keys.press('Enter');
  assert.deepEqual((await sent()).map(({ text }) => text), ['ask @nobody']);
});

test('the / menu offers no tick list', async (t) => {
  const { page, keys } = await composer.open(t);
  await keys.type('/');
  await page.getByText('Bullet list', { exact: true }).waitFor();
  assert.equal(await page.getByText('Task list', { exact: true }).count(), 0);
});

test('only a document, whose editor has tick boxes, offers the tick list', () => {
  registerBuiltInCommands();
  assert.deepEqual(slashRegistry.all().find(({ id }) => id === 'task-list')?.surfaces, ['document']);
});

test('on a phone turned sideways the schedule menu stays on the screen, and its last choice can be reached', async (t) => {
  const { page, keys } = await composer.open(t, { viewport: { width: 844, height: 390 }, isMobile: true, hasTouch: true });
  await keys.type('later');
  await page.getByTitle('Schedule send').click();
  const menu = page.getByRole('dialog', { name: 'Schedule send' });
  const last = menu.getByRole('button', { name: 'View scheduled messages' });
  await last.scrollIntoViewIfNeeded();
  for (const part of [menu, last]) {
    const box = (await part.boundingBox())!;
    assert.ok(box.y >= 0 && box.y + box.height <= 390, JSON.stringify(box));
  }
});

test('with no room above the message box the schedule menu has no height below nothing', async (t) => {
  const { page, keys } = await composer.open(t);
  await keys.type('later');
  await page.getByTitle('Schedule send').click();
  const menu = page.getByRole('dialog', { name: 'Schedule send' });
  await menu.waitFor();
  await page.locator('#root').evaluate((root) => { root.style.cssText = 'position:absolute;top:-790px;left:0;right:0'; window.dispatchEvent(new Event('resize')); });
  await page.waitForFunction(() => (document.querySelector('[aria-label="Schedule send"][role="dialog"]') as HTMLElement).style.maxHeight === '0px');
});

test('only a text taken out by hand is told, not one that is sent', async (t) => {
  const { page, keys, sent } = await composer.open(t);
  const emptied = () => page.evaluate(() => (window as any).emptied);
  await keys.type('Hello');
  await keys.press('Enter');
  await keys.type('Hello');
  assert.deepEqual([(await sent()).length, await emptied()], [1, 0]);
  await keys.press('Control+a');
  await keys.press('Backspace');
  assert.equal(await emptied(), 1);
});
