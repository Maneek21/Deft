import assert from 'node:assert/strict';
import test from 'node:test';
import { createTaskUploads, type SendUpload } from './task-uploads';

const LIMIT = 10;
const file = (name: string, size = 1) => ({ name, size, type: 'text/plain' }) as File;

/** Uploads whose answers the test gives by hand, and what was told about them. */
function setup() {
  const sent: Array<{ taskId: string; name: string; on: Parameters<SendUpload>[2]; stopped: boolean }> = [];
  const told: string[] = [];
  const uploads = createTaskUploads({
    largeFileBytes: LIMIT,
    send: (taskId, upload, on) => {
      const entry = { taskId, name: upload.name, on, stopped: false };
      sent.push(entry);
      return () => { entry.stopped = true; };
    },
    onUploaded: (taskId, added) => told.push(`${taskId} has ${added.filename}`),
    onFailed: (taskId, failed) => told.push(`${taskId} missed ${failed.name}`),
  });
  return { uploads, sent, told };
}

test('an upload started on one task is never shown on, or added to, the next one', () => {
  const { uploads, sent, told } = setup();
  uploads.start('a', file('plan.txt'));
  sent[0]!.on.progress(40);
  assert.deepEqual([uploads.of('a').upload?.status, uploads.of('a').upload?.progress], ['uploading', 40]);
  assert.equal(uploads.of('b').upload, null, 'the next task shows no upload');
  uploads.start('b', file('other.txt'));
  sent[0]!.on.done({ id: 'f1' });
  assert.deepEqual(told, ['a has plan.txt']);
  assert.equal(uploads.of('a').upload, null);
  assert.equal(uploads.of('b').upload?.status, 'uploading', 'an answer for the first leaves the second alone');
});

test('a failure stays with its task, and Retry sends the same file to the same task', () => {
  const { uploads, sent, told } = setup();
  uploads.start('a', file('plan.txt'));
  sent[0]!.on.failed('Network error');
  assert.deepEqual(told, ['a missed plan.txt']);
  assert.equal(uploads.of('b').upload, null);
  uploads.retry('b');
  assert.equal(sent.length, 1, 'the other task has nothing to retry');
  assert.deepEqual([uploads.of('a').upload?.status, uploads.of('a').upload?.error], ['error', 'Network error']);
  uploads.retry('a');
  assert.deepEqual([sent[1]!.taskId, sent[1]!.name], ['a', 'plan.txt']);
  uploads.dismiss('a');
  assert.equal(uploads.of('a').upload, null);
});

test('the question about a large file belongs to the task it was chosen on', () => {
  const { uploads, sent } = setup();
  uploads.start('a', file('film.mp4', LIMIT + 1));
  assert.equal(sent.length, 0, 'nothing is sent before the answer');
  assert.equal(uploads.of('a').largeFile?.name, 'film.mp4');
  assert.equal(uploads.of('b').largeFile, null);
  uploads.confirmLarge('b');
  assert.equal(sent.length, 0);
  uploads.confirmLarge('a');
  assert.deepEqual([sent[0]!.taskId, sent[0]!.name], ['a', 'film.mp4']);
  assert.equal(uploads.of('a').largeFile, null);
  uploads.start('a', file('second.mp4', LIMIT + 1));
  uploads.cancelLarge('a');
  assert.equal(uploads.of('a').largeFile, null);
  assert.equal(sent.length, 1);
});

test('two files on one task: the end of the first does not hide the second', () => {
  const { uploads, sent, told } = setup();
  uploads.start('a', file('one.txt'));
  uploads.start('a', file('two.txt'));
  sent[0]!.on.done({ id: 'f1', name: 'one (1).txt', size: 7 });
  assert.deepEqual(told, ['a has one (1).txt']);
  assert.equal(uploads.of('a').upload?.file.name, 'two.txt');
  sent[1]!.on.done({ id: 'f2' });
  assert.equal(uploads.of('a').upload, null);
});

test('closing the panel stops every upload that is still going, and later answers change nothing', () => {
  const { uploads, sent, told } = setup();
  uploads.start('a', file('one.txt'));
  uploads.start('b', file('two.txt'));
  sent[1]!.on.done({ id: 'f2' });
  uploads.stopAll();
  assert.deepEqual(sent.map((entry) => entry.stopped), [true, false]);
  sent[0]!.on.done({ id: 'f1' });
  assert.deepEqual(told, ['b has two.txt']);
});
