// The prebuilt document-import worker entry: names, manifest format and the
// freshness check. `src/scripts/build-import-worker.ts` writes the bundle and
// its manifest; `document-import-worker-runner.ts` loads the bundle only after
// `verifyImportWorkerBundle` has matched every hash in the manifest.
//
// The check is there to catch a bundle that no longer matches its sources by
// accident (sources edited or swapped after the build). The bundle and the
// manifest are made in the same image build step, from the same sources.
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const IMPORT_WORKER_BUNDLE_FILE = 'document-import-worker.mjs';
export const IMPORT_WORKER_MANIFEST_FILE = 'manifest.json';
export const IMPORT_WORKER_MANIFEST_FORMAT = 'deft.import_worker_bundle.v2';
/** The worker's own source; a manifest that does not list it is invalid. */
export const IMPORT_WORKER_ENTRY_INPUT = 'apps/api/src/lib/document-import-worker.ts';

/** What tells one worker's bundle from another's. */
export type WorkerBundleSpec = { format: string; bundleFile: string; entryInput: string };
export const IMPORT_WORKER_SPEC: WorkerBundleSpec = {
  format: IMPORT_WORKER_MANIFEST_FORMAT, bundleFile: IMPORT_WORKER_BUNDLE_FILE, entryInput: IMPORT_WORKER_ENTRY_INPUT,
};
/** The worker for heavy sheet work (sheet-worker.ts), built and checked the same way into its own folder. */
export const SHEET_WORKER_SPEC: WorkerBundleSpec = {
  format: 'deft.sheet_worker_bundle.v1', bundleFile: 'sheet-worker.mjs', entryInput: 'apps/api/src/lib/sheet-worker.ts',
};

export type ImportWorkerManifest = {
  format: string;
  bundle: string;
  bundleSha256: string;
  /**
   * What decides the bundle, as canonical paths relative to the repository
   * root, each with its sha256: every module bundled in, the `package.json`
   * files above each of them, `pnpm-lock.yaml` and the build script itself
   * (which holds every esbuild setting, TypeScript settings included: no
   * tsconfig file is read). Every input must also exist in the runtime image.
   */
  inputs: Record<string, string>;
};

export type ImportWorkerBundleCheck =
  | { ok: true; bundleUrl: URL; inputCount: number }
  | { ok: false; reason: 'missing' | 'stale' | 'invalid'; detail: string };

export const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

function isManifest(value: unknown, spec: WorkerBundleSpec): value is ImportWorkerManifest {
  if (!value || typeof value !== 'object') return false;
  const m = value as Record<string, unknown>;
  return m.format === spec.format
    && m.bundle === spec.bundleFile
    && typeof m.bundleSha256 === 'string'
    && !!m.inputs && typeof m.inputs === 'object' && !Array.isArray(m.inputs)
    && Object.values(m.inputs as Record<string, unknown>).every((h) => typeof h === 'string');
}

/**
 * A manifest input path must be canonical and relative: forward slashes only,
 * no drive letter or other `:`, no leading `/`, and no empty, `.` or `..`
 * segment. Anything else is refused before it is resolved.
 */
export function isCanonicalInputPath(path: string): boolean {
  if (path.length === 0 || path.includes('\\') || path.includes(':') || path.includes('\0') || path.startsWith('/')) return false;
  return path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/** True if `target` is strictly inside `root` (both already real paths). */
function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

const asDirectoryUrl = (url: URL): URL => (url.href.endsWith('/') ? url : new URL(`${url.href}/`));

/**
 * Checks the bundle in `bundleDirUrl` against its manifest: the bundle's own
 * hash and the hash of every input it was built from, read from `repoRootUrl`
 * now. Any difference means the inputs changed after the build. Every input
 * must resolve, through any symlink or junction, to a file inside the real
 * repository root; it is not read otherwise.
 */
export async function verifyImportWorkerBundle(bundleDirUrl: URL, repoRootUrl: URL, spec: WorkerBundleSpec = IMPORT_WORKER_SPEC): Promise<ImportWorkerBundleCheck> {
  const dirUrl = asDirectoryUrl(bundleDirUrl);
  const manifestUrl = new URL(IMPORT_WORKER_MANIFEST_FILE, dirUrl);
  const bundleUrl = new URL(spec.bundleFile, dirUrl);
  let manifest: unknown;
  try {
    manifest = JSON.parse(await readFile(manifestUrl, 'utf8'));
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    return code === 'ENOENT'
      ? { ok: false, reason: 'missing', detail: 'no manifest' }
      : { ok: false, reason: 'invalid', detail: 'manifest unreadable' };
  }
  if (!isManifest(manifest, spec)) return { ok: false, reason: 'invalid', detail: 'manifest has the wrong shape' };

  const inputs = Object.entries(manifest.inputs);
  if (inputs.length === 0) return { ok: false, reason: 'invalid', detail: 'manifest lists no inputs' };
  if (!Object.hasOwn(manifest.inputs, spec.entryInput)) {
    return { ok: false, reason: 'invalid', detail: 'manifest does not list the worker entry' };
  }
  const notCanonical = inputs.find(([path]) => !isCanonicalInputPath(path));
  if (notCanonical) {
    return { ok: false, reason: 'invalid', detail: `input path not canonical: ${JSON.stringify(notCanonical[0])}` };
  }

  let bundleBytes: Buffer;
  try {
    bundleBytes = await readFile(bundleUrl);
  } catch {
    return { ok: false, reason: 'missing', detail: 'no bundle' };
  }
  if (sha256Hex(bundleBytes) !== manifest.bundleSha256) return { ok: false, reason: 'stale', detail: 'bundle hash differs' };

  let realRoot: string;
  try {
    realRoot = await realpath(fileURLToPath(asDirectoryUrl(repoRootUrl)));
  } catch {
    return { ok: false, reason: 'invalid', detail: 'repository root unreadable' };
  }
  for (const [path, hash] of inputs) {
    let realInput: string;
    try {
      realInput = await realpath(join(realRoot, path));
    } catch {
      return { ok: false, reason: 'stale', detail: `input missing: ${path}` };
    }
    if (!isInside(realRoot, realInput)) return { ok: false, reason: 'invalid', detail: `input resolves outside the repository: ${path}` };
    let bytes: Buffer;
    try {
      bytes = await readFile(realInput);
    } catch {
      return { ok: false, reason: 'stale', detail: `input unreadable: ${path}` };
    }
    if (sha256Hex(bytes) !== hash) return { ok: false, reason: 'stale', detail: `input changed: ${path}` };
  }
  return { ok: true, bundleUrl, inputCount: inputs.length };
}
