import assert from 'node:assert/strict';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { proxy } from '../proxy';
import { outsidePagePolicy } from './outside-page-policy';

test('the page for people outside runs only this build’s scripts and connects only to itself and the API', () => {
  const policy = outsidePagePolicy('abc', 'https://api.acme.example/base/');
  const parts = new Map(policy.split('; ').map((part) => [part.split(' ')[0], part.split(' ').slice(1)]));
  assert.deepEqual(parts.get('default-src'), ["'none'"]);
  assert.ok(!/unsafe-eval|https:(?!\/\/api\.acme\.example)|\*|data:/.test(policy), policy);
  assert.ok(!parts.get('script-src')!.includes("'unsafe-inline'"));
  assert.ok(parts.get('script-src')!.includes("'nonce-abc'"));
  assert.deepEqual(parts.get('connect-src'), ["'self'", 'https://api.acme.example']);
  assert.deepEqual(parts.get('img-src'), ["'self'", 'blob:']);
  assert.deepEqual(parts.get('frame-ancestors'), ["'none'"]);
});

test('every request for it gets its own nonce, for Next in the request and for the browser in the answer', () => {
  const answers = [0, 1].map(() => proxy(new NextRequest('https://deft.test/d-shared')));
  const [first, second] = answers.map((answer) => answer.headers.get('content-security-policy')!);
  assert.match(first!, /'nonce-[A-Za-z0-9+/=]{20,}'/);
  assert.notEqual(first, second);
  assert.equal(answers[0]!.headers.get('x-middleware-request-content-security-policy'), first);
  assert.equal(proxy(new NextRequest('https://deft.test/invite')).headers.get('content-security-policy'), null);
});
