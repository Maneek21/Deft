// The wait for an upload slot (lib/drive-file-store.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { takeDriveUploadSlot, waitForDriveUploadSlot } from '../src/lib/drive-file-store.js';

test('a waiting upload gets the next slot it may have, and gives up in time', async () => {
  const mine = [1, 2, 3].map(() => takeDriveUploadSlot('ann')!);
  assert.equal(await waitForDriveUploadSlot('ann', undefined, 20), null);
  const gone = new AbortController();
  const left = waitForDriveUploadSlot('ann', gone.signal, 10_000);
  gone.abort();
  assert.equal(await left, null, 'a request that went away waits no longer');

  const waiting = waitForDriveUploadSlot('ann', undefined, 10_000);
  const other = await waitForDriveUploadSlot('ben', undefined, 0);
  assert.ok(other, 'someone at their own limit holds up nobody else');
  other();
  mine.pop()!();
  const got = await waiting;
  assert.ok(got);
  assert.equal(takeDriveUploadSlot('ann'), null, 'the slot was handed on, not doubled');
  got();
  for (const release of mine) release();
  const again = [1, 2, 3].map(() => takeDriveUploadSlot('ann'));
  assert.ok(again.every(Boolean), 'every slot is free again');
  for (const release of again) release!();
});
