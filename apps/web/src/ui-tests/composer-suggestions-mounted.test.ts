import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildMentionPickerModel, MentionAutocomplete } from '../components/mention-autocomplete';
import { LAPTOP, mountComposer } from './composer-mount';

// What Enter takes from the @ and # lists of the message box.
let composer: Awaited<ReturnType<typeof mountComposer>>;
before(async () => { composer = await mountComposer(); });
after(async () => { await composer?.close(); });

const item = (type: string, id: string, group: string, label: string) => ({ ref: { resource_type: type, resource_id: id }, state: 'available', group, label });
const search = (...items: object[]) => ({ '/api/native-mentions/search': { items } });

for (const word of ['all', 'here', 'ALL']) {
  test(`@${word} written in full is on top, above people and tasks that match`, async (t) => {
    const { page, keys, html } = await composer.open(t, LAPTOP, search(item('person', 'p1', 'People', 'Allie Moss'), item('task', 't1', 'Tasks', 'Call all venues here')));
    await keys.type(`@${word}`);
    await page.getByRole('option').nth(2).waitFor();
    assert.deepEqual(await page.getByRole('option').allInnerTexts(), [`@${word.toLowerCase()}`, 'Allie Moss', 'Call all venues here']);
    await keys.press('Enter');
    assert.equal((await html()).trim(), `<p>@${word.toLowerCase()} </p>`);
  });
}

test('a part of it leaves people first', async (t) => {
  const { page, keys } = await composer.open(t, LAPTOP, search(item('person', 'p1', 'People', 'Allie Moss')));
  await keys.type('@al');
  await page.getByRole('option').nth(1).waitFor();
  assert.deepEqual(await page.getByRole('option').allInnerTexts(), ['Allie Moss', '@all']);
});

test('other words choose the first row again, and the same rows read again keep the choice', async (t) => {
  const rows = [item('person', 'p1', 'People', 'Allie Moss'), item('person', 'p2', 'People', 'Alma Reyes'), item('person', 'p3', 'People', 'Alan Diaz')];
  const { page, box, keys } = await composer.open(t, LAPTOP, search(...rows));
  const chosen = page.locator('[role="option"][aria-selected="true"]');
  await keys.type('@a');
  await chosen.getByText('Allie Moss').waitFor();
  await keys.press('ArrowDown');
  await keys.press('ArrowDown');
  await chosen.getByText('Alan Diaz').waitFor();
  await keys.type('l');
  await page.waitForTimeout(400);
  assert.equal(await chosen.innerText(), 'Allie Moss');
  await keys.press('ArrowDown');
  // The word moves on, and its list is read again.
  const asked = page.waitForRequest('**/api/native-mentions/search**');
  await box.evaluate((element) => { const { editor } = element as any; editor.view.dispatch(editor.state.tr.insertText('Hi ', 1)); });
  await asked;
  await page.waitForTimeout(200);
  assert.equal(await chosen.innerText(), 'Alma Reyes');
});

test('the list without references keeps the same order', () => {
  const members = [{ id: 'p1', name: 'Allie Moss', avatar_url: null, kind: 'human' as const }];
  const ids = (query: string) => buildMentionPickerModel({ query, members }).allOptions.map(({ id }) => id);
  assert.deepEqual(ids('all'), ['all', 'p1']);
  assert.deepEqual(ids('al'), ['p1', 'all']);
  const drawn = (query: string) => renderToStaticMarkup(createElement(MentionAutocomplete, { query, onSelect() {}, onClose() {}, initialMembers: members }));
  assert.match(drawn('all'), /deft-option-chosen.*@all.*Allie Moss/);
  assert.match(drawn('al'), /deft-option-chosen.*Allie Moss.*@all/);
});

test('a task taken from the # list keeps the # that makes it a link', async (t) => {
  const { page, keys, html } = await composer.open(t, LAPTOP, {
    '/api/tasks/search': [{ id: 't1', number: 11, title: 'Book the venue', status: 'todo', priority: 'p2', project_prefix: 'B2B' }],
  });
  await keys.type('see #venue');
  await page.getByRole('button', { name: /Book the venue/ }).waitFor();
  await keys.press('Enter');
  assert.equal(await html(), '<p>see #B2B-11 </p>');
});

for (const [what, press, left] of [['older words', 'a', /Book the venue/], ['words that were cleared', 'Backspace', null]] as const) {
  test(`a late answer for ${what} does not fill the # list`, async (t) => {
    const { page, keys, html } = await composer.open(t);
    const row = (number: number, title: string) => ({ id: `t${number}`, number, title, status: 'todo', priority: 'p2', project_prefix: 'B2B' });
    let letGo = () => {};
    const held = new Promise<void>((resolve) => { letGo = resolve; });
    await page.route('**/api/tasks/search**', async (route) => {
      const older = new URL(route.request().url()).searchParams.get('q') === 'v';
      if (older) await held;
      await route.fulfill({ json: [older ? row(7, 'Vacuum the hall') : row(11, 'Book the venue')] });
    });
    const asked = page.waitForRequest('**/api/tasks/search?q=v');
    await keys.type('#v');
    await asked;
    await keys.press(press);
    if (left) await page.getByRole('button', { name: left }).waitFor();
    const answered = page.waitForResponse('**/api/tasks/search?q=v');
    letGo();
    await (await answered).finished();
    await page.evaluate(async () => { for (let i = 0; i < 2; i += 1) await new Promise((done) => requestAnimationFrame(done)); });
    assert.equal(await page.getByRole('button', { name: /Vacuum the hall/ }).count(), 0);
    if (!left) return;
    await keys.press('Enter');
    assert.equal(await html(), '<p>#B2B-11 </p>');
  });
}
