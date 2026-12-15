// Builds the prebuilt document-import worker entry: one plain-JS ES module
// holding `src/lib/document-import-worker.ts` and everything it imports
// (workspace packages and npm packages included), so a Worker can load it with
// no loader hooks. The Docker build runs this from the same sources it copies
// into the image.
//
//   cd apps/api && node --import tsx src/scripts/build-import-worker.ts [outDir]
//
// Next to the bundle it writes `manifest.json`: the sha256 of the bundle and
// of every source file that went into it. The runner checks the manifest
// before it trusts the bundle (see document-import-worker-runner.ts).
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import {
  IMPORT_WORKER_BUNDLE_FILE,
  IMPORT_WORKER_MANIFEST_FILE,
  IMPORT_WORKER_MANIFEST_FORMAT,
  sha256Hex,
  type ImportWorkerManifest,
} from '../lib/import-worker-bundle.js';

const apiRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const repoRoot = resolve(apiRoot, '..', '..');
export const DEFAULT_IMPORT_WORKER_OUT_DIR = join(apiRoot, 'dist', 'import-worker');

export async function buildImportWorkerBundle(outDir = DEFAULT_IMPORT_WORKER_OUT_DIR): Promise<{ bundlePath: string; manifestPath: string; manifest: ImportWorkerManifest }> {
  const bundlePath = join(outDir, IMPORT_WORKER_BUNDLE_FILE);
  const manifestPath = join(outDir, IMPORT_WORKER_MANIFEST_FILE);
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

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

  const inputs: Record<string, string> = {};
  for (const input of Object.keys(result.metafile.inputs).sort()) {
    inputs[input.replace(/\\/g, '/')] = sha256Hex(await readFile(join(repoRoot, input)));
  }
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
