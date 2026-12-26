/**
 * Passwords are hashed and checked in a worker thread (lib/password-hashing.ts):
 * the same stored form and answers as bcryptjs, with the event loop free
 * meanwhile, a limited line, and a new thread after one is lost.
 */
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { afterEach, mock, test } from 'node:test';
import bcrypt from 'bcryptjs';
import {
  _setPasswordWorkerForTest, comparePassword, hashPassword, keyHashing, MAX_WAITING_PASSWORDS, PasswordsBusyError, stopPasswordHashing,
} from '../src/lib/password-hashing.js';

const PASSWORD = 'Made-up-password-2026!';
const file = (source: string) => new URL(`data:text/javascript,${encodeURIComponent(source)}`);
const NEVER_ANSWERS = file("import { parentPort } from 'node:worker_threads'; parentPort.on('message', () => {});");

afterEach(async () => {
  mock.restoreAll();
  await stopPasswordHashing();
  _setPasswordWorkerForTest();
});

test('a password keeps its stored form and cost, and both libraries read each other', async () => {
  const stored = await hashPassword(PASSWORD);
  assert.match(stored, /^\$2b\$12\$[./A-Za-z0-9]{53}$/);
  assert.equal(await bcrypt.compare(PASSWORD, stored), true);
  const older = await bcrypt.hash(PASSWORD, 4);
  assert.equal(await comparePassword(PASSWORD, older), true);
  assert.equal(await comparePassword(`${PASSWORD}x`, older), false);
  assert.equal(await comparePassword(PASSWORD, 'not a hash'), await bcrypt.compare(PASSWORD, 'not a hash'));
  const key = await keyHashing.hash('deft_made_up_key', 10);
  assert.match(key, /^\$2b\$10\$/);
  assert.equal(await keyHashing.compare('deft_made_up_key', key), true);
  assert.equal(await keyHashing.compare('deft_other_key', key), false);
});

test('the event loop stays free while passwords are hashed', async () => {
  await keyHashing.hash('warm-up', 4);
  const before = performance.eventLoopUtilization();
  await Promise.all([hashPassword(PASSWORD), hashPassword(PASSWORD), hashPassword(PASSWORD)]);
  const { utilization } = performance.eventLoopUtilization(before);
  assert.ok(utilization < 0.5, `the event loop was busy ${Math.round(utilization * 100)}% of the time`);
});

test('the line has a largest length: one more password is refused, an agent key is not', async () => {
  _setPasswordWorkerForTest(NEVER_ANSWERS);
  const held = Array.from({ length: MAX_WAITING_PASSWORDS + 1 }, () => comparePassword(PASSWORD, 'x').then(() => 'answered', (error: unknown) => error));
  const refused = await hashPassword(PASSWORD).then(() => null, (error: unknown) => error);
  assert.ok(refused instanceof PasswordsBusyError);
  assert.equal(String(refused.stack).includes(PASSWORD), false);
  const key = await keyHashing.hash('deft_made_up_key', 4);
  assert.equal(await keyHashing.compare('deft_made_up_key', key), true);
  await stopPasswordHashing();
  for (const result of await Promise.all(held)) assert.ok(result instanceof PasswordsBusyError);
});

test('a lost thread loses no answer, says nothing of the password, and is replaced', async () => {
  const stored = await bcrypt.hash(PASSWORD, 4);
  const printed = (['warn', 'error', 'log'] as const).map((level) => mock.method(console, level, () => undefined));
  for (const source of [
    "import { parentPort } from 'node:worker_threads'; parentPort.on('message', () => process.exit(1));",
    "import { parentPort } from 'node:worker_threads'; parentPort.on('message', ({ value }) => { throw new Error(value); });",
    "import 'a-package-that-is-not-there';",
  ]) {
    await stopPasswordHashing();
    _setPasswordWorkerForTest(file(source));
    assert.deepEqual(await Promise.all([comparePassword(PASSWORD, stored), comparePassword('wrong', stored)]), [true, false]);
  }
  _setPasswordWorkerForTest();
  assert.equal(await comparePassword(PASSWORD, stored), true);
  const lines = printed.flatMap((level) => level.mock.calls.map((call) => call.arguments.join(' ')));
  assert.ok(lines.length > 0);
  assert.equal(lines.some((line) => line.includes(PASSWORD) || line.includes(stored)), false);
});

test('a hash that cannot be read is an error without the password or the hash', async () => {
  const broken = `$9z$10$${'a'.repeat(53)}`;
  await assert.rejects(comparePassword(PASSWORD, broken), (error: Error) => error.message === 'Password hashing failed');
  assert.equal(await comparePassword(PASSWORD, await bcrypt.hash(PASSWORD, 4)), true, 'the next one is answered');
});
