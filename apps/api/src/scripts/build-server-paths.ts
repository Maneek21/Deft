// What build-server.ts does with files that the API finds by path: keeps
// `import.meta.url` as it is in the source, and refuses what the built server
// would not find (see the rules at the top of build-server.ts).
import { existsSync } from 'node:fs';
import { posix } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { transform } from 'esbuild';

/** Written in TypeScript and started by path: built elsewhere, or started with tsx. */
const STARTED_SOURCES = new Set([
  // Built by build-import-worker.ts; these sources are their fallback, with tsx.
  'apps/api/src/lib/document-import-worker.ts',
  'apps/api/src/lib/sheet-worker.ts',
]);
/** Files that start a process or worker without a .mjs of their own beside them. */
const STARTERS = new Set([
  'apps/api/src/lib/document-import-worker-runner.ts',
  'apps/api/src/lib/sheet-worker-runner.ts',
  'apps/api/src/lib/member-exports.ts',
  // Its worker is a string in the same file.
  'apps/api/src/lib/link-preview.ts',
]);
/** Loads files that the operator names in full. */
const LOADS_BY_NAME = new Set(['apps/api/src/lib/app-connection-registry.ts']);

const META = /\bimport\.meta\b/g;

/** `import.meta.url` in the file becomes the address of that source file. `__deftSourceUrl` is in the build's banner. */
export function keepSourceUrls(file: string, source: string): string {
  return source.replace(/\bimport\.meta\.url\b/g, `__deftSourceUrl(${JSON.stringify(file)})`);
}

/** Why the built server would not work as `file` expects; nothing when it would. */
export async function checkServerSource(file: string, source: string, repoRoot: string): Promise<string[]> {
  if (!/import\.meta|Worker\(|fork\(|spawn|import\s*\(\s*[^'"\s]/.test(source)) return [];
  // Without comments and types, and with one kind of quotes.
  const { code } = await transform(source, { loader: 'ts', target: 'node22', tsconfigRaw: {} });
  const problems: string[] = [];
  const say = (text: string) => problems.push(`${file}: ${text}. See the rules at the top of apps/api/src/scripts/build-server.ts.`);

  for (const { index } of code.matchAll(META)) {
    if (!/^import\.meta\.url\b/.test(code.slice(index))) say('only import.meta.url works in the built server, not the rest of import.meta');
  }
  let plainStart = false;
  for (const [, written] of code.matchAll(/new URL\(\s*"([^"]*)"\s*,\s*import\.meta\.url\s*\)/g)) {
    const path = posix.join(posix.dirname(file), written!);
    if (/(?:^|\/)dist\//.test(path)) continue;
    if (/\.[cm]?tsx?$/.test(path)) {
      if (!STARTED_SOURCES.has(path)) say(`${written} is TypeScript, which the built server cannot start`);
    } else if (!existsSync(fileURLToPath(new URL(path, pathToFileURL(`${repoRoot}/`))))) say(`${written} does not exist`);
    else if (path.endsWith('.mjs')) plainStart = true;
  }
  if (/\bnew Worker\(|\bfork\(|\bspawn(?:Sync)?\(/.test(code) && !plainStart && !STARTERS.has(file)) {
    say('it starts a process or worker, but names no .mjs file of its own with new URL(\'./name.mjs\', import.meta.url)');
  }
  if (/\bimport\(\s*(?!["\s])/.test(code) && !LOADS_BY_NAME.has(file)) say('import() needs the name of the module written out');
  return problems;
}
