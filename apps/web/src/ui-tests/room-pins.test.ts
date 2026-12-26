import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { before } from 'node:test';
import { fileURLToPath } from 'node:url';

// A list of pinned messages belongs to its channel (170): the real hook, with only the network and the socket replaced.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { Window } = createRequire(path.join(web, '../../packages/doc-schema/package.json'))('happy-dom');

let code = '';
before(async () => {
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: `
      import { useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { usePins } from './src/hooks/use-pins';
      function Room() {
        const [room, setRoom] = useState('a');
        const held = usePins(room);
        window.went = setRoom;
        // What each room was drawn with, also for one moment.
        (window.drawn ??= []).push(room + ': ' + held.pins.map((pin) => pin.content).join(', '));
        (window.lists ??= []).push(held.pins);
        // A pin is written from the room it was pressed in, and its list is read again after the answer.
        return <button onClick={() => { window.written.then(held.reloadPins); }}>{held.pins.map((pin) => pin.content).join(', ')}</button>;
      }
      localStorage.setItem('deft-access-token', 't');
      createRoot(document.getElementById('root')).render(<Room />);` },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent',
    define: { 'process.env.NODE_ENV': '"test"' },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@': path.join(web, 'src'),
    },
  });
  code = result.outputFiles[0].text;
});

const pin = (id: string, content: string) => ({ id: `p-${id}`, message_id: id, content, author_name: 'Lee Moreau', created_at: '2026-10-22T10:00:00.000Z', pinned_at: '2026-10-22T10:00:00.000Z' });
const wait = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

/** `rooms` is what the server holds; `hold` keeps the next answers back until they are let go. */
async function open(t: { after: (run: () => unknown) => void }) {
  const window = new Window({ url: 'http://127.0.0.1/', settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  t.after(() => window.happyDOM.close());
  window.console.timeStamp = () => {};
  window.document.body.innerHTML = '<div id="root"></div>';
  window.eval('var process = { env: {} };');
  const server = { rooms: { a: [pin('a1', 'Gate code'), pin('a2', 'Van times')], b: [pin('b1', 'Price list')] } as Record<string, unknown[]>, refused: false, hold: null as Promise<void> | null };
  window.__deftApiOverride = async (_method: string, at: string) => {
    const answer = server.refused ? { status: 403, body: { error: 'Not a member' } } : { body: server.rooms[at.split('/')[3]!] };
    await server.hold;
    return answer;
  };
  window.eval(code);
  const list = () => window.document.querySelector('button')?.textContent;
  const until = async (words: string, what: string) => {
    for (let i = 0; i < 100; i++) { if (list() === words) return; await wait(20); }
    assert.fail(`${what}: ${list()}`);
  };
  await until('Gate code, Van times', 'the first room');
  return { window, server, list, until };
}

test('a pin written in one room never fills the list of the next, and that one starts empty', async (t) => {
  const { window, server, list, until } = await open(t);
  let write = () => {};
  window.written = new Promise<void>((resolve) => { write = resolve; });
  window.document.querySelector('button').click();

  let release = () => {};
  server.hold = new Promise((resolve) => { release = resolve; });
  window.went('b');
  await until('', 'nothing of the first room while the second is read');
  assert.equal(window.drawn.some((drawn: string) => /^b: ./.test(drawn)), false, 'not for one moment');
  // The write ends after the switch, while the second room is still being read.
  write();
  await wait();
  release();
  server.hold = null;
  await until('Price list', 'the second room');
  await wait();
  assert.equal(list(), 'Price list');
});

test('a deleted message leaves the list at once, an edited one shows its new text, also when a read is on its way', async (t) => {
  const { window, server, list, until } = await open(t);
  server.hold = new Promise(() => {});
  window.__deftDeliver('message:edited', { id: 'a2', content: 'Van times from Monday' });
  await until('Gate code, Van times from Monday', 'the new text');
  window.__deftDeliver('message:deleted', { id: 'a1', space_id: 'a' });
  await until('Van times from Monday', 'the deleted one is gone');

  // A read that began before the deletion answers after it.
  let release = () => {};
  server.hold = new Promise((resolve) => { release = resolve; });
  server.rooms.a = [pin('a2', 'Van times from Monday'), pin('a3', 'Keys')];
  window.__deftDeliver('pins:updated', { space_id: 'a' });
  await wait();
  server.rooms.a = [pin('a2', 'Van times from Monday')];
  server.hold = null;
  window.__deftDeliver('message:deleted', { id: 'a3', space_id: 'a' });
  await wait();
  release();
  await wait();
  assert.equal(list(), 'Van times from Monday');
});

test('who may no longer read the room sees none of its pinned messages; a failed read keeps them', async (t) => {
  const { window, server, list, until } = await open(t);
  const rooms = server.rooms.a!;
  server.rooms.a = null as never;
  window.__deftDeliver('pins:updated', { space_id: 'a' });
  await wait();
  assert.equal(list(), 'Gate code, Van times');
  server.rooms.a = rooms;
  server.refused = true;
  window.__deftDeliver('pins:updated', { space_id: 'a' });
  await until('', 'none');
});

test('an edit or a deletion of a message that is not pinned leaves the same list; one of a pinned message changes it', async (t) => {
  const { window, until } = await open(t);
  const last = () => window.lists.at(-1);
  const list = last();
  window.__deftDeliver('message:edited', { id: 'other', content: 'Not pinned' });
  window.__deftDeliver('message:deleted', { id: 'other' });
  await wait();
  assert.equal(last(), list);
  window.__deftDeliver('message:edited', { id: 'a1', content: 'New code' });
  await until('New code, Van times', 'the edit');
  assert.notEqual(last(), list);
});
