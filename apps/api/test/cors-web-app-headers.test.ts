// Deft may run with the web app and the API at two addresses (the Docker
// setup does: ports 3000 and 3001). The browser then sends a header, or shows
// one of an answer to the page, only when the API names it (src/index.ts).
// This reads what the web app sends and reads, and asks the real API for it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = fileURLToPath(new URL('../../web/src', import.meta.url));
const ORIGIN = 'http://localhost:3000';

/** The web app's own files, without its tests and without what runs on its own server. */
const files = readdirSync(WEB, { recursive: true, encoding: 'utf8' })
  .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$|(^|[\\/])(ui-tests|middleware\.ts|app-holder\.ts|route\.ts)/.test(file))
  .map((file) => ({ file, text: readFileSync(join(WEB, file), 'utf8') }));

const names = (pattern: RegExp) => {
  const found = new Map<string, string>();
  for (const { file, text } of files) for (const [, name] of text.matchAll(pattern)) found.set(name!.toLowerCase(), file);
  return found;
};

/** Headers a page may always read (the CORS-safelisted ones). */
const ALWAYS_READ = ['cache-control', 'content-language', 'content-length', 'content-type', 'expires', 'last-modified', 'pragma'];

async function preflight() {
  const { app } = await import('../src/index.js') as { app: { request: (path: string, init: RequestInit) => Response | Promise<Response> } };
  const asked = await app.request('/api/modules/x/upgrade', { method: 'OPTIONS', headers: { origin: ORIGIN, 'access-control-request-method': 'POST' } });
  const answered = await app.request('/health', { headers: { origin: ORIGIN } });
  const list = (response: Response, header: string) => (response.headers.get(header) ?? '').toLowerCase().split(',').map((name) => name.trim());
  return { allowed: list(asked, 'access-control-allow-headers'), exposed: list(answered, 'access-control-expose-headers') };
}

test('the API accepts every header the web app sends, and shows every one it reads', async () => {
  const { allowed, exposed } = await preflight();
  const sent = names(/['"]((?:x-(?:deft|email)|if|idempotency|mcp)-[a-z-]+)['"]\s*:/gi);
  assert.ok(sent.has('if-match') && sent.has('idempotency-key'), 'the headers of the web app are found');
  for (const [name, file] of sent) assert.ok(allowed.includes(name), `${file} sends ${name}`);

  const read = names(/headers\.get\(\s*['"]([a-z-]+)['"]\s*\)/gi);
  assert.ok(read.has('x-deft-exposure-id') && read.has('retry-after'), 'the headers it reads are found');
  for (const [name, file] of read) {
    if (!ALWAYS_READ.includes(name)) assert.ok(exposed.includes(name), `${file} reads ${name}`);
  }
});
