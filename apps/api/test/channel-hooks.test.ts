/**
 * Incoming channel webhooks (167 HOOKS H1), the parts that need no database:
 * the request gate, the token, the per-hook and per-workspace allowances, and
 * keeping the token out of logs and error reports.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { isPublicApiRequest } from '../src/middleware/request-gate.js';
import { redactLogTarget } from '../src/lib/request-logger.js';
import { scrubMessage } from '../src/lib/telemetry/scrub.js';
import {
  HookAllowance,
  channelHookLimits,
  generateHookToken,
  hashHookToken,
  checkHookNameShape,
  hookContentRefusal,
  hookTokenLast4,
} from '../src/lib/channel-hook-core.js';

test('the request gate lets only POST /api/hooks/:id/:token through without a session', () => {
  assert.equal(isPublicApiRequest('POST', '/api/hooks/h1/dhk_abc'), true);
  for (const method of ['GET', 'PUT', 'PATCH', 'DELETE']) {
    assert.equal(isPublicApiRequest(method, '/api/hooks/h1/dhk_abc'), false, method);
  }
  assert.equal(isPublicApiRequest('POST', '/api/hooks/h1'), false);
  assert.equal(isPublicApiRequest('POST', '/api/hooks/h1/dhk_abc/extra'), false);
  assert.equal(isPublicApiRequest('POST', '/api/hooks'), false);
  // The admin routes stay behind the session.
  assert.equal(isPublicApiRequest('POST', '/api/spaces/s1/hooks'), false);
  assert.equal(isPublicApiRequest('GET', '/api/spaces/s1/hooks'), false);
});

test('a hook token is dhk_ plus 32 random bytes in base64url, stored only as its sha256', () => {
  const a = generateHookToken();
  const b = generateHookToken();
  assert.match(a, /^dhk_[A-Za-z0-9_-]{43}$/);
  assert.notEqual(a, b);
  assert.equal(hashHookToken(a), createHash('sha256').update(a).digest('hex'));
  assert.notEqual(hashHookToken(a), a);
  assert.equal(hookTokenLast4(a), a.slice(-4));
});

test('a hook token never reaches a request-log line or an error report', () => {
  const token = generateHookToken();
  for (const target of [`/api/hooks/h1/${token}`, `/api/hooks/h1/${encodeURIComponent(token)}?x=1`, `//api//hooks/h1/${token}`]) {
    assert.ok(!redactLogTarget(target).includes(token.slice(4)), target);
  }
  for (const short of ['dhk_abc123xy', 'dhk_Q-9_zz12']) {
    const scrubbed = scrubMessage(`post failed for ${short} at step 2`);
    assert.ok(!scrubbed.includes(short.slice(4)), `${short} -> ${scrubbed}`);
  }
  const scrubbed = scrubMessage(`post failed for ${token}`);
  assert.ok(!scrubbed.includes(token.slice(4, 20)), scrubbed);
});

test('per-hook allowance: a burst of 20, then 60 a minute, with a Retry-After', () => {
  let now = 1_000_000;
  const allowance = new HookAllowance({ perMinute: 60, burst: 20 }, () => now);
  for (let i = 0; i < 20; i++) assert.equal(allowance.take('hook-a').ok, true, `post ${i + 1}`);
  const refused = allowance.take('hook-a');
  assert.equal(refused.ok, false);
  assert.ok(!refused.ok && refused.retryAfterSeconds >= 1 && refused.retryAfterSeconds <= 60);
  // Another hook has its own allowance.
  assert.equal(allowance.take('hook-b').ok, true);
  // One second later one more post fits (60 a minute).
  now += 1000;
  assert.equal(allowance.take('hook-a').ok, true);
  assert.equal(allowance.take('hook-a').ok, false);
});

test('limits are deployment defaults that a setting can change', () => {
  assert.deepEqual(channelHookLimits({}), { ipPerMinute: 600, hookPerMinute: 60, hookBurst: 20, orgPerMinute: 300 });
  assert.deepEqual(channelHookLimits({
    DEFT_CHANNEL_HOOK_IP_RATE_LIMIT_PER_MINUTE: '50',
    DEFT_CHANNEL_HOOK_RATE_LIMIT_PER_MINUTE: '6',
    DEFT_CHANNEL_HOOK_BURST: '2',
    DEFT_CHANNEL_HOOK_ORG_RATE_LIMIT_PER_MINUTE: '30',
  }), { ipPerMinute: 50, hookPerMinute: 6, hookBurst: 2, orgPerMinute: 30 });
  // Nonsense falls back to the default.
  assert.equal(channelHookLimits({ DEFT_CHANNEL_HOOK_BURST: '-3' }).hookBurst, 20);
});

test('converted text that holds a NUL is refused with 400, not a server error; other text is judged as before', () => {
  for (const content of ['a\u0000b', '\u0000', '`x\u0000y`']) {
    assert.deepEqual(hookContentRefusal(content), { status: 400, error: 'The text holds a character that cannot be stored', code: 'INVALID_TEXT' }, JSON.stringify(content));
  }
  // Positive controls: ordinary text, other control characters and the limits.
  assert.equal(hookContentRefusal('Deploy finished'), null);
  assert.equal(hookContentRefusal('tab\there\u0001\u007f'), null);
  assert.equal(hookContentRefusal('x'.repeat(10_000)), null);
  assert.deepEqual(hookContentRefusal(null), { status: 400, error: 'No text to post', code: 'NO_TEXT' });
  assert.deepEqual(hookContentRefusal('x'.repeat(10_001)), { status: 413, error: 'Message is too long (10,000 characters max).', code: 'MESSAGE_TOO_LONG' });
});

test('a name that reads as the assistant is refused however it is spelled; direction overrides and invisible names never pass', () => {
  const reserved = ['Juniper'];
  const verdict = (name: unknown) => {
    const answer = checkHookNameShape(name, reserved);
    return 'name' in answer ? 'ok' : answer.code;
  };
  for (const name of ['Defty', 'deft', ' DEFTY ', 'Juniper', 'juniper', 'Def\u200bty', 'Defty\u200b', '\u200bDefty', 'Def\u200dty',
    'Def\u2060ty', 'De\u00adfty', '\ufeffDefty', 'Defty\u200e', 'Jun\u200biper', '\uff24\uff45\uff46\uff54\uff59', 'Def ty',
    // Invisible characters outside the format category: joiners, variation
    // selectors, fillers.
    'Def\u034fty', 'Defty\ufe0f', 'De\ufe00fty', 'Defty\u{e0100}', 'Defty\u3164', '\uffa0Defty', 'Defty\u115f', 'Def\u17b4ty', 'Def\u180bty',
    // The Braille blank shows as an empty cell.
    'Def\u2800ty', 'Defty\u2800']) {
    assert.equal(verdict(name), 'RESERVED_NAME', JSON.stringify(name));
  }
  for (const name of ['\u202aDefty\u202c', 'Sentry\u2067x\u2069', 'Builds\u202e', 'Sentry\nDefty', '\u200b', '\u00ad\u200d', '\u034f', '\ufe0f', '\u3164', '\u2800',
    // Every control character, C1 included (drawn as nothing by most text views).
    'Defty\u0085', 'Def\u0080ty', '\u009b', 'Defty\u0001', '', '   ', 'x'.repeat(81), 42, null]) {
    assert.equal(verdict(name), 'VALIDATION_ERROR', JSON.stringify(name));
  }
  // Positive controls: ordinary names, accents, emoji (a joined one too) and
  // names that only contain a reserved word.
  for (const name of ['Sentry', 'Grafana alerts', 'Déploiements', 'Build 🚀', '👩\u200d💻 Builds', '1\ufe0f\u20e3 deploys', 'می\u200cخواهم', 'तैनाती', '\u2813\u280a builds', 'Defty fan club', 'Juniper Ops', 'x'.repeat(80)]) {
    assert.deepEqual(checkHookNameShape(` ${name} `, reserved), { name }, name);
  }
});

test('a payload holding more than 40,000 characters of text is refused with 413, stating the limit', () => {
  assert.deepEqual(hookContentRefusal(null, true), { status: 413, error: 'Webhook text is too long (40,000 characters max).', code: 'MESSAGE_TOO_LONG' });
  // Positive control: the same content, read in full, is judged as before.
  assert.equal(hookContentRefusal('Deploy finished', false), null);
});
