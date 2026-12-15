// The prebuilt document-import worker entry: names, manifest format and the
// freshness check. `src/scripts/build-import-worker.ts` writes the bundle and
// its manifest; `document-import-worker-runner.ts` loads the bundle only after
// `verifyImportWorkerBundle` has matched every hash in the manifest.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const IMPORT_WORKER_BUNDLE_FILE = 'document-import-worker.mjs';
export const IMPORT_WORKER_MANIFEST_FILE = 'manifest.json';
export const IMPORT_WORKER_MANIFEST_FORMAT = 'deft.import_worker_bundle.v1';

export type ImportWorkerManifest = {
  format: typeof IMPORT_WORKER_MANIFEST_FORMAT;
  bundle: typeof IMPORT_WORKER_BUNDLE_FILE;
  bundleSha256: string;
  /** Every source file bundled in, as a path relative to the repository root, with its sha256. */
  inputs: Record<string, string>;
};

export type ImportWorkerBundleCheck =
  | { ok: true; bundleUrl: URL; inputCount: number }
  | { ok: false; reason: 'missing' | 'stale' | 'invalid'; detail: string };

export const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

function isManifest(value: unknown): value is ImportWorkerManifest {
  if (!value || typeof value !== 'object') return false;
  const m = value as Record<string, unknown>;
  return m.format === IMPORT_WORKER_MANIFEST_FORMAT
    && m.bundle === IMPORT_WORKER_BUNDLE_FILE
    && typeof m.bundleSha256 === 'string'
    && !!m.inputs && typeof m.inputs === 'object' && !Array.isArray(m.inputs)
    && Object.values(m.inputs as Record<string, unknown>).every((h) => typeof h === 'string');
}

/**
 * Checks the bundle in `bundleDirUrl` against its manifest: the bundle's own
 * hash and the hash of every source file it was built from, read from
 * `repoRootUrl` now. Any difference means the sources changed after the build.
 */
export async function verifyImportWorkerBundle(bundleDirUrl: URL, repoRootUrl: URL): Promise<ImportWorkerBundleCheck> {
  const manifestUrl = new URL(IMPORT_WORKER_MANIFEST_FILE, bundleDirUrl);
  const bundleUrl = new URL(IMPORT_WORKER_BUNDLE_FILE, bundleDirUrl);
  let manifest: unknown;
  try {
    manifest = JSON.parse(await readFile(manifestUrl, 'utf8'));
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    return code === 'ENOENT'
      ? { ok: false, reason: 'missing', detail: 'no manifest' }
      : { ok: false, reason: 'invalid', detail: 'manifest unreadable' };
  }
  if (!isManifest(manifest)) return { ok: false, reason: 'invalid', detail: 'manifest has the wrong shape' };

  let bundleBytes: Buffer;
  try {
    bundleBytes = await readFile(bundleUrl);
  } catch {
    return { ok: false, reason: 'missing', detail: 'no bundle' };
  }
  if (sha256Hex(bundleBytes) !== manifest.bundleSha256) return { ok: false, reason: 'stale', detail: 'bundle hash differs' };

  const repoRoot = fileURLToPath(repoRootUrl);
  const inputs = Object.entries(manifest.inputs);
  if (inputs.length === 0) return { ok: false, reason: 'invalid', detail: 'manifest lists no inputs' };
  for (const [path, hash] of inputs) {
    if (path.startsWith('/') || path.split('/').includes('..')) return { ok: false, reason: 'invalid', detail: 'input path escapes the repository' };
    let bytes: Buffer;
    try {
      bytes = await readFile(join(repoRoot, path));
    } catch {
      return { ok: false, reason: 'stale', detail: `input missing: ${path}` };
    }
    if (sha256Hex(bytes) !== hash) return { ok: false, reason: 'stale', detail: `input changed: ${path}` };
  }
  return { ok: true, bundleUrl, inputCount: inputs.length };
}
