import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import webpush from 'web-push';

// web-push reads its VAPID settings when lib/env.ts first loads.
const keys = webpush.generateVAPIDKeys();
process.env.VAPID_PUBLIC_KEY = keys.publicKey;
process.env.VAPID_PRIVATE_KEY = keys.privateKey;
process.env.VAPID_SUBJECT = 'mailto:push-test@example.test';

const databaseUrl = process.env.DEFT_TEST_DATABASE_URL;
const orgId = `push-endpoint-${randomUUID()}`;
const userId = randomUUID();
let client: pg.Client;
let app: Hono;
let sendPushTest: typeof import('../src/lib/web-push.js')['sendPushTest'];
let deps: typeof import('../src/lib/public-http-fetch.js')['publicFetchDeps'];

before(async () => {
  if (!databaseUrl) return;
  client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  await client.query('INSERT INTO orgs (id, name, slug) VALUES ($1, $1, $1)', [orgId]);
  await client.query('INSERT INTO users (id, name, email) VALUES ($1, $1, $2)', [userId, `${userId}@example.test`]);
  await client.query('INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1,$2,$3,$4)', [randomUUID(), orgId, userId, 'member']);
  const { pushRoutes } = await import('../src/routes/push.js');
  ({ sendPushTest } = await import('../src/lib/web-push.js'));
  ({ publicFetchDeps: deps } = await import('../src/lib/public-http-fetch.js'));
  app = new Hono();
  app.use('*', async (c, next) => { c.set('user', { id: userId, org_id: orgId } as never); await next(); });
  app.route('/api/push', pushRoutes);
});

after(async () => {
  if (!databaseUrl) return;
  for (const table of ['web_push_subscriptions', 'attention_deliveries', 'attention_events', 'attention_items', 'org_members']) await client.query(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
  await client.query('DELETE FROM orgs WHERE id=$1', [orgId]);
  await client.query('DELETE FROM users WHERE id=$1', [userId]);
  await client.end();
  (await import('../src/lib/db.js')).closeDb();
});

function setHosted(t: test.TestContext, on: boolean) {
  const old = process.env.DEFT_HOSTED;
  if (on) process.env.DEFT_HOSTED = 'true'; else delete process.env.DEFT_HOSTED;
  t.after(() => { if (old === undefined) delete process.env.DEFT_HOSTED; else process.env.DEFT_HOSTED = old; });
}

/** DNS answers by hostname; anything else fails to resolve. */
function fakeDns(t: test.TestContext, answers: Record<string, string>) {
  const original = deps.lookup;
  const asked: string[] = [];
  deps.lookup = async (hostname) => {
    asked.push(hostname);
    const address = answers[hostname];
    if (!address) throw new Error('ENOTFOUND');
    return [{ address, family: address.includes(':') ? 6 : 4 }];
  };
  t.after(() => { deps.lookup = original; });
  return asked;
}

const subscribe = (endpoint: string, replaces?: unknown, renews?: unknown) => app.request('/api/push/subscribe', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ endpoint, keys: { p256dh: keys.publicKey, auth: 'abcdefghijklmnop' }, replaces, renews }),
});
const sha = (endpoint: string) => createHash('sha256').update(endpoint).digest('hex');

async function refused(endpoint: string) {
  const res = await subscribe(endpoint);
  assert.equal(res.status, 400, endpoint);
  assert.equal((await res.json()).code, 'PUSH_ENDPOINT_REFUSED', endpoint);
}

test('subscribe refuses endpoints that are not https or that reach internal addresses (every mode)', { skip: !databaseUrl }, async (t) => {
  setHosted(t, false);
  fakeDns(t, { 'internal.example.test': '10.1.2.3', 'metadata.example.test': '169.254.169.254', 'push.example.test': '93.184.216.34' });
  for (const endpoint of [
    'http://push.example.test/send/1',
    'https://10.0.0.5/send/1',
    'https://127.0.0.1/send/1',
    'https://[::1]/send/1',
    'https://internal.example.test/send/1',
    'https://metadata.example.test/send/1',
    'https://push.example.test:8443/send/1',
    'https://user:pw@push.example.test/send/1',
    'https://unresolvable.example.test/send/1',
  ]) await refused(endpoint);
  const { rows } = await client.query('SELECT count(*)::int AS n FROM web_push_subscriptions WHERE org_id=$1', [orgId]);
  assert.equal(rows[0].n, 0);
  // Self-hosted: any public https push service is accepted.
  assert.equal((await subscribe('https://push.example.test/send/self-hosted')).status, 201);
});

/** Another person in another workspace, with these endpoints. */
async function somebodyElse(t: test.TestContext, endpoints: string[]) {
  const otherOrg = `push-endpoint-other-${randomUUID()}`;
  const otherUser = randomUUID();
  await client.query('INSERT INTO orgs (id, name, slug) VALUES ($1, $1, $1)', [otherOrg]);
  await client.query('INSERT INTO users (id, name, email) VALUES ($1, $1, $2)', [otherUser, `${otherUser}@example.test`]);
  t.after(async () => {
    await client.query('DELETE FROM web_push_subscriptions WHERE org_id=$1', [otherOrg]);
    await client.query('DELETE FROM orgs WHERE id=$1', [otherOrg]);
    await client.query('DELETE FROM users WHERE id=$1', [otherUser]);
  });
  for (const endpoint of endpoints) {
    await client.query(`INSERT INTO web_push_subscriptions (id, org_id, user_id, endpoint, endpoint_hash, p256dh, auth) VALUES ($1,$2,$3,'x',$4,'x','x')`,
      [randomUUID(), otherOrg, otherUser, sha(endpoint)]);
  }
  /** Which of them the server still has. */
  return async () => {
    const { rows } = await client.query('SELECT endpoint_hash FROM web_push_subscriptions WHERE org_id=$1', [otherOrg]);
    return endpoints.filter((endpoint) => rows.some((row) => row.endpoint_hash === sha(endpoint)));
  };
}
const phone = (name: string) => `https://push.example.test/v1/push/${orgId}.${name}`;

test('a phone that somebody else used before: its new subscription takes the place of theirs, and of nothing else', { skip: !databaseUrl }, async (t) => {
  setHosted(t, false);
  fakeDns(t, { 'push.example.test': '93.184.216.34' });
  const [before, tablet, laptop] = [phone('before'), phone('tablet'), `https://push.example.test/send/${orgId}`];
  const left = await somebodyElse(t, [before, tablet, laptop]);
  const all = [before, tablet, laptop];

  // The hashes are in the account's own list of devices, so somebody who once had that account may know them.
  assert.equal((await subscribe(phone('now'), [sha(tablet)])).status, 400, 'a hash proves nothing');
  assert.equal((await app.request(`/api/push/${sha(tablet)}`, { method: 'DELETE' })).status, 404);
  // A browser's endpoint stays the same when the account in it changes: whoever used it before knows it too.
  assert.equal((await subscribe(phone('now'), [before, laptop])).status, 400, 'a phone does not replace a browser');
  assert.equal((await subscribe('https://push.example.test/send/mine', [before])).status, 400, 'nor a browser a phone');
  assert.equal((await subscribe('https://push.example.test/send/mine', [laptop])).status, 400, 'nor a browser a browser');
  assert.deepEqual(await left(), all);
  const mine = async () => (await client.query('SELECT endpoint_hash FROM web_push_subscriptions WHERE org_id=$1 AND endpoint_hash = ANY($2)',
    [orgId, [phone('now'), 'https://push.example.test/send/mine'].map(sha)])).rows.map((row) => row.endpoint_hash);
  assert.deepEqual(await mine(), [], 'a refused request saves nothing');
  // Its own is never one of them.
  assert.equal((await subscribe(phone('now'), [before, phone('now')])).status, 201);
  assert.deepEqual(await left(), [tablet, laptop]);
  assert.deepEqual(await mine(), [sha(phone('now'))]);
});

test('a phone that renews its subscription changes its own row, and only while that is there', { skip: !databaseUrl }, async (t) => {
  setHosted(t, false);
  fakeDns(t, { 'push.example.test': '93.184.216.34' });
  await client.query('DELETE FROM web_push_subscriptions WHERE org_id=$1', [orgId]);
  const rows = async () => (await client.query('SELECT id, endpoint_hash, is_active FROM web_push_subscriptions WHERE org_id=$1', [orgId])).rows;
  const renew = async (now: string, from: string) => {
    const response = await subscribe(now, undefined, sha(from));
    return [response.status, (await response.json() as { code?: string }).code];
  };
  assert.equal((await subscribe(phone('one'))).status, 201);
  const [{ id }] = await rows();

  assert.deepEqual(await renew(phone('two'), phone('one')), [200, undefined]);
  assert.deepEqual(await rows(), [{ id, endpoint_hash: sha(phone('two')), is_active: true }], 'the same row');
  // The answer was lost and the phone asks again.
  assert.deepEqual(await renew(phone('two'), phone('one')), [200, undefined]);
  // Switched off after an answer that said the phone is gone, and the phone still has the same subscription.
  await client.query('UPDATE web_push_subscriptions SET is_active=false WHERE id=$1', [id]);
  assert.deepEqual(await renew(phone('two'), phone('two')), [200, undefined]);
  assert.deepEqual(await rows(), [{ id, endpoint_hash: sha(phone('two')), is_active: true }]);

  // Removed on another device.
  assert.equal((await app.request(`/api/push/${id}`, { method: 'DELETE' })).status, 200);
  for (const now of ['two', 'three']) assert.deepEqual(await renew(phone(now), phone('two')), [409, 'DEVICE_REMOVED']);
  assert.deepEqual(await rows(), []);

  const theirs = phone('theirs');
  const left = await somebodyElse(t, [theirs]);
  assert.deepEqual(await renew(phone('four'), theirs), [409, 'DEVICE_REMOVED'], 'somebody else\'s row is not there for this account');
  assert.deepEqual(await left(), [theirs]);
  assert.deepEqual(await rows(), []);
  assert.equal((await subscribe(phone('three'))).status, 201, 'Enable does not ask for an older one');
});

test('a phone whose device token ended is kept as expired until it is replaced or removed; a browser is deleted', { skip: !databaseUrl }, async (t) => {
  setHosted(t, false);
  fakeDns(t, { 'push.example.test': '93.184.216.34' });
  await client.query('DELETE FROM web_push_subscriptions WHERE org_id=$1', [orgId]);
  const phone = 'https://push.example.test/v1/push/k1.sealed_Fields-1';
  const browser = 'https://push.example.test/send/browser';
  const hash = (endpoint: string) => createHash('sha256').update(endpoint).digest('hex');
  for (const endpoint of [phone, browser]) assert.equal((await subscribe(endpoint)).status, 201);
  const status = async () => {
    const body = await (await app.request('/api/push/status')).json() as { devices: Array<Record<string, unknown>>; expired: string[] };
    return [body.devices.map((device) => device.endpoint_hash).sort(), body.expired];
  };
  assert.deepEqual(await status(), [[phone, browser].map(hash).sort(), []]);

  const reached: string[] = [];
  let answer = 410;
  let meanwhile: (() => Promise<unknown>) | null = null;
  t.mock.method(webpush, 'sendNotification', async (subscription: { endpoint: string }) => {
    reached.push(subscription.endpoint);
    await meanwhile?.();
    if (answer === 410) throw Object.assign(new Error('Gone'), { statusCode: 410 });
    return { statusCode: 201, body: '', headers: {} };
  });
  const { sendAttentionDelivery } = await import('../src/lib/web-push.js');
  await client.query('UPDATE users SET notification_preferences=$2 WHERE id=$1', [userId, JSON.stringify({ push: { enabled: true, calendar: true } })]);
  const deliver = async () => {
    const [item, delivery] = [randomUUID(), randomUUID()];
    await client.query(`INSERT INTO attention_items (id, org_id, user_id, dedupe_key, kind, lane, source_type, source_id, title, link)
      VALUES ($1::text, $2, $3, $1::text, 'reminder', 'needs_you', 'calendar', $1::text, 'Oat order', '/calendar')`, [item, orgId, userId]);
    await client.query("INSERT INTO attention_deliveries (id, org_id, attention_item_id, user_id, channel) VALUES ($1, $2, $3, $4, 'web_push')", [delivery, orgId, item, userId]);
    await sendAttentionDelivery(delivery);
  };
  await deliver();
  assert.deepEqual(reached.sort(), [browser, phone].sort());
  assert.deepEqual(await status(), [[], [hash(phone)]]);
  await deliver();
  assert.equal(reached.length, 2, 'nothing more is sent to it');

  // The same phone again.
  answer = 201;
  assert.equal((await subscribe(phone)).status, 200);
  assert.deepEqual(await status(), [[hash(phone)], []]);
  await deliver();
  assert.equal(reached.length, 3);

  // Renewed while the old address was being tried: "gone" is said of that one, and the phone stays on.
  const renewed = `${phone}-renewed`;
  answer = 410;
  meanwhile = async () => assert.equal((await subscribe(renewed, undefined, hash(phone))).status, 200);
  await deliver();
  meanwhile = null;
  assert.equal(reached.at(-1), phone);
  assert.deepEqual(await status(), [[hash(renewed)], []]);

  // Removed by its person, by the hash as well: it is in neither list any more.
  await deliver();
  assert.deepEqual(await status(), [[], [hash(renewed)]]);
  assert.equal((await app.request(`/api/push/${hash(renewed)}`, { method: 'DELETE' })).status, 200);
  assert.deepEqual(await status(), [[], []]);
});

test('hosted: only the known browser push services are accepted', { skip: !databaseUrl }, async (t) => {
  setHosted(t, true);
  fakeDns(t, {
    'push.example.test': '93.184.216.34',
    'fcm.googleapis.com': '142.250.1.1',
    'wns2-par02p.notify.windows.com': '20.1.1.1',
    'api.push.apple.com': '17.1.1.1',
    'notify.windows.com.attacker.test': '93.184.216.35',
  });
  await refused('https://push.example.test/send/hosted');
  await refused('https://notify.windows.com.attacker.test/send/1');
  for (const endpoint of [
    'https://fcm.googleapis.com/fcm/send/abc',
    'https://wns2-par02p.notify.windows.com/w/?token=abc',
    'https://api.push.apple.com/3/device/abc',
  ]) assert.equal((await subscribe(endpoint)).status, 201, endpoint);
});

test('sending never contacts an endpoint that now resolves internally, and pins the checked address', { skip: !databaseUrl }, async (t) => {
  setHosted(t, false);
  await client.query('DELETE FROM web_push_subscriptions WHERE org_id=$1', [orgId]);
  fakeDns(t, { 'rebind.example.test': '93.184.216.34' });
  assert.equal((await subscribe('https://rebind.example.test/send/1')).status, 201);

  const calls: Array<{ endpoint: string; agent: unknown }> = [];
  t.mock.method(webpush, 'sendNotification', async (subscription: { endpoint: string }, _payload: unknown, options: { agent?: unknown }) => {
    calls.push({ endpoint: subscription.endpoint, agent: options?.agent });
    return { statusCode: 201, body: '', headers: {} };
  });

  // The name now points inside the network: nothing is sent.
  deps.lookup = async () => [{ address: '10.9.9.9', family: 4 }];
  assert.deepEqual(await sendPushTest({ orgId, userId }), { sent: 0, configured: true });
  assert.equal(calls.length, 0);

  // Public again: sent through an agent that resolves only to the checked address.
  deps.lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  assert.deepEqual(await sendPushTest({ orgId, userId }), { sent: 1, configured: true });
  assert.equal(calls.length, 1);
  const agent = calls[0]!.agent as { options: { lookup: (h: string, o: object, cb: (...a: unknown[]) => void) => void } };
  const resolved = await new Promise<unknown[]>((resolve) => agent.options.lookup('rebind.example.test', {}, (...args) => resolve(args)));
  assert.deepEqual(resolved, [null, '93.184.216.34', 4]);
  const all = await new Promise<unknown[]>((resolve) => agent.options.lookup('rebind.example.test', { all: true }, (...args) => resolve(args)));
  assert.deepEqual(all, [null, [{ address: '93.184.216.34', family: 4 }]]);
});

test('a send ends within its time limit, and the other devices are still sent to', { skip: !databaseUrl, timeout: 10_000 }, async (t) => {
  setHosted(t, false);
  await client.query('DELETE FROM web_push_subscriptions WHERE org_id=$1', [orgId]);
  fakeDns(t, { 'one.example.test': '93.184.216.34', 'two.example.test': '93.184.216.35' });
  assert.equal((await subscribe('https://one.example.test/send/1')).status, 201);
  assert.equal((await subscribe('https://two.example.test/send/1')).status, 201);
  const limit = (await import('../src/lib/web-push.js') as { pushSendLimit?: { ms: number } }).pushSendLimit;
  const usual = limit?.ms;
  if (limit) limit.ms = 100;
  t.after(() => { if (limit) limit.ms = usual!; });
  t.mock.method(webpush, 'sendNotification', (subscription: { endpoint: string }) => subscription.endpoint.includes('one.')
    ? new Promise(() => {}) : Promise.resolve({ statusCode: 201, body: '', headers: {} }));
  const outcome = await Promise.race([
    sendPushTest({ orgId, userId }), new Promise((late) => { setTimeout(late, 3_000, 'still sending').unref(); }),
  ]);
  assert.deepEqual(outcome, { sent: 1, configured: true });
});
