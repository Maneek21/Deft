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
import { cp, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { get } from 'node:http';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { injectPublicEnv } from './inject-public-env.mjs';

const web = fileURLToPath(new URL('../apps/web', import.meta.url));
const nextBin = createRequire(join(web, 'package.json')).resolve('next/dist/bin/next');

const freePort = () => new Promise((resolve) => {
  const server = createServer();
  server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
});

/** The answer with its headers as they were sent, so one sent twice is seen twice. */
const read = (url) => new Promise((resolve, reject) => {
  get(url, (res) => {
    let body = '';
    res.setEncoding('utf8').on('data', (part) => { body += part; }).on('end', () => {
      const policies = res.rawHeaders.filter((_, i) => i % 2 === 1 && /^content-security-policy(-report-only)?$/i.test(res.rawHeaders[i - 1]));
      resolve({ status: res.statusCode, headers: res.headers, policies, body });
    });
  }).on('error', reject);
});

test('the built app sends the page for people outside with exactly one policy, the strict one, for this server’s API', { timeout: 120_000 }, async () => {
  const proxy = await readFile(join(web, '.next/server/middleware.js'), 'utf8').catch(() => '');
  assert.ok(proxy.includes('__DEFT_API_URL__'), 'build the web app with the image’s placeholders first (see the top of this file)');
  const root = await mkdtemp(join(tmpdir(), 'deft-built-web-'));
  let server;
  try {
    // A copy, as the image's start writes the addresses into the build.
    await cp(join(web, '.next'), join(root, '.next'), { recursive: true, filter: (from) => !/[\\/]\.next[\\/](cache|dev)$/.test(from) });
    for (const file of ['package.json', 'next.config.ts']) await cp(join(web, file), join(root, file));
    for (const folder of ['node_modules', 'public']) await symlink(join(web, folder), join(root, folder), 'junction');
    const env = { NEXT_PUBLIC_APP_URL: 'https://acme.deft.example', NEXT_PUBLIC_API_URL: 'https://api.acme.deft.example/base/', NEXT_PUBLIC_WS_URL: 'https://live.acme.deft.example' };
    await injectPublicEnv(join(root, '.next'), env);

    const port = await freePort();
    let logs = '';
    server = spawn(process.execPath, [nextBin, 'start', '--hostname', '127.0.0.1', '--port', String(port)], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env, NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1' },
    });
    for (const stream of [server.stdout, server.stderr]) stream.on('data', (part) => { logs = (logs + part).slice(-8000); });
    const at = `http://127.0.0.1:${port}`;
    let page = null;
    for (const until = Date.now() + 60_000; !page && Date.now() < until && server.exitCode === null;) {
      page = await read(`${at}/d-shared`).catch(() => null);
      if (!page) await new Promise((resolve) => setTimeout(resolve, 200));
    }
    assert.ok(page, `the built app did not start: ${logs}`);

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
    for (const path of ['/login', '/f/link']) {
      const { policies } = await read(`${at}${path}`);
      assert.equal(policies.length, 1, path);
      assert.match(policies[0], /connect-src 'self' https:\/\/api\.acme\.deft\.example /, path);
    }
  } finally {
    if (server && server.exitCode === null) { const gone = new Promise((resolve) => server.once('exit', resolve)); server.kill('SIGKILL'); await gone; }
    await rm(root, { recursive: true, force: true });
  }
});
