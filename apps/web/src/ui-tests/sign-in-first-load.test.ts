import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// What the sign-in page loads first, followed import by import from its own files and the providers around every page.
// It validates nothing, so the validation library is not among it. Code loaded on demand (`import()`) is not followed.
const web = fileURLToPath(new URL('../..', import.meta.url));
const { build } = createRequire(path.join(web, 'package.json'))('esbuild');

const ENTRY = `import './src/app/providers'; import './src/app/login/layout'; import './src/app/login/page';`;

test('sign-in does not load zod', async () => {
  const { metafile } = await build({
    stdin: { contents: ENTRY, resolveDir: web, sourcefile: 'entry.tsx', loader: 'tsx' },
    bundle: true, write: false, metafile: true, logLevel: 'silent', absWorkingDir: web, outdir: 'unused',
    platform: 'browser', format: 'esm', jsx: 'automatic', tsconfig: path.join(web, 'tsconfig.json'),
    external: ['next', 'next/*', 'react', 'react/*', 'react-dom', 'react-dom/*'],
  });
  const inputs = metafile.inputs as Record<string, { imports: { path: string; kind: string; external?: boolean }[] }>;
  const importedBy = new Map<string, string | null>([['entry.tsx', null]]);
  for (const [file] of importedBy) {
    for (const next of inputs[file]?.imports ?? []) {
      if (!next.external && next.kind !== 'dynamic-import' && !importedBy.has(next.path)) importedBy.set(next.path, file);
    }
  }
  const chain = (file: string) => {
    const files: string[] = [];
    for (let at: string | null | undefined = file; at; at = importedBy.get(at)) files.unshift(at);
    return files.join('\n  -> ');
  };
  const loaded = [...importedBy.keys()];
  // The walk did reach the page, the providers and the shared package.
  for (const expected of ['app/login/page.tsx', 'lib/auth-context.tsx', 'packages/shared/src/appearance.ts']) {
    assert.ok(loaded.some((file) => file.endsWith(expected)), `${expected} is part of sign-in`);
  }
  const zod = loaded.find((file) => /node_modules\/zod\//.test(file));
  if (zod) assert.fail(`sign-in loads zod:\n  ${chain(zod)}\nImport from a narrower @deft/shared path.`);
});
