import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readConfig } from '../src/config.ts';
import { callerAddress, RateLimiter } from '../src/limits.ts';
import { appleKeys, googleKeys } from './helpers.ts';

const pem = appleKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const account = { project_id: 'deft-test', client_email: 'relay@deft-test.example', private_key: googleKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }) };
const seal = randomBytes(32).toString('base64');
const good = {
  RELAY_PUBLIC_URL: 'https://push.example.test', RELAY_SEAL_KEYS: `b:${seal},a:${randomBytes(32).toString('base64url')}`,
  APNS_KEY_ID: 'KEYID12345', APNS_TEAM_ID: 'TEAMID1234', APNS_PRIVATE_KEY: pem.replaceAll('\n', '\\n'), FCM_SERVICE_ACCOUNT: JSON.stringify(account),
};

test('settings: both providers, or either one alone', () => {
  const config = readConfig(good);
  assert.equal(config.origin, 'https://push.example.test');
  assert.equal(config.port, 8080);
  assert.deepEqual(config.sealKeys.map(({ id }) => id), ['b', 'a']);
  assert.equal(config.apns?.topic, 'ing.deft.app');
  assert.equal(readConfig({ ...good, FCM_SERVICE_ACCOUNT: '' }).fcm, null);
  assert.equal(readConfig({ ...good, APNS_KEY_ID: '', APNS_TEAM_ID: '', APNS_PRIVATE_KEY: '' }).apns, null);
});

test('settings: a wrong one stops the start, is named, and is not repeated', () => {
  const p384 = generateKeyPairSync('ec', { namedCurve: 'P-384' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  const cases: Array<[Record<string, string>, RegExp]> = [
    [{ RELAY_PUBLIC_URL: '' }, /RELAY_PUBLIC_URL/], [{ RELAY_PUBLIC_URL: 'http://push.example.test' }, /RELAY_PUBLIC_URL/],
    [{ RELAY_PUBLIC_URL: 'https://push.example.test/path' }, /RELAY_PUBLIC_URL/],
    [{ RELAY_SEAL_KEYS: '' }, /RELAY_SEAL_KEYS/], [{ RELAY_SEAL_KEYS: 'a:c2hvcnQ=' }, /RELAY_SEAL_KEYS/], [{ RELAY_SEAL_KEYS: `a:${seal},a:${seal}` }, /RELAY_SEAL_KEYS/],
    [{ RELAY_SEAL_KEYS: seal }, /RELAY_SEAL_KEYS/],
    [{ APNS_KEY_ID: '' }, /must be set together/], [{ APNS_PRIVATE_KEY: 'secret-text' }, /APNS_PRIVATE_KEY/], [{ APNS_PRIVATE_KEY: p384 }, /APNS_PRIVATE_KEY/],
    [{ APNS_TOPIC: 'a b' }, /APNS_TOPIC/], [{ FCM_SERVICE_ACCOUNT: 'secret-text' }, /FCM_SERVICE_ACCOUNT/],
    [{ FCM_SERVICE_ACCOUNT: JSON.stringify({ ...account, project_id: '../x' }) }, /FCM_SERVICE_ACCOUNT/],
    [{ FCM_SERVICE_ACCOUNT: JSON.stringify({ ...account, private_key: pem }) }, /FCM_SERVICE_ACCOUNT/],
    [{ PORT: '99999' }, /PORT/], [{ RELAY_TRUSTED_PROXIES: '-1' }, /RELAY_TRUSTED_PROXIES/],
    [{ APNS_KEY_ID: '', APNS_TEAM_ID: '', APNS_PRIVATE_KEY: '', FCM_SERVICE_ACCOUNT: '' }, /or both/],
  ];
  for (const [change, expected] of cases) {
    assert.throws(() => readConfig({ ...good, ...change }), (error: Error) => {
      assert.match(error.message, expected);
      for (const value of Object.values(change)) if (value.length > 5) assert.ok(!error.message.includes(value));
      return true;
    }, JSON.stringify(Object.keys(change)));
  }
});

test('the program starts, answers and stops on SIGTERM', async () => {
  const main = fileURLToPath(new URL('../src/main.ts', import.meta.url));
  const child = spawn(process.execPath, [main], { env: { PATH: process.env.PATH, ...good, PORT: '18231' }, stdio: ['ignore', 'pipe', 'inherit'] });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  const exited = new Promise<number | null>((resolve) => child.on('exit', resolve));
  while (!output.includes('started')) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await fetch('http://127.0.0.1:18231/health')).status, 200);
  child.kill('SIGTERM');
  assert.equal(await exited, 0);
  assert.match(output, /stopped/);
});

test('the caller\'s address: only the entry the operator\'s own proxies added counts', () => {
  assert.equal(callerAddress('192.0.2.1', '198.51.100.7', 0), '192.0.2.1');
  assert.equal(callerAddress('10.0.0.1', '1.1.1.1, 198.51.100.7', 1), '198.51.100.7');
  assert.equal(callerAddress('10.0.0.1', '1.1.1.1, 198.51.100.7, 10.0.0.2', 2), '198.51.100.7');
  assert.equal(callerAddress('10.0.0.1', undefined, 1), '10.0.0.1');
  assert.equal(callerAddress('10.0.0.1', '198.51.100.7:4711', 1), '10.0.0.1', 'a port would make every request a new address');
  assert.equal(callerAddress('::ffff:192.0.2.1', undefined, 0), '192.0.2.1');
  assert.equal(callerAddress('2001:db8:1:2:3::9', undefined, 0), callerAddress('2001:0db8:0001:0002:ffff::1', undefined, 0));
  assert.notEqual(callerAddress('2001:db8:1:2::1', undefined, 0), callerAddress('2001:db8:1:3::1', undefined, 0));
  assert.equal(callerAddress('2001:db8::1', undefined, 0), '2001:db8:0:0::/64');
});

test('the limiter forgets the oldest keys instead of growing', () => {
  const limiter = new RateLimiter({ max: 1, windowMs: 1000 }, 3);
  for (let i = 0; i < 100; i += 1) assert.equal(limiter.take(`key-${i}`, 0), 0);
  assert.equal(limiter.take('key-99', 0), 1);
  assert.equal(limiter.take('key-0', 0), 0);
  assert.equal(limiter.take('key-99', 1000), 0);
});
