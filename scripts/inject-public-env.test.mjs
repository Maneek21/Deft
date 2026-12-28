import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { injectPublicEnv, ownComputerNotice } from './inject-public-env.mjs';

test('says which addresses only a browser on this computer can use', () => {
  const env = (app, api, ws) => ({ NEXT_PUBLIC_APP_URL: app, NEXT_PUBLIC_API_URL: api, NEXT_PUBLIC_WS_URL: ws });
  assert.equal(ownComputerNotice(env('https://deft.example', 'https://deft.example', 'wss://deft.example')), null);
  assert.match(ownComputerNotice(env('https://deft.example', 'http://localhost:3001', 'http://127.0.0.1:3001')), /^NEXT_PUBLIC_API_URL, NEXT_PUBLIC_WS_URL name this computer/);
  assert.match(ownComputerNotice(env('https://deft.example', 'https://localhost.example', 'http://[::1]:3001')), /^NEXT_PUBLIC_WS_URL names this computer/);
});

test('injects public URLs into nested Next.js output', async () => {
  const root = await mkdtemp(join(tmpdir(), 'deft-public-env-'));
  try {
    await mkdir(join(root, 'static', 'chunks'), { recursive: true });
    const chunk = join(root, 'static', 'chunks', 'app.js');
    await writeFile(chunk, '"__DEFT_APP_URL__"+"__DEFT_API_URL__"+"__DEFT_WS_URL__"');

    const result = await injectPublicEnv(root, {
      NEXT_PUBLIC_APP_URL: 'https://deft.example/',
      NEXT_PUBLIC_API_URL: 'https://deft.example/',
      NEXT_PUBLIC_WS_URL: 'https://deft.example/',
    });

    assert.deepEqual(result, { filesChanged: 1, replacementsMade: 3 });
    assert.equal(
      await readFile(chunk, 'utf8'),
      '"https://deft.example"+"https://deft.example"+"https://deft.example"',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('leaves the cache the web server writes to, and anything that is not a file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'deft-public-env-'));
  try {
    for (const directory of ['cache', 'server/cache', 'elsewhere']) await mkdir(join(root, directory), { recursive: true });
    await writeFile(join(root, 'cache', 'entry.js'), '__DEFT_APP_URL__');
    await writeFile(join(root, 'server', 'cache', 'page.js'), '__DEFT_APP_URL__');
    // A link named like a script; a junction works without extra rights on Windows.
    await symlink(join(root, 'elsewhere'), join(root, 'server', 'link.js'), 'junction');
    const result = await injectPublicEnv(root, {
      NEXT_PUBLIC_APP_URL: 'https://deft.example', NEXT_PUBLIC_API_URL: 'https://deft.example', NEXT_PUBLIC_WS_URL: 'https://deft.example',
    });
    assert.deepEqual(result, { filesChanged: 1, replacementsMade: 1 });
    assert.equal(await readFile(join(root, 'cache', 'entry.js'), 'utf8'), '__DEFT_APP_URL__');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('fails clearly when a required runtime URL is absent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'deft-public-env-'));
  try {
    await assert.rejects(
      injectPublicEnv(root, {
        NEXT_PUBLIC_APP_URL: 'https://deft.example',
        NEXT_PUBLIC_API_URL: 'https://deft.example',
      }),
      /NEXT_PUBLIC_WS_URL is required/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('fills the page policy origins, with WebSocket forms, from the public URLs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'deft-public-env-'));
  try {
    const manifest = join(root, 'routes-manifest.json');
    await writeFile(manifest, `"connect-src 'self' __DEFT_API_ORIGIN__ __DEFT_API_WS_ORIGIN__ __DEFT_WS_ORIGIN__ __DEFT_WS_WS_ORIGIN__"`);
    await injectPublicEnv(root, {
      NEXT_PUBLIC_APP_URL: 'https://deft.example',
      NEXT_PUBLIC_API_URL: 'https://api.deft.example/base/',
      NEXT_PUBLIC_WS_URL: 'http://live.deft.example:8080',
    });
    assert.equal(
      await readFile(manifest, 'utf8'),
      `"connect-src 'self' https://api.deft.example wss://api.deft.example http://live.deft.example:8080 ws://live.deft.example:8080"`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('accepts a ws or wss live-connection address and derives both forms', async () => {
  const root = await mkdtemp(join(tmpdir(), 'deft-public-env-'));
  try {
    const manifest = join(root, 'routes-manifest.json');
    await writeFile(manifest, '__DEFT_WS_ORIGIN__ __DEFT_WS_WS_ORIGIN__ | __DEFT_API_ORIGIN__ __DEFT_API_WS_ORIGIN__');
    await injectPublicEnv(root, {
      NEXT_PUBLIC_APP_URL: 'https://deft.example',
      NEXT_PUBLIC_API_URL: 'ws://api.deft.example:3001',
      NEXT_PUBLIC_WS_URL: 'wss://live.deft.example/socket',
    });
    assert.equal(await readFile(manifest, 'utf8'),
      'https://live.deft.example wss://live.deft.example | http://api.deft.example:3001 ws://api.deft.example:3001');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('refuses an API or live-connection address that is not an http or https URL', async () => {
  const root = await mkdtemp(join(tmpdir(), 'deft-public-env-'));
  try {
    await assert.rejects(
      injectPublicEnv(root, { NEXT_PUBLIC_APP_URL: 'https://deft.example', NEXT_PUBLIC_API_URL: 'api.deft.example', NEXT_PUBLIC_WS_URL: 'https://deft.example' }),
      /NEXT_PUBLIC_API_URL must be an absolute http\(s\) or ws\(s\) URL/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('an address without http is no reason not to start', () => {
  const env = { NEXT_PUBLIC_APP_URL: 'deft.example', NEXT_PUBLIC_API_URL: 'https://deft.example', NEXT_PUBLIC_WS_URL: 'https://deft.example' };
  assert.equal(ownComputerNotice(env), null);
  assert.match(ownComputerNotice({ ...env, NEXT_PUBLIC_API_URL: 'http://localhost:3001' }), /^NEXT_PUBLIC_API_URL names this computer/);
});
