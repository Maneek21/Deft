import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import { test } from 'node:test';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import {
  UPSTREAM_HEADERS_TIMEOUT_MS,
  UPSTREAM_KEEP_ALIVE_TIMEOUT_MS,
  applyUpstreamKeepAlive,
  closeUpstreamServer,
} from '../src/lib/upstream-keep-alive.js';

// The reverse proxy in front of the API (Caddy) keeps an idle upstream
// connection for 120 seconds. The API must keep it longer, so the proxy is
// always the side that closes it and never reuses one the API just closed.
const PROXY_IDLE_TIMEOUT_MS = 120_000;

test('the API keeps idle connections longer than the proxy, and waits for headers longer still', () => {
  assert.ok(UPSTREAM_KEEP_ALIVE_TIMEOUT_MS > PROXY_IDLE_TIMEOUT_MS);
  assert.ok(UPSTREAM_HEADERS_TIMEOUT_MS > UPSTREAM_KEEP_ALIVE_TIMEOUT_MS);

  const server = { keepAliveTimeout: 5_000, headersTimeout: 60_000 };
  applyUpstreamKeepAlive(server);
  assert.equal(server.keepAliveTimeout, UPSTREAM_KEEP_ALIVE_TIMEOUT_MS);
  assert.equal(server.headersTimeout, UPSTREAM_HEADERS_TIMEOUT_MS);
});

function request(path: string): string {
  return `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n`;
}

// Reads from the socket until one whole response (headers plus a body of
// Content-Length bytes) has arrived.
async function readResponse(socket: net.Socket): Promise<string> {
  let received = '';
  for (;;) {
    const headerEnd = received.indexOf('\r\n\r\n');
    if (headerEnd !== -1) {
      const length = Number(/content-length:\s*(\d+)/i.exec(received.slice(0, headerEnd))?.[1] ?? 0);
      if (received.length >= headerEnd + 4 + length) return received;
    }
    const chunk = await Promise.race([
      once(socket, 'data').then(([data]) => String(data)),
      once(socket, 'close').then(() => {
        throw new Error('The API closed the connection before answering');
      }),
    ]);
    received += chunk;
  }
}

test('an idle keep-alive connection is still open, and still answers, after the default 5 seconds', async () => {
  const app = new Hono();
  app.get('/ping', (c) => c.text('ok'));
  const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }) as unknown as Server;
  applyUpstreamKeepAlive(server);
  if (!server.listening) await once(server, 'listening');
  const { port } = server.address() as AddressInfo;

  const socket = net.connect(port, '127.0.0.1');
  let closedAt: number | null = null;
  socket.on('close', () => { closedAt = Date.now(); });
  try {
    await once(socket, 'connect');
    socket.write(request('/ping'));
    assert.match(await readResponse(socket), /^HTTP\/1\.1 200[\s\S]*\r\n\r\nok$/);

    // Node's own default closes an idle connection after 5 seconds (Node 24
    // adds a 1 second buffer). Stay idle well past both.
    const idleFrom = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 8_000));
    assert.equal(
      closedAt,
      null,
      `the API closed the idle connection after ${closedAt === null ? 0 : closedAt - idleFrom} ms`,
    );

    // The same connection takes the next request, as a proxy reusing it would.
    socket.write(request('/ping'));
    assert.match(await readResponse(socket), /^HTTP\/1\.1 200[\s\S]*\r\n\r\nok$/);
  } finally {
    socket.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('at a stop the server waits for the answer it is giving, not for the proxy to drop the kept connection', async () => {
  const app = new Hono();
  let arrived = () => {};
  const inside = new Promise<void>((resolve) => { arrived = resolve; });
  app.get('/slow', async (c) => {
    arrived();
    await new Promise((resolve) => setTimeout(resolve, 300));
    return c.text('ok');
  });
  const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }) as unknown as Server;
  applyUpstreamKeepAlive(server);
  if (!server.listening) await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const socket = net.connect(port, '127.0.0.1');
  try {
    await once(socket, 'connect');
    socket.write(request('/slow'));
    await inside;
    const closed = closeUpstreamServer(server).then(() => 'closed');
    assert.match(await readResponse(socket), /^HTTP\/1\.1 200[\s\S]*\r\n\r\nok$/);
    const late = new Promise((resolve) => setTimeout(resolve, 2_000, 'still open'));
    assert.equal(await Promise.race([closed, late]), 'closed');
  } finally {
    socket.destroy();
    server.closeAllConnections();
  }
});
