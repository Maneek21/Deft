import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The headers next.config.ts gives every page, built exactly as Next would, in a fresh process with the given public URLs. */
export function pageHeaders(env: Record<string, string>): Record<string, string> {
  const script = `import(${JSON.stringify(pathToFileURL(join(webRoot, 'next.config.ts')).href)})
    .then(async (m) => { const config = m.default.default ?? m.default; const rows = await config.headers();
      const row = rows.find((r) => r.source === '/(.*)');
      process.stdout.write(JSON.stringify(Object.fromEntries(row.headers.map((h) => [h.key, h.value])))); })`;
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: webRoot, env: { ...process.env, ...env }, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as Record<string, string>;
}
