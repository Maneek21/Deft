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

  // Neither a stalled upload nor one that uses the entire discard budget
  // can keep a connection open waiting for the declared bytes.
  for (const bytes of [0, 2 * 1024 * 1024]) {
    const socket = connect(address.port, '127.0.0.1');
    let answer = '';
    socket.on('data', (data) => { answer += data; });
    socket.setTimeout(5000, () => socket.destroy());
    const closed = once(socket, 'close');
    const started = performance.now();
    socket.write('POST /65536 HTTP/1.1\r\nHost: localhost\r\nContent-Length: 9999999\r\n\r\n');
    for (let i = 0; i < bytes; i += piece.length) socket.write(piece);
    await closed;
    assert.match(answer, /^HTTP\/1\.1 413 /);
    assert.match(answer, /connection: close/i);
    if (bytes) assert.ok(performance.now() - started < 1500);
  }

  const response = await fetch(`http://127.0.0.1:${address.port}/65536`, {
    method: 'POST', body: new Blob(['hello']).stream(), duplex: 'half',
  } as RequestInit);
  assert.equal(await response.text(), 'hello');
});
