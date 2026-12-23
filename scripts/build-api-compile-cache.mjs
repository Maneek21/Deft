// Compiles the API's TypeScript once, when the image is built. tsx compiles
// every file through its own cache; this runs tsx over the API sources without
// running any of them, and keeps the results in apps/api/dist/compile-cache.
// use-api-compile-cache.mjs hands them to tsx when the API starts.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const apiDir = fileURLToPath(new URL('../apps/api', import.meta.url));
const outDir = path.join(apiDir, 'dist', 'compile-cache');
const sourceDir = path.join(apiDir, 'src');

const sources = readdirSync(sourceDir, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && /(?<!\.test|\.d)\.ts$/.test(entry.name))
  .map((entry) => path.join(entry.parentPath, entry.name))
  .filter((file) => !file.startsWith(path.join(sourceDir, 'scripts') + path.sep))
  .sort();

const work = mkdtempSync(path.join(tmpdir(), 'deft-api-compile-'));
try {
  // Node loads every import first. It then misses the last name and stops, so
  // no module runs.
  writeFileSync(path.join(work, 'empty.mjs'), 'export {};\n');
  writeFileSync(path.join(work, 'load.mjs'), [
    ...sources.map((file) => `import ${JSON.stringify(pathToFileURL(file).href)};`),
    "import { loadOnly } from './empty.mjs';",
  ].join('\n'));
  // Leaves by itself, not through an error: tsx writes its files in the background.
  writeFileSync(path.join(work, 'main.mjs'), `
    try { await import('./load.mjs'); } catch (error) {
      if (!/does not provide an export named 'loadOnly'/.test(error.message)) throw error;
    }
  `);
  const cacheRoot = path.join(work, 'tmp');
  mkdirSync(cacheRoot);
  const run = spawnSync(process.execPath, ['--import', 'tsx', path.join(work, 'main.mjs')], {
    cwd: apiDir,
    env: { ...process.env, TMPDIR: cacheRoot },
    stdio: 'inherit',
  });
  if (run.status !== 0) throw new Error('the API sources did not load');

  const [cache] = readdirSync(cacheRoot).filter((name) => name.startsWith('tsx-'));
  const files = cache ? readdirSync(path.join(cacheRoot, cache)) : [];
  if (files.length < sources.length) throw new Error(`tsx kept ${files.length} files for ${sources.length} sources`);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  for (const name of files) {
    // <period>-<key>: the key covers the source, its path, the settings and the
    // compiler version, so a kept file can never stand for a changed source.
    const key = /^\d+-([0-9a-f]+)$/.exec(name)?.[1];
    const content = readFileSync(path.join(cacheRoot, cache, name), 'utf8');
    if (!key || typeof JSON.parse(content).code !== 'string') throw new Error(`unexpected tsx cache file ${name}`);
    writeFileSync(path.join(outDir, key), content);
  }
  console.log(`[api-compile-cache] kept ${files.length} compiled files`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
