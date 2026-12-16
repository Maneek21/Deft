// Parity between today's document-import worker entry (the `.ts` source) and
// the prebuilt bundle. Each helper runs the same request through both (the
// bundle always in a real Worker) and asserts the same result: the same plan
// and the same bytes in every file written under `out/`, or the same error
// status, code and message.
//
// Only UUIDs are normalised. The worker makes them with `crypto.randomUUID()`
// (document ids, which also name `out/doc-<id>.json` and fill `/d/<id>` links,
// and block ids from `ensureBlockIds`), so two runs can never share them. They
// must still correspond one to one: each UUID of one run maps to exactly one
// UUID of the other everywhere it occurs. A UUID that occurs in the input (in
// its bytes, or in the files of a zip or Word input) is not generated: it must
// come out unchanged, with the same case, from both runs. Temp directory paths in the plan are
// replaced by a placeholder, since each run gets its own. Nothing else is
// normalised; binary files must match byte for byte.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { unzipSync } from 'fflate';
import {
  executeImportWorkerTask as executeFromSource,
  type WorkerImportPlan,
  type WorkerImportRequest,
} from '../src/lib/document-import-worker.js';
import {
  prebuiltImportWorkerEntry,
  runImportWorker,
  sourceImportWorkerEntry,
  type ImportWorkerEntry,
} from '../src/lib/document-import-worker-runner.js';
import { buildImportWorkerBundle } from '../src/scripts/build-import-worker.js';

export type TestPrebuiltWorker = { dir: string; entry: ImportWorkerEntry };

let building: Promise<TestPrebuiltWorker> | null = null;

/** A file the test build finds in its output folder and must leave alone. */
export const UNRELATED_FILE_IN_BUILD_DIR = 'unrelated-file.txt';

/**
 * Builds the bundle once per test process, with the build the Docker image
 * uses, into a temp dir that already holds an unrelated file.
 */
export function testPrebuiltImportWorker(): Promise<TestPrebuiltWorker> {
  building ??= (async () => {
    const dir = await mkdtemp(join(tmpdir(), 'deft-import-worker-bundle-'));
    process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
    await writeFile(join(dir, UNRELATED_FILE_IN_BUILD_DIR), 'not the build\'s\n');
    await buildImportWorkerBundle(dir);
    const entry = await prebuiltImportWorkerEntry(pathToFileURL(dir + sep));
    assert.ok(entry, 'the freshly built bundle passes its manifest check');
    return { dir, entry };
  })();
  return building;
}

type ErrorShape = { status?: unknown; code?: unknown; message: string };
type Outcome =
  | { ok: true; plan: WorkerImportPlan; tempDir: string; files: string[] }
  | { ok: false; error: ErrorShape; thrown: unknown };

async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else out.push(relative(dir, p).split(sep).join('/'));
    }
  };
  await walk(dir);
  return out.sort();
}

/**
 * What the worker entrypoint sends back for an error thrown by
 * `executeImportWorkerTask` (document-import-worker.ts, the `parentPort`
 * block), so an in-thread source run compares with a Worker run.
 */
function asWorkerError(thrown: unknown): ErrorShape {
  const e = thrown as { name?: unknown; status?: unknown; code?: unknown; message?: unknown } | null;
  if (e?.code === 'ENOSPC' || e?.code === 'EDQUOT') return { status: 413, code: 'WORKSPACE_STORAGE_FULL', message: 'Workspace storage is full' };
  if (e?.name === 'ZipSecurityError' || e?.name === 'ImportParseError' || e?.name === 'ImportWorkerError') {
    return { status: e.status, code: e.code, message: String(e.message) };
  }
  return { status: 400, code: 'IMPORT_PARSE_FAILED', message: 'Could not parse the uploaded file' };
}

async function settle(tempDir: string, run: () => Promise<WorkerImportPlan>): Promise<Outcome> {
  const outDir = join(tempDir, 'out');
  const before = new Set(await listFiles(outDir));
  try {
    const plan = await run();
    const files = (await listFiles(outDir)).filter((f) => !before.has(f));
    return { ok: true, plan, tempDir, files };
  } catch (thrown) {
    return { ok: false, thrown, error: asWorkerError(thrown) };
  }
}

const UUID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;

/** Every UUID in the input, lower-cased: in its bytes and, for a zip or Word file, in the files inside (two levels deep). */
export async function uuidsInInput(inputPath: string): Promise<Set<string>> {
  const found = new Set<string>();
  const scan = (bytes: Uint8Array, depth: number) => {
    for (const m of Buffer.from(bytes).toString('latin1').matchAll(UUID)) found.add(m[1]!.toLowerCase());
    if (depth >= 2 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) return;
    let files: Record<string, Uint8Array>;
    try {
      files = unzipSync(bytes);
    } catch {
      return;
    }
    for (const [name, data] of Object.entries(files)) {
      for (const m of name.matchAll(UUID)) found.add(m[1]!.toLowerCase());
      scan(data, depth + 1);
    }
  };
  let bytes: Buffer;
  try {
    bytes = await readFile(inputPath);
  } catch (err) {
    if ((err as { code?: unknown }).code === 'ENOENT') return found; // no input, so nothing can come from it
    throw err;
  }
  scan(bytes, 0);
  return found;
}

class UuidPairing {
  private readonly forward = new Map<string, string>();
  private readonly backward = new Map<string, string>();

  constructor(private readonly fromInput: Set<string>) {}

  pair(a: string, b: string, where: string): void {
    const fa = this.forward.get(a);
    const bb = this.backward.get(b);
    assert.ok(fa === undefined || fa === b, `${where}: UUID ${a} already corresponds to ${fa}, now to ${b}`);
    assert.ok(bb === undefined || bb === a, `${where}: UUID ${b} already corresponds to ${bb}, now to ${a}`);
    this.forward.set(a, b);
    this.backward.set(b, a);
  }

  map(a: string): string | undefined {
    return this.forward.get(a);
  }

  /**
   * Text must be equal outside UUIDs. At the same position, a UUID from the
   * input must be the same string in both; generated UUIDs must correspond.
   */
  compareText(a: string, b: string, where: string): void {
    const pa = a.split(UUID);
    const pb = b.split(UUID);
    assert.equal(pa.length, pb.length, `${where}: different number of UUIDs`);
    for (let i = 0; i < pa.length; i += 1) {
      const ua = pa[i]!;
      const ub = pb[i]!;
      if (i % 2 === 0) assert.equal(ua, ub, `${where}: text differs`);
      else if (this.fromInput.has(ua.toLowerCase()) || this.fromInput.has(ub.toLowerCase())) {
        assert.equal(ub, ua, `${where}: a UUID from the input comes out unchanged`);
      } else {
        assert.equal(ub === ub.toLowerCase(), ua === ua.toLowerCase(), `${where}: generated UUIDs have the same case`);
        this.pair(ua.toLowerCase(), ub.toLowerCase(), where);
      }
    }
  }
}

function planText(plan: WorkerImportPlan, tempDir: string): string {
  const outDir = join(tempDir, 'out');
  return JSON.stringify(plan, (_key, value: unknown) => {
    if (typeof value === 'string' && value.startsWith(outDir)) {
      return `<out>/${relative(outDir, value).split(sep).join('/')}`;
    }
    return value;
  });
}

/**
 * Asserts two outcomes of the same request are identical up to the
 * normalisation described above. `inputUuids` is `uuidsInInput` of its input,
 * read before either run.
 */
export async function assertSameImportOutcome(a: Outcome, b: Outcome, label: string, inputUuids: Set<string>): Promise<void> {
  if (!a.ok || !b.ok) {
    assert.deepEqual(
      b.ok ? { ok: true } : { ok: false, ...b.error },
      a.ok ? { ok: true } : { ok: false, ...a.error },
      `${label}: both entries end the same way`,
    );
    return;
  }
  const pairing = new UuidPairing(inputUuids);
  pairing.compareText(planText(a.plan, a.tempDir), planText(b.plan, b.tempDir), `${label} plan`);
  assert.equal(a.files.length, b.files.length, `${label}: same number of files under out/`);
  const bFiles = new Set(b.files);
  for (const fileA of a.files) {
    const fileB = fileA.replace(UUID, (u) => pairing.map(u.toLowerCase()) ?? u);
    assert.ok(bFiles.has(fileB), `${label}: out/${fileB} exists for out/${fileA}`);
    const bytesA: Buffer = await readFile(join(a.tempDir, 'out', fileA));
    const bytesB: Buffer = await readFile(join(b.tempDir, 'out', fileB));
    assert.equal(bytesA.length, bytesB.length, `${label}: out/${fileA} has the same size`);
    if (fileA.endsWith('.json')) pairing.compareText(bytesA.toString('utf8'), bytesB.toString('utf8'), `${label} out/${fileA}`);
    else assert.ok(bytesA.equals(bytesB), `${label}: out/${fileA} has the same bytes`);
  }
}

/** A copy of `req` that reads a copy of its input and writes under a fresh temp dir. */
async function twinRequest(req: WorkerImportRequest): Promise<{ req: WorkerImportRequest; cleanup: () => Promise<void> }> {
  const tempDir = await mkdtemp(join(tmpdir(), 'deft-import-parity-'));
  const inputPath = join(tempDir, basename(req.inputPath));
  await copyFile(req.inputPath, inputPath).catch(() => undefined);
  return { req: { ...req, tempDir, inputPath }, cleanup: () => rm(tempDir, { recursive: true, force: true }) };
}

function rethrow(o: Outcome): WorkerImportPlan {
  if (!o.ok) throw o.thrown;
  return o.plan;
}

/**
 * `executeImportWorkerTask` from the `.ts` source in this thread, checked
 * against a Worker started on the prebuilt entry. Returns or throws the
 * source result, so existing assertions are unchanged.
 */
export async function executeImportWorkerTaskWithParity(req: WorkerImportRequest): Promise<WorkerImportPlan> {
  const { entry } = await testPrebuiltImportWorker();
  const twin = await twinRequest(req);
  try {
    const inputUuids = await uuidsInInput(twin.req.inputPath);
    const source = await settle(req.tempDir, () => executeFromSource(req));
    const prebuilt = await settle(twin.req.tempDir, () => runImportWorker(twin.req, { entry }));
    await assertSameImportOutcome(source, prebuilt, `executeImportWorkerTask(${req.filename})`, inputUuids);
    return rethrow(source);
  } finally {
    await twin.cleanup();
  }
}

/**
 * `runImportWorker` through a Worker on the source entry, checked against a
 * Worker on the prebuilt entry. Returns or throws the source result.
 */
export async function runImportWorkerWithParity(
  req: WorkerImportRequest,
  opts: { timeoutMs?: number } = {},
): Promise<WorkerImportPlan> {
  const { entry } = await testPrebuiltImportWorker();
  const twin = await twinRequest(req);
  try {
    const inputUuids = await uuidsInInput(twin.req.inputPath);
    const source = await settle(req.tempDir, () => runImportWorker(req, { ...opts, entry: sourceImportWorkerEntry() }));
    const prebuilt = await settle(twin.req.tempDir, () => runImportWorker(twin.req, { ...opts, entry }));
    await assertSameImportOutcome(source, prebuilt, `runImportWorker(${req.filename})`, inputUuids);
    return rethrow(source);
  } finally {
    await twin.cleanup();
  }
}

/**
 * Runs one request through a Worker on each entry, asserts the two outcomes
 * are the same, and returns them. `makeSignal` is called once per run.
 */
export async function compareImportWorkerEntries(
  req: WorkerImportRequest,
  opts: { timeoutMs?: number; makeSignal?: () => AbortSignal } = {},
): Promise<{ source: Outcome; prebuilt: Outcome }> {
  const { entry } = await testPrebuiltImportWorker();
  const twin = await twinRequest(req);
  try {
    const inputUuids = await uuidsInInput(twin.req.inputPath);
    const source = await settle(req.tempDir, () => runImportWorker(req, { timeoutMs: opts.timeoutMs, signal: opts.makeSignal?.(), entry: sourceImportWorkerEntry() }));
    const prebuilt = await settle(twin.req.tempDir, () => runImportWorker(twin.req, { timeoutMs: opts.timeoutMs, signal: opts.makeSignal?.(), entry }));
    await assertSameImportOutcome(source, prebuilt, `both entries (${req.filename})`, inputUuids);
    return { source, prebuilt };
  } finally {
    await twin.cleanup();
  }
}

export type { Outcome };
