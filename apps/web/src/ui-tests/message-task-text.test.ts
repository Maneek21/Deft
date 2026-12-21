import assert from 'node:assert/strict';
import test from 'node:test';
import { messageTaskText } from '@/lib/message-task-text';

const nobody = async () => null;

test('a message becomes the plain words of a task', async () => {
  // An agent's plain text, with the older kind of mention, a file and a type name.
  assert.deepEqual(await messageTaskText('**Fix** Array<string> for <@u1|Rory Lane> now. Then rest.\n[[file:f1]]\n- check `it`', nobody), {
    title: 'Fix Array<string> for @Rory Lane now.',
    text: '**Fix** Array<string> for @Rory Lane now. Then rest.\n- check `it`',
  });
  // The editor's HTML.
  assert.deepEqual(await messageTaskText('<p>One &lt;b&gt; two</p><p></p><ul><li><p>three</p></li></ul>', nobody), { title: 'One <b> two three', text: 'One <b> two\nthree' });
  // Only a file.
  assert.deepEqual(await messageTaskText('<p>[[file:f1]]</p>', nobody), { title: 'New task', text: '' });
});

test('a mention reads by the name the person may see, and by its kind when it has none', async () => {
  const content = '<p>Ask [[deft:person:u1]] about [[deft:task:t1]]</p>';
  assert.equal((await messageTaskText(content, async (ref) => (ref.resource_id === 'u1' ? 'Rory <Lane>' : null))).text, 'Ask @Rory <Lane> about @Task');
  assert.equal((await messageTaskText(content, async () => { throw new Error('offline'); })).text, 'Ask @Person about @Task');
});

test('a long title ends at a word', async () => {
  const { title, text } = await messageTaskText(`<p>${'word '.repeat(40)}</p>`, nobody);
  assert.equal(title, `${'word '.repeat(16).trim()}...`);
  assert.equal(text.length, 199);
});
