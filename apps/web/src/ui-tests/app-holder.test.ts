import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { proxy } from '../proxy';

// The page that holds an app at its own address, as proxy.ts answers it. What the built app sends is read in
// scripts/outside-page-built.test.mjs.
const EMAIL = 'https://email.team.example';
const FRAME = { host: 'team.example', 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'same-origin' };
const ask = async (query = `?at=${encodeURIComponent(EMAIL)}`, headers: Record<string, string | undefined> = {}) => {
  const given = Object.entries({ ...FRAME, ...headers }).filter((entry): entry is [string, string] => entry[1] !== undefined);
  const answer = proxy(new NextRequest(`http://127.0.0.1:3000/app-holder${query}`, { headers: given }));
  return { status: answer.status, headers: answer.headers, body: await answer.text() };
};

test('it holds the one address, with a policy for just that one', async () => {
  const { status, headers, body } = await ask();
  assert.equal(status, 200);
  const style = /<style>(.*)<\/style>/.exec(body)![1]!;
  assert.equal(headers.get('content-security-policy'), `default-src 'none'; style-src 'sha256-${createHash('sha256').update(style).digest('base64')}'; frame-src ${EMAIL}; frame-ancestors 'self'; base-uri 'none'; form-action 'none'`);
  assert.deepEqual(Object.fromEntries(['x-frame-options', 'cache-control', 'x-robots-tag', 'x-content-type-options', 'referrer-policy', 'permissions-policy', 'cross-origin-opener-policy', 'cross-origin-resource-policy', 'origin-agent-cluster', 'content-type'].map((name) => [name, headers.get(name)])), {
    'x-frame-options': 'SAMEORIGIN', 'cache-control': 'private, no-store', 'x-robots-tag': 'noindex, nofollow', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    'permissions-policy': `camera=(), microphone=(), display-capture=(), geolocation=(), clipboard-write=(self "${EMAIL}")`,
    'cross-origin-opener-policy': 'same-origin', 'cross-origin-resource-policy': 'same-origin', 'origin-agent-cluster': '?1', 'content-type': 'text/html; charset=utf-8',
  });
  assert.deepEqual([...body.matchAll(/<iframe[^>]*>/g)].map(([tag]) => tag), [
    `<iframe src="${EMAIL}/" title="App" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals" allow="clipboard-write">`,
  ]);
  assert.ok(!/<script|top-navigation/.test(body));
});

const refused = async (query: string | undefined, headers: Record<string, string | undefined>, why: string) => {
  const answer = await ask(query, headers);
  assert.equal(answer.status, 404, why);
  assert.ok(!answer.body.includes('iframe') && !answer.body.includes('example'), why);
  assert.equal(answer.headers.get('content-security-policy'), "default-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'", why);
};

test('it is there for a frame in a page of this Deft only', async () => {
  for (const dest of [undefined, 'document', 'frame', 'embed', 'empty']) await refused(undefined, { 'sec-fetch-dest': dest }, `dest ${dest}`);
  for (const site of [undefined, 'none', 'same-site', 'cross-site']) await refused(undefined, { 'sec-fetch-site': site }, `site ${site}`);
});

test('it holds nothing but the plain origin of another name', async () => {
  for (const at of ['', `${EMAIL}/`, `${EMAIL}/inbox`, `${EMAIL}?x`, 'https://Email.team.example', `${EMAIL}:443`, 'http://email.team.example', 'http://127.0.0.1:8790', 'http://localhost:8790', 'https://*', 'https://a;sandbox', 'https://a,b.example', 'https://a"b',
    `${EMAIL}; script-src *`, `${EMAIL} https://other.example`, 'javascript:alert(1)', "'self'", '*']) await refused(`?at=${encodeURIComponent(at)}`, {}, at);
  await refused('', {}, 'no address');
  await refused(`?at=${encodeURIComponent(EMAIL)}&at=${encodeURIComponent('https://other.example')}`, {}, 'two addresses');
  for (const host of ['email.team.example', 'EMAIL.team.example:3000', 'email.team.example:443', undefined, 'not a host']) await refused(undefined, { host }, `asked as ${host}`);
});

test('a hosted install has none, as the setting is when it is asked', async () => {
  const before = process.env.DEFT_HOSTED;
  try {
    process.env.DEFT_HOSTED = 'true';
    await refused(undefined, {}, 'hosted');
    process.env.DEFT_HOSTED = 'false';
    assert.equal((await ask()).status, 200);
  } finally {
    if (before === undefined) delete process.env.DEFT_HOSTED; else process.env.DEFT_HOSTED = before;
  }
});
