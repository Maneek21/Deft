import assert from 'node:assert/strict';
import test from 'node:test';
import { createPastedTaskKeys, PASTE_LIMIT, pastedLines, sendPastedTasks, type PasteAnswer } from '../lib/pasted-tasks';

const lines = (count: number) => Array.from({ length: count }, (_, i) => `Line ${i + 1}`);

test('every line that is not empty is a task, in the order of the list', () => {
  assert.deepEqual(pastedLines('  One \r\n\n\tTwo\n   \nThree'), ['One', 'Two', 'Three']);
  assert.equal(pastedLines(lines(260).join('\n')).length, 260, 'nothing is cut');
  assert.equal(PASTE_LIMIT, 200);
});

test('tasks are sent one after the other, in order, and the progress counts them', async () => {
  const sent: string[] = [];
  const progress: number[] = [];
  let open = 0;
  const outcome = await sendPastedTasks({
    titles: lines(60), keys: createPastedTaskKeys(), onProgress: (done) => progress.push(done),
    send: async (title) => {
      open += 1;
      assert.equal(open, 1, 'one request at a time');
      await new Promise((resolve) => setTimeout(resolve, title.endsWith('1') ? 3 : 0));
      sent.push(title);
      open -= 1;
      return { made: true };
    },
  });
  assert.deepEqual(sent, lines(60));
  assert.deepEqual(progress, lines(60).map((_, i) => i + 1));
  assert.deepEqual(outcome, { made: 60, left: [], message: null });
});

test('a line that fails stays, the others go on, and the next press asks for it with the same key', async () => {
  const keys = createPastedTaskKeys();
  const used: Array<[string, string]> = [];
  const send = (answer: (title: string, turn: number) => PasteAnswer) => async (title: string, key: string) => { used.push([title, key]); return answer(title, used.length); };
  // The second "Call" fails: the first one is made, and only its own key is spent.
  const first = await sendPastedTasks({ titles: ['Call', 'Call', 'Write'], keys, send: send((_, turn) => (turn === 2 ? { made: false } : { made: true })) });
  assert.deepEqual(first, { made: 2, left: ['Call'], message: null });
  const second = await sendPastedTasks({ titles: first.left, keys, send: send(() => ({ made: true })) });
  assert.deepEqual(second, { made: 1, left: [], message: null });
  assert.equal(used[3]![1], used[1]![1], 'the server knows the line it may already have made');
  assert.notEqual(used[0]![1], used[1]![1], 'two equal lines are two tasks');
  await sendPastedTasks({ titles: ['Call'], keys, send: send(() => ({ made: true })) });
  assert.equal(new Set(used.map(([, key]) => key)).size, 4, 'the same line pasted again later is a new task');
});

test('an answer that ends the matter stops the sending and keeps the rest in order', async () => {
  const sent: string[] = [];
  const outcome = await sendPastedTasks({
    titles: lines(5), keys: createPastedTaskKeys(),
    send: async (title) => { sent.push(title); return title === 'Line 3' ? { made: false, stop: true, message: 'This project has been deleted.' } : { made: true }; },
  });
  assert.deepEqual(sent, ['Line 1', 'Line 2', 'Line 3']);
  assert.deepEqual(outcome, { made: 2, left: ['Line 3', 'Line 4', 'Line 5'], message: 'This project has been deleted.' });
});

test('a request that never answers stops the sending: no line is lost', async () => {
  const outcome = await sendPastedTasks({ titles: lines(3), keys: createPastedTaskKeys(), send: async (title) => { if (title === 'Line 2') throw new TypeError('Failed to fetch'); return { made: true }; } });
  assert.deepEqual(outcome, { made: 1, left: ['Line 2', 'Line 3'], message: null });
});

test('a task that was made and then deleted by someone does not hold up its line for ever', async () => {
  const keys = createPastedTaskKeys();
  const used: string[] = [];
  const press = (answer: PasteAnswer) => sendPastedTasks({ titles: ['Call'], keys, send: async (_, key) => { used.push(key); return answer; } });
  await press({ made: false, stop: true, forget: true });
  assert.equal((await press({ made: true })).made, 1);
  assert.notEqual(used[0], used[1]);
});
