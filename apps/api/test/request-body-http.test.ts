import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect } from 'node:net';
import { test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { bodyLimit } from '../src/lib/request-body.js';

const app = new Hono();
for (const maxSize of [64 * 1024, 1024 * 1024]) {
  app.post('/' + maxSize, bodyLimit({
    maxSize,
    onError: (c) => c.json({ error: 'Request body is too large', code: 'VALIDATION_ERROR' }, 413),
  }), async (c) => c.text(await c.req.text()));
}

test('a caller still writing reads the whole 413 for declared and chunked bodies', async (t) => {
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0, overrideGlobalObjects: false });
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const piece = Buffer.alloc(32 * 1024, 32);
  const pieces = 38;
  const send = async (path: string, chunked: boolean) => {
    const socket = connect(address.port, '127.0.0.1');
    socket.setTimeout(5000, () => socket.destroy());
    let answer = '';
    let sent = 0;
    socket.on('data', (data) => { answer += data; });
    socket.on('error', () => {});
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    const length = chunked ? 'Transfer-Encoding: chunked' : 'Content-Length: ' + piece.length * pieces;
    socket.write(`POST ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n${length}\r\n\r\n`);
    const writer = setInterval(() => {
      if (chunked) socket.write(piece.length.toString(16) + '\r\n');
      socket.write(piece);
      if (chunked) socket.write('\r\n');
      if (++sent === pieces) {
        if (chunked) socket.write('0\r\n\r\n');
        clearInterval(writer);
      }
    }, 2);
    await closed;
    clearInterval(writer);
    return sent === pieces && answer.startsWith('HTTP/1.1 413 ')
      && answer.includes(JSON.stringify({ error: 'Request body is too large', code: 'VALIDATION_ERROR' }));
  };

  setFlagsFromString('--expose-gc');
  const collect = runInNewContext('gc') as () => void;
  const held = () => { collect(); collect(); collect(); return process.memoryUsage().arrayBuffers; };
  const before = held();
  let received = 0;
  for (let i = 0; i < 24; i++) {
    if (await send(i % 2 ? '/65536' : '/1048576', i % 4 < 2)) received++;
  }
  const after = held();
  t.diagnostic(`${received}/24 complete, array buffers before ${before}, after ${after} bytes`);
  assert.equal(received, 24);
  assert.ok(after - before < 2 * 1024 * 1024);

  // Neither a stalled upload nor an endless one can keep a connection open. One that
  // declares more than is ever discarded, and one more than are read at a time, are not waited for.
  const refused = async (headers: string, endless = false) => {
    const socket = connect(address.port, '127.0.0.1');
    let answer = '';
    socket.on('data', (data) => { answer += data; });
    socket.on('error', () => {});
    socket.setTimeout(5000, () => socket.destroy());
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    const started = performance.now();
    socket.write(`POST /65536 HTTP/1.1\r\nHost: localhost\r\n${headers}\r\n\r\n`);
    while (endless && !answer && !socket.destroyed) {
      socket.write(piece.length.toString(16) + '\r\n');
      socket.write(piece);
      socket.write('\r\n');
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    await closed;
    // A caller that never stops writing can lose the answer when the connection ends.
    if (!endless) {
      assert.match(answer, /^HTTP\/1\.1 413 /);
      assert.match(answer, /connection: close/i);
    }
    return performance.now() - started;
  };
  const stalled = 'Content-Length: 1900000';
  assert.ok(await refused('Content-Length: 9999999') < 1000);
  assert.ok(await refused('Transfer-Encoding: chunked', true) < 1500);
  const waits = Array.from({ length: 16 }, () => refused(stalled));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.ok(await refused(stalled) < 1000);
  for (const wait of await Promise.all(waits)) assert.ok(wait >= 1400);
  assert.ok(await refused(stalled) >= 1400, 'the places are free again');

  // After a body that was read to its end the connection serves the next request.
  const kept = connect(address.port, '127.0.0.1');
  kept.setTimeout(5000, () => kept.destroy());
  t.after(() => { kept.destroy(); });
  let answers = '';
  kept.on('data', (data) => { answers += data; });
  const heard = async (text: string) => {
    while (!answers.includes(text) && !kept.destroyed) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(answers.includes(text), answers);
  };
  kept.write(`POST /65536 HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${piece.length * 4}\r\n\r\n`);
  for (let i = 0; i < 4; i++) kept.write(piece);
  await heard('Request body is too large');
  kept.write('POST /65536 HTTP/1.1\r\nHost: localhost\r\nContent-Length: 5\r\n\r\nagain');
  await heard('again');

  const response = await fetch(`http://127.0.0.1:${address.port}/65536`, {
    method: 'POST', body: new Blob(['hello']).stream(), duplex: 'half',
  } as RequestInit);
  assert.equal(await response.text(), 'hello');
});
