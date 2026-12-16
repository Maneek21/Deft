// Builds the prebuilt document-import worker entry: one plain-JS ES module
// holding `src/lib/document-import-worker.ts` and everything it imports
// (workspace packages and npm packages included), so a Worker can load it with
// no loader hooks. The Docker build runs this from the same sources it copies
// into the image.
//
//   cd apps/api && node --import tsx src/scripts/build-import-worker.ts [outDir]
//
// It creates `outDir` if needed and replaces only its own two files there:
// the bundle and `manifest.json`. The manifest holds the sha256 of the bundle
// and of everything that decides it (see ImportWorkerManifest). The runner
// checks the manifest before it trusts the bundle (see
// document-import-worker-runner.ts).
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import {
  IMPORT_WORKER_BUNDLE_FILE,
  IMPORT_WORKER_ENTRY_INPUT,
  IMPORT_WORKER_MANIFEST_FILE,
  IMPORT_WORKER_MANIFEST_FORMAT,
  isCanonicalInputPath,
  sha256Hex,
  type ImportWorkerManifest,
} from '../lib/import-worker-bundle.js';

const scriptPath = fileURLToPath(import.meta.url);
const apiRoot = resolve(dirname(scriptPath), '..', '..');
const repoRoot = resolve(apiRoot, '..', '..');
export const DEFAULT_IMPORT_WORKER_OUT_DIR = join(apiRoot, 'dist', 'import-worker');

const exists = (path: string) => access(path).then(() => true, () => false);
const toInputPath = (absolute: string) => relative(repoRoot, absolute).split(sep).join('/');

/** Every `package.json` from `dir` up to the repository root (they decide `exports`, `main` and module type). */
async function packageJsonsAbove(dir: string, seen: Map<string, string | null>): Promise<string[]> {
  const out: string[] = [];
  for (let d = dir; ; d = dirname(d)) {
    if (!seen.has(d)) seen.set(d, (await exists(join(d, 'package.json'))) ? join(d, 'package.json') : null);
    const found = seen.get(d);
    if (found) out.push(found);
    if (d === repoRoot || dirname(d) === d) break;
  }
  return out;
}

/** The tsconfig esbuild reads for a source file outside node_modules: the nearest one, and what it extends. */
async function tsconfigChainFor(dir: string): Promise<string[]> {
  let nearest: string | null = null;
  for (let d = dir; ; d = dirname(d)) {
    for (const name of ['tsconfig.json', 'jsconfig.json']) {
      if (!nearest && (await exists(join(d, name)))) nearest = join(d, name);
    }
    if (nearest || d === repoRoot || dirname(d) === d) break;
  }
  const chain: string[] = [];
  for (let file = nearest; file && !chain.includes(file);) {
    chain.push(file);
    const extendsPath = /"extends"\s*:\s*"([^"]+)"/.exec(await readFile(file, 'utf8'))?.[1];
    file = extendsPath?.startsWith('.') ? resolve(dirname(file), extendsPath) : null;
  }
  return chain;
}

export async function buildImportWorkerBundle(outDir = DEFAULT_IMPORT_WORKER_OUT_DIR): Promise<{ bundlePath: string; manifestPath: string; manifest: ImportWorkerManifest }> {
  const bundlePath = join(outDir, IMPORT_WORKER_BUNDLE_FILE);
  const manifestPath = join(outDir, IMPORT_WORKER_MANIFEST_FILE);
  await mkdir(outDir, { recursive: true });
  // Only this script's own outputs are replaced; nothing else in outDir is touched.
  await rm(manifestPath, { force: true });
  await rm(bundlePath, { force: true });

  const result = await build({
    absWorkingDir: repoRoot,
    entryPoints: [join(apiRoot, 'src', 'lib', 'document-import-worker.ts')],
    outfile: bundlePath,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    // Resolve packages the way Node does at run time: `exports` with the node
    // and import conditions, else `main`. (esbuild would otherwise also try the
    // bundler-only `module` condition and field.)
    conditions: ['node'],
    mainFields: ['main'],
    // Bundled CommonJS packages call require() for Node built-ins.
    banner: { js: "import { createRequire as __deftCreateRequire } from 'node:module';\nconst require = __deftCreateRequire(import.meta.url);" },
    legalComments: 'eof',
    metafile: true,
    logLevel: 'warning',
    write: true,
  });
  if (result.errors.length > 0) throw new Error(`import worker bundle failed with ${result.errors.length} error(s)`);

  const files = new Set<string>([scriptPath, join(repoRoot, 'pnpm-lock.yaml')]);
  const seenDirs = new Map<string, string | null>();
  for (const input of Object.keys(result.metafile.inputs)) {
    const absolute = resolve(repoRoot, input);
    files.add(absolute);
    for (const pkg of await packageJsonsAbove(dirname(absolute), seenDirs)) files.add(pkg);
    if (!absolute.split(sep).includes('node_modules')) {
      for (const tsconfig of await tsconfigChainFor(dirname(absolute))) files.add(tsconfig);
    }
  }

  const inputs: Record<string, string> = {};
  for (const file of [...files].map(toInputPath).sort()) {
    if (!isCanonicalInputPath(file)) throw new Error('import worker bundle input is outside the repository or not canonical');
    inputs[file] = sha256Hex(await readFile(join(repoRoot, file)));
  }
  if (!inputs[IMPORT_WORKER_ENTRY_INPUT]) throw new Error('import worker bundle does not list its own entry');
  const manifest: ImportWorkerManifest = {
    format: IMPORT_WORKER_MANIFEST_FORMAT,
    bundle: IMPORT_WORKER_BUNDLE_FILE,
    bundleSha256: sha256Hex(await readFile(bundlePath)),
    inputs,
  };
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { bundlePath, manifestPath, manifest };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const outDir = process.argv[2] ? resolve(process.argv[2]) : DEFAULT_IMPORT_WORKER_OUT_DIR;
  const { bundlePath, manifest } = await buildImportWorkerBundle(outDir);
  console.log(`[build-import-worker] wrote ${bundlePath} (${Object.keys(manifest.inputs).length} inputs, sha256 ${manifest.bundleSha256})`);
}
