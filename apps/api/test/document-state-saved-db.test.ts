/**
 * Verifies saved live-document state against the test database:
 * - wraps encodeStateWithSizeWarning in server.ts (via persistence.ts), lib/sheet-jobs.ts,
 *   and the child live server, comparing every call byte for byte against two-step encoding;
 * - exercises concurrent editing in a text document and a sheet across docWarnBytes, covering
 *   debounced saves, live/cold writeDocument, unload save, and mid-save SIGKILL recovery.
 */
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import pg from 'pg';
import * as Y from 'yjs';
import { jsonToText, yDocToJson } from '@deft/doc-schema';
import {
  a1ToCanonical, cellKey, createEmptySnapshot, SHEET_YDOC_KEYS, sheetToYDoc, yDocToSnapshot, type SheetSnapshotV1,
} from '@deft/sheet-schema';
import { setCollabLimitsForTest } from '../src/collab/limits.js';
import type { CollabTestClient, CollabTestServer } from './fixtures/collab-client.js';
import type { DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import {
  assertWrapperClean, encodeCalls, hasSizeWarning, mismatches, resetCalls, wrappedEncodeStateWithSizeWarning, type EncodeCall,
} from './fixtures/size-warning-wrapper.js';

const WAIT_MS = 30_000;

const persistence = await import('../src/collab/persistence.js');
const { collabStateForTest, collabTestSeams } = await import('../src/collab/server.js');
const { closeDb } = await import('../src/lib/db.js');
const { writeDocument } = await import('../src/lib/document-writer.js');
const { executeSheetJob, WORKER_LIMITS } = await import('../src/lib/sheet-jobs.js');
const { documentRoutes } = await import('../src/routes/documents.js');
const { driveRoutes } = await import('../src/routes/drives.js');
const { connectCollab, pollUntil, startCollabTestServer, tokenFor, ydocText } = await import('./fixtures/collab-client.js');
const { setupDrivesFixture } = await import('./fixtures/drives-fixture.js');

const url = safeTestDatabaseUrl();
const SKIP = 'Set DEFT_TEST_DATABASE_URL to a disposable test database';

type JSONContent = Parameters<typeof jsonToText>[0];
type StoredRow = { content_json: JSONContent; content_text: string; size_bytes: number; ydoc_state: Buffer | null; revision: string };
type StoredSheetRow = { ydoc_state: Buffer | null; size_bytes: number; snapshot_json: SheetSnapshotV1 };
type StoredSnapshot<T> = { state: Buffer | null; sizeBytes: number; mirrorSizeBytes?: number; revision: number; derived: T; text: string };

let fx: DrivesFixture | undefined;
let srv: CollabTestServer | undefined;
let restoreFileLimits: (() => void) | undefined;

before(async () => {
  if (!url) return;
  fx = await setupDrivesFixture('doc-saved', {
    routes: [{ path: '/api/drives', app: driveRoutes }, { path: '/api/documents', app: documentRoutes }],
  });
  restoreFileLimits = setCollabLimitsForTest({ unloadAfterMs: 200 });
  srv = await startCollabTestServer(fx);
});

after(async () => {
  restoreFileLimits?.();
  await srv?.close();
  await fx?.teardown();
  await closeDb();
});

const distinctText = (n: number, seed: number) => {
  let s = '';
  for (let i = seed * 1000; s.length < n; i += 1) s += `${i.toString(36)} `;
  return s.slice(0, n);
};

const appendParagraph = (doc: Y.Doc, text: string, id?: string) => doc.transact(() => {
  const paragraph = new Y.XmlElement('paragraph');
  if (id) paragraph.setAttribute('id', id);
  paragraph.insert(0, [new Y.XmlText(text)]);
  doc.getXmlFragment('default').push([paragraph]);
});

async function stored(documentId: string): Promise<StoredRow> {
  const { rows: [row] } = await fx!.client.query(
    'SELECT content_json, content_text, size_bytes, ydoc_state, revision FROM documents WHERE id = $1', [documentId],
  );
  return row as StoredRow;
}

function withStateDoc<T>(state: Buffer, fn: (doc: Y.Doc) => T): T {
  const doc = new Y.Doc();
  try { Y.applyUpdate(doc, new Uint8Array(state)); return fn(doc); } finally { doc.destroy(); }
}

async function open(
  t: { after(fn: () => void): void }, documentId: string, userId: string, opts: { url?: string; ydoc?: Y.Doc } = {},
): Promise<CollabTestClient> {
  const client = connectCollab({ url: opts.url ?? srv!.url, documentId, token: await tokenFor(userId, fx!.orgId), ydoc: opts.ydoc });
  t.after(() => client.destroy());
  await client.waitSynced(WAIT_MS);
  return client;
}

async function allUnloaded(): Promise<void> {
  await pollUntil(() => collabStateForTest().heldDocuments === 0, 'no connection or write holds a document', WAIT_MS);
  await collabStateForTest().unloadIdle(WAIT_MS);
  assert.equal(collabStateForTest().reservedDocuments, 0, `documents still held: ${collabStateForTest().describe()}`);
}

async function withSheetsFlag<T>(value: 'true' | 'false', fn: () => Promise<T>): Promise<T> {
  const prev = process.env.DEFT_SHEETS_ENABLED;
  process.env.DEFT_SHEETS_ENABLED = value;
  try { return await fn(); } finally {
    if (prev === undefined) delete process.env.DEFT_SHEETS_ENABLED; else process.env.DEFT_SHEETS_ENABLED = prev;
  }
}

async function holdRow(t: { after(fn: () => Promise<void> | void): void }, documentId: string) {
  const holder = new pg.Client({ connectionString: url! });
  holder.on('error', () => undefined);
  await holder.connect();
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end().catch(() => undefined);
  };
  t.after(release);
  await holder.query(`SET lock_timeout = '${WAIT_MS}ms'`);
  await holder.query('BEGIN');
  await holder.query('SELECT id FROM documents WHERE id = $1 FOR UPDATE', [documentId]);
  const pid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  return {
    waitingSavePids: async () => (await fx!.client.query<{ pid: number }>(
      "SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND query ILIKE '%update%documents%'", [pid],
    )).rows.map((r) => r.pid),
    release,
  };
}

function startChildServer(t: { after(fn: () => Promise<void> | void): void }, extraEnv: Record<string, string> = {}) {
  const child = fork(fileURLToPath(new URL('./fixtures/document-state-saved-child.ts', import.meta.url)), [], {
    execArgv: ['--import', 'tsx', '--experimental-test-module-mocks'],
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { ...process.env, ...extraEnv },
  });
  let stderr = '';
  child.stderr?.on('data', (chunk) => { stderr = (stderr + String(chunk)).slice(-4000); });
  const calls: EncodeCall[] = [];
  const childMismatches: string[] = [];
  const exited = new Promise<number | null>((resolve) => {
    child.once('exit', (code) => resolve(code));
    child.once('error', () => resolve(null));
  });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) child.kill('SIGKILL'); await exited; });
  const ready = new Promise<{ url: string }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`child server ready timeout; ${stderr}`)), WAIT_MS);
    child.on('message', (raw: unknown) => {
      const msg = raw as { phase?: string; url?: string; stateBase64?: string; expectedBytes?: number; hadNoticeBefore?: boolean; hasNoticeAfter?: boolean; mismatch?: string | null };
      if (msg.phase === 'encode' && msg.stateBase64 !== undefined && msg.expectedBytes !== undefined) {
        calls.push({
          hadNoticeBefore: Boolean(msg.hadNoticeBefore), hasNoticeAfter: Boolean(msg.hasNoticeAfter),
          state: new Uint8Array(Buffer.from(msg.stateBase64, 'base64')), expectedBytes: msg.expectedBytes,
        });
        if (msg.mismatch) childMismatches.push(msg.mismatch);
      } else if (msg.phase === 'ready' && msg.url) {
        clearTimeout(timer);
        resolve({ url: msg.url });
      }
    });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    void exited.then((code) => { clearTimeout(timer); reject(new Error(`child exited ${code} before ready; ${stderr}`)); });
  });
  return { child, ready, exited, calls, mismatches: childMismatches };
}

/** Polls until stored bytes and size_bytes match a wrapper call since `fromCall`. */
async function waitForSettledStore<T>(
  read: () => Promise<StoredSnapshot<T>>, fromCall: number, label: string,
  extraReady: (snap: StoredSnapshot<T>) => boolean = () => true,
  callLog: EncodeCall[] = encodeCalls, mismatchLog: string[] = mismatches,
): Promise<{ snap: StoredSnapshot<T>; call: EncodeCall }> {
  let last = '';
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    if (mismatchLog.length > 0) assertWrapperClean(label, mismatchLog);
    const snap = await read();
    const calls = callLog.slice(fromCall);
    last = `stored state=${snap.state?.byteLength ?? -1}, size_bytes=${snap.sizeBytes}`
      + `${snap.mirrorSizeBytes !== undefined ? `, mirror_size=${snap.mirrorSizeBytes}` : ''}, calls=[${calls.map((c) => c.state.byteLength).join(',')}]`;
    if (snap.state && extraReady(snap)) {
      for (let i = calls.length - 1; i >= 0; i -= 1) {
        const call = calls[i]!;
        if (Buffer.from(snap.state).equals(Buffer.from(call.state)) && snap.sizeBytes === call.expectedBytes
          && (snap.mirrorSizeBytes === undefined || snap.mirrorSizeBytes === call.expectedBytes)) return { snap, call };
      }
    }
    if (Date.now() > deadline) assert.fail(`timed out: ${label} (${last})`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

type KindSpec<T> = {
  label: string;
  strictRollback: boolean;
  extraEnv?: Record<string, string>;
  create(): Promise<{ id: string; docWarnBytes: number }>;
  readStored(id: string): Promise<StoredSnapshot<T>>;
  readDoc(doc: Y.Doc): T;
  stateHas(state: Buffer, marker: string): boolean;
  edit(doc: Y.Doc, slot: string, value: string): void;
  docHas(doc: Y.Doc, slot: string, value: string): boolean;
  checkExtraRow?(id: string): Promise<void>;
};

async function editBothAndConverge<T>(
  spec: KindSpec<T>, p1: CollabTestClient, p2: CollabTestClient,
  s1: string, v1: string, s2: string, v2: string, label: string, exact = false,
): Promise<void> {
  spec.edit(p1.ydoc, s1, v1);
  spec.edit(p2.ydoc, s2, v2);
  await pollUntil(
    () => !p1.provider.hasUnsyncedChanges && !p2.provider.hasUnsyncedChanges
      && spec.docHas(p1.ydoc, s2, v2) && spec.docHas(p2.ydoc, s1, v1)
      && (!exact || isDeepStrictEqual(spec.readDoc(p1.ydoc), spec.readDoc(p2.ydoc))),
    label, WAIT_MS,
  );
}

async function reopenAndCheck<T>(
  t: { after(fn: () => void): void }, id: string, userId: string, spec: KindSpec<T>,
  expected: T, label: string, expectNotice?: boolean,
): Promise<void> {
  const client = await open(t, id, userId);
  assert.deepEqual(spec.readDoc(client.ydoc), expected);
  if (expectNotice !== undefined) assert.equal(hasSizeWarning(client.ydoc), expectNotice);
  assertWrapperClean(label);
  client.destroy();
  await allUnloaded();
}

async function runConcurrentEditFlow<T>(t: { after(fn: () => void): void }, spec: KindSpec<T>): Promise<void> {
  await allUnloaded();
  const prevDerivedEveryMs = collabTestSeams.derivedEveryMs;
  collabTestSeams.derivedEveryMs = 0;
  t.after(() => { collabTestSeams.derivedEveryMs = prevDerivedEveryMs; });
  const { id, docWarnBytes } = await spec.create();
  t.after(setCollabLimitsForTest({ docWarnBytes }));
  resetCalls();

  const p1 = await open(t, id, fx!.people.member);
  const p2 = await open(t, id, fx!.people.member2);

  // Phase 1: debounced save under docWarnBytes.
  const from1 = encodeCalls.length;
  await editBothAndConverge(spec, p1, p2, 'p1a', 'Alpha opening', 'p1b', 'Beta opening', `${spec.label} phase 1 converge`);
  const { snap: s1 } = await waitForSettledStore(
    () => spec.readStored(id), from1, `${spec.label} phase 1 settled`,
    (s) => s.revision >= 1 && s.text.includes('Alpha opening') && s.text.includes('Beta opening'),
  );
  assertWrapperClean(`${spec.label} phase 1`);
  assert.ok(encodeCalls.some((c) => !c.hadNoticeBefore && !c.hasNoticeAfter), `${spec.label} saved before notice`);
  assert.equal(withStateDoc(s1.state!, hasSizeWarning), false);
  assert.equal(hasSizeWarning(p1.ydoc) || hasSizeWarning(p2.ydoc), false);
  await spec.checkExtraRow?.(id);

  // Phase 2: debounced save crossing docWarnBytes.
  const from2 = encodeCalls.length;
  const [crossA, crossB] = [`Alpha cross ${distinctText(480, 1)}`, `Beta cross ${distinctText(480, 2)}`];
  await editBothAndConverge(spec, p1, p2, 'p2a', crossA, 'p2b', crossB, `${spec.label} phase 2 converge`);
  const { snap: s2 } = await waitForSettledStore(
    () => spec.readStored(id), from2, `${spec.label} phase 2 settled`,
    (s) => s.revision > s1.revision && s.state !== null && spec.stateHas(s.state, crossA) && spec.stateHas(s.state, crossB),
  );
  await pollUntil(() => hasSizeWarning(p1.ydoc) && hasSizeWarning(p2.ydoc), `${spec.label} notice synced`, WAIT_MS);
  assertWrapperClean(`${spec.label} phase 2`);
  assert.ok(encodeCalls.some((c) => !c.hadNoticeBefore && c.hasNoticeAfter), `${spec.label} saved at notice`);
  assert.equal(withStateDoc(s2.state!, hasSizeWarning), true);

  // Phase 3: live writeDocument after the notice is set.
  const from3 = encodeCalls.length;
  await writeDocument({
    orgId: fx!.orgId, documentId: id, actor: { kind: 'user', userId: fx!.people.owner }, reason: 'import',
    mutate: (ydoc) => spec.edit(ydoc, 'p3', 'Live server write'),
  });
  await pollUntil(
    () => spec.docHas(p1.ydoc, 'p3', 'Live server write') && spec.docHas(p2.ydoc, 'p3', 'Live server write')
      && isDeepStrictEqual(spec.readDoc(p1.ydoc), spec.readDoc(p2.ydoc)),
    `${spec.label} phase 3 converge`, WAIT_MS,
  );
  const expectedAfterWrite = spec.readDoc(p1.ydoc);
  const { snap: s3 } = await waitForSettledStore(
    () => spec.readStored(id), from3, `${spec.label} phase 3 settled`,
    (s) => s.state !== null && spec.stateHas(s.state, 'Live server write') && isDeepStrictEqual(s.derived, expectedAfterWrite),
  );
  assertWrapperClean(`${spec.label} phase 3`);
  assert.ok(encodeCalls.slice(from3).some((c) => c.hadNoticeBefore && c.hasNoticeAfter), `${spec.label} saved after notice`);

  // Phase 4: final concurrent edits and save as the last person leaves.
  const from4 = encodeCalls.length;
  await editBothAndConverge(spec, p1, p2, 'p4a', 'Alpha closing', 'p4b', 'Beta closing', `${spec.label} phase 4 converge`, true);
  const expectedEnd = spec.readDoc(p1.ydoc);
  p1.destroy(); p2.destroy();
  await allUnloaded();

  const { snap: s4 } = await waitForSettledStore(() => spec.readStored(id), from4, `${spec.label} phase 4 settled`, (s) => s.revision > s3.revision);
  assertWrapperClean(`${spec.label} phase 4`);
  assert.deepEqual(s4.derived, expectedEnd);
  assert.equal(withStateDoc(s4.state!, hasSizeWarning), true);
  await spec.checkExtraRow?.(id);
  await reopenAndCheck(t, id, fx!.people.owner, spec, expectedEnd, `${spec.label} reopen`, true);

  // Phase 5: cold writeDocument while the document is unloaded.
  const from5 = encodeCalls.length;
  const coldSlot = `p5:${randomUUID()}`;
  const coldMutate = (ydoc: Y.Doc) => spec.edit(ydoc, coldSlot, 'Cold server write');
  const expectedCold = withStateDoc(s4.state!, (doc) => { coldMutate(doc); return spec.readDoc(doc); });
  await writeDocument({ orgId: fx!.orgId, documentId: id, actor: { kind: 'user', userId: fx!.people.owner }, reason: 'import', mutate: coldMutate });
  assert.equal(collabStateForTest().loadedDocumentIds.includes(id), false);
  const { snap: s5 } = await waitForSettledStore(() => spec.readStored(id), from5, `${spec.label} phase 5 settled`, (s) => s.revision > s4.revision);
  assertWrapperClean(`${spec.label} phase 5`);
  assert.deepEqual(s5.derived, expectedCold);
  assert.equal(withStateDoc(s5.state!, hasSizeWarning), true);
  await reopenAndCheck(t, id, fx!.people.admin, spec, expectedCold, `${spec.label} reopen after cold write`, true);
}

async function runHardStopFlow<T>(t: { after(fn: () => Promise<void> | void): void }, spec: KindSpec<T>): Promise<void> {
  await allUnloaded();
  const prevDerivedEveryMs = collabTestSeams.derivedEveryMs;
  collabTestSeams.derivedEveryMs = 0;
  t.after(() => { collabTestSeams.derivedEveryMs = prevDerivedEveryMs; });
  const { id, docWarnBytes } = await spec.create();
  t.after(setCollabLimitsForTest({ docWarnBytes }));
  resetCalls();

  const childServer = startChildServer(t, { ...spec.extraEnv, DEFT_TEST_WARN_BYTES: String(docWarnBytes) });
  const { url: childUrl } = await childServer.ready;
  const p1 = await open(t, id, fx!.people.member, { url: childUrl });
  const p2 = await open(t, id, fx!.people.member2, { url: childUrl });
  t.after(() => { p1.ydoc.destroy(); p2.ydoc.destroy(); });

  await editBothAndConverge(spec, p1, p2, 'h1a', 'Saved words one', 'h1b', 'Saved words two', `${spec.label} initial converge`);
  const { snap: beforeStop } = await waitForSettledStore(
    () => spec.readStored(id), 0, `${spec.label} initial save`,
    (s) => s.revision >= 1 && s.text.includes('Saved words one') && s.text.includes('Saved words two'),
    childServer.calls, childServer.mismatches,
  );
  const beforeStopState = Buffer.from(beforeStop.state!);
  await pollUntil(
    () => isDeepStrictEqual(spec.readDoc(p1.ydoc), beforeStop.derived) && isDeepStrictEqual(spec.readDoc(p2.ydoc), beforeStop.derived),
    `${spec.label} clients match before lock`, WAIT_MS,
  );

  const rowLock = await holdRow(t, id);
  const childFromLock = childServer.calls.length;
  const [inFlightA, inFlightB] = [`In-flight words one ${distinctText(480, 3)}`, `In-flight words two ${distinctText(480, 4)}`];
  await editBothAndConverge(spec, p1, p2, 'h2a', inFlightA, 'h2b', inFlightB, `${spec.label} in-flight converge`, true);
  let waitingPids: number[] = [];
  await pollUntil(async () => { waitingPids = await rowLock.waitingSavePids(); return waitingPids.length > 0; }, `${spec.label} save blocked`, WAIT_MS);
  childServer.child.kill('SIGKILL');
  await childServer.exited;
  await Promise.all([p1.waitClosed(WAIT_MS), p2.waitClosed(WAIT_MS)]);
  p1.destroy(); p2.destroy();
  await rowLock.release();
  await pollUntil(async () => (await fx!.client.query('SELECT pid FROM pg_stat_activity WHERE pid = ANY($1::int[])', [waitingPids])).rows.length === 0, `${spec.label} killed session exits`, WAIT_MS);

  assertWrapperClean(`${spec.label} child wrapper`, childServer.mismatches);
  const afterStop = await spec.readStored(id);
  assert.ok(afterStop.state !== null);
  const keptPrevious = afterStop.revision === beforeStop.revision && Buffer.from(afterStop.state).equals(beforeStopState)
    && afterStop.sizeBytes === beforeStop.sizeBytes && afterStop.mirrorSizeBytes === beforeStop.mirrorSizeBytes
    && isDeepStrictEqual(afterStop.derived, beforeStop.derived) && afterStop.text === beforeStop.text;

  let expectedAfterOpen = beforeStop.derived;
  if (spec.strictRollback) {
    assert.equal(keptPrevious, true, `${spec.label} must hold the previous complete save byte for byte`);
  } else if (!keptPrevious) {
    const matched = childServer.calls.slice(childFromLock).find((c) => Buffer.from(afterStop.state!).equals(Buffer.from(c.state)));
    assert.ok(matched, `${spec.label} committed row must equal one of the child's post-lock calls byte for byte`);
    assert.equal(afterStop.sizeBytes, matched.expectedBytes);
    const opened = withStateDoc(afterStop.state, spec.readDoc);
    assert.deepEqual(afterStop.derived, opened);
    assert.equal(afterStop.text, jsonToText(opened as JSONContent));
    expectedAfterOpen = opened;
  }

  const reader = await open(t, id, fx!.people.owner);
  assert.deepEqual(spec.readDoc(reader.ydoc), expectedAfterOpen);

  const fromReconn = encodeCalls.length;
  const reconn1 = await open(t, id, fx!.people.member, { ydoc: p1.ydoc });
  const reconn2 = await open(t, id, fx!.people.member2, { ydoc: p2.ydoc });
  await pollUntil(
    () => spec.docHas(reader.ydoc, 'h2a', inFlightA) && spec.docHas(reader.ydoc, 'h2b', inFlightB),
    `${spec.label} new server receives reconnected edits`, WAIT_MS,
  );
  await editBothAndConverge(spec, reconn1, reconn2, 'h3a', 'After reconnect one', 'h3b', 'After reconnect two', `${spec.label} post-reconnect converge`, true);
  const expectedComplete = spec.readDoc(reconn1.ydoc);
  await waitForSettledStore(
    () => spec.readStored(id), fromReconn, `${spec.label} recovery settled`,
    (s) => s.revision > afterStop.revision && s.state !== null
      && spec.stateHas(s.state, inFlightA) && spec.stateHas(s.state, inFlightB)
      && spec.stateHas(s.state, 'After reconnect one') && spec.stateHas(s.state, 'After reconnect two'),
  );

  reader.destroy(); reconn1.destroy(); reconn2.destroy();
  await allUnloaded();
  assertWrapperClean(`${spec.label} recovery save`);
  const recovered = await spec.readStored(id);
  assert.deepEqual(recovered.derived, expectedComplete);
  assert.ok(recovered.text.includes('In-flight words one') && recovered.text.includes('In-flight words two'));
  assert.ok(recovered.text.includes('After reconnect one') && recovered.text.includes('After reconnect two'));
  await reopenAndCheck(t, id, fx!.people.admin, spec, expectedComplete, `${spec.label} recovery reopen`);
}

function textSpec(): KindSpec<JSONContent> {
  return {
    label: 'text',
    strictRollback: false,
    create: async () => ({ id: await fx!.insertDocument({ driveId: fx!.workspaceDriveId, title: 'Saved text' }), docWarnBytes: 700 }),
    readStored: async (id) => {
      const r = await stored(id);
      return { state: r.ydoc_state, sizeBytes: Number(r.size_bytes), revision: Number(r.revision), derived: r.content_json, text: r.content_text };
    },
    readDoc: (doc) => yDocToJson(doc),
    stateHas: (state, marker) => withStateDoc(state, ydocText).includes(marker),
    edit: (doc, slot, value) => appendParagraph(doc, value, slot.startsWith('p5:') ? slot.slice(3) : (slot.startsWith('p4') || slot.startsWith('h') ? randomUUID() : undefined)),
    docHas: (doc, _slot, value) => ydocText(doc).includes(value),
  };
}

function sheetSpec(): KindSpec<SheetSnapshotV1> {
  const coords: Record<string, [number, number]> = {
    p1a: [0, 0], p1b: [0, 1], p2a: [0, 2], p2b: [1, 2], p3: [0, 3], p4a: [0, 4], p4b: [1, 4],
    h1a: [0, 0], h1b: [1, 0], h2a: [0, 1], h2b: [1, 1], h3a: [0, 2], h3b: [1, 2],
  };
  const keyFor = (doc: Y.Doc, slot: string) => {
    const [r, c] = slot.startsWith('p5:') ? [0, 5] : coords[slot]!;
    return cellKey(doc.getArray<string>(SHEET_YDOC_KEYS.rows).get(r), doc.getArray<string>(SHEET_YDOC_KEYS.cols).get(c));
  };
  return {
    label: 'sheet',
    strictRollback: true,
    extraEnv: { DEFT_SHEETS_ENABLED: 'true' },
    async create() {
      const res = await fx!.request(fx!.people.member, 'POST', '/api/documents', { drive_id: fx!.workspaceDriveId, kind: 'spreadsheet', title: 'Saved sheet' });
      assert.equal(res.status, 201);
      const { document: { id } } = (await res.json()) as { document: { id: string } };
      return { id, docWarnBytes: Number((await stored(id)).size_bytes) + 600 };
    },
    async readStored(id) {
      const doc = await stored(id);
      const { rows: [sheet] } = await fx!.client.query('SELECT ydoc_state, size_bytes, snapshot_json FROM document_spreadsheets WHERE document_id = $1', [id]);
      const s = sheet as StoredSheetRow;
      return { state: s.ydoc_state, sizeBytes: Number(s.size_bytes), mirrorSizeBytes: Number(doc.size_bytes), revision: Number(doc.revision), derived: s.snapshot_json, text: doc.content_text };
    },
    readDoc: (doc) => yDocToSnapshot(doc),
    stateHas: (state, marker) => withStateDoc(state, (doc) => Object.values(yDocToSnapshot(doc).cells).includes(marker)),
    edit(doc, slot, value) {
      doc.transact(() => {
        const cells = doc.getMap(SHEET_YDOC_KEYS.cells);
        cells.set(keyFor(doc, slot), value);
        if (slot === 'p1a' || slot === 'p1b') {
          const rows = doc.getArray<string>(SHEET_YDOC_KEYS.rows).toArray();
          const cols = doc.getArray<string>(SHEET_YDOC_KEYS.cols).toArray();
          cells.set(cellKey(rows[1]!, cols[slot === 'p1a' ? 0 : 1]!), slot === 'p1a' ? 25 : a1ToCanonical('=A2*2', rows, cols));
        }
      });
    },
    docHas: (doc, slot, value) => doc.getMap(SHEET_YDOC_KEYS.cells).get(keyFor(doc, slot)) === value,
    checkExtraRow: async (id) => { assert.equal((await stored(id)).ydoc_state, null); },
  };
}

test('encodeStateWithSizeWarning wrapper reaches persistence and sheet-jobs across notice states', async (t) => {
  assert.equal(persistence.encodeStateWithSizeWarning, wrappedEncodeStateWithSizeWarning);
  const snapshot = createEmptySnapshot(4, 2);
  const col = snapshot.cols[0]!;
  snapshot.cells[cellKey(snapshot.rows[0]!, col)] = 'Value';
  snapshot.cells[cellKey(snapshot.rows[1]!, col)] = 1;
  snapshot.cells[cellKey(snapshot.rows[2]!, col)] = 3;
  snapshot.cells[cellKey(snapshot.rows[3]!, col)] = 2;
  const doc = sheetToYDoc(snapshot);
  t.after(() => doc.destroy());
  const baseState = Y.encodeStateAsUpdate(doc);
  const sort = (state: Uint8Array, direction: 'asc' | 'desc') =>
    executeSheetJob({ kind: 'sort', source: { state }, colId: col, direction, preserveHeaderRow: true }, WORKER_LIMITS);

  resetCalls();
  const restoreHigh = setCollabLimitsForTest({ docWarnBytes: baseState.byteLength + 10_000 });
  t.after(restoreHigh);
  await sort(baseState, 'desc');
  restoreHigh();
  assertWrapperClean('sheet-jobs under limit');
  assert.ok(encodeCalls.length >= 2 && encodeCalls.every((c) => !c.hadNoticeBefore && !c.hasNoticeAfter));

  resetCalls();
  const restoreLow = setCollabLimitsForTest({ docWarnBytes: 1 });
  t.after(restoreLow);
  const crossed = await sort(baseState, 'asc');
  assertWrapperClean('sheet-jobs crossing limit');
  assert.ok(encodeCalls.some((c) => !c.hadNoticeBefore && c.hasNoticeAfter) && encodeCalls.some((c) => c.hadNoticeBefore && c.hasNoticeAfter));
  assert.ok(Buffer.from(crossed.change.state).equals(Buffer.from(encodeCalls.at(-1)!.state)));

  resetCalls();
  const afterNotice = await sort(crossed.change.state, 'desc');
  restoreLow();
  assertWrapperClean('sheet-jobs after notice');
  assert.ok(encodeCalls.length >= 2 && encodeCalls.every((c) => c.hadNoticeBefore && c.hasNoticeAfter));
  assert.ok(Buffer.from(afterNotice.change.state).equals(Buffer.from(encodeCalls.at(-1)!.state)));
});

test('two people typing concurrently in a text document save identical bytes across docWarnBytes', { skip: !url && SKIP }, (t) => runConcurrentEditFlow(t, textSpec()));
test('two people editing concurrently in a sheet save identical bytes across docWarnBytes', { skip: !url && SKIP }, (t) => withSheetsFlag('true', () => runConcurrentEditFlow(t, sheetSpec())));
test('stopping the live server during a text document save leaves a complete save and reconnecting clients converge', { skip: !url && SKIP }, (t) => runHardStopFlow(t, textSpec()));
test('stopping the live server during a sheet save preserves the previous complete save and reconnecting clients converge', { skip: !url && SKIP }, (t) => withSheetsFlag('true', () => runHardStopFlow(t, sheetSpec())));
