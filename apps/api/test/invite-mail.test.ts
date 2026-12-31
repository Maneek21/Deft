/**
 * Asking the hosting service to email an invitation, and what became of it.
 * No database; the service is a stand-in that keeps the agreed form of the requests.
 *
 * Run: pnpm --filter @deft/api exec tsx --test test/invite-mail.test.ts
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, afterEach, beforeEach, test } from 'node:test';
import jwt from 'jsonwebtoken';
import { askForMail, neverSent } from '../src/lib/hosted-mail.js';
import { forgetInviteMailPauseForTest, inviteMailDeps, inviteMailRequestId, inviteMailStates, sendInviteMail } from '../src/lib/invite-mail.js';
import { _setPausedStartForTest } from '../src/lib/paused-start.js';
import { inviteMailService } from './fixtures/invite-mail-service.js';
import { HOSTED_ENV, SELF_HOSTED_ENV } from './fixtures/telemetry.js';

const HOUR = 60 * 60;
const DAY = 24 * HOUR;
const nowSeconds = () => Math.floor(Date.now() / 1000);
const token = (madeSecondsAgo = 0) => jwt.sign(
  { purpose: 'invite-accept', nonce: crypto.randomUUID(), iat: nowSeconds() - madeSecondsAgo }, 'test-secret', { expiresIn: '7d' });
let looks = 0;
const linkStands = async () => { looks += 1; return true; };
const invite = (made = token()) => ({ personId: crypto.randomUUID(), to: 'maya@example.com', token: made, expiresAt: new Date(Date.now() + 7 * DAY * 1000), linkStands });

const saved = { ...inviteMailDeps };
let service = inviteMailService();
beforeEach(() => {
  service = inviteMailService();
  looks = 0;
  forgetInviteMailPauseForTest();
  Object.assign(inviteMailDeps, saved, { env: HOSTED_ENV, fetch: service.fetch, triesMs: [60, 40] });
});
afterEach(() => { _setPausedStartForTest(false); });
after(() => { Object.assign(inviteMailDeps, saved); });

test('a hosted workspace hands the email over: exactly the agreed request', async () => {
  const asked = invite();
  assert.deepEqual(await sendInviteMail(asked), { email: 'queued' });
  assert.deepEqual(service.problems, []);
  assert.equal(service.mails.length, 1);
  assert.deepEqual(service.mails[0], {
    cell_id: HOSTED_ENV.DEFT_CELL_ID, request_id: inviteMailRequestId(asked.token), invite_id: asked.personId,
    kind: 'invite', to: asked.to, token: asked.token, expires_at: asked.expiresAt.toISOString(),
  });
});

test('the request id is made from the link: the same link gives the same id, a new link a new one', () => {
  const link = token();
  const id = inviteMailRequestId(link);
  assert.equal(inviteMailRequestId(link), id);
  assert.notEqual(inviteMailRequestId(token()), id);
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const hash = createHash('sha256').update(link).digest('hex');
  assert.equal(id.slice(0, 13).replace('-', ''), hash.slice(0, 12), 'the start of its SHA-256');
});

test('self-hosted, or a hosting setting missing: no request and no word about email', async () => {
  for (const env of [SELF_HOSTED_ENV, { ...HOSTED_ENV, DEFT_HOSTED: undefined }, { ...HOSTED_ENV, DEFT_SEAT_FETCH_TOKEN: '' }]) {
    inviteMailDeps.env = env;
    assert.deepEqual(await sendInviteMail(invite()), {});
    assert.deepEqual(await inviteMailStates([{ id: 'a', token: token() }]), {});
  }
  assert.equal(service.mails.length + service.statusRequests.length, 0);
});

test('hosted mail needs an explicit on to send or check an invitation', async () => {
  for (const value of [undefined, 'off', 'true', 'ON', ' on ']) {
    inviteMailDeps.env = { ...HOSTED_ENV, DEFT_HOSTED_MAIL: value };
    assert.deepEqual(await sendInviteMail(invite()), {});
    assert.deepEqual(await inviteMailStates([{ id: 'a', token: token() }]), {});
  }
  assert.equal(service.mails.length + service.statusRequests.length, 0);
});

test('DEFT_TELEMETRY has no say: a person asked for this email', async () => {
  inviteMailDeps.env = { ...HOSTED_ENV, DEFT_TELEMETRY: 'off' };
  assert.deepEqual(await sendInviteMail(invite()), { email: 'queued' });
});

test('the service does not offer it (404): no word about email', async () => {
  service.always = 404;
  assert.deepEqual(await sendInviteMail(invite()), {});
  assert.equal(service.mails.length, 1);
});

test('a refusal is final: never asked twice', async () => {
  for (const status of [400, 401, 403, 413, 429, 302, 200]) {
    service.mails = [];
    service.always = status;
    assert.deepEqual(await sendInviteMail(invite()), { email: 'not_sent' }, String(status));
    assert.equal(service.mails.length, 1, String(status));
  }
});

test('a 5xx or no answer gets one more try, with the same request', async () => {
  for (const first of [500, 503, 'hang', 'refused connection'] as const) {
    service.mails = [];
    looks = 0;
    service.answers = [first];
    assert.equal((await sendInviteMail(invite())).email, 'queued', String(first));
    assert.equal(service.mails.length, 2);
    assert.deepEqual(service.mails[1], service.mails[0]);
    assert.equal(looks, 1, 'looked at the link once, before the second try');
  }
  service.mails = [];
  service.answers = [500, 404];
  assert.deepEqual(await sendInviteMail(invite()), {});
});

test('refused after a try without an answer: it may have been sent, so it is not called refused', async () => {
  const { askForMail } = await import('../src/lib/hosted-mail.js');
  for (const first of [500, 'hang', 'refused connection'] as const) {
    for (const [second, expected] of [[400, 'no_answer'], [401, 'no_answer'], [429, 'no_answer'], [200, 'no_answer'], [202, 'queued'], [404, 'unknown'], [500, 'no_answer']] as const) {
      forgetInviteMailPauseForTest();
      service.answers = [first, second];
      const asked = invite();
      const body = { request_id: inviteMailRequestId(asked.token), invite_id: asked.personId, kind: 'invite', to: asked.to, token: asked.token, expires_at: asked.expiresAt.toISOString() };
      assert.equal(await askForMail('invite', body, linkStands), expected, `${first} ${second}`);
    }
  }
  assert.deepEqual(service.problems, []);
  // On the invitation screen both read "may not have been emailed", and its link stays.
  forgetInviteMailPauseForTest();
  service.answers = [500, 400];
  assert.deepEqual(await sendInviteMail(invite()), { email: 'not_sent' });
});

test('no answer to both tries: not sent, and nobody is asked for the next minute', async () => {
  for (const always of [500, 'hang', 'refused connection'] as const) {
    forgetInviteMailPauseForTest();
    service.mails = [];
    service.always = always;
    let now = 1_000_000;
    inviteMailDeps.now = () => now;
    assert.deepEqual(await sendInviteMail(invite()), { email: 'not_sent' }, String(always));
    assert.equal(service.mails.length, 2);

    service.always = 202;
    now += 59_999;
    assert.deepEqual(await sendInviteMail(invite()), { email: 'not_sent' });
    assert.equal(service.mails.length, 2, 'said at once, without asking');
    now += 1;
    assert.deepEqual(await sendInviteMail(invite()), { email: 'queued' });
    assert.deepEqual(await sendInviteMail(invite()), { email: 'queued' });
    assert.equal(service.mails.length, 4);
  }
});

test('any answer but a 5xx ends the pause: the second try, or one that was already out', async () => {
  for (const second of [202, 404, 429]) {
    service.answers = [500, second];
    await sendInviteMail(invite());
    service.mails = [];
    assert.deepEqual(await sendInviteMail(invite()), { email: 'queued' }, String(second));
    assert.equal(service.mails.length, 1);
  }
  let letGo = () => {};
  const held = new Promise<void>((done) => { letGo = done; });
  const send = service.fetch;
  inviteMailDeps.fetch = async (url, init) => { const res = await send(url, init); await held; return res; };
  const out = sendInviteMail(invite());
  inviteMailDeps.fetch = send;
  service.answers = [500, 500];
  assert.deepEqual(await sendInviteMail(invite()), { email: 'not_sent' });
  letGo();
  assert.deepEqual(await out, { email: 'queued' });
  assert.deepEqual(await sendInviteMail(invite()), { email: 'queued' });
});

test('a slow yes is a yes, and pauses nothing', async () => {
  service.delayMs = 40;
  assert.deepEqual(await sendInviteMail(invite()), { email: 'queued' });
  assert.deepEqual(await sendInviteMail(invite()), { email: 'queued' });
  let now = 0;
  inviteMailDeps.now = () => (now += 2_500);
  assert.deepEqual(await sendInviteMail(invite()), { email: 'queued' });
});

test('no second try for a link that no longer counts, or when that cannot be told', async () => {
  for (const stands of [async () => false, async () => { throw new Error('database gone'); }]) {
    forgetInviteMailPauseForTest();
    service.mails = [];
    service.answers = ['refused connection'];
    assert.deepEqual(await sendInviteMail({ ...invite(), linkStands: stands }), { email: 'not_sent' });
    assert.equal(service.mails.length, 1);
  }
});

test('both tries together take five seconds at most', () => {
  assert.equal(saved.triesMs.length, 2);
  assert.ok(saved.triesMs.reduce((sum, ms) => sum + ms, 0) <= 5_000);
});

test('nothing is written to a log, whatever the service does', async () => {
  const written: unknown[][] = [];
  const methods = ['log', 'info', 'warn', 'error', 'debug'] as const;
  const real = methods.map((method) => console[method]);
  methods.forEach((method) => { console[method] = (...args: unknown[]) => { written.push(args); }; });
  try {
    for (const always of [202, 400, 401, 404, 429, 500, 'hang', 'refused connection'] as const) {
      forgetInviteMailPauseForTest();
      service.always = always;
      service.statusAnswer = always === 202 ? 200 : always;
      await sendInviteMail(invite());
      await inviteMailStates([{ id: 'a', token: token() }]);
    }
  } finally {
    methods.forEach((method, i) => { console[method] = real[i]!; });
  }
  assert.deepEqual(written, []);
});

test('states: what the service says; without news nothing for an hour, then not sent', async () => {
  const links = { sent: token(), queued: token(2 * HOUR), refused: token(), fresh: token(HOUR - 60), old: token(HOUR + 60), odd: token(2 * HOUR) };
  service.states = {
    [inviteMailRequestId(links.sent)]: 'sent', [inviteMailRequestId(links.queued)]: 'queued',
    [inviteMailRequestId(links.refused)]: 'not_sent', [inviteMailRequestId(links.odd)]: 'a word from a later version',
  };
  const states = await inviteMailStates(Object.entries(links).map(([id, link]) => ({ id, token: link })));
  assert.deepEqual(states, { sent: 'sent', queued: 'queued', refused: 'not_sent', old: 'not_sent', odd: 'not_sent' });
  assert.deepEqual(service.problems, []);
  assert.equal(service.statusRequests.length, 1);
});

test('states: at most 50, the newest links first, none older than 30 days', async () => {
  const rows = Array.from({ length: 60 }, (_, i) => ({ id: `i${i}`, token: token((i * 7 % 60) * 60) }));
  service.states = Object.fromEntries(rows.map((row) => [inviteMailRequestId(row.token), 'sent']));
  const states = await inviteMailStates([...rows, { id: 'ancient', token: token(31 * DAY) }, { id: 'unreadable', token: 'x' }]);
  const expected = Array.from({ length: 60 }, (_, i) => i).filter((i) => i * 7 % 60 < 50).map((i) => `i${i}`).sort();
  assert.deepEqual(Object.keys(states).sort(), expected);
  assert.equal(service.statusRequests[0]!.request_ids.length, 50);
  service.statusRequests = [];
  assert.deepEqual(await inviteMailStates([{ id: 'ancient', token: token(31 * DAY) }]), {});
  assert.deepEqual(await inviteMailStates([]), {});
  assert.equal(service.statusRequests.length, 0, 'nothing to ask about');
});

test('states: no answer, a refusal or an unreadable one shows nothing', async () => {
  for (const answer of [404, 401, 429, 500, 'hang', 'refused connection'] as const) {
    service.statusAnswer = answer;
    assert.deepEqual(await inviteMailStates([{ id: 'a', token: token() }]), {}, String(answer));
  }
  for (const body of ['not json', 'null', '{}', '{"states":[]}', '{"states":"x"}']) {
    inviteMailDeps.fetch = async () => new Response(body, { status: 200 });
    assert.deepEqual(await inviteMailStates([{ id: 'a', token: token() }]), {}, body);
  }
});

test('states: while paused on a hosted workspace it returns empty without calling out, and works again when open', async () => {
  const link = token();
  service.states = { [inviteMailRequestId(link)]: 'sent' };
  _setPausedStartForTest(true);
  assert.deepEqual(await inviteMailStates([{ id: 'a', token: link }]), {});
  assert.equal(service.statusRequests.length, 0);
  assert.deepEqual(await sendInviteMail(invite(link)), { email: 'not_sent' });
  const answer = await askForMail('confirm', {}, async () => true);
  assert.equal(answer, 'skipped');
  assert.equal(neverSent(answer), true, 'nothing was asked, so nothing can still arrive');
  assert.equal(service.mails.length, 0);

  _setPausedStartForTest(false);
  assert.deepEqual(await inviteMailStates([{ id: 'a', token: link }]), { a: 'sent' });
  assert.equal(service.statusRequests.length, 1);
  assert.deepEqual(await sendInviteMail(invite(link)), { email: 'queued' });
  assert.equal(service.mails.length, 1);
});
