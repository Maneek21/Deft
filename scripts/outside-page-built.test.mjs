// The built web app, started as the production image starts it, answers the
// page for people outside (/d-shared) with one content policy, its own strict
// one, which names the address of this server's API; every other page keeps
// the app's. Needs a build with the image's placeholders for the addresses:
//
//   NEXT_PUBLIC_APP_URL=__DEFT_APP_URL__ NEXT_PUBLIC_API_URL=__DEFT_API_URL__ NEXT_PUBLIC_WS_URL=__DEFT_WS_URL__ \
//     pnpm --filter @deft/web exec next build --webpack
//   node --test scripts/outside-page-built.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { get } from 'node:http';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { injectPublicEnv } from './inject-public-env.mjs';

const web = fileURLToPath(new URL('../apps/web', import.meta.url));
const nextBin = createRequire(join(web, 'package.json')).resolve('next/dist/bin/next');

const freePort = () => new Promise((resolve) => {
  const server = createServer();
  server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
});

/** The answer with its headers as they were sent, so one sent twice is seen twice. */
const read = (url, headers = {}) => new Promise((resolve, reject) => {
  get(url, { headers }, (res) => {
    let body = '';
    res.setEncoding('utf8').on('data', (part) => { body += part; }).on('end', () => {
      const policies = res.rawHeaders.filter((_, i) => i % 2 === 1 && /^content-security-policy(-report-only)?$/i.test(res.rawHeaders[i - 1]));
      const sent = (name) => res.rawHeaders.filter((_, i) => i % 2 === 1 && res.rawHeaders[i - 1].toLowerCase() === name);
      resolve({ status: res.statusCode, headers: res.headers, policies, sent, body });
    });
  }).on('error', reject);
});

let root;
let at;
const servers = [];

/** Starts the built app, as `more` sets it when it runs, and gives its address. */
async function start(more = {}) {
  const env = { NEXT_PUBLIC_APP_URL: 'https://acme.deft.example', NEXT_PUBLIC_API_URL: 'https://api.acme.deft.example/base/', NEXT_PUBLIC_WS_URL: 'https://live.acme.deft.example', ...more };
  if (servers.length === 0) await injectPublicEnv(join(root, '.next'), env);
  const port = await freePort();
  let logs = '';
  const server = spawn(process.execPath, [nextBin, 'start', '--hostname', '127.0.0.1', '--port', String(port)], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env, NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1' },
  });
  servers.push(server);
  for (const stream of [server.stdout, server.stderr]) stream.on('data', (part) => { logs = (logs + part).slice(-8000); });
  const address = `http://127.0.0.1:${port}`;
  for (const until = Date.now() + 60_000; Date.now() < until && server.exitCode === null;) {
    if (await read(`${address}/d-shared`).catch(() => null)) return address;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`the built app did not start: ${logs}`);
}

before(async () => {
  const proxy = await readFile(join(web, '.next/server/middleware.js'), 'utf8').catch(() => '');
  assert.ok(proxy.includes('__DEFT_API_URL__'), 'build the web app with the image’s placeholders first (see the top of this file)');
  root = await mkdtemp(join(tmpdir(), 'deft-built-web-'));
  // A copy, as the image's start writes the addresses into the build.
  await cp(join(web, '.next'), join(root, '.next'), { recursive: true, filter: (from) => !/[\\/]\.next[\\/](cache|dev)$/.test(from) });
  for (const file of ['package.json', 'next.config.ts']) await cp(join(web, file), join(root, file));
  for (const folder of ['node_modules', 'public']) await symlink(join(web, folder), join(root, folder), 'junction');
  at = await start();
}, { timeout: 120_000 });

after(async () => {
  for (const server of servers) if (server.exitCode === null) { const gone = new Promise((resolve) => server.once('exit', resolve)); server.kill('SIGKILL'); await gone; }
  if (root) await rm(root, { recursive: true, force: true });
});

test('the built app sends the page for people outside with exactly one policy, the strict one, for this server’s API', async () => {
  const page = await read(`${at}/d-shared`);
  assert.equal(page.status, 200);
  assert.equal(page.policies.length, 1, page.policies.join('\n'));
  const policy = new Map(page.policies[0].split('; ').map((part) => [part.split(' ')[0], part.split(' ').slice(1)]));
  assert.deepEqual(policy.get('default-src'), ["'none'"]);
  assert.deepEqual(policy.get('connect-src'), ["'self'", 'https://api.acme.deft.example']);
  assert.ok(!/unsafe-eval|__DEFT|localhost/.test(page.policies[0]), page.policies[0]);
  assert.ok(!policy.get('script-src').includes("'unsafe-inline'"));
  const nonce = policy.get('script-src').find((source) => source.startsWith("'nonce-")).slice(7, -1);
  const inline = [...page.body.matchAll(/<script(?![^>]*\ssrc=)([^>]*)>/g)].map(([, attributes]) => attributes);
  assert.ok(inline.some((attributes) => attributes.includes(`nonce="${nonce}"`)));
  assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.match(page.headers['cache-control'], /no-store/);
  assert.match(page.headers['x-robots-tag'], /noindex/);
  // Made for each request.
  assert.notEqual((await read(`${at}/d-shared`)).policies[0], page.policies[0]);
});

const APP = 'https://email.acme.deft.example';
const holder = `/app-holder?at=${encodeURIComponent(APP)}`;
const inFrame = { Host: 'acme.deft.example', 'Sec-Fetch-Dest': 'iframe', 'Sec-Fetch-Site': 'same-origin' };

test('the page that holds an app sends each of its own headers once, in place of the app’s', async () => {
  const page = await read(`${at}${holder}`, inFrame);
  assert.equal(page.status, 200);
  const style = createHash('sha256').update(/<style>(.*)<\/style>/.exec(page.body)[1]).digest('base64');
  assert.deepEqual(page.policies, [`default-src 'none'; style-src 'sha256-${style}'; frame-src ${APP}; frame-ancestors 'self'; base-uri 'none'; form-action 'none'`]);
  for (const [name, value] of [
    ['x-frame-options', 'SAMEORIGIN'], ['cache-control', 'private, no-store'], ['x-robots-tag', 'noindex, nofollow'], ['x-content-type-options', 'nosniff'], ['referrer-policy', 'no-referrer'],
    ['permissions-policy', `camera=(), microphone=(), display-capture=(), geolocation=(), clipboard-write=(self "${APP}")`],
    ['cross-origin-opener-policy', 'same-origin'], ['cross-origin-resource-policy', 'same-origin'], ['origin-agent-cluster', '?1'], ['strict-transport-security', 'max-age=31536000; includeSubDomains'],
  ]) assert.deepEqual(page.sent(name), [value], name);
  assert.ok(!page.body.includes('<script'));

  // Opened in a tab, asked for by another site, for Deft's own name, or for nothing: not there, and still not to be framed by others.
  for (const [path, headers] of [[holder, { Host: 'acme.deft.example' }], [holder, { ...inFrame, 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Site': 'none' }], [holder, { ...inFrame, 'Sec-Fetch-Site': 'cross-site' }],
    [holder, { ...inFrame, Host: 'email.acme.deft.example' }], [`/app-holder?at=${encodeURIComponent('https://*')}`, inFrame], ['/app-holder', inFrame]]) {
    const none = await read(`${at}${path}`, headers);
    assert.equal(none.status, 404, JSON.stringify(headers));
    assert.deepEqual([none.policies, none.sent('x-frame-options')], [["default-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'"], ['SAMEORIGIN']]);
    assert.ok(!none.body.includes('iframe'));
  }
});

test('a hosted install has no such page: the setting counts when the app runs, not when it was built', { timeout: 90_000 }, async () => {
  assert.equal((await read(`${await start({ DEFT_HOSTED: 'true' })}${holder}`, inFrame)).status, 404);
});

test('every other page keeps the app’s own policy, which names no app and lets nobody frame it', async () => {
  for (const path of ['/login', '/f/link', '/apps/at/email', '/tasks']) {
    const { policies, sent } = await read(`${at}${path}`);
    assert.equal(policies.length, 1, path);
    assert.match(policies[0], /connect-src 'self' https:\/\/api\.acme\.deft\.example /, path);
    assert.match(policies[0], /; frame-src 'self' https:\/\/api\.acme\.deft\.example https:\/\/embed\.figma\.com https:\/\/www\.youtube-nocookie\.com https:\/\/www\.loom\.com; frame-ancestors 'none'; /, path);
    assert.deepEqual(sent('x-frame-options'), ['DENY'], path);
  }
});
