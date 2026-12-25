import assert from 'node:assert/strict';
import test from 'node:test';
import { createPastedTaskKeys, keepPastedTaskKeys, PASTE_LIMIT, pastedLines, sendPastedTasks, type PasteAnswer } from '../lib/pasted-tasks';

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
  assert.deepEqual(outcome, { made: 60, left: [], message: null, blocked: false });
});

test('a line that fails stays, the others go on, and the next press asks for it with the same key', async () => {
  const keys = createPastedTaskKeys();
  const used: Array<[string, string]> = [];
  const send = (answer: (title: string, turn: number) => PasteAnswer) => async (title: string, key: string) => { used.push([title, key]); return answer(title, used.length); };
  // The second "Call" fails: the first one is made, and only its own key is spent.
  const first = await sendPastedTasks({ titles: ['Call', 'Call', 'Write'], keys, send: send((_, turn) => (turn === 2 ? { made: false } : { made: true })) });
  assert.deepEqual(first, { made: 2, left: ['Call'], message: null, blocked: false });
  const second = await sendPastedTasks({ titles: first.left, keys, send: send(() => ({ made: true })) });
  assert.deepEqual(second, { made: 1, left: [], message: null, blocked: false });
  assert.equal(used[3]![1], used[1]![1], 'the server knows the line it may already have made');
  assert.notEqual(used[0]![1], used[1]![1], 'two equal lines are two tasks');
  await sendPastedTasks({ titles: ['Call'], keys, send: send(() => ({ made: true })) });
  assert.equal(new Set(used.map(([, key]) => key)).size, 4, 'the same line pasted again later is a new task');
});

test('an answer that ends the matter stops the sending and keeps the rest in order', async () => {
  const sent: string[] = [];
  const outcome = await sendPastedTasks({
    titles: lines(5), keys: createPastedTaskKeys(),
    send: async (title) => { sent.push(title); return title === 'Line 3' ? { made: false, stop: true, blocked: true, message: 'This project has been deleted.' } : { made: true }; },
  });
  assert.deepEqual(sent, ['Line 1', 'Line 2', 'Line 3']);
  assert.deepEqual(outcome, { made: 2, left: ['Line 3', 'Line 4', 'Line 5'], message: 'This project has been deleted.', blocked: true });
});

test('a request that never answers stops the sending: no line is lost', async () => {
  const outcome = await sendPastedTasks({ titles: lines(3), keys: createPastedTaskKeys(), send: async (title) => { if (title === 'Line 2') throw new TypeError('Failed to fetch'); return { made: true }; } });
  assert.deepEqual(outcome, { made: 1, left: ['Line 2', 'Line 3'], message: null, blocked: false });
});

test('a task that was made and then deleted by someone holds up neither its line nor the lines after it', async () => {
  const keys = createPastedTaskKeys();
  const used: Array<[string, string]> = [];
  const press = (titles: string[], answer: (title: string) => PasteAnswer) => sendPastedTasks({ titles, keys, send: async (title, key) => { used.push([title, key]); return answer(title); } });
  const first = await press(['Call', 'Write'], (title) => (title === 'Call' ? { made: false, forget: true, message: 'It is no longer available' } : { made: true }));
  assert.deepEqual(first, { made: 1, left: ['Call'], message: 'It is no longer available.', blocked: false });
  assert.equal((await press(['Call'], () => ({ made: true }))).made, 1);
  assert.notEqual(used[0]![1], used[2]![1]);
});

test('a short wait the server asks for is waited out with the same key; a long one, or one without end, stops the sending', async () => {
  const run = async (retryInMs: number, refusals: number) => {
    const waited: number[] = [];
    const used: string[] = [];
    const outcome = await sendPastedTasks({
      titles: lines(3), keys: createPastedTaskKeys(), wait: async (ms) => { waited.push(ms); },
      send: async (title, key) => {
        if (title === 'Line 2') { used.push(key); if (used.length <= refusals) return { made: false, retryInMs, message: 'Too many requests.' }; }
        return { made: true };
      },
    });
    assert.equal(new Set(used).size, 1);
    return { outcome, waited };
  };
  assert.deepEqual(await run(20_000, 2), { outcome: { made: 3, left: [], message: null, blocked: false }, waited: [20_000, 20_000] });
  const stopped = { made: 1, left: ['Line 2', 'Line 3'], message: 'Too many requests.', blocked: true };
  assert.deepEqual(await run(300_000, 1), { outcome: { ...stopped, retryInMs: 300_000 }, waited: [] });
  assert.deepEqual(await run(0, 1), { outcome: { ...stopped, retryInMs: 0 }, waited: [] }, 'the server did not say how long');
  assert.deepEqual((await run(1000, 99)).waited.length, 3);
});

test('a key is kept only for a line that is still in the box', () => {
  const keys = createPastedTaskKeys();
  keys.set('Call', ['a', 'b']).set('Write', ['c']);
  keepPastedTaskKeys(keys, ['Other', 'Call', 'Write']);
  assert.deepEqual([...keys], [['Call', ['a']], ['Write', ['c']]]);
  keepPastedTaskKeys(keys, ['Write more']);
  assert.equal(keys.size, 0);
});
