import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { mountComposer } from './composer-mount';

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

for (const [typed, expected] of [
  ['See https://example.com/a', [['https://example.com/a', 'https://example.com/a']]],
  ['See https://example.com/a now', [['https://example.com/a', 'https://example.com/a']]],
  ['Is it https://example.com/a?', [['https://example.com/a', 'https://example.com/a']]],
  ['See example.com.', [['http://example.com', 'example.com']]],
  ['That is all.', []],
] as const) {
  test(`"${typed}" is sent with ${expected.length ? 'its address as a link' : 'no link'}`, async (t) => {
    const { keys, sent } = await composer.open(t);
    await keys.type(typed);
    await keys.press('Enter');
    const [message] = await sent();
    assert.deepEqual(links(message!.html), expected);
    assert.equal(message!.html.replace(/<[^>]+>/g, ''), typed);
  });
}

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
