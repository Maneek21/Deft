import assert from 'node:assert/strict';
import test from 'node:test';
import { serialWrites } from './serial-writes';

// #769 review r1: choosing Mute and then All messages quickly must save All messages. Writes go one at a time, in the
// order chosen, and only the last one refreshes (an earlier refresh would bring back a level already replaced).

const later = (ms: number, then: () => void) => () => new Promise<void>((resolve) => setTimeout(() => { then(); resolve(); }, ms));

test('#769 r1: writes run one at a time in the order chosen; only the last refreshes', async () => {
  const log: string[] = [];
  const write = serialWrites();
  write(later(30, () => log.push('save nothing')), () => log.push('refresh after nothing'));
  write(later(1, () => log.push('save all')), () => log.push('refresh after all'));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(log, ['save nothing', 'save all', 'refresh after all']);
});

test('#769 r1: a failed write does not stop the next one', async () => {
  const log: string[] = [];
  const write = serialWrites();
  write(() => Promise.reject(new Error('offline')), () => log.push('refresh after failure'));
  write(later(1, () => log.push('save mentions')), () => log.push('refresh after mentions'));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(log, ['save mentions', 'refresh after mentions']);
});

test('#769 r1: a lone write refreshes once it is saved', async () => {
  const log: string[] = [];
  const write = serialWrites();
  write(later(5, () => log.push('save mentions')), () => log.push('refresh'));
  assert.deepEqual(log, []);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(log, ['save mentions', 'refresh']);
});
