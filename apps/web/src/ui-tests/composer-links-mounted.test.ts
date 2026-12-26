import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { linkAddress } from '../lib/editor/link-address';
import { LAPTOP, mountComposer, PHONE } from './composer-mount';

// Links and marks in the message box.
let composer: Awaited<ReturnType<typeof mountComposer>>;
before(async () => { composer = await mountComposer(); });
after(async () => { await composer?.close(); });

/** The links of a message, as [address, words]. */
const links = (html: string) => [...html.matchAll(/<a [^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/g)].map(([, href, words]) => [href, words]);

test('the shortcut the button names crosses out, and the editor\'s own still does', async (t) => {
  const { page, keys, html } = await composer.open(t);
  await page.getByTitle('Strikethrough (Ctrl+Shift+X)').first().waitFor({ state: 'attached' });
  for (const shortcut of ['Control+Shift+X', 'Control+Shift+S']) {
    await keys.type('old');
    await keys.press('Control+a');
    await keys.press(shortcut);
    assert.equal(await html(), '<p><s>old</s></p>', shortcut);
    await keys.press(shortcut);
    assert.equal(await html(), '<p>old</p>', shortcut);
    await keys.press('Backspace');
  }
});

for (const [typed, href] of [['https://example.com/a', 'https://example.com/a'], ['example.com', 'https://example.com'], ['ines@example.com', 'mailto:ines@example.com']]) {
  test(`with nothing selected the link window puts ${typed} in as a link`, async (t) => {
    const { page, keys, html, sent } = await composer.open(t);
    await keys.type('See ');
    await page.getByTitle(/^Link/).filter({ visible: true }).click();
    await page.getByLabel('Address').fill(typed!);
    await page.getByRole('button', { name: 'Apply' }).click();
    await page.getByLabel('Address').waitFor({ state: 'hidden' });
    await keys.type('today');
    assert.equal(await html(), `<p>See <a href="${href}">${typed}</a> today</p>`);
    await keys.press('Enter');
    assert.deepEqual(links((await sent())[0]!.html), [[href, typed]]);
  });
}

// Some browsers give the editor the focus while the window is still open: the editor goes by the name of the browser.
const ANDROID = { ...PHONE, userAgent: 'Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Mobile Safari/537.36' };
const LINKED = 'See <a href="https://example.com">example.com</a> today';
for (const [way, address, words, device, on] of [
  ['Apply', 'example.com', LINKED, LAPTOP, 'a laptop'], ['Enter', 'example.com', LINKED, LAPTOP, 'a laptop'],
  ['Cancel', 'example.com', 'See today', LAPTOP, 'a laptop'], ['Escape', 'example.com', 'See today', LAPTOP, 'a laptop'],
  ['Apply', 'example.com', LINKED, ANDROID, 'a phone'], ['Cancel', 'example.com', 'See today', ANDROID, 'a phone'],
  ['Apply', '', 'See today', ANDROID, 'a phone'], ['Enter', '', 'See today', ANDROID, 'a phone'],
] as const) {
  test(`what is typed right after ${way} ${address ? '' : 'without an address '}goes on where the message was, on ${on}`, async (t) => {
    const { page, keys, html } = await composer.open(t, device);
    await keys.type('See ');
    if (device === ANDROID) {
      await page.getByRole('button', { name: 'Open composer actions' }).filter({ visible: true }).click();
      await page.getByRole('button', { name: 'Link', exact: true }).filter({ visible: true }).click();
    } else await page.getByTitle(/^Link/).filter({ visible: true }).click();
    await page.getByLabel('Address').fill(address);
    // In one step with the closing: no frame and no timer of the page comes between the two.
    await page.evaluate(async (by) => {
      const field = document.activeElement as HTMLInputElement;
      const button = [...document.querySelectorAll('button')].find((one) => one.textContent === by);
      if (button) button.click();
      else field.dispatchEvent(new KeyboardEvent('keydown', { key: by, bubbles: true, cancelable: true }));
      for (let turn = 0; turn < 50 && field.isConnected; turn += 1) await Promise.resolve();
      if (field.isConnected) throw new Error('The window is still open');
      document.execCommand('insertText', false, 'today');
    }, way);
    assert.equal(await html(), `<p>${words}</p>`);
    // The editor's own focus comes a frame and a moment later, and leaves the cursor where it is.
    await page.evaluate(() => new Promise((done) => { requestAnimationFrame(() => setTimeout(done, 40)); }));
    await keys.type('!');
    assert.equal(await html(), `<p>${words}!</p>`);
  });
}

test('with words selected they become the link, and a link under the cursor is changed', async (t) => {
  const { page, keys, html } = await composer.open(t);
  const apply = async (address: string) => {
    await page.getByTitle(/^Link/).filter({ visible: true }).click();
    await page.getByLabel('Address').fill(address);
    await page.getByLabel('Address').press('Enter');
    await page.getByLabel('Address').waitFor({ state: 'hidden' });
  };
  await keys.type('plan');
  await keys.press('Control+a');
  await apply('https://example.com/a');
  assert.equal(await html(), '<p><a href="https://example.com/a">plan</a></p>');
  await keys.press('ArrowRight');
  await keys.press('ArrowLeft');
  await apply('https://example.com/b');
  assert.equal(await html(), '<p><a href="https://example.com/b">plan</a></p>');
});

test('an address that cannot be a link stays in the window, which says so', async (t) => {
  const { page, html } = await composer.open(t);
  await page.getByTitle(/^Link/).filter({ visible: true }).click();
  await page.getByLabel('Address').fill('javascript:alert(1)');
  await page.getByRole('button', { name: 'Apply' }).click();
  await page.getByRole('alert').getByText('This address can’t be a link').waitFor();
  assert.equal(await page.getByLabel('Address').inputValue(), 'javascript:alert(1)');
  assert.equal(await html(), '<p></p>');
});

test('only web, mail and local addresses are links', () => {
  for (const [typed, href] of [
    ['example.com', 'https://example.com'], ['example.com:8080/a', 'https://example.com:8080/a'], ['HTTP://example.com', 'HTTP://example.com'],
    ['/tasks?task=B2B-1', '/tasks?task=B2B-1'], ['mailto:ines@example.com', 'mailto:ines@example.com'],
  ]) assert.equal(linkAddress(typed!), href, typed);
  for (const typed of ['//evil.test', '/\\evil.test', '\\\\evil.test', 'https:\\\\evil.test', 'data:text/html,x', 'vbscript:x', 'javascript:alert(1)', 'javascript%3aalert(1)',
    'java\u0001script:alert(1)', 'https://example.com/\u0000a', 'https://example.com/\u007fa', '\u0001/a', 'https://', '#top']) assert.equal(linkAddress(typed), null, JSON.stringify(typed));
});

for (const [typed, expected] of [
  ['See https://example.com/a', [['https://example.com/a', 'https://example.com/a']]],
  ['See https://example.com/a now', [['https://example.com/a', 'https://example.com/a']]],
  ['Is it https://example.com/a?', [['https://example.com/a', 'https://example.com/a']]],
  ['See example.com.', [['https://example.com', 'example.com']]],
  ['That is all.', []],
] as const) {
  test(`"${typed}" is sent with ${expected.length ? 'its address as a link' : 'no link'}`, async (t) => {
    const { keys, sent } = await composer.open(t);
    await keys.type(typed);
    await keys.press('Enter');
    const [message] = await sent();
    assert.deepEqual(links(message!.html), expected);
    assert.equal(message!.html.split(/<[^>]+>/).join(''), typed);
  });
}

test('an address before a new line of the same paragraph is a link, and one after it too', async (t) => {
  const { keys, sent } = await composer.open(t);
  for (const line of ['See https://example.com/a', 'and example.com.', '', 'https://example.com/b?']) {
    if (line !== 'See https://example.com/a') await keys.press('Shift+Enter');
    await keys.type(line);
  }
  await keys.press('Enter');
  const [message] = await sent();
  assert.deepEqual(links(message!.html), [['https://example.com/a', 'https://example.com/a'], ['https://example.com', 'example.com'], ['https://example.com/b', 'https://example.com/b']]);
  assert.equal(message!.html.split(/<br[^>]*>/).join('|').split(/<[^>]+>/).join(''), 'See https://example.com/a|and example.com.||https://example.com/b?');
});

test('Enter that accepts a word of an input method leaves the link window open', async (t) => {
  const { page } = await composer.open(t);
  await page.getByTitle(/^Link/).filter({ visible: true }).click();
  const field = page.getByLabel('Address');
  await field.fill('example.com');
  for (const init of [{ keyCode: 13, isComposing: true }, { keyCode: 229 }]) {
    await field.evaluate((element, detail) => element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...detail })), init);
  }
  await page.waitForTimeout(50);
  assert.equal(await field.inputValue(), 'example.com');
  await field.press('Enter');
  await field.waitFor({ state: 'hidden' });
});

test('every line gets its link, code gets none, and a scheduled message is sent the same way', async (t) => {
  const { page, keys, sent } = await composer.open(t);
  await keys.type('- https://example.com/a');
  await keys.press('Enter');
  await keys.type('https://example.com/b');
  await keys.press('Control+Enter');
  assert.deepEqual(links((await sent())[0]!.html).map(([href]) => href), ['https://example.com/a', 'https://example.com/b']);
  await keys.press('Control+Alt+c');
  await keys.type('fetch https://example.com/c');
  await keys.press('Control+Enter');
  await keys.type('`https://example.com/d`');
  await keys.press('Enter');
  assert.deepEqual((await sent()).slice(1).flatMap(({ html }) => links(html)), []);
  await keys.type('https://example.com/e');
  await page.getByTitle('Schedule send').click();
  await page.getByRole('button', { name: 'In 1 hour' }).click();
  await page.waitForFunction(() => (window as any).scheduled.length === 1);
  assert.deepEqual(links(await page.evaluate(() => (window as any).scheduled[0])).map(([href]) => href), ['https://example.com/e']);
});
