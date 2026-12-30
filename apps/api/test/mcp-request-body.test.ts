import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MCP_REQUEST_BYTES, McpRequestBodyError, McpRequestRefusedError, readMcpRequestJson } from '../src/lib/mcp-request-body.js';

function request(body: ReadableStream<Uint8Array> | string, headers?: HeadersInit, signal?: AbortSignal) {
  return new Request('http://localhost/api/mcp/v1', { method: 'POST', body, headers, signal, duplex: 'half' } as RequestInit);
}

function pieces(...values: string[]) {
  const state = { bytes: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const value = values.shift();
      if (value === undefined) return controller.close();
      const chunk = new TextEncoder().encode(value);
      state.bytes += chunk.byteLength;
      controller.enqueue(chunk);
    },
    cancel() { state.cancelled = true; },
  }, { highWaterMark: 0 });
  return { stream, state };
}

test('MCP admits a declared large body once before reading and preserves the whole value', async () => {
  const { stream, state } = pieces('[1,', '2,', '3]');
  const checks: number[] = [];
  const value = await readMcpRequestJson(request(stream, { 'content-length': '7' }), 10, {
    openBytes: 3,
    async admitLarger() {
      await Promise.resolve();
      checks.push(state.bytes);
    },
  });
  assert.deepEqual(checks, [0]);
  assert.deepEqual(value, [1, 2, 3]);
});

test('MCP admits only above the open byte limit, including with no or understated length', async () => {
  for (const headers of [undefined, { 'content-length': '4' }]) {
    const checks: number[] = [];
    const { stream, state } = pieces('"é"', ' ', '  ', ' ');
    const options = { openBytes: 4, async admitLarger() { checks.push(state.bytes); } };
    assert.equal(await readMcpRequestJson(request('"é"', headers), 10, options), 'é');
    assert.deepEqual(checks, []);
    assert.equal(await readMcpRequestJson(request(stream, headers), 10, options), 'é');
    assert.deepEqual(checks, [5]);
  }
});

test('MCP takes a refused body to its end and returns the same error, with a declared oversize taking precedence', async () => {
  const refusal = new Error('Request declined');
  let checks = 0;
  const options = { openBytes: 3, async admitLarger() { checks++; throw refusal; } };
  const oversized = pieces('true');
  await assert.rejects(readMcpRequestJson(request(oversized.stream, { 'content-length': '11' }), 10, options), { status: 413 });
  assert.equal(oversized.state.cancelled, true);
  assert.equal(checks, 0);
  for (const headers of [undefined, { 'content-length': '7' }]) {
    const { stream, state } = pieces('tru', 'e', '  }');
    await assert.rejects(readMcpRequestJson(request(stream, headers), 10, options),
      (err) => err instanceof McpRequestRefusedError && err.reason === refusal);
    assert.deepEqual(state, { bytes: 7, cancelled: false });
  }
  assert.equal(checks, 2);
  const endless = pieces('true', '    ', '    ', '    ');
  const refused = (err: unknown) => err instanceof McpRequestRefusedError && err.reason === refusal;
  await assert.rejects(readMcpRequestJson(request(endless.stream), 10, options), refused);
  assert.deepEqual(endless.state, { bytes: 12, cancelled: true });
  assert.equal(checks, 3);

  // The refusal stays the answer when the rest cannot be read or the caller leaves.
  const broken = new ReadableStream<Uint8Array>({ pull() { throw new Error('Read failed'); } }, { highWaterMark: 0 });
  await assert.rejects(readMcpRequestJson(request(broken, { 'content-length': '7' }), 10, options), refused);
  const leaving = new AbortController();
  const waiting = readMcpRequestJson(request(new ReadableStream<Uint8Array>({}), { 'content-length': '7' }, leaving.signal), 10,
    { openBytes: 3, async admitLarger() { setTimeout(() => leaving.abort(), 0); throw refusal; } });
  await assert.rejects(waiting, refused);
  assert.equal(checks, 4);
  // A caller who has left already is not asked.
  await assert.rejects(readMcpRequestJson(request(pieces('true').stream, { 'content-length': '7' }, AbortSignal.abort()), 10, options),
    { name: 'AbortError' });
  assert.equal(checks, 4);
});

test('MCP keeps no piece of a refused body', async () => {
  setFlagsFromString('--expose-gc');
  const collect = runInNewContext('gc') as () => void;
  // One collection does not always free the last pieces.
  const held = () => { collect(); collect(); collect(); return process.memoryUsage().arrayBuffers; };
  const piece = 1024 * 1024;
  const before = held();
  let left = 12;
  let most = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      // Four pieces are taken before the check, the rest after it.
      await new Promise((resolve) => setImmediate(resolve));
      if (left <= 7) most = Math.max(most, held() - before);
      if (left-- === 0) return controller.close();
      controller.enqueue(new Uint8Array(piece));
    },
  }, { highWaterMark: 0 });
  await assert.rejects(readMcpRequestJson(request(stream), 16 * piece,
    { openBytes: 4 * piece, async admitLarger() { throw new Error('Request declined'); } }), McpRequestRefusedError);
  assert.ok(most < 3 * piece, `${most} bytes held`);
});

test('MCP transport preserves maximum bounded bulk/App/document envelopes', async () => {
  // Each record is exactly the existing 256KiB canonical record ceiling.
  const row = { a: 'x'.repeat(100000), b: 'x'.repeat(100000), c: '' };
  row.c = 'x'.repeat(256 * 1024 - Buffer.byteLength(JSON.stringify(row)));
  assert.equal(Buffer.byteLength(JSON.stringify(row)), 256 * 1024);
  const bulk = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'module_record_bulk_create', arguments: { rows: Array.from({ length: 100 }, () => row) } } };
  const app = { user_inputs: Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`input_${i}`, '\u0001'.repeat(65536)])) };
  const document = { content: '\u0001'.repeat(65536), caption: 'x'.repeat(2000) };
  for (const value of [bulk, app, document]) {
    const wire = JSON.stringify(value);
    assert.ok(Buffer.byteLength(wire) < MCP_REQUEST_BYTES);
    assert.deepEqual(await readMcpRequestJson(request(wire)), value);
  }
});

test('MCP counts actual bytes with absent/lying Content-Length and cancels oversized chunks', async () => {
  for (const headers of [undefined, { 'content-length': '1' }]) {
    let cancelled = false;
    let dispatched = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(MCP_REQUEST_BYTES + 1)); },
      cancel() { cancelled = true; },
    });
    await assert.rejects(async () => {
      await readMcpRequestJson(request(stream, headers));
      dispatched = true;
    }, (error: unknown) => error instanceof McpRequestBodyError && error.status === 413);
    assert.equal(cancelled, true);
    assert.equal(dispatched, false);
  }
});

test('MCP rejects declared oversize and malformed JSON, abort cancels pending reader', async () => {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
  await assert.rejects(readMcpRequestJson(request(stream, { 'content-length': String(MCP_REQUEST_BYTES + 1) })), { status: 413 });
  assert.equal(cancelled, true);
  await assert.rejects(readMcpRequestJson(request('{')), { status: 400 });
  const controller = new AbortController();
  cancelled = false;
  const pending = readMcpRequestJson(request(new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } }), undefined, controller.signal));
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(cancelled, true);
});
