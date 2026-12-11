import assert from 'node:assert/strict';
import test from 'node:test';
import { serialWrites } from './serial-writes';

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test('R4: a third choice made while the first save is in flight wins, with no intermediate refresh', { timeout: 2000 }, async () => {
  const save = serialWrites();
  const first = deferred();
  const started = deferred();
  const finished = deferred();
  const log: string[] = [];
  save(async () => { log.push('nothing started'); started.resolve(); await first.promise; log.push('nothing saved'); }, () => log.push('stale refresh'));
  await started.promise;
  save(async () => { log.push('mentions saved'); }, () => log.push('stale refresh'));
  save(async () => { log.push('all saved'); }, () => { log.push('refresh all'); finished.resolve(); });
  assert.deepEqual(log, ['nothing started'], 'later network writes must wait for the first one');
  first.resolve();
  await finished.promise;
  assert.deepEqual(log, ['nothing started', 'nothing saved', 'mentions saved', 'all saved', 'refresh all']);
});

test('R4: synchronous and asynchronous failures cannot strand a newer notification choice', { timeout: 2000 }, async () => {
  const save = serialWrites();
  const rejected = deferred();
  const started = deferred();
  const finished = deferred();
  const log: string[] = [];
  save(() => { log.push('sync failure'); throw new Error('made-up offline failure'); }, () => log.push('stale refresh'));
  save(() => { log.push('async started'); started.resolve(); return rejected.promise; }, () => log.push('stale refresh'));
  await started.promise;
  save(async () => { log.push('mentions saved'); }, () => { log.push('refresh mentions'); finished.resolve(); });
  rejected.reject(new Error('made-up disconnected response'));
  await finished.promise;
  assert.deepEqual(log, ['sync failure', 'async started', 'mentions saved', 'refresh mentions']);
});

test('R4: independent mounted chats do not block or suppress each other\'s latest save', { timeout: 2000 }, async () => {
  const blocked = deferred();
  const aStarted = deferred();
  const aFinished = deferred();
  const bFinished = deferred();
  const a = serialWrites();
  const b = serialWrites();
  const log: string[] = [];
  a(async () => { aStarted.resolve(); await blocked.promise; log.push('A saved'); }, () => { log.push('A refreshed'); aFinished.resolve(); });
  await aStarted.promise;
  b(async () => { log.push('B saved'); }, () => { log.push('B refreshed'); bFinished.resolve(); });
  await bFinished.promise;
  assert.deepEqual(log, ['B saved', 'B refreshed']);
  blocked.resolve();
  await aFinished.promise;
  assert.deepEqual(log, ['B saved', 'B refreshed', 'A saved', 'A refreshed']);
});
